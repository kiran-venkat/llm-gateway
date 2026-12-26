import * as Joi from 'joi';

/**
 * Joi schema validated at application startup via @nestjs/config's validationSchema option.
 * Any missing or malformed variable causes an immediate startup failure with a clear message —
 * never a silent runtime error discovered on the first real request.
 */
export const configValidationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'production', 'test').required(),

  PORT: Joi.number().integer().min(1).max(65535).default(3000),

  DATABASE_URL: Joi.string()
    .pattern(/^postgresql:\/\//)
    .required()
    .messages({
      'string.pattern.base': 'DATABASE_URL must start with postgresql://',
    }),

  REDIS_URL: Joi.string()
    .pattern(/^redis:\/\//)
    .required()
    .messages({
      'string.pattern.base': 'REDIS_URL must start with redis://',
    }),

  // Exactly 64 lowercase hex characters = 32 bytes for AES-256-GCM
  ENCRYPTION_KEY: Joi.string()
    .pattern(/^[0-9a-f]{64}$/)
    .required()
    .messages({
      'string.pattern.base':
        'ENCRYPTION_KEY must be exactly 64 lowercase hex characters (32 bytes)',
    }),

  ADMIN_SECRET: Joi.string().min(8).required(),

  // Billing (D2): USD value of one credit, the only global conversion. A
  // decimal STRING so prices are derived without floats. Default 0.001.
  USD_PER_CREDIT: Joi.string()
    .pattern(/^\d+(\.\d+)?$/)
    .pattern(/[1-9]/, { name: 'non-zero' })
    .default('0.001')
    .messages({
      'string.pattern.base':
        'USD_PER_CREDIT must be a plain decimal such as 0.001',
      'string.pattern.name': 'USD_PER_CREDIT must be greater than 0',
    }),

  // Billing (slice 6a): how long a reservation may stay held before the
  // sweeper releases it. Must exceed the longest request the gateway serves.
  RESERVATION_TTL_SECONDS: Joi.number()
    .integer()
    .min(1)
    .max(86_400)
    .default(900),

  // Free, offline `mock` LLM provider for tests and demos. Must never be
  // enabled in production: startup fails if it is.
  MOCK_PROVIDER_ENABLED: Joi.boolean()
    .default(false)
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.boolean().invalid(true).messages({
        'any.invalid':
          'MOCK_PROVIDER_ENABLED must not be true when NODE_ENV=production',
      }),
    }),

  // Browser origins allowed by CORS, comma-separated (the dashboard's URL).
  CORS_ORIGIN: Joi.string().default('http://localhost:5173'),

  // Reverse proxies in front of the app (Express `trust proxy`), so req.ip is
  // the client's address. 0 = trust none (local). Only used for the demo caps.
  TRUST_PROXY_HOPS: Joi.number().integer().min(0).max(10).default(0),

  // MCP server (src/modules/mcp): HMAC key for set_budget confirm tokens.
  // Optional; at least 32 bytes when set. Absent or empty → set_budget is
  // disabled (writes_disabled) and every read tool still works.
  MCP_CONFIRM_SECRET: Joi.string().empty('').min(32, 'utf8').messages({
    'string.min': 'MCP_CONFIRM_SECRET must be at least 32 bytes when set',
  }),

  // ── Public demo (src/modules/demo). Off by default: the endpoint is a 404. ──
  DEMO_MODE: Joi.boolean().default(false),
  // Kill switch for new sessions (existing demo keys keep working until expiry).
  DEMO_SESSIONS_ENABLED: Joi.boolean().default(true),
  // Provider for demo tenants. `mock` exists for tests and is refused in production.
  DEMO_PROVIDER: Joi.string()
    .valid('gemini', 'mock')
    .default('gemini')
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.string().invalid('mock').messages({
        'any.invalid':
          'DEMO_PROVIDER must not be mock when NODE_ENV=production',
      }),
    }),
  // The platform's Gemini key, stored encrypted per demo tenant like any key.
  DEMO_GEMINI_API_KEY: Joi.string().when('DEMO_MODE', {
    is: true,
    then: Joi.when('DEMO_PROVIDER', {
      is: 'gemini',
      then: Joi.required(),
    }),
  }),
  TURNSTILE_SECRET_KEY: Joi.string().when('DEMO_MODE', {
    is: true,
    then: Joi.required(),
  }),
  // Salt for the stored SHA-256 of visitor IPs (the IP itself is never stored).
  DEMO_IP_SALT: Joi.string()
    .min(16)
    .when('DEMO_MODE', { is: true, then: Joi.required() }),
  // Comma-separated models a demo tenant may call.
  DEMO_ALLOWED_MODELS: Joi.string().default('gemini-3.5-flash-lite'),
  DEMO_RPM: Joi.number().integer().min(1).default(5),
  DEMO_TPM: Joi.number().integer().min(1).default(20_000),
  DEMO_MAX_TOKENS: Joi.number().integer().min(1).max(8192).default(512),
  // Credits granted to each demo tenant, a decimal string like USD_PER_CREDIT.
  DEMO_CREDIT_GRANT: Joi.string()
    .pattern(/^\d+(\.\d{1,6})?$/)
    .pattern(/[1-9]/, { name: 'non-zero' })
    .default('10')
    .messages({
      'string.pattern.base':
        'DEMO_CREDIT_GRANT must be a plain decimal such as 10',
      'string.pattern.name': 'DEMO_CREDIT_GRANT must be greater than 0',
    }),
  DEMO_KEY_TTL_MINUTES: Joi.number().integer().min(1).max(1440).default(30),
  DEMO_SESSIONS_PER_IP_PER_DAY: Joi.number().integer().min(0).default(3),
  DEMO_SESSIONS_PER_DAY: Joi.number().integer().min(0).default(100),
  DEMO_RETENTION_HOURS: Joi.number().integer().min(1).default(24),
});
