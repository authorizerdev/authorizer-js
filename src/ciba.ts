// Resource-server check for tokens issued by an OpenID CIBA approval
// (Authorizer 2.5.0+). Dependency-free: verify the JWT's signature, iss and
// exp with your usual JWT library against Authorizer's JWKS first, then pass
// the verified claims here to check they authorize THIS action.
//
// An approval token stays valid for its lifetime (5 minutes). To make the
// action happen once, record claims.ciba.req (or jti) until exp and refuse a
// token you have already acted on.

export interface ExpectedApprovedAction {
  // Your API's resource URL — must equal the token's aud.
  resource: string;
  // The agent you expect to be acting (its client_id) — must equal act.sub.
  agent: string;
  // Returns true when the approved authorization_details cover the
  // operation you are about to perform. Required when the token carries
  // authorization_details; skipping it would let "approve $40 to Acme"
  // authorize any payment in scope.
  matchesAuthorizationDetails?: (
    details: Array<Record<string, unknown>>,
  ) => boolean;
  // The binding message you expect, compared by SHA-256 with ciba.msg.
  bindingMessage?: string;
}

export interface ApprovedActionCheck {
  ok: boolean;
  // Why the check failed, when it did.
  reason?: string;
}

async function sha256Hex(s: string): Promise<string> {
  const subtle = (globalThis as any).crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto API is not available');
  const digest: ArrayBuffer = await subtle.digest(
    'SHA-256',
    new TextEncoder().encode(s),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * checkApprovedAction checks already-verified access-token claims against
 * the action a resource server is about to perform: the token is a CIBA
 * approval (`ciba` claim), for this API (`aud`), acting for the expected
 * agent (`act.sub`), and — when present — its `authorization_details` and
 * binding message match.
 */
export async function checkApprovedAction(
  claims: Record<string, unknown>,
  expected: ExpectedApprovedAction,
): Promise<ApprovedActionCheck> {
  const ciba = claims.ciba as Record<string, unknown> | undefined;
  if (!ciba || typeof ciba !== 'object' || Array.isArray(ciba))
    return { ok: false, reason: 'not a CIBA approval token' };
  const aud = claims.aud;
  const audOK = Array.isArray(aud)
    ? aud.includes(expected.resource)
    : aud === expected.resource;
  if (!audOK) return { ok: false, reason: 'aud is not this resource' };
  const act = claims.act as Record<string, unknown> | undefined;
  if (!act || act.sub !== expected.agent)
    return { ok: false, reason: 'act.sub is not the expected agent' };
  const details = claims.authorization_details;
  // A matcher means "this operation needs approved details": a token approved
  // without any (binding message only) must not pass it.
  if (details === undefined && expected.matchesAuthorizationDetails)
    return {
      ok: false,
      reason: 'the token carries no authorization_details to match',
    };
  if (details !== undefined) {
    if (!Array.isArray(details))
      return { ok: false, reason: 'authorization_details is malformed' };
    if (!expected.matchesAuthorizationDetails)
      return {
        ok: false,
        reason:
          'the token carries authorization_details; pass matchesAuthorizationDetails to check them',
      };
    if (!expected.matchesAuthorizationDetails(details))
      return {
        ok: false,
        reason: 'the operation is not covered by authorization_details',
      };
  }
  if (expected.bindingMessage !== undefined) {
    if (ciba.msg !== (await sha256Hex(expected.bindingMessage)))
      return { ok: false, reason: 'binding message does not match' };
  }
  return { ok: true };
}
