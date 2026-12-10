import { Authorizer } from '../src';
import { isSafeURLScheme } from '../src/utils';

describe('isSafeURLScheme', () => {
  it.each([
    'https://auth.example.com',
    'http://localhost:8080',
    'HTTPS://AUTH.EXAMPLE.COM/app',
    '/app',
    'app/callback',
    '//auth.example.com',
  ])('accepts %s', (url) => {
    expect(isSafeURLScheme(url)).toBe(true);
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'java\tscript:alert(1)',
    ' javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'blob:https://auth.example.com/uuid',
    'file:///etc/passwd',
  ])('rejects %j', (url) => {
    expect(isSafeURLScheme(url)).toBe(false);
  });
});

describe('Authorizer constructor URL validation', () => {
  const ok = {
    authorizerURL: 'https://auth.example.com/',
    redirectURL: 'https://app.example.com/cb',
    clientID: 'client',
  };

  it('keeps accepting http(s) configuration', () => {
    const a = new Authorizer({ ...ok });
    expect(a.config.authorizerURL).toBe('https://auth.example.com');
    expect(a.config.redirectURL).toBe('https://app.example.com/cb');
  });

  it('keeps accepting a relative redirectURL', () => {
    expect(() => new Authorizer({ ...ok, redirectURL: '/cb' })).not.toThrow();
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', 'java\tscript:alert(1)'])(
    'rejects redirectURL %j',
    (redirectURL) => {
      expect(() => new Authorizer({ ...ok, redirectURL })).toThrow(
        /Invalid redirectURL/,
      );
    },
  );

  it.each(['javascript:alert(1)', 'data:text/html,x'])(
    'rejects authorizerURL %j',
    (authorizerURL) => {
      expect(() => new Authorizer({ ...ok, authorizerURL })).toThrow(
        /Invalid authorizerURL/,
      );
    },
  );

  it('still rejects empty values with the existing errors', () => {
    expect(() => new Authorizer({ ...ok, authorizerURL: ' ' })).toThrow(
      'Invalid authorizerURL',
    );
    expect(() => new Authorizer({ ...ok, redirectURL: '' })).toThrow(
      'Invalid redirectURL',
    );
  });
});
