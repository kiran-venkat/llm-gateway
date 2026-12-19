import * as request from 'supertest';
import { AdapterRegistry } from '../../src/modules/providers/registry/adapter.registry';
import { encrypt } from '../../src/common/utils/encryption.util';
import { resetDb } from './helpers/db';
import { bootApp, TestApp } from './helpers/app';
import { flushRedis } from './helpers/redis';
import { seedMockTenant, SeededMockTenant } from './helpers/seed';

/**
 * With MOCK_PROVIDER_ENABLED=false the mock adapter is not registered, and a
 * mock-small request fails exactly like any other unregistered provider.
 */
describe('mock provider disabled', () => {
  let t: TestApp;
  let tenant: SeededMockTenant;

  beforeAll(async () => {
    t = await bootApp({ mockEnabled: false });
  });

  afterAll(async () => {
    await t.drainQueues();
    await t.close();
  });

  beforeEach(async () => {
    await t.drainQueues();
    await resetDb(t.prisma);
    await flushRedis(t.redis);
    tenant = await seedMockTenant(t.prisma);
  });

  function post(
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) {
    return request(t.server)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${tenant.apiKey}`)
      .set(headers)
      .send(body);
  }

  it('does not register the mock adapter', () => {
    const registry = t.app.get(AdapterRegistry);
    expect(registry.has('mock')).toBe(false);
    expect(registry.list().sort()).toEqual(['anthropic', 'gemini', 'openai']);
  });

  it('mock-small fails the same way as another unregistered provider', async () => {
    // Control: a configured provider with no adapter behind it.
    const { ciphertext, iv } = encrypt(
      'dummy-key',
      Buffer.from(process.env.ENCRYPTION_KEY as string, 'hex'),
    );
    await t.prisma.providerConfig.create({
      data: {
        tenantId: tenant.tenantId,
        provider: 'acme',
        apiKeyEncrypted: ciphertext,
        apiKeyIv: iv,
      },
    });

    const messages = [{ role: 'user', content: 'hello' }];
    const mock = await post({ model: 'mock-small', messages });
    const control = await post(
      { model: 'mock-small', messages },
      {
        'x-provider': 'acme',
      },
    );

    expect(mock.status).toBe(404);
    expect(mock.body).toMatchObject({
      error: 'not_found',
      message: "Provider 'mock' is not registered",
    });
    expect(control.status).toBe(mock.status);
    expect(control.body).toMatchObject({
      error: 'not_found',
      message: "Provider 'acme' is not registered",
    });
  });

  it('stream request for mock-small also returns 404 before any SSE bytes', async () => {
    const res = await post({
      model: 'mock-small',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });
});
