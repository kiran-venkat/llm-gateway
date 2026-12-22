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
});
