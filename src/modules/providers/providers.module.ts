import { Logger, Module, OnModuleInit } from '@nestjs/common';
import { ApiKeysModule } from '../api-keys/api-keys.module';
import { TenantsModule } from '../tenants/tenants.module';
import { AdapterRegistry } from './registry/adapter.registry';
import { AnthropicAdapter } from './adapters/anthropic/anthropic.adapter';
import { OpenAIAdapter } from './adapters/openai/openai.adapter';
import { GeminiAdapter } from './adapters/gemini/gemini.adapter';
import { MockAdapter } from './adapters/mock/mock.adapter';
import { AppConfigService } from '../../config/config.service';
import { ProviderConfigsRepository } from './provider-configs.repository';
import { ProviderConfigsService } from './provider-configs.service';
import { ProviderStatusService } from './provider-status.service';
import { ProviderConfigsController } from './provider-configs.controller';

@Module({
  imports: [ApiKeysModule, TenantsModule],
  controllers: [ProviderConfigsController],
  providers: [
    AdapterRegistry,
    ProviderConfigsRepository,
    ProviderConfigsService,
    ProviderStatusService,
  ],
  exports: [AdapterRegistry, ProviderConfigsRepository, ProviderConfigsService],
})
export class ProvidersModule implements OnModuleInit {
  private readonly logger = new Logger(ProvidersModule.name);

  constructor(
    private readonly registry: AdapterRegistry,
    private readonly config: AppConfigService,
  ) {}

  onModuleInit(): void {
    // Adapters are instantiated with new() — they create SDK clients per-request
    // and have no NestJS service dependencies. Do not add constructor params to
    // adapters; if one needs a NestJS service, convert it to a proper provider.
    this.registry.register(new AnthropicAdapter());
    this.registry.register(new OpenAIAdapter());
    this.registry.register(new GeminiAdapter());

    // Offline test/demo provider. The config schema refuses to start with this
    // enabled in production, so it can never serve real traffic.
    if (this.config.isMockProviderEnabled()) {
      this.registry.register(new MockAdapter());
      this.logger.warn('Mock provider enabled (MOCK_PROVIDER_ENABLED=true)');
    }
  }
}
