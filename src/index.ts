// Note: write gql query in single line to reduce bundle size
import crossFetch from 'cross-fetch';
import {
  DEFAULT_AUTHORIZE_TIMEOUT_IN_SECONDS,
  GRANT_TYPE_CIBA,
  GRANT_TYPE_TOKEN_EXCHANGE,
} from './constants';
import * as Types from './types';
import {
  bufferToBase64UrlEncoded,
  coerceInt64Fields,
  createQueryParams,
  createRandomString,
  encode,
  executeIframe,
  hasWindow,
  sha256,
  trimURL,
  isSafeURLScheme,
  isScriptURL,
} from './utils';
import { toSDKError } from './errors';
import * as webauthn from './webauthn';

// re-usable gql response fragment
const userFragment =
  'id email email_verified given_name family_name middle_name nickname preferred_username picture signup_methods gender birthdate phone_number phone_number_verified roles created_at updated_at revoked_timestamp is_multi_factor_auth_enabled has_skipped_mfa_setup_at mfa_locked_at enrolled_mfa_methods app_data';
const authTokenFragment = `message access_token expires_in refresh_token id_token should_show_email_otp_screen should_show_mobile_otp_screen should_show_totp_screen should_offer_webauthn_mfa_verify should_offer_webauthn_mfa_setup should_offer_email_otp_mfa_setup should_offer_sms_otp_mfa_setup authenticator_scanner_image authenticator_secret authenticator_recovery_codes user { ${userFragment} }`;

// set fetch based on window object. Cross fetch have issues with umd build
const getFetcher = () => (hasWindow() ? window.fetch : crossFetch);

// Name prefix of the MFA-gate cookies the server sets on a token-withheld
// signup/login (`mfa_session` and its domain-scoped twin `mfa_session_domain`
// — see the backend's internal/cookie/mfa_session.go).
const MFA_COOKIE_PREFIX = 'mfa_session';

function toErrorList(errors: unknown): Types.AuthorizerSDKError[] {
  if (Array.isArray(errors)) {
    return errors.map(toSDKError);
  }
  if (errors instanceof Error) return [errors];
  if (errors !== null && typeof errors === 'object') {
    const o = errors as Record<string, unknown>;
    if (typeof o.error_description === 'string')
      return [new Error(o.error_description)];
    if (typeof o.error === 'string') {
      const desc =
        typeof o.error_description === 'string'
          ? `: ${o.error_description}`
          : '';
      return [new Error(`${o.error}${desc}`)];
    }
    if (typeof o.message === 'string') return [new Error(o.message)];
  }
  if (errors === undefined || errors === null)
    return [new Error('Unknown error')];
  return [new Error(String(errors))];
}

export * from './types';
export { AuthorizerAdmin } from './admin';
export { isWebauthnSupported } from './webauthn';
export {
  parseMfaRedirectParams,
  MFA_REQUIRED_PARAM,
  MFA_METHODS_PARAM,
  MFA_GATE_PARAM,
} from './mfaRedirect';
export type { MfaRedirectParams } from './mfaRedirect';
export { checkApprovedAction } from './ciba';
export type { ExpectedApprovedAction, ApprovedActionCheck } from './ciba';
export {
  CLIENT_ASSERTION_TYPE_JWT_BEARER,
  GRANT_TYPE_AUTHORIZATION_CODE,
  GRANT_TYPE_CIBA,
  GRANT_TYPE_CLIENT_CREDENTIALS,
  GRANT_TYPE_REFRESH_TOKEN,
  GRANT_TYPE_TOKEN_EXCHANGE,
  TOKEN_TYPE_ACCESS_TOKEN,
  TOKEN_TYPE_JWT,
} from './constants';

/**
 * Client for the Authorizer API. All network calls go to `config.authorizerURL`
 * with cookies included where the runtime allows; only configure URLs you trust.
 */
export class Authorizer {
  // class variable
  config: Types.ConfigType;
  codeVerifier: string;
  // Tracks the in-flight passkey-autofill (conditional mediation) ceremony so
  // it can be aborted before a modal ceremony starts - the browser allows only
  // one outstanding navigator.credentials.get() at a time.
  private conditionalPasskeyAbort?: AbortController;
  // MFA-session cookie store for non-browser runtimes. `credentials:
  // 'include'` is a browser-only mechanism: node's fetch has no cookie store,
  // so every Set-Cookie the server returns is dropped. That store is
  // REQUIRED, not an optimisation - since server 2.4.0 MFA is on by default,
  // so signup/login withhold the access token ("Proceed to mfa setup") and
  // identify the pending user by an `mfa_session` cookie. skipMfaSetup /
  // verifyOtp / the webauthn MFA-setup path resolve it only if that cookie
  // comes back, so without a store they always fail with "invalid session"
  // and the whole MFA surface is unreachable from node.
  //
  // Deliberately scoped to the MFA-gate cookies (MFA_COOKIE_PREFIX) rather
  // than being a general cookie jar: the server resolves a request's identity
  // from the `cookie` session BEFORE the Authorization header, so replaying a
  // login session cookie would silently override the bearer token a caller
  // passed explicitly. The MFA session is bound to one user id and consumed
  // on use, so it cannot be traded for another user's token.
  private mfaSessionCookies = new Map<string, string>();

  // constructor
  constructor(config: Types.ConfigType) {
    if (!config) throw new Error('Configuration is required');

    this.config = config;
    if (!config.authorizerURL?.trim()) throw new Error('Invalid authorizerURL');
    if (!isSafeURLScheme(config.authorizerURL.trim()))
      throw new Error('Invalid authorizerURL: only http(s) URLs are supported');

    this.config.authorizerURL = trimURL(config.authorizerURL);

    if (!config.redirectURL?.trim()) throw new Error('Invalid redirectURL');
    // redirectURL is only sent to the server as an encoded redirect_uri, which
    // the server validates; native and hybrid apps put custom schemes here.
    // Refuse only schemes that would run script if anything navigated to it.
    if (isScriptURL(config.redirectURL.trim()))
      throw new Error('Invalid redirectURL: script URLs are not allowed');
    this.config.redirectURL = trimURL(config.redirectURL);
    this.config.clientID = (config?.clientID || '').trim();

    if ((config.protocol as string) === 'grpc')
      throw new Error(
        'protocol \'grpc\' is not supported in authorizer-js (browsers cannot speak raw gRPC); use \'graphql\' or \'rest\'',
      );
    this.config.protocol = config.protocol || 'graphql';

    this.config.extraHeaders = {
      ...(config.extraHeaders || {}),
      'x-authorizer-url': config.authorizerURL,
      'x-authorizer-client-id': config.clientID || '',
      'Content-Type': 'application/json',
    };
  }

  authorize = async (
    data: Types.AuthorizeRequest,
  ): Promise<
    | Types.ApiResponse<Types.GetTokenResponse>
    | Types.ApiResponse<Types.AuthorizeResponse>
  > => {
    if (!hasWindow())
      return this.errorResponse([
        new Error('this feature is only supported in browser'),
      ]);

    const scopes = ['openid', 'profile', 'email'];
    if (data.use_refresh_token) scopes.push('offline_access');

    const requestData: Record<string, string> = {
      redirect_uri: this.config.redirectURL,
      response_mode: data.response_mode || 'web_message',
      state: encode(createRandomString()),
      nonce: encode(createRandomString()),
      response_type: data.response_type,
      scope: scopes.join(' '),
      client_id: this.config?.clientID || '',
    };

    if (data.response_type === Types.ResponseTypes.Code) {
      this.codeVerifier = createRandomString();
      const sha = await sha256(this.codeVerifier);
      const codeChallenge = bufferToBase64UrlEncoded(sha);
      requestData.code_challenge = codeChallenge;
      requestData.code_challenge_method = 'S256';
    }

    // RFC 8707 resource indicator. Sent only when the caller asked for one:
    // omitting it leaves the audience as the client, which is what every
    // ordinary login wants.
    if (data.resource) requestData.resource = data.resource;

    const authorizeURL = `${
      this.config.authorizerURL
    }/authorize?${createQueryParams(requestData)}`;

    if (requestData.response_mode !== 'web_message') {
      window.location.replace(authorizeURL);
      return this.okResponse(undefined);
    }

    try {
      const iframeRes = await executeIframe(
        authorizeURL,
        this.config.authorizerURL,
        DEFAULT_AUTHORIZE_TIMEOUT_IN_SECONDS,
      );

      if (data.response_type === Types.ResponseTypes.Code) {
        // get token and return it
        // `resource` must be echoed on the exchange: the token endpoint binds
        // it to the authorization code and rejects a code exchange whose
        // resource does not match the one the /authorize request named.
        const tokenResp: Types.ApiResponse<Types.GetTokenResponse> =
          await this.getToken({
            code: iframeRes.code,
            ...(data.resource ? { resource: data.resource } : {}),
          });
        return tokenResp.errors.length
          ? this.errorResponse(tokenResp.errors)
          : this.okResponse(tokenResp.data);
      }

      // this includes access_token, id_token & refresh_token(optionally)
      return this.okResponse(iframeRes);
    } catch (err) {
      if (err.error) {
        window.location.replace(
          `${this.config.authorizerURL}/app?state=${encode(
            JSON.stringify({
              clientID: this.config.clientID,
              redirectURL: this.config.redirectURL,
              authorizerURL: this.config.authorizerURL,
            }),
          )}&redirect_uri=${encodeURIComponent(this.config.redirectURL || '')}`,
        );
      }

      return this.errorResponse(err);
    }
  };

  browserLogin = async (): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      const tokenResp: Types.ApiResponse<Types.AuthToken> =
        await this.getSession();
      return tokenResp.errors.length
        ? this.errorResponse(tokenResp.errors)
        : this.okResponse(tokenResp.data);
    } catch (err) {
      if (!hasWindow()) {
        return {
          data: undefined,
          errors: [new Error('browserLogin is only supported for browsers')],
        };
      }

      window.location.replace(
        `${this.config.authorizerURL}/app?state=${encode(
          JSON.stringify({
            clientID: this.config.clientID,
            redirectURL: this.config.redirectURL,
            authorizerURL: this.config.authorizerURL,
          }),
        )}&redirect_uri=${encodeURIComponent(this.config.redirectURL || '')}`,
      );
      return this.errorResponse(err);
    }
  };

  forgotPassword = async (
    data: Types.ForgotPasswordRequest,
  ): Promise<Types.ApiResponse<Types.ForgotPasswordResponse>> => {
    if (!data.state) data.state = encode(createRandomString());

    if (!data.redirect_uri) data.redirect_uri = this.config.redirectURL;

    try {
      const forgotPasswordResp = await this.dispatch(
        'forgotPassword',
        ['graphql', 'rest'],
        {
          query:
            'mutation forgot_password($data: ForgotPasswordRequest!) {	forgot_password(params: $data) { message should_show_mobile_otp_screen } }',
          operationName: 'forgot_password',
          op: 'forgot_password',
        },
        { method: 'POST', path: '/v1/forgot_password', body: data },
        { data },
      );
      return forgotPasswordResp?.errors?.length
        ? this.errorResponse(forgotPasswordResp.errors)
        : this.okResponse(forgotPasswordResp?.data);
    } catch (error) {
      return this.errorResponse([error]);
    }
  };

  getMetaData = async (): Promise<Types.ApiResponse<Types.MetaData>> => {
    try {
      const res = await this.dispatch(
        'getMetaData',
        ['graphql', 'rest'],
        {
          query:
            'query meta { meta { version client_id is_google_login_enabled is_facebook_login_enabled is_github_login_enabled is_linkedin_login_enabled is_apple_login_enabled is_discord_login_enabled is_twitter_login_enabled is_microsoft_login_enabled is_twitch_login_enabled is_roblox_login_enabled is_email_verification_enabled is_basic_authentication_enabled is_magic_link_login_enabled is_sign_up_enabled is_strong_password_enabled is_multi_factor_auth_enabled is_mobile_basic_authentication_enabled is_phone_verification_enabled is_totp_mfa_enabled is_email_otp_mfa_enabled is_sms_otp_mfa_enabled is_webauthn_enabled is_mfa_enforced is_org_discovery_enabled } }',
          operationName: 'meta',
          op: 'meta',
        },
        { method: 'GET', path: '/v1/meta' },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (error) {
      return this.errorResponse([error]);
    }
  };

  getProfile = async (
    headers?: Types.Headers,
  ): Promise<Types.ApiResponse<Types.User>> => {
    try {
      const profileRes = await this.dispatch(
        'getProfile',
        ['graphql', 'rest'],
        {
          query: `query profile {	profile { ${userFragment} } }`,
          operationName: 'profile',
          op: 'profile',
        },
        { method: 'GET', path: '/v1/profile' },
        undefined,
        headers,
      );

      return profileRes?.errors?.length
        ? this.errorResponse(profileRes.errors)
        : this.okResponse(profileRes.data);
    } catch (error) {
      return this.errorResponse([error]);
    }
  };

  // checkPermissions evaluates one or more permission checks ("does the
  // subject have `relation` on `object`?") in a single round trip using the
  // embedded OpenFGA engine. Results come back in the same order as the
  // supplied `checks`, each echoing its relation/object pair.
  //
  // The subject defaults to the authenticated caller and is pinned server-side
  // from the request (session cookie by default; pass the authorization header
  // in node.js). The optional `params.user` ("type:id", or a bare id treated
  // as "user:<id>") is honored only for super-admin callers or when it equals
  // the caller's own token subject; anything else is rejected by the server.
  checkPermissions = async (
    params: Types.CheckPermissionsInput,
    headers?: Types.Headers,
  ): Promise<Types.ApiResponse<Types.CheckPermissionsResponse>> => {
    try {
      const res = await this.dispatch(
        'checkPermissions',
        ['graphql', 'rest'],
        {
          query:
            'query checkPermissions($params: CheckPermissionsInput!){ check_permissions(params: $params) { results { relation object allowed } } }',
          operationName: 'checkPermissions',
          op: 'check_permissions',
        },
        { method: 'POST', path: '/v1/check_permissions', body: params },
        { params },
        headers,
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (error) {
      return this.errorResponse([error]);
    }
  };

  // listPermissions returns the fully-qualified ids of objects of
  // `object_type` the subject holds `relation` on (handy for filtering a list
  // to what the user can see). Subject resolution follows the same rules as
  // checkPermissions: it defaults to the authenticated caller, and the
  // optional `params.user` override is honored only for super-admin callers
  // or when it equals the caller's own token subject.
  listPermissions = async (
    params: Types.ListPermissionsInput,
    headers?: Types.Headers,
  ): Promise<Types.ApiResponse<Types.ListPermissionsResponse>> => {
    try {
      const res = await this.dispatch(
        'listPermissions',
        ['graphql', 'rest'],
        {
          query:
            'query listPermissions($params: ListPermissionsInput!){ list_permissions(params: $params) { objects } }',
          operationName: 'listPermissions',
          op: 'list_permissions',
        },
        { method: 'POST', path: '/v1/list_permissions', body: params },
        { params },
        headers,
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (error) {
      return this.errorResponse([error]);
    }
  };

  // this is used to verify / get session using cookie by default. If using node.js pass authorization header
  getSession = async (
    headers?: Types.Headers,
    params?: Types.SessionQueryRequest,
  ): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      const res = await this.dispatch(
        'getSession',
        ['graphql', 'rest'],
        {
          query: `query session($params: SessionQueryRequest){session(params: $params) { ${authTokenFragment} } }`,
          operationName: 'session',
          op: 'session',
        },
        {
          method: 'POST',
          path: '/v1/session',
          body: params || {},
        },
        { params },
        headers,
      );
      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse(err);
    }
  };

  /**
   * Exchange credentials for tokens at `/oauth/token`.
   *
   * Supported grants: `authorization_code` (default), `refresh_token`,
   * `client_credentials` (RFC 6749 §4.4) and RFC 8693 token exchange
   * (`urn:ietf:params:oauth:grant-type:token-exchange`).
   *
   * WARNING: `client_credentials` and token exchange are machine/service
   * flows for trusted server-side code ONLY. Never ship `client_secret`,
   * `client_assertion`, or subject/actor tokens in a browser bundle.
   */
  getToken = async (
    data: Types.GetTokenRequest,
  ): Promise<Types.ApiResponse<Types.GetTokenResponse>> => {
    if (!data.grant_type) data.grant_type = 'authorization_code';

    if (data.grant_type === 'refresh_token' && !data.refresh_token?.trim())
      return this.errorResponse([new Error('Invalid refresh_token')]);

    if (data.grant_type === 'authorization_code' && !this.codeVerifier)
      return this.errorResponse([new Error('Invalid code verifier')]);

    if (
      data.grant_type === GRANT_TYPE_TOKEN_EXCHANGE &&
      !data.subject_token?.trim()
    )
      return this.errorResponse([new Error('Invalid subject_token')]);

    const requestData: Record<string, string> = {
      client_id: this.config.clientID || '',
      grant_type: data.grant_type,
    };
    if (data.grant_type === 'authorization_code') {
      requestData.code = data.code || '';
      requestData.code_verifier = this.codeVerifier || '';
    }
    // only include optional params that are actually set
    const optionalParams = [
      'refresh_token',
      'client_secret',
      'scope',
      'client_assertion',
      'client_assertion_type',
      'subject_token',
      'subject_token_type',
      'actor_token',
      'actor_token_type',
      'resource',
    ] as const;
    for (const key of optionalParams) {
      if (data[key]) requestData[key] = data[key];
    }

    try {
      const fetcher = getFetcher();
      // RFC 6749 token requests MUST be form-encoded. The server binds most
      // params from JSON too, but reads `resource` (RFC 8707) only from the
      // POST form — a JSON body would silently break token exchange.
      const res = await fetcher(`${this.config.authorizerURL}/oauth/token`, {
        method: 'POST',
        body: new URLSearchParams(requestData).toString(),
        headers: {
          ...this.config.extraHeaders,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        credentials: 'include',
      });

      const text = await res.text();
      let json: {
        error?: string;
        error_description?: string;
      } & Record<string, unknown> = {};
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          return this.errorResponse([
            new Error(
              res.ok
                ? 'Invalid JSON from token endpoint'
                : `HTTP ${res.status}`,
            ),
          ]);
        }
      }
      if (!res.ok) {
        return this.errorResponse([
          new Error(
            String(
              json.error_description || json.error || `HTTP ${res.status}`,
            ),
          ),
        ]);
      }

      return this.okResponse(json);
    } catch (err) {
      return this.errorResponse(err);
    }
  };

  // --- OpenID CIBA: human approval for agent actions (Authorizer 2.5.0+) ---
  // SERVER-SIDE ONLY. The client (config.clientID) is the agent's service
  // account, registered for CIBA.

  // cibaPost sends a client-authenticated form POST and returns the status
  // and decoded body, keeping the OAuth error code (polling depends on it).
  private cibaPost = async (
    path: string,
    params: Record<string, string>,
  ): Promise<{ status: number; body: Record<string, any> }> => {
    const fetcher = getFetcher();
    const res = await fetcher(`${this.config.authorizerURL}${path}`, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: this.config.clientID || '',
        ...params,
      }).toString(),
      headers: {
        ...this.config.extraHeaders,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });
    const text = await res.text();
    let body: Record<string, any> = {};
    let parsed = false;
    if (text) {
      try {
        body = JSON.parse(text);
        parsed = body !== null && typeof body === 'object';
      } catch {
        parsed = false;
      }
    }
    // A body that is not a JSON object (a proxy error page, a 404 when CIBA
    // is off) is never a success.
    if (!parsed) return { status: 0, body: { error: `HTTP ${res.status}` } };
    return { status: res.status, body };
  };

  // cibaError keeps the OAuth error code (e.g. "access_denied",
  // "invalid_target") on the SDK error, so callers need not parse messages.
  private cibaError = (
    code: string | undefined,
    message?: string,
  ): Types.AuthorizerSDKError => {
    const err: Types.AuthorizerSDKError = new Error(
      message || code || 'CIBA request failed',
    );
    if (code) err.code = code;
    return err;
  };

  private cibaCredentials = (
    c: Types.ApprovalCredentials,
  ): Record<string, string> => {
    const out: Record<string, string> = {};
    if (c.client_secret) out.client_secret = c.client_secret;
    if (c.client_assertion) out.client_assertion = c.client_assertion;
    if (c.client_assertion_type)
      out.client_assertion_type = c.client_assertion_type;
    return out;
  };

  /**
   * Ask a user to approve one action (CIBA backchannel request). The user is
   * sent a link to Authorizer's approval page; poll with `pollApproval`, or
   * use `requireApproval` to do both.
   */
  requestApproval = async (
    data: Types.ApprovalRequest,
  ): Promise<Types.ApiResponse<Types.ApprovalRequestResponse>> => {
    if (!data.login_hint === !data.id_token_hint)
      return this.errorResponse([
        new Error('Exactly one of login_hint or id_token_hint is required'),
      ]);
    const params: Record<string, string> = {
      ...this.cibaCredentials(data),
      scope: data.scope,
      binding_message: data.binding_message,
      resource: data.resource,
    };
    if (data.login_hint) params.login_hint = data.login_hint;
    if (data.id_token_hint) params.id_token_hint = data.id_token_hint;
    if (data.authorization_details)
      params.authorization_details = JSON.stringify(
        data.authorization_details,
      );
    if (data.requested_expiry)
      params.requested_expiry = String(data.requested_expiry);
    try {
      const { status, body } = await this.cibaPost(
        '/oauth/bc-authorize',
        params,
      );
      if (status !== 200 || typeof body.auth_req_id !== 'string')
        return this.errorResponse([
          this.cibaError(body.error, body.error_description),
        ]);
      return this.okResponse(body);
    } catch (err) {
      return this.errorResponse(err);
    }
  };

  /**
   * Poll once for a CIBA request's result. `pending` and `slow_down` mean
   * poll again (after interval, or interval + 5 seconds for `slow_down`).
   */
  pollApproval = async (
    data: Types.ApprovalCredentials & { auth_req_id: string },
  ): Promise<Types.ApiResponse<Types.ApprovalPollResult>> => {
    try {
      const { status, body } = await this.cibaPost('/oauth/token', {
        ...this.cibaCredentials(data),
        grant_type: GRANT_TYPE_CIBA,
        auth_req_id: data.auth_req_id,
      });
      if (status === 200 && typeof body.access_token === 'string')
        return this.okResponse({ status: 'approved', tokens: body });
      const outcome: Record<string, Types.ApprovalStatus> = {
        authorization_pending: 'pending',
        slow_down: 'slow_down',
        access_denied: 'denied',
        expired_token: 'expired',
      };
      const mapped = outcome[body.error];
      if (mapped) return this.okResponse({ status: mapped });
      return this.errorResponse([
        this.cibaError(body.error, body.error_description),
      ]);
    } catch (err) {
      return this.errorResponse(err);
    }
  };

  /**
   * Ask a user to approve one action and wait for the answer: requests the
   * approval, then polls at the server's interval (adding 5 seconds on
   * slow_down) until it is approved, denied or expired. Resolves with the
   * tokens on approval; denial, expiry and abort are errors.
   */
  requireApproval = async (
    data: Types.ApprovalRequest,
    options: Types.RequireApprovalOptions = {},
  ): Promise<Types.ApiResponse<Types.ApprovalTokens>> => {
    if (options.signal?.aborted)
      return this.errorResponse([this.cibaError('aborted', 'Approval wait aborted')]);
    const started = await this.requestApproval(data);
    if (!started.data) return this.errorResponse(started.errors);
    options.onRequested?.(started.data);
    let interval = started.data.interval || 5;
    const deadline = Date.now() + (started.data.expires_in + interval) * 1000;
    const credentials = this.cibaCredentials(data);
    const wait = (seconds: number) =>
      new Promise<boolean>((resolve) => {
        if (options.signal?.aborted) return resolve(false);
        const onAbort = () => {
          clearTimeout(timer);
          resolve(false);
        };
        const timer = setTimeout(() => {
          options.signal?.removeEventListener('abort', onAbort);
          resolve(true);
        }, seconds * 1000);
        options.signal?.addEventListener('abort', onAbort, { once: true });
      });
    while (Date.now() < deadline) {
      if (!(await wait(interval)))
        return this.errorResponse([
          this.cibaError('aborted', 'Approval wait aborted'),
        ]);
      const polled = await this.pollApproval({
        ...credentials,
        auth_req_id: started.data.auth_req_id,
      });
      if (!polled.data) return this.errorResponse(polled.errors);
      const { status } = polled.data;
      if (status === 'approved') return this.okResponse(polled.data.tokens);
      // access_denied also covers a user revoked after approving.
      if (status === 'denied')
        return this.errorResponse([
          this.cibaError('access_denied', 'The request was denied'),
        ]);
      if (status === 'expired')
        return this.errorResponse([
          this.cibaError('expired_token', 'The request expired'),
        ]);
      if (status === 'slow_down') interval += 5;
    }
    return this.errorResponse([
      this.cibaError('expired_token', 'The request expired'),
    ]);
  };

  login = async (
    data: Types.LoginRequest,
  ): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      const res = await this.dispatch(
        'login',
        ['graphql', 'rest'],
        {
          query: `mutation login($data: LoginRequest!) { login(params: $data) { ${authTokenFragment}}}`,
          operationName: 'login',
          op: 'login',
        },
        { method: 'POST', path: '/v1/login', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse(err);
    }
  };

  logout = async (
    headers?: Types.Headers,
  ): Promise<Types.ApiResponse<Types.GenericResponse>> => {
    try {
      const res = await this.dispatch(
        'logout',
        ['graphql', 'rest'],
        {
          query: 'mutation logout { logout { message } }',
          operationName: 'logout',
          op: 'logout',
        },
        { method: 'POST', path: '/v1/logout' },
        undefined,
        headers,
      );
      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  magicLinkLogin = async (
    data: Types.MagicLinkLoginRequest,
  ): Promise<Types.ApiResponse<Types.GenericResponse>> => {
    try {
      if (!data.state) data.state = encode(createRandomString());

      if (!data.redirect_uri) data.redirect_uri = this.config.redirectURL;

      const res = await this.dispatch(
        'magicLinkLogin',
        ['graphql', 'rest'],
        {
          query:
            'mutation magic_link_login($data: MagicLinkLoginRequest!) { magic_link_login(params: $data) { message }}',
          operationName: 'magic_link_login',
          op: 'magic_link_login',
        },
        { method: 'POST', path: '/v1/magic_link_login', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  oauthLogin = async (
    oauthProvider: string,
    roles?: string[],
    redirect_uri?: string,
    state?: string,
  ): Promise<void> => {
    let urlState = state;
    if (!urlState) {
      urlState = encode(createRandomString());
    }

    const oauthProviderIds = Object.values(Types.OAuthProviders) as string[];
    if (!oauthProviderIds.includes(oauthProvider)) {
      throw new Error(
        `only following oauth providers are supported: ${oauthProviderIds.join(', ')}`,
      );
    }
    if (!hasWindow())
      throw new Error('oauthLogin is only supported for browsers');

    if (roles && roles.length) urlState += `&roles=${roles.join(',')}`;

    window.location.replace(
      `${this.config.authorizerURL}/oauth_login/${oauthProvider}?redirect_uri=${encodeURIComponent(
        redirect_uri || this.config.redirectURL || '',
      )}&state=${encodeURIComponent(urlState)}`,
    );
  };

  resendOtp = async (
    data: Types.ResendOtpRequest,
  ): Promise<Types.ApiResponse<Types.GenericResponse>> => {
    try {
      const res = await this.dispatch(
        'resendOtp',
        ['graphql', 'rest'],
        {
          query:
            'mutation resend_otp($data: ResendOTPRequest!) { resend_otp(params: $data) { message }}',
          operationName: 'resend_otp',
          op: 'resend_otp',
        },
        { method: 'POST', path: '/v1/resend_otp', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  // WebAuthn / passkey ops. Server 2.4.0 added the proto RPCs and their REST
  // routes, so these dispatch over graphql or rest like the rest of the client.
  // The GraphQL fields take flat scalar args while REST takes a JSON body, so
  // each passes both shapes to dispatch.

  webauthnRegistrationOptions = async (
    email?: string,
    phoneNumber?: string,
  ): Promise<Types.ApiResponse<Types.WebauthnRegistrationOptionsResponse>> => {
    try {
      const res = await this.dispatch(
        'webauthnRegistrationOptions',
        ['graphql', 'rest'],
        {
          query:
            'mutation webauthn_registration_options($email: String, $phone_number: String) { webauthn_registration_options(email: $email, phone_number: $phone_number) { options } }',
          operationName: 'webauthn_registration_options',
          op: 'webauthn_registration_options',
        },
        {
          method: 'POST',
          path: '/v1/webauthn_registration_options',
          body: { email, phone_number: phoneNumber },
        },
        { email, phone_number: phoneNumber },
      );
      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  // webauthnRegistrationVerify returns the full AuthResponse shape (not just
  // a message): on the MFA-session-cookie path (registering a passkey mid
  // login-time MFA offer) this also completes the gate, so access_token and
  // friends are populated exactly like verify_otp/skip_mfa_setup. On the
  // ordinary authenticated-settings-page path access_token is always null -
  // the caller already has one.
  webauthnRegistrationVerify = async (
    data: Types.WebauthnRegistrationVerifyRequest,
  ): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      const res = await this.dispatch(
        'webauthnRegistrationVerify',
        ['graphql', 'rest'],
        {
          query: `mutation webauthn_registration_verify($data: WebauthnRegistrationVerifyRequest!) { webauthn_registration_verify(params: $data) { ${authTokenFragment} } }`,
          operationName: 'webauthn_registration_verify',
          op: 'webauthn_registration_verify',
        },
        {
          method: 'POST',
          path: '/v1/webauthn_registration_verify',
          body: data as unknown as Record<string, unknown>,
        },
        { data },
      );
      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  webauthnLoginOptions = async (
    email?: string,
  ): Promise<Types.ApiResponse<Types.WebauthnLoginOptionsResponse>> => {
    try {
      const res = await this.dispatch(
        'webauthnLoginOptions',
        ['graphql', 'rest'],
        {
          query:
            'mutation webauthn_login_options($email: String) { webauthn_login_options(email: $email) { options } }',
          operationName: 'webauthn_login_options',
          op: 'webauthn_login_options',
        },
        { method: 'POST', path: '/v1/webauthn_login_options', body: { email } },
        { email },
      );
      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  webauthnLoginVerify = async (
    data: Types.WebauthnLoginVerifyRequest,
  ): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      const res = await this.dispatch(
        'webauthnLoginVerify',
        ['graphql', 'rest'],
        {
          query: `mutation webauthn_login_verify($data: WebauthnLoginVerifyRequest!) { webauthn_login_verify(params: $data) { ${authTokenFragment} } }`,
          operationName: 'webauthn_login_verify',
          op: 'webauthn_login_verify',
        },
        {
          method: 'POST',
          path: '/v1/webauthn_login_verify',
          body: data as unknown as Record<string, unknown>,
        },
        { data },
      );
      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  webauthnCredentials = async (): Promise<
    Types.ApiResponse<Types.WebauthnCredentialInfo[]>
  > => {
    try {
      const res = await this.dispatch(
        'webauthnCredentials',
        ['graphql', 'rest'],
        {
          query:
            'query webauthn_credentials { webauthn_credentials { id name transports created_at updated_at last_used_at } }',
          operationName: 'webauthn_credentials',
          op: 'webauthn_credentials',
        },
        // GraphQL returns the list directly; REST nests it under the same name.
        {
          method: 'POST',
          path: '/v1/webauthn_credentials',
          unwrap: 'webauthn_credentials',
        },
      );
      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  webauthnDeleteCredential = async (
    id: string,
  ): Promise<Types.ApiResponse<Types.GenericResponse>> => {
    try {
      const res = await this.dispatch(
        'webauthnDeleteCredential',
        ['graphql', 'rest'],
        {
          query:
            'mutation webauthn_delete_credential($id: ID!) { webauthn_delete_credential(id: $id) { message } }',
          operationName: 'webauthn_delete_credential',
          op: 'webauthn_delete_credential',
        },
        { method: 'POST', path: '/v1/webauthn_delete_credential', body: { id } },
        { id },
      );
      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  // registerPasskey drives the full registration ceremony end to end: fetch
  // options from the server, prompt the platform authenticator via the
  // browser's WebAuthn API, and send the resulting credential back for
  // verification. Normally requires an authenticated session (a passkey is
  // added to the caller's own account) - pass `mfaSetup` to instead
  // authenticate via the MFA session cookie mid a login-time MFA offer,
  // which also completes the gate and returns the previously-withheld token.
  registerPasskey = async (
    name?: string,
    mfaSetup?: { email?: string; phoneNumber?: string; state?: string },
  ): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      const optRes = await this.webauthnRegistrationOptions(
        mfaSetup?.email,
        mfaSetup?.phoneNumber,
      );
      if (optRes.errors.length) return this.errorResponse(optRes.errors);
      const credential = await webauthn.registerPasskey(
        optRes.data!.options,
      );
      return this.webauthnRegistrationVerify({
        name,
        credential,
        email: mfaSetup?.email,
        phone_number: mfaSetup?.phoneNumber,
        state: mfaSetup?.state,
      });
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  // loginWithPasskey drives the full login ceremony end to end. Omit `email`
  // for a usernameless (discoverable-credential) login; pass it to scope the
  // ceremony to one account's own passkeys (the MFA-alternative flow). Pass
  // `opts.mediation: 'conditional'` (with an AbortSignal) for passkey autofill;
  // prefer loginWithPasskeyAutofill() which manages the signal for you.
  loginWithPasskey = async (
    email?: string,
    opts?: { mediation?: CredentialMediationRequirement; signal?: AbortSignal },
  ): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      // A modal ceremony must cancel any pending autofill request first, or the
      // browser rejects the modal get() with "a request is already pending".
      if (opts?.mediation !== 'conditional') {
        this.conditionalPasskeyAbort?.abort();
        this.conditionalPasskeyAbort = undefined;
      }
      const optRes = await this.webauthnLoginOptions(email);
      if (optRes.errors.length) return this.errorResponse(optRes.errors);
      const credential = await webauthn.loginWithPasskey(
        optRes.data!.options,
        opts,
      );
      return this.webauthnLoginVerify({ credential });
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  // loginWithPasskeyAutofill starts a "passkey autofill" (conditional
  // mediation) login: the browser offers discoverable passkeys inline in a
  // username field's autofill dropdown rather than a modal. The returned
  // promise resolves ONLY when the user actually picks a passkey (or rejects
  // when aborted/cancelled), so fire it on mount and ignore abort errors.
  // Requires an input with autocomplete="username webauthn" on the page. Only
  // one runs at a time: a new call, or an explicit modal loginWithPasskey(),
  // aborts the previous one.
  loginWithPasskeyAutofill = async (): Promise<
    Types.ApiResponse<Types.AuthToken>
  > => {
    if (!(await webauthn.isConditionalMediationAvailable())) {
      return this.errorResponse([
        new Error('Passkey autofill is not available in this browser.'),
      ]);
    }
    this.conditionalPasskeyAbort?.abort();
    const controller = new AbortController();
    this.conditionalPasskeyAbort = controller;
    return this.loginWithPasskey(undefined, {
      mediation: 'conditional',
      signal: controller.signal,
    });
  };

  // cancelPasskeyAutofill aborts a pending loginWithPasskeyAutofill ceremony,
  // e.g. on component unmount. Safe to call when none is in flight.
  cancelPasskeyAutofill = (): void => {
    this.conditionalPasskeyAbort?.abort();
    this.conditionalPasskeyAbort = undefined;
  };

  resetPassword = async (
    data: Types.ResetPasswordRequest,
  ): Promise<Types.ApiResponse<Types.GenericResponse>> => {
    try {
      const resetPasswordRes = await this.dispatch(
        'resetPassword',
        ['graphql', 'rest'],
        {
          query:
            'mutation reset_password($data: ResetPasswordRequest!) {	reset_password(params: $data) { message } }',
          operationName: 'reset_password',
          op: 'reset_password',
        },
        { method: 'POST', path: '/v1/reset_password', body: data },
        { data },
      );
      return resetPasswordRes?.errors?.length
        ? this.errorResponse(resetPasswordRes.errors)
        : this.okResponse(resetPasswordRes.data);
    } catch (error) {
      return this.errorResponse([error]);
    }
  };

  revokeToken = async (data: { refresh_token: string }) => {
    if (!data.refresh_token?.trim())
      return this.errorResponse([new Error('Invalid refresh_token')]);

    try {
      const fetcher = getFetcher();
      const res = await fetcher(`${this.config.authorizerURL}/oauth/revoke`, {
        method: 'POST',
        headers: {
          ...this.config.extraHeaders,
        },
        body: JSON.stringify({
          refresh_token: data.refresh_token,
          client_id: this.config.clientID,
        }),
      });

      const text = await res.text();
      let responseData: Record<string, unknown> = {};
      if (text) {
        try {
          responseData = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return this.errorResponse([
            new Error(
              res.ok
                ? 'Invalid JSON from revoke endpoint'
                : `HTTP ${res.status}`,
            ),
          ]);
        }
      }

      if (!res.ok) {
        const errBody = responseData as {
          error?: string;
          error_description?: string;
        };
        return this.errorResponse([
          new Error(
            String(
              errBody.error_description ||
                errBody.error ||
                `HTTP ${res.status}`,
            ),
          ),
        ]);
      }

      return this.okResponse(responseData);
    } catch (err) {
      return this.errorResponse(err);
    }
  };

  signup = async (
    data: Types.SignUpRequest,
  ): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      const res = await this.dispatch(
        'signup',
        ['graphql', 'rest'],
        {
          query: `mutation signup($data: SignUpRequest!) { signup(params: $data) { ${authTokenFragment}}}`,
          operationName: 'signup',
          op: 'signup',
        },
        { method: 'POST', path: '/v1/signup', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  updateProfile = async (
    data: Types.UpdateProfileRequest,
    headers?: Types.Headers,
  ): Promise<Types.ApiResponse<Types.GenericResponse>> => {
    try {
      const updateProfileRes = await this.dispatch(
        'updateProfile',
        ['graphql', 'rest'],
        {
          query:
            'mutation update_profile($data: UpdateProfileRequest!) {	update_profile(params: $data) { message } }',
          operationName: 'update_profile',
          op: 'update_profile',
        },
        { method: 'POST', path: '/v1/update_profile', body: data },
        { data },
        headers,
      );

      return updateProfileRes?.errors?.length
        ? this.errorResponse(updateProfileRes.errors)
        : this.okResponse(updateProfileRes.data);
    } catch (error) {
      return this.errorResponse([error]);
    }
  };

  deactivateAccount = async (
    headers?: Types.Headers,
  ): Promise<Types.ApiResponse<Types.GenericResponse>> => {
    try {
      const res = await this.dispatch(
        'deactivateAccount',
        ['graphql', 'rest'],
        {
          query:
            'mutation deactivate_account { deactivate_account { message } }',
          operationName: 'deactivate_account',
          op: 'deactivate_account',
        },
        { method: 'POST', path: '/v1/deactivate_account' },
        undefined,
        headers,
      );
      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (error) {
      return this.errorResponse([error]);
    }
  };

  validateJWTToken = async (
    params?: Types.ValidateJWTTokenRequest,
  ): Promise<Types.ApiResponse<Types.ValidateJWTTokenResponse>> => {
    try {
      const res = await this.dispatch(
        'validateJWTToken',
        ['graphql', 'rest'],
        {
          query:
            'query validate_jwt_token($params: ValidateJWTTokenRequest!){validate_jwt_token(params: $params) { is_valid claims } }',
          operationName: 'validate_jwt_token',
          op: 'validate_jwt_token',
        },
        { method: 'POST', path: '/v1/validate_jwt_token', body: params },
        { params },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (error) {
      return this.errorResponse([error]);
    }
  };

  validateSession = async (
    params?: Types.ValidateSessionRequest,
  ): Promise<Types.ApiResponse<Types.ValidateSessionResponse>> => {
    try {
      const res = await this.dispatch(
        'validateSession',
        ['graphql', 'rest'],
        {
          query: `query validate_session($params: ValidateSessionRequest){validate_session(params: $params) { is_valid user { ${userFragment} } } }`,
          operationName: 'validate_session',
          op: 'validate_session',
        },
        { method: 'POST', path: '/v1/validate_session', body: params },
        { params },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (error) {
      return this.errorResponse([error]);
    }
  };

  verifyEmail = async (
    data: Types.VerifyEmailRequest,
  ): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      const res = await this.dispatch(
        'verifyEmail',
        ['graphql', 'rest'],
        {
          query: `mutation verify_email($data: VerifyEmailRequest!) { verify_email(params: $data) { ${authTokenFragment}}}`,
          operationName: 'verify_email',
          op: 'verify_email',
        },
        { method: 'POST', path: '/v1/verify_email', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  resendVerifyEmail = async (
    data: Types.ResendVerifyEmailRequest,
  ): Promise<Types.ApiResponse<Types.GenericResponse>> => {
    try {
      const res = await this.dispatch(
        'resendVerifyEmail',
        ['graphql', 'rest'],
        {
          query:
            'mutation resend_verify_email($data: ResendVerifyEmailRequest!) { resend_verify_email(params: $data) { message }}',
          operationName: 'resend_verify_email',
          op: 'resend_verify_email',
        },
        { method: 'POST', path: '/v1/resend_verify_email', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  verifyOtp = async (
    data: Types.VerifyOtpRequest,
  ): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      const res = await this.dispatch(
        'verifyOtp',
        ['graphql', 'rest'],
        {
          query: `mutation verify_otp($data: VerifyOTPRequest!) { verify_otp(params: $data) { ${authTokenFragment}}}`,
          operationName: 'verify_otp',
          op: 'verify_otp',
        },
        { method: 'POST', path: '/v1/verify_otp', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  skipMfaSetup = async (
    data: Types.SkipMfaSetupRequest,
  ): Promise<Types.ApiResponse<Types.AuthToken>> => {
    try {
      const res = await this.dispatch(
        'skipMfaSetup',
        ['graphql', 'rest'],
        {
          query: `mutation skip_mfa_setup($data: SkipMfaSetupRequest!) { skip_mfa_setup(params: $data) { ${authTokenFragment}}}`,
          operationName: 'skip_mfa_setup',
          op: 'skip_mfa_setup',
        },
        { method: 'POST', path: '/v1/skip_mfa_setup', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  lockMfa = async (
    data: Types.LockMfaRequest,
  ): Promise<Types.ApiResponse<Types.Response>> => {
    try {
      const res = await this.dispatch(
        'lockMfa',
        ['graphql', 'rest'],
        {
          query:
            'mutation lock_mfa($data: LockMfaRequest!) { lock_mfa(params: $data) { message } }',
          operationName: 'lock_mfa',
          op: 'lock_mfa',
        },
        { method: 'POST', path: '/v1/lock_mfa', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  emailOtpMfaSetup = async (
    data?: Types.OtpMfaSetupRequest,
  ): Promise<Types.ApiResponse<Types.Response>> => {
    try {
      const res = await this.dispatch(
        'emailOtpMfaSetup',
        ['graphql', 'rest'],
        {
          query:
            'mutation email_otp_mfa_setup($data: OtpMfaSetupRequest) { email_otp_mfa_setup(params: $data) { message } }',
          operationName: 'email_otp_mfa_setup',
          op: 'email_otp_mfa_setup',
        },
        { method: 'POST', path: '/v1/email_otp_mfa_setup', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  smsOtpMfaSetup = async (
    data?: Types.OtpMfaSetupRequest,
  ): Promise<Types.ApiResponse<Types.Response>> => {
    try {
      const res = await this.dispatch(
        'smsOtpMfaSetup',
        ['graphql', 'rest'],
        {
          query:
            'mutation sms_otp_mfa_setup($data: OtpMfaSetupRequest) { sms_otp_mfa_setup(params: $data) { message } }',
          operationName: 'sms_otp_mfa_setup',
          op: 'sms_otp_mfa_setup',
        },
        { method: 'POST', path: '/v1/sms_otp_mfa_setup', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  // totpMfaSetup generates a fresh TOTP secret/QR/recovery-codes for the
  // caller to enroll as an MFA method - email/smsOtpMfaSetup's TOTP twin.
  // Unlike those, nothing is sent anywhere: the enrollment payload comes
  // back directly (same shape login/signup/verifyOtp already return via
  // authenticator_scanner_image/authenticator_secret/authenticator_recovery_codes),
  // so the caller scans/enters it, then completes enrollment via
  // verifyOtp({ is_totp: true }).
  totpMfaSetup = async (
    data?: Types.OtpMfaSetupRequest,
  ): Promise<Types.ApiResponse<Types.AuthResponse>> => {
    try {
      const res = await this.dispatch(
        'totpMfaSetup',
        ['graphql', 'rest'],
        {
          query:
            'mutation totp_mfa_setup($data: OtpMfaSetupRequest) { totp_mfa_setup(params: $data) { message should_show_totp_screen authenticator_scanner_image authenticator_secret authenticator_recovery_codes } }',
          operationName: 'totp_mfa_setup',
          op: 'totp_mfa_setup',
        },
        { method: 'POST', path: '/v1/totp_mfa_setup', body: data },
        { data },
      );

      return res?.errors?.length
        ? this.errorResponse(res.errors)
        : this.okResponse(res.data);
    } catch (err) {
      return this.errorResponse([err]);
    }
  };

  // helper to execute graphql queries
  // takes in any query or mutation string as value
  graphqlQuery = async (
    data: Types.GraphqlQueryRequest,
  ): Promise<Types.GrapQlResponseType> => {
    const body: Record<string, unknown> = {
      query: data.query,
      variables: data.variables || {},
    };
    if (data.operationName) {
      body.operationName = data.operationName;
    }
    const res = await this.fetchWithCookies(`${this.config.authorizerURL}/graphql`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: {
        ...this.config.extraHeaders,
        ...(data.headers || {}),
      },
      credentials: 'include',
    });

    const text = await res.text();
    let json: { data?: unknown; errors?: unknown[] } = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        return {
          data: undefined,
          errors: [
            new Error(
              res.ok
                ? 'Invalid JSON from GraphQL endpoint'
                : `HTTP ${res.status}`,
            ),
          ],
        };
      }
    } else if (!res.ok) {
      return {
        data: undefined,
        errors: [new Error(`HTTP ${res.status}`)],
      };
    }

    if (json?.errors?.length) {
      return { data: undefined, errors: toErrorList(json.errors) };
    }

    if (!res.ok) {
      return {
        data: undefined,
        errors: [new Error(`HTTP ${res.status}`)],
      };
    }

    return { data: json.data, errors: [] };
  };

  // dispatch runs a public method over the configured protocol and returns the
  // same flat payload regardless of protocol. As of server 2.3.0 (PR #635)
  // every public RPC works over both graphql and rest and the response envelope
  // is flat and byte-identical between them (snake_case): graphql reads
  // `data[gql.op]` (e.g. `data.signup` = AuthResponse), and rest returns the
  // same bare message as the body — no wrapper unwrapping. `rest.unwrap` remains
  // for the rare endpoint that still wraps. Each method passes the protocols it
  // supports; calling over an unsupported one raises a clear error early.
  dispatch = async (
    name: string,
    protocols: Types.Protocol[],
    gql: { query: string; operationName: string; op: string },
    rest: {
      method: 'GET' | 'POST';
      path: string;
      body?: Record<string, any>;
      unwrap?: string;
    },
    variables?: Record<string, any>,
    headers?: Types.Headers,
  ): Promise<Types.GrapQlResponseType> => {
    const protocol = this.config.protocol as Types.Protocol;
    if (!protocols.includes(protocol)) {
      return {
        data: undefined,
        errors: [
          new Error(
            `${name} is not available over ${protocol}; supported: ${protocols.join(', ')}`,
          ),
        ],
      };
    }
    if (protocol === 'rest') {
      const res = await this.restQuery(
        rest.method,
        rest.path,
        rest.body,
        headers,
      );
      if (res.errors.length) return res;
      const data = rest.unwrap ? res.data?.[rest.unwrap] : res.data;
      return { data, errors: [] };
    }
    const res = await this.graphqlQuery({
      query: gql.query,
      variables,
      headers,
      operationName: gql.operationName,
    });
    if (res.errors.length) return res;
    return { data: res.data?.[gql.op], errors: [] };
  };

  // helper to execute a public REST call (POST/GET /v1/<snake>). Reuses the
  // same fetch / credentials / Origin handling as graphqlQuery. Returns the
  // parsed JSON body (the proto-gateway response shape) under `data`.
  restQuery = async (
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    headers?: Types.Headers,
  ): Promise<Types.GrapQlResponseType> => {
    const res = await this.fetchWithCookies(`${this.config.authorizerURL}${path}`, {
      method,
      ...(method === 'POST' ? { body: JSON.stringify(body || {}) } : {}),
      headers: {
        ...this.config.extraHeaders,
        ...(headers || {}),
      },
      credentials: 'include',
    });

    const text = await res.text();
    let json: { error?: string; message?: string } & Record<string, unknown> =
      {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        return {
          data: undefined,
          errors: [
            new Error(
              res.ok ? 'Invalid JSON from REST endpoint' : `HTTP ${res.status}`,
            ),
          ],
        };
      }
    } else if (!res.ok) {
      return { data: undefined, errors: [new Error(`HTTP ${res.status}`)] };
    }

    if (!res.ok) {
      // gRPC-gateway errors come back as { code, message, details }.
      return {
        data: undefined,
        errors: [
          new Error(String(json.message || json.error || `HTTP ${res.status}`)),
        ],
      };
    }

    // proto-gateway serializes int64 fields as strings; coerce to numbers so the
    // rest path returns the same number-typed shape as the graphql path.
    return { data: coerceInt64Fields(json), errors: [] };
  };

  // fetchWithCookies is the single choke point every graphql/rest call goes
  // through. In a browser it is a plain fetch (the browser owns the cookies
  // and `Cookie` is a forbidden request header anyway); elsewhere it replays
  // the stored MFA session and records the one the response sets.
  private fetchWithCookies = async (
    url: string,
    init: Record<string, any>,
  ): Promise<any> => {
    const fetcher = getFetcher();
    if (hasWindow()) return fetcher(url, init as any);

    const cookie = [...this.mfaSessionCookies]
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    const res = await fetcher(url, {
      ...init,
      headers: {
        // Caller-supplied headers still win, so an explicit Cookie header
        // overrides the stored one.
        ...(cookie ? { Cookie: cookie } : {}),
        ...init.headers,
      },
    } as any);
    this.storeMfaSessionCookies(res);
    return res;
  };

  // storeMfaSessionCookies records the MFA-gate cookies from a response.
  // ponytail: name=value only - no domain/path/Secure matching, because every
  // request from this instance goes to the one origin in config.authorizerURL.
  private storeMfaSessionCookies = (res: any): void => {
    const h = res?.headers;
    // undici/whatwg expose getSetCookie(); cross-fetch on node (node-fetch v2)
    // exposes raw(). `get('set-cookie')` is the last-resort single-value read.
    const raw: string[] =
      typeof h?.getSetCookie === 'function'
        ? h.getSetCookie()
        : typeof h?.raw === 'function'
          ? h.raw()['set-cookie'] || []
          : h?.get?.('set-cookie')
            ? [h.get('set-cookie')]
            : [];

    for (const entry of raw) {
      const [pair, ...attrs] = entry.split(';');
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      if (!name.startsWith(MFA_COOKIE_PREFIX)) continue;
      const value = pair.slice(eq + 1).trim();
      // The server expires a cookie by resending it empty with Max-Age<=0
      // (consuming or abandoning the mfa session); drop it rather than
      // replaying a dead session id.
      const expired = attrs.some((a) => {
        const [k, v] = a.split('=');
        return k.trim().toLowerCase() === 'max-age' && Number(v) <= 0;
      });
      if (!value || expired) this.mfaSessionCookies.delete(name);
      else this.mfaSessionCookies.set(name, value);
    }
  };

  errorResponse = (errors: unknown): Types.ApiResponse<any> => {
    return {
      data: undefined,
      errors: toErrorList(errors),
    };
  };

  okResponse = (data: any): Types.ApiResponse<any> => {
    return {
      data,
      errors: [],
    };
  };
}
