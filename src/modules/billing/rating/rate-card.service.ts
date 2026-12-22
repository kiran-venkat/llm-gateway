import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AppConfigService } from '../../../config/config.service';
import { formatCredits, formatScaled } from '../credits.util';
import {
  CreateRateCardDto,
  CreateRateCardVersionDto,
  RateCardItemDto,
} from './dto/rate-card.dto';
import {
  ItemRow,
  RateCardRepository,
  RateCardRow,
  VersionWithItems,
} from './rate-card.repository';
import {
  BPS_DENOMINATOR,
  DIRECTIONS,
  Direction,
  tierListError,
  tokensPerCredit,
} from './rating';
import { checkVersionTimeline } from './version-timeline';

// ── Response shapes (snake_case, money as decimal strings, D1) ────────────

export interface RateCardResponse {
  id: string;
  tenant_id: string | null;
  name: string;
  created_at: string;
}

export interface ItemResponse {
  provider: string;
  model: string;
  direction: Direction;
  tier_start_tokens: number;
  /** Integer µcr as a string (BIGINT-safe). */
  ucr_per_1k_tokens: string;
  credits_per_1k_tokens: string;
}

export interface VersionResponse {
  id: string;
  rate_card_id: string;
  version: number;
  effective_from: string;
  markup_bps: number;
  created_at: string;
  is_effective: boolean;
  items: ItemResponse[];
}

export interface TierPriceResponse {
  tier_start_tokens: number;
  credits_per_1k_tokens: string;
  credits_per_1k_tokens_with_markup: string;
  /** "1 credit = N tokens" at the list price (D2); null for a free tier. */
  tokens_per_credit: string | null;
  tokens_per_credit_with_markup: string | null;
}

export interface ModelPriceResponse {
  provider: string;
  model: string;
  source: 'tenant' | 'default';
  rate_card_id: string;
  rate_card_version_id: string;
  version: number;
  effective_from: string;
  markup_bps: number;
  input: TierPriceResponse[];
  output: TierPriceResponse[];
}

export interface TenantRateCardResponse {
  as_of: string;
  usd_per_credit: string;
  models: ModelPriceResponse[];
}

const CARD_NAME_DEFAULT = 'Tenant rate card';

/**
 * Rate-card admin (create a tenant card, schedule versions, list versions)
 * and the tenant's effective card. Prices are fixed per version; a version
 * cannot change once effective (DB trigger), so new prices are always a new
 * future version.
 */
@Injectable()
export class RateCardService {
  constructor(
    private readonly repo: RateCardRepository,
    private readonly config: AppConfigService,
  ) {}

  async listCards(): Promise<RateCardResponse[]> {
    return (await this.repo.listCards()).map(toCardResponse);
  }

  async createTenantCard(dto: CreateRateCardDto): Promise<RateCardResponse> {
    if (!(await this.repo.tenantExists(dto.tenant_id))) {
      throw new NotFoundException(
        `Tenant with id '${dto.tenant_id}' not found`,
      );
    }
    const card = await this.repo.createTenantCard(
      dto.tenant_id,
      dto.name ?? CARD_NAME_DEFAULT,
    );
    if (!card) {
      throw new ConflictException({
        error: 'rate_card_exists',
        message: `Tenant '${dto.tenant_id}' already has a rate card`,
      });
    }
    return toCardResponse(card);
  }

  async createVersion(
    rateCardId: string,
    dto: CreateRateCardVersionDto,
  ): Promise<VersionResponse> {
    const problems = validateItems(dto.items);
    if (problems.length > 0) {
      throw new UnprocessableEntityException({
        error: 'invalid_rate_card',
        message: problems.join('; '),
      });
    }

    const effectiveFrom = new Date(dto.effective_from);
    const removeModels = (dto.remove_models ?? []).map((m) => ({
      provider: m.provider,
      model: m.model,
    }));
    const result = await this.repo.createVersion(
      rateCardId,
      {
        effectiveFrom,
        markupBps: dto.markup_bps,
        items: dto.items.map(toItemRow),
      },
      // Runs inside the transaction that locks the card row.
      (latest) =>
        checkVersionTimeline(latest, {
          effectiveFrom,
          models: dto.items,
          removeModels,
        }),
    );
    switch (result.kind) {
      case 'card_not_found':
        throw new NotFoundException(`Rate card '${rateCardId}' not found`);
      case 'not_in_future':
        throw new UnprocessableEntityException({
          error: 'invalid_rate_card',
          message: `effective_from must be in the future (now is ${result.dbNow.toISOString()}); versions are immutable once effective`,
        });
      case 'rejected':
        throw new UnprocessableEntityException({
          error: 'invalid_rate_card',
          message: result.rejection.problems.join('; '),
          missing_models: result.rejection.missingModels,
        });
      case 'created':
        return toVersionResponse(result.version, await this.repo.dbNow());
    }
  }

  async listVersions(rateCardId: string): Promise<VersionResponse[]> {
    if (!(await this.repo.findCard(rateCardId))) {
      throw new NotFoundException(`Rate card '${rateCardId}' not found`);
    }
    const now = await this.repo.dbNow();
    return (await this.repo.listVersions(rateCardId)).map((v) =>
      toVersionResponse(v, now),
    );
  }

  /**
   * The card effective now for a tenant: per model, the tenant's own price
   * if its effective version prices the model (both directions), else the
   * default card's.
   */
  async effectiveForTenant(tenantId: string): Promise<TenantRateCardResponse> {
    const now = await this.repo.dbNow();
    const { tenant, fallback } = await this.repo.findEffectiveVersions(
      tenantId,
      now,
    );
    const byModel = new Map<string, ModelPriceResponse>();
    // Default first, then the tenant card overwrites the models it prices.
    for (const version of [fallback, tenant]) {
      if (!version) continue;
      for (const price of modelPrices(version)) {
        byModel.set(`${price.provider}\u0000${price.model}`, price);
      }
    }
    const models = [...byModel.values()].sort(
      (a, b) =>
        a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
    );
    return {
      as_of: now.toISOString(),
      usd_per_credit: this.config.getUsdPerCredit(),
      models,
    };
  }
}

/**
 * Tier rules per (provider, model, direction), and both directions per
 * (provider, model). Returns every problem found, for one clear 422.
 */
export function validateItems(items: RateCardItemDto[]): string[] {
  const groups = new Map<string, RateCardItemDto[]>();
  for (const item of items) {
    const key = `${item.provider}/${item.model}`;
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  const problems: string[] = [];
  for (const [key, list] of groups) {
    for (const direction of DIRECTIONS) {
      // Keep request order: the rules include "starts strictly increase".
      const tiers = list
        .filter((i) => i.direction === direction)
        .map((i) => ({
          startTokens: BigInt(i.tier_start_tokens),
          ucrPer1k: BigInt(i.ucr_per_1k_tokens),
        }));
      if (tiers.length === 0) {
        problems.push(`${key}: ${direction} tiers are missing`);
        continue;
      }
      const error = tierListError(tiers);
      if (error) problems.push(`${key} ${direction}: ${error}`);
    }
  }
  return problems;
}

function toItemRow(item: RateCardItemDto): ItemRow {
  return {
    provider: item.provider,
    model: item.model,
    direction: item.direction,
    tierStartTokens: BigInt(item.tier_start_tokens),
    ucrPer1kTokens: BigInt(item.ucr_per_1k_tokens),
  };
}

function toCardResponse(card: RateCardRow): RateCardResponse {
  return {
    id: card.id,
    tenant_id: card.tenantId,
    name: card.name,
    created_at: card.createdAt.toISOString(),
  };
}

function toVersionResponse(v: VersionWithItems, now: Date): VersionResponse {
  return {
    id: v.versionId,
    rate_card_id: v.rateCardId,
    version: v.version,
    effective_from: v.effectiveFrom.toISOString(),
    markup_bps: v.markupBps,
    created_at: v.createdAt.toISOString(),
    is_effective: v.effectiveFrom.getTime() <= now.getTime(),
    items: v.items.map((i) => ({
      provider: i.provider,
      model: i.model,
      direction: i.direction,
      tier_start_tokens: Number(i.tierStartTokens),
      ucr_per_1k_tokens: i.ucrPer1kTokens.toString(),
      credits_per_1k_tokens: formatCredits(i.ucrPer1kTokens),
    })),
  };
}

/** Exact credits for ucr × (10000 + m) / 10000: at most 10 decimals, at least 6. */
function creditsWithMarkup(ucrPer1k: bigint, markupBps: number): string {
  const scaled = formatScaled(
    ucrPer1k * (BPS_DENOMINATOR + BigInt(markupBps)),
    10,
  );
  return scaled.replace(/(\.\d{6}\d*?)0+$/, '$1');
}

function modelPrices(version: VersionWithItems): ModelPriceResponse[] {
  const groups = new Map<string, ItemRow[]>();
  for (const item of version.items) {
    const key = `${item.provider}\u0000${item.model}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const out: ModelPriceResponse[] = [];
  for (const items of groups.values()) {
    const tiers = (direction: Direction): TierPriceResponse[] =>
      items
        .filter((i) => i.direction === direction)
        .map((i) => ({
          tier_start_tokens: Number(i.tierStartTokens),
          credits_per_1k_tokens: formatCredits(i.ucrPer1kTokens),
          credits_per_1k_tokens_with_markup: creditsWithMarkup(
            i.ucrPer1kTokens,
            version.markupBps,
          ),
          tokens_per_credit: tokensPerCredit(i.ucrPer1kTokens),
          tokens_per_credit_with_markup: tokensPerCredit(
            i.ucrPer1kTokens,
            version.markupBps,
          ),
        }));
    const input = tiers('input');
    const output = tiers('output');
    // Same rule as rating: a model is priced only if both directions are.
    if (input.length === 0 || output.length === 0) continue;
    out.push({
      provider: items[0].provider,
      model: items[0].model,
      source: version.isDefault ? 'default' : 'tenant',
      rate_card_id: version.rateCardId,
      rate_card_version_id: version.versionId,
      version: version.version,
      effective_from: version.effectiveFrom.toISOString(),
      markup_bps: version.markupBps,
      input,
      output,
    });
  }
  return out;
}
