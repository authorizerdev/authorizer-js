// Unit tests (no docker) for OpenID CIBA: request construction, poll status
// mapping, requireApproval's polling loop, and the resource-server check.
import crossFetch from 'cross-fetch';
import { createHash } from 'crypto';
import { Authorizer, GRANT_TYPE_CIBA, checkApprovedAction } from '../src';

jest.mock('cross-fetch', () => ({
  __esModule: true,
  default: jest.fn(),
}));

const fetchMock = crossFetch as unknown as jest.Mock;

function respond(body: unknown, status = 200) {
  fetchMock.mockResolvedValueOnce({
    ok: status === 200,
    status,
    text: async () => JSON.stringify(body),
  });
}

function request(i: number): { url: string; body: Record<string, string> } {
  const [url, init] = fetchMock.mock.calls[i];
  return { url, body: Object.fromEntries(new URLSearchParams(init.body)) };
}

const authorizer = new Authorizer({
  authorizerURL: 'http://localhost:8080',
  redirectURL: 'http://localhost:8080/app',
  clientID: 'agent-client',
});

const approval = {
  client_secret: 'agent-secret',
  scope: 'openid payments:write',
  login_hint: 'user-1',
  binding_message: 'Pay $40 to Acme',
  resource: 'https://api.example.com/payments',
  authorization_details: [{ type: 'payment_initiation', amount: 40 }],
};

beforeEach(() => {
  fetchMock.mockReset();
  jest.useRealTimers();
});

describe('requestApproval', () => {
  it('posts the backchannel request form-encoded', async () => {
    respond({ auth_req_id: 'r1', expires_in: 300, interval: 5 });
    const res = await authorizer.requestApproval(approval);
    expect(res.errors).toHaveLength(0);
    expect(res.data?.auth_req_id).toBe('r1');
    const { url, body } = request(0);
    expect(url).toBe('http://localhost:8080/oauth/bc-authorize');
    expect(body).toEqual({
      client_id: 'agent-client',
      client_secret: 'agent-secret',
      scope: 'openid payments:write',
      login_hint: 'user-1',
      binding_message: 'Pay $40 to Acme',
      resource: 'https://api.example.com/payments',
      authorization_details: JSON.stringify(approval.authorization_details),
    });
  });

  it('requires exactly one hint', async () => {
    const res = await authorizer.requestApproval({
      ...approval,
      id_token_hint: 'x',
    });
    expect(res.errors[0].message).toMatch(/Exactly one/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces the server error', async () => {
    respond(
      { error: 'invalid_binding_message', error_description: 'too long' },
      400,
    );
    const res = await authorizer.requestApproval(approval);
    expect(res.errors[0].message).toBe('too long');
    expect(res.errors[0].code).toBe('invalid_binding_message');
  });

  it('treats a non-JSON response as an error, never a success', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => '<html>proxy</html>',
    });
    const res = await authorizer.requestApproval(approval);
    expect(res.data).toBeUndefined();
    expect(res.errors).toHaveLength(1);
  });
});

describe('pollApproval', () => {
  it.each([
    ['authorization_pending', 'pending'],
    ['slow_down', 'slow_down'],
    ['access_denied', 'denied'],
    ['expired_token', 'expired'],
  ])('maps %s to %s', async (error, status) => {
    respond({ error }, 400);
    const res = await authorizer.pollApproval({
      client_secret: 's',
      auth_req_id: 'r1',
    });
    expect(res.data).toEqual({ status });
    expect(request(0).body).toEqual({
      client_id: 'agent-client',
      client_secret: 's',
      grant_type: GRANT_TYPE_CIBA,
      auth_req_id: 'r1',
    });
  });

  it('returns tokens on approval and errors on invalid_grant', async () => {
    respond({ access_token: 'at', id_token: 'it', expires_in: 300 });
    const ok = await authorizer.pollApproval({ auth_req_id: 'r1' });
    expect(ok.data?.status).toBe('approved');
    expect(ok.data?.tokens?.access_token).toBe('at');
    respond({ error: 'invalid_grant', error_description: 'used' }, 400);
    const bad = await authorizer.pollApproval({ auth_req_id: 'r1' });
    expect(bad.errors[0].message).toBe('used');
    expect(bad.errors[0].code).toBe('invalid_grant');
  });
});

describe('requireApproval', () => {
  it('polls until approved, slowing down when told to', async () => {
    jest.useFakeTimers();
    respond({ auth_req_id: 'r1', expires_in: 300, interval: 1 });
    respond({ error: 'authorization_pending' }, 400);
    respond({ error: 'slow_down' }, 400);
    respond({ access_token: 'at', id_token: 'it', expires_in: 300 });
    const onRequested = jest.fn();
    const p = authorizer.requireApproval(approval, { onRequested });
    await jest.advanceTimersByTimeAsync(1000); // pending
    await jest.advanceTimersByTimeAsync(1000); // slow_down → interval 6
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(1000);
    const res = await p;
    expect(res.data?.access_token).toBe('at');
    expect(onRequested).toHaveBeenCalledWith({
      auth_req_id: 'r1',
      expires_in: 300,
      interval: 1,
    });
    expect(request(1).body.client_secret).toBe('agent-secret');
  });

  it('reports a denial as an error', async () => {
    jest.useFakeTimers();
    respond({ auth_req_id: 'r1', expires_in: 300, interval: 1 });
    respond({ error: 'access_denied' }, 400);
    const p = authorizer.requireApproval(approval);
    await jest.advanceTimersByTimeAsync(1000);
    const res = await p;
    expect(res.errors[0].message).toMatch(/denied/);
    expect(res.errors[0].code).toBe('access_denied');
  });

  it('does not send a request when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await authorizer.requireApproval(approval, {
      signal: controller.signal,
    });
    expect(res.errors[0].code).toBe('aborted');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops when aborted', async () => {
    jest.useFakeTimers();
    respond({ auth_req_id: 'r1', expires_in: 300, interval: 5 });
    const controller = new AbortController();
    const p = authorizer.requireApproval(approval, {
      signal: controller.signal,
    });
    await jest.advanceTimersByTimeAsync(10);
    controller.abort();
    expect((await p).errors[0].message).toMatch(/aborted/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('checkApprovedAction', () => {
  const msg = 'Pay $40 to Acme';
  const claims = {
    aud: 'https://api.example.com/payments',
    act: { sub: 'agent-client' },
    authorization_details: [{ type: 'payment_initiation', amount: 40 }],
    ciba: { msg: createHash('sha256').update(msg).digest('hex') },
  };
  const expected = {
    resource: 'https://api.example.com/payments',
    agent: 'agent-client',
    matchesAuthorizationDetails: (d: Array<Record<string, unknown>>) =>
      d.some((x) => x.type === 'payment_initiation' && x.amount === 40),
    bindingMessage: msg,
  };

  it('accepts the approved action', async () => {
    expect(await checkApprovedAction(claims, expected)).toEqual({ ok: true });
  });

  it.each([
    ['not a CIBA token', { ...claims, ciba: undefined }],
    ['another API', { ...claims, aud: 'https://other.example.com' }],
    ['another agent', { ...claims, act: { sub: 'other' } }],
    [
      'a different action',
      {
        ...claims,
        authorization_details: [{ type: 'payment_initiation', amount: 4000 }],
      },
    ],
    ['a different message', { ...claims, ciba: { msg: 'x' } }],
  ])('refuses %s', async (_name, c) => {
    expect((await checkApprovedAction(c, expected)).ok).toBe(false);
  });

  it('refuses a token without details when the operation needs them', async () => {
    const noDetails: Record<string, unknown> = { ...claims };
    delete noDetails.authorization_details;
    const res = await checkApprovedAction(noDetails, expected);
    expect(res.ok).toBe(false);
  });

  it('accepts a token without details when no matcher is given', async () => {
    const noDetails: Record<string, unknown> = { ...claims };
    delete noDetails.authorization_details;
    const res = await checkApprovedAction(noDetails, {
      resource: expected.resource,
      agent: expected.agent,
      bindingMessage: msg,
    });
    expect(res.ok).toBe(true);
  });

  it('requires a details matcher when the token has details', async () => {
    const res = await checkApprovedAction(claims, {
      resource: expected.resource,
      agent: expected.agent,
    });
    expect(res.ok).toBe(false);
  });
});
