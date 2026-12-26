import { configValidationSchema } from './config.schema';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type EnvShape = Record<string, string | number | undefined>;

const VALID_ENV: EnvShape = {
  NODE_ENV: 'development',
  PORT: 3000,
  DATABASE_URL: 'postgresql://gateway:gateway_dev@localhost:5433/llmgateway',
  REDIS_URL: 'redis://localhost:6379',
  ENCRYPTION_KEY: '0'.repeat(64),
  ADMIN_SECRET: 'supersecret',
};

function validate(overrides: EnvShape = {}): {
  value: EnvShape;
  error: Error | undefined;
} {
  const { value, error } = configValidationSchema.validate(
    { ...VALID_ENV, ...overrides },
    { abortEarly: false, allowUnknown: true },
  );
  return { value: value as EnvShape, error };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('configValidationSchema', () => {
  describe('valid env', () => {
    it('passes with all required variables present', () => {
      const { error } = validate();
      expect(error).toBeUndefined();
    });

    it('defaults PORT to 3000 when omitted', () => {
      const { value, error } = validate({ PORT: undefined });
      expect(error).toBeUndefined();
      expect(value['PORT']).toBe(3000);
    });
  });

  // -------------------------------------------------------------------------
  // DATABASE_URL
  // -------------------------------------------------------------------------

  describe('DATABASE_URL', () => {
    it('fails when DATABASE_URL is missing', () => {
      const { error } = validate({ DATABASE_URL: undefined });
      expect(error).toBeDefined();
      expect(error?.message).toMatch(/DATABASE_URL/);
    });

    it('fails when DATABASE_URL does not start with postgresql://', () => {
      const { error } = validate({
        DATABASE_URL: 'mysql://localhost/db',
      });
      expect(error).toBeDefined();
      expect(error?.message).toMatch(/postgresql:\/\//);
    });

    it('accepts a valid postgresql:// URL', () => {
      const { error } = validate({
        DATABASE_URL: 'postgresql://user:pass@host:5432/db',
      });
      expect(error).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // REDIS_URL
  // -------------------------------------------------------------------------

  describe('REDIS_URL', () => {
    it('fails when REDIS_URL is missing', () => {
      const { error } = validate({ REDIS_URL: undefined });
      expect(error).toBeDefined();
      expect(error?.message).toMatch(/REDIS_URL/);
    });

    it('fails when REDIS_URL does not start with redis://', () => {
      const { error } = validate({ REDIS_URL: 'amqp://localhost' });
      expect(error).toBeDefined();
      expect(error?.message).toMatch(/redis:\/\//);
    });
  });

  // -------------------------------------------------------------------------
  // ENCRYPTION_KEY
  // -------------------------------------------------------------------------

  describe('ENCRYPTION_KEY', () => {
    it('fails when ENCRYPTION_KEY is missing', () => {
      const { error } = validate({ ENCRYPTION_KEY: undefined });
      expect(error).toBeDefined();
      expect(error?.message).toMatch(/ENCRYPTION_KEY/);
    });

    it('fails when ENCRYPTION_KEY is fewer than 64 hex chars', () => {
      const { error } = validate({ ENCRYPTION_KEY: 'a'.repeat(63) });
      expect(error).toBeDefined();
    });

    it('fails when ENCRYPTION_KEY is more than 64 hex chars', () => {
      const { error } = validate({ ENCRYPTION_KEY: 'a'.repeat(65) });
      expect(error).toBeDefined();
    });

    it('fails when ENCRYPTION_KEY contains non-hex characters', () => {
      const { error } = validate({
        ENCRYPTION_KEY: 'z'.repeat(64),
      });
      expect(error).toBeDefined();
    });

    it('fails when ENCRYPTION_KEY contains uppercase hex', () => {
      const { error } = validate({ ENCRYPTION_KEY: 'A'.repeat(64) });
      expect(error).toBeDefined();
    });

    it('accepts exactly 64 lowercase hex characters', () => {
      const { error } = validate({
        ENCRYPTION_KEY: 'deadbeef'.repeat(8), // 64 chars
      });
      expect(error).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // NODE_ENV
  // -------------------------------------------------------------------------

  describe('NODE_ENV', () => {
    it('fails when NODE_ENV is missing', () => {
      const { error } = validate({ NODE_ENV: undefined });
      expect(error).toBeDefined();
    });

    it.each(['development', 'production', 'test'])(
      'accepts NODE_ENV = %s',
      (env) => {
        const { error } = validate({ NODE_ENV: env });
        expect(error).toBeUndefined();
      },
    );

    it('fails for an unrecognised NODE_ENV value', () => {
      const { error } = validate({ NODE_ENV: 'staging' });
      expect(error).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // ADMIN_SECRET
  // -------------------------------------------------------------------------

  describe('ADMIN_SECRET', () => {
    it('fails when ADMIN_SECRET is missing', () => {
      const { error } = validate({ ADMIN_SECRET: undefined });
      expect(error).toBeDefined();
    });

    it('fails when ADMIN_SECRET is fewer than 8 characters', () => {
      const { error } = validate({ ADMIN_SECRET: 'short' });
      expect(error).toBeDefined();
    });

    it('accepts an ADMIN_SECRET of 8+ characters', () => {
      const { error } = validate({ ADMIN_SECRET: 'exactly8' });
      expect(error).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // PORT
  // -------------------------------------------------------------------------

  describe('PORT', () => {
    it('coerces a string PORT to a number', () => {
      const { value, error } = validate({ PORT: '4000' as unknown as number });
      expect(error).toBeUndefined();
      expect(value['PORT']).toBe(4000);
    });

    it('fails when PORT is not a number', () => {
      const { error } = validate({ PORT: 'not-a-number' as unknown as number });
      expect(error).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // USD_PER_CREDIT (billing, D2)
  // -------------------------------------------------------------------------

  describe('USD_PER_CREDIT', () => {
    it('defaults to the string 0.001', () => {
      const { value, error } = validate();
      expect(error).toBeUndefined();
      expect(value['USD_PER_CREDIT']).toBe('0.001');
    });

    it.each(['0.01', '1', '0.0001'])('accepts %s', (v) => {
      const { value, error } = validate({ USD_PER_CREDIT: v });
      expect(error).toBeUndefined();
      expect(value['USD_PER_CREDIT']).toBe(v);
    });

    it.each(['1e-3', '-0.001', 'abc', '.5'])('rejects %s', (v) => {
      const { error } = validate({ USD_PER_CREDIT: v });
      expect(error?.message).toMatch(/USD_PER_CREDIT must be a plain decimal/);
    });

    it.each(['0', '0.000'])('rejects zero (%s)', (v) => {
      const { error } = validate({ USD_PER_CREDIT: v });
      expect(error?.message).toMatch(/USD_PER_CREDIT must be greater than 0/);
    });
  });

  // -------------------------------------------------------------------------
  // MOCK_PROVIDER_ENABLED
  // -------------------------------------------------------------------------

  describe('MOCK_PROVIDER_ENABLED', () => {
    it('defaults to false when omitted', () => {
      const { value, error } = validate();
      expect(error).toBeUndefined();
      expect(value['MOCK_PROVIDER_ENABLED']).toBe(false);
    });

    it.each(['development', 'test'])(
      'accepts "true" when NODE_ENV=%s and converts it to a boolean',
      (nodeEnv) => {
        const { value, error } = validate({
          NODE_ENV: nodeEnv,
          MOCK_PROVIDER_ENABLED: 'true',
        });
        expect(error).toBeUndefined();
        expect(value['MOCK_PROVIDER_ENABLED']).toBe(true);
      },
    );

    it('fails when true while NODE_ENV=production', () => {
      const { error } = validate({
        NODE_ENV: 'production',
        MOCK_PROVIDER_ENABLED: 'true',
      });
      expect(error).toBeDefined();
      expect(error?.message).toMatch(
        /MOCK_PROVIDER_ENABLED must not be true when NODE_ENV=production/,
      );
    });

    it('accepts false while NODE_ENV=production', () => {
      const { error } = validate({
        NODE_ENV: 'production',
        MOCK_PROVIDER_ENABLED: 'false',
      });
      expect(error).toBeUndefined();
    });

    it('rejects a non-boolean value', () => {
      const { error } = validate({ MOCK_PROVIDER_ENABLED: 'maybe' });
      expect(error).toBeDefined();
    });
  });

  describe('CORS_ORIGIN and TRUST_PROXY_HOPS', () => {
    it('default to the Vite dev server and 0', () => {
      const { value, error } = validate();
      expect(error).toBeUndefined();
      expect(value.CORS_ORIGIN).toBe('http://localhost:5173');
      expect(value.TRUST_PROXY_HOPS).toBe(0);
    });

    it('rejects a negative TRUST_PROXY_HOPS', () => {
      expect(validate({ TRUST_PROXY_HOPS: -1 }).error).toBeDefined();
    });
  });

  describe('public demo', () => {
    const DEMO_ON: EnvShape = {
      DEMO_MODE: 'true',
      DEMO_GEMINI_API_KEY: 'AIza-dummy',
      TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
      DEMO_IP_SALT: 'a-long-random-salt-value',
    };

    it('is off by default and needs no demo secrets', () => {
      const { value, error } = validate();
      expect(error).toBeUndefined();
      expect(value.DEMO_MODE).toBe(false);
      expect(value.DEMO_SESSIONS_ENABLED).toBe(true);
    });

    it('applies the documented defaults', () => {
      const { value, error } = validate(DEMO_ON);
      expect(error).toBeUndefined();
      expect(value).toMatchObject({
        DEMO_PROVIDER: 'gemini',
        DEMO_ALLOWED_MODELS: 'gemini-3.5-flash-lite',
        DEMO_RPM: 5,
        DEMO_TPM: 20_000,
        DEMO_MAX_TOKENS: 512,
        DEMO_CREDIT_GRANT: '10',
        DEMO_KEY_TTL_MINUTES: 30,
        DEMO_SESSIONS_PER_IP_PER_DAY: 3,
        DEMO_SESSIONS_PER_DAY: 100,
        DEMO_RETENTION_HOURS: 24,
      });
    });

    it.each(['DEMO_GEMINI_API_KEY', 'TURNSTILE_SECRET_KEY', 'DEMO_IP_SALT'])(
      'requires %s when DEMO_MODE=true',
      (key) => {
        const { error } = validate({ ...DEMO_ON, [key]: undefined });
        expect(error?.message).toContain(key);
      },
    );

    it('does not need the Gemini key when the demo provider is mock (tests)', () => {
      const { error } = validate({
        ...DEMO_ON,
        DEMO_PROVIDER: 'mock',
        DEMO_GEMINI_API_KEY: undefined,
      });
      expect(error).toBeUndefined();
    });

    it('refuses DEMO_PROVIDER=mock in production', () => {
      const { error } = validate({
        ...DEMO_ON,
        NODE_ENV: 'production',
        DEMO_PROVIDER: 'mock',
      });
      expect(error?.message).toContain('DEMO_PROVIDER must not be mock');
    });

    it('rejects a short DEMO_IP_SALT', () => {
      expect(
        validate({ ...DEMO_ON, DEMO_IP_SALT: 'short' }).error,
      ).toBeDefined();
    });

    it.each(['0', '-1', '1.1234567', 'ten'])(
      'rejects DEMO_CREDIT_GRANT=%s',
      (amount) => {
        expect(
          validate({ ...DEMO_ON, DEMO_CREDIT_GRANT: amount }).error,
        ).toBeDefined();
      },
    );
  });
  describe('MCP_CONFIRM_SECRET', () => {
    it('is optional (writes disabled when absent)', () => {
      expect(validate().error).toBeUndefined();
      expect(validate().value['MCP_CONFIRM_SECRET']).toBeUndefined();
    });

    it('treats an empty string as unset', () => {
      const { error, value } = validate({ MCP_CONFIRM_SECRET: '' });
      expect(error).toBeUndefined();
      expect(value['MCP_CONFIRM_SECRET']).toBeUndefined();
    });

    it('accepts 32+ characters', () => {
      expect(
        validate({ MCP_CONFIRM_SECRET: 'x'.repeat(32) }).error,
      ).toBeUndefined();
    });

    it('rejects a short secret', () => {
      const { error } = validate({ MCP_CONFIRM_SECRET: 'x'.repeat(31) });
      expect(error?.message).toMatch(/MCP_CONFIRM_SECRET/);
    });
  });
});
