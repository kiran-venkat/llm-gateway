import { ProvidersModule } from './providers.module';
import { AdapterRegistry } from './registry/adapter.registry';
import { AppConfigService } from '../../config/config.service';

function initModule(mockEnabled: boolean): AdapterRegistry {
  const registry = new AdapterRegistry();
  const config = {
    isMockProviderEnabled: jest.fn().mockReturnValue(mockEnabled),
  } as unknown as AppConfigService;
  new ProvidersModule(registry, config).onModuleInit();
  return registry;
}

describe('ProvidersModule.onModuleInit', () => {
  it('registers the three real adapters and not mock when disabled', () => {
    const registry = initModule(false);
    expect(registry.list().sort()).toEqual(['anthropic', 'gemini', 'openai']);
    expect(registry.has('mock')).toBe(false);
  });

  it('registers the mock adapter when MOCK_PROVIDER_ENABLED=true', () => {
    const registry = initModule(true);
    expect(registry.has('mock')).toBe(true);
    expect(registry.get('mock').name).toBe('mock');
    expect(registry.list()).toHaveLength(4);
  });
});
