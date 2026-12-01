// Integration test for OpenID CIBA against a real server (Authorizer 2.5.0+).
// Approving needs a browser session on the server-rendered page, which is
// covered by the server's own smoke test; here the SDK's side is exercised:
// the admin opt-in field over both protocols, the backchannel request and the
// poll states.
//
// Opt-in with AUTHORIZER_TEST_CIBA=1 and an AUTHORIZER_IMAGE that has CIBA:
// CI's pinned image predates it. Remove the guard once the default is 2.5.0+.
import { randomUUID } from 'node:crypto';
import {
  GenericContainer,
  PullPolicy,
  StartedTestContainer,
  Wait,
} from 'testcontainers';
import { Authorizer, AuthorizerAdmin, Protocol } from '../lib';

jest.setTimeout(1200000);

const describeIfCiba =
  process.env.AUTHORIZER_TEST_CIBA === '1' && process.env.AUTHORIZER_IMAGE
    ? describe
    : describe.skip;

describeIfCiba('Integration Tests - CIBA', () => {
  let container: StartedTestContainer | undefined;
  let url = '';
  const adminSecret = 'admin';
  const interactiveClient = randomUUID();

  beforeAll(async () => {
    container = await new GenericContainer(process.env.AUTHORIZER_IMAGE!)
      .withCommand([
        '--client-id',
        interactiveClient,
        '--client-secret',
        randomUUID(),
        '--jwt-type',
        'HS256',
        '--jwt-secret',
        randomUUID(),
        '--admin-secret',
        adminSecret,
        '--env',
        'production',
        '--database-type',
        'sqlite',
        '--database-url',
        '/tmp/authorizer-ciba.db',
        '--url',
        'http://localhost:8080',
        '--enable-ciba',
        '--ciba-authorization-details-types',
        'payment_initiation',
        '--disable-mfa',
        '--rate-limit-rps=10000',
        '--rate-limit-burst=10000',
      ])
      .withExposedPorts(8080)
      .withPullPolicy(PullPolicy.defaultPolicy())
      .withWaitStrategy(Wait.forHttp('/health', 8080).forStatusCode(200))
      .withStartupTimeout(900000)
      .start();
    url = `http://${container.getHost()}:${container.getMappedPort(8080)}`;
  });

  afterAll(async () => {
    if (container) await container.stop();
  });

  const admin = (protocol: Protocol) =>
    new AuthorizerAdmin({
      authorizerURL: url,
      adminSecret,
      protocol,
      extraHeaders: { Origin: url },
    });

  it.each(['graphql', 'rest'] as Protocol[])(
    'registers a client for CIBA over %s',
    async (protocol) => {
      const created = await admin(protocol).createClient({
        name: `ciba-${protocol}`,
        allowed_scopes: ['openid'],
        backchannel_token_delivery_mode: 'poll',
      });
      expect(created.errors).toHaveLength(0);
      expect(created.data?.client.backchannel_token_delivery_mode).toBe('poll');
      const off = await admin(protocol).updateClient({
        id: created.data!.client.id,
        backchannel_token_delivery_mode: '',
      });
      expect(off.errors).toHaveLength(0);
      expect(off.data?.backchannel_token_delivery_mode || null).toBeNull();
    },
  );

  it('requests an approval and polls it', async () => {
    const created = await admin('graphql').createClient({
      name: 'payments-agent',
      allowed_scopes: ['openid', 'payments:write'],
      backchannel_token_delivery_mode: 'poll',
    });
    const clientID = created.data!.client.client_id;
    const clientSecret = created.data!.client_secret;

    const user = new Authorizer({
      authorizerURL: url,
      redirectURL: `${url}/app`,
      clientID: interactiveClient,
      extraHeaders: { Origin: url },
    });
    const email = `ciba-${randomUUID()}@authorizer.dev`;
    const signup = await user.signup({
      email,
      password: 'Password@123',
      confirm_password: 'Password@123',
    });
    expect(signup.errors).toHaveLength(0);
    const userID = signup.data!.user!.id;

    const agent = new Authorizer({
      authorizerURL: url,
      redirectURL: `${url}/app`,
      clientID,
    });
    const request = {
      client_secret: clientSecret,
      scope: 'openid payments:write',
      login_hint: userID,
      binding_message: 'Pay $40 to Acme Corp',
      resource: 'https://api.example.com/payments',
      authorization_details: [
        { type: 'payment_initiation', amount: 40, creditor: 'Acme Corp' },
      ],
    };
    const started = await agent.requestApproval(request);
    expect(started.errors).toHaveLength(0);
    expect(started.data?.auth_req_id).toHaveLength(43);

    const polled = await agent.pollApproval({
      client_secret: clientSecret,
      auth_req_id: started.data!.auth_req_id,
    });
    expect(polled.data).toEqual({ status: 'pending' });

    // An unknown user gets the same kind of answer.
    const unknown = await agent.requestApproval({
      ...request,
      login_hint: randomUUID(),
    });
    expect(unknown.errors).toHaveLength(0);
    expect(unknown.data?.auth_req_id).toHaveLength(43);

    const refused = await agent.requestApproval({
      ...request,
      binding_message: 'x'.repeat(65),
    });
    expect(refused.errors.length).toBeGreaterThan(0);
  });
});
