import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { DbClient } from '../db-client';
import { Direction, Tier } from './rating';
import { LatestVersion, TimelineRejection } from './version-timeline';

/** The prices that apply to one (tenant, provider, model) at one instant. */
export interface EffectivePrice {
  rateCardId: string;
  versionId: string;
  version: number;
  effectiveFrom: Date;
  /** True when the price came from the platform default card. */
  isDefault: boolean;
  markupBps: number;
  input: Tier[];
  output: Tier[];
}

/** The tiers and markup of one version for one (provider, model). */
export interface VersionPrice {
  markupBps: number;
  input: Tier[];
  output: Tier[];
}

export interface RateCardRow {
  id: string;
  tenantId: string | null;
  name: string;
  createdAt: Date;
}

export interface VersionHeader {
  rateCardId: string;
  versionId: string;
  version: number;
  effectiveFrom: Date;
  markupBps: number;
  isDefault: boolean;
}

export interface ItemRow {
  provider: string;
  model: string;
  direction: Direction;
  tierStartTokens: bigint;
  ucrPer1kTokens: bigint;
}

export interface VersionWithItems extends VersionHeader {
  createdAt: Date;
  items: ItemRow[];
}

export interface NewVersion {
  effectiveFrom: Date;
  markupBps: number;
  items: ItemRow[];
}

export type CreateVersionResult =
  | { kind: 'created'; version: VersionWithItems }
  | { kind: 'card_not_found' }
  | { kind: 'not_in_future'; dbNow: Date }
  | { kind: 'rejected'; rejection: TimelineRejection };

/** Decides, inside the locked transaction, whether the version may be appended. */
export type VersionGuard = (
  latest: LatestVersion | null,
) => TimelineRejection | null;

interface PriceRow {
  rate_card_id: string;
  version_id: string;
  version: number;
  effective_from: Date;
  is_default: boolean;
  markup_bps: number;
  direction: Direction;
  tier_start_tokens: bigint;
  ucr_per_1k_tokens: bigint;
}

/**
 * All SQL for rate_cards, rate_card_versions and rate_card_items.
 *
 * Not a BaseRepository: the platform default card has tenant_id NULL and is
 * read together with the tenant's own card (OR tenant_id IS NULL), the same
 * shape as RouterRepository. Every tenant-facing read is scoped to
 * `tenant_id = $tenant OR tenant_id IS NULL`.
 */
@Injectable()
export class RateCardRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The tenant card's version effective at `at` (latest effective_from <=
   * at) if it prices this provider/model in both directions; otherwise the
   * default card's version effective at `at`; otherwise null (unknown model).
   * Tiers come back sorted by tier start.
   */
  async findEffective(
    tenantId: string,
    provider: string,
    model: string,
    at: Date,
    db: DbClient = this.prisma,
  ): Promise<EffectivePrice | null> {
    const rows = await db.$queryRaw<PriceRow[]>(Prisma.sql`
      WITH versions AS (
        SELECT DISTINCT ON (v.rate_card_id)
          v.id, v.rate_card_id, v.version, v.effective_from, v.markup_bps,
          (c.tenant_id IS NULL) AS is_default
        FROM rate_card_versions v
        JOIN rate_cards c ON c.id = v.rate_card_id
        WHERE (c.tenant_id = ${tenantId}::uuid OR c.tenant_id IS NULL)
          AND v.effective_from <= ${at}::timestamptz
        ORDER BY v.rate_card_id, v.effective_from DESC
      )
      SELECT
        v.rate_card_id::text AS rate_card_id, v.id::text AS version_id,
        v.version, v.effective_from, v.is_default, v.markup_bps,
        i.direction, i.tier_start_tokens, i.ucr_per_1k_tokens
      FROM versions v
      JOIN rate_card_items i ON i.version_id = v.id
      WHERE i.provider = ${provider} AND i.model = ${model}
      ORDER BY v.is_default ASC, i.direction, i.tier_start_tokens
    `);

    for (const isDefault of [false, true]) {
      const price = toEffectivePrice(
        rows.filter((r) => r.is_default === isDefault),
      );
      if (price) return price;
    }
    return null;
  }

  /**
   * The price of one specific version for (provider, model), for a
   * reservation that was priced at reserve time (plan §4.4). Null if that
   * version does not price the model in both directions.
   */
  async findVersionPrice(
    db: DbClient,
    versionId: string,
    provider: string,
    model: string,
  ): Promise<VersionPrice | null> {
    const rows = await db.$queryRaw<
      Array<{
        markup_bps: number;
        direction: Direction;
        tier_start_tokens: bigint;
        ucr_per_1k_tokens: bigint;
      }>
    >(Prisma.sql`
      SELECT v.markup_bps, i.direction, i.tier_start_tokens, i.ucr_per_1k_tokens
      FROM rate_card_versions v
      JOIN rate_card_items i ON i.version_id = v.id
      WHERE v.id = ${versionId}::uuid
        AND i.provider = ${provider} AND i.model = ${model}
      ORDER BY i.direction, i.tier_start_tokens
    `);
    if (rows.length === 0) return null;
    const tiersFor = (direction: Direction): Tier[] =>
      rows
        .filter((r) => r.direction === direction)
        .map((r) => ({
          startTokens: r.tier_start_tokens,
          ucrPer1k: r.ucr_per_1k_tokens,
        }));
    const input = tiersFor('input');
    const output = tiersFor('output');
    if (input.length === 0 || output.length === 0) return null;
    return { markupBps: rows[0].markup_bps, input, output };
  }

  /**
   * The tenant card's version and the default card's version effective at
   * `at`, each with all its items. Either may be null.
   */
  async findEffectiveVersions(
    tenantId: string,
    at: Date,
  ): Promise<{
    tenant: VersionWithItems | null;
    fallback: VersionWithItems | null;
  }> {
    const headers = await this.prisma.$queryRaw<
      Array<{
        rate_card_id: string;
        version_id: string;
        version: number;
        effective_from: Date;
        markup_bps: number;
        is_default: boolean;
        created_at: Date;
      }>
    >(Prisma.sql`
      SELECT DISTINCT ON (v.rate_card_id)
        v.rate_card_id::text AS rate_card_id, v.id::text AS version_id,
        v.version, v.effective_from, v.markup_bps, v.created_at,
        (c.tenant_id IS NULL) AS is_default
      FROM rate_card_versions v
      JOIN rate_cards c ON c.id = v.rate_card_id
      WHERE (c.tenant_id = ${tenantId}::uuid OR c.tenant_id IS NULL)
        AND v.effective_from <= ${at}::timestamptz
      ORDER BY v.rate_card_id, v.effective_from DESC
    `);

    const result: {
      tenant: VersionWithItems | null;
      fallback: VersionWithItems | null;
    } = { tenant: null, fallback: null };
    for (const h of headers) {
      const version: VersionWithItems = {
        rateCardId: h.rate_card_id,
        versionId: h.version_id,
        version: h.version,
        effectiveFrom: h.effective_from,
        markupBps: h.markup_bps,
        isDefault: h.is_default,
        createdAt: h.created_at,
        items: await this.itemsOf(h.version_id),
      };
      if (h.is_default) result.fallback = version;
      else result.tenant = version;
    }
    return result;
  }

  // ── Admin ─────────────────────────────────────────────────────────────

  async findCard(id: string): Promise<RateCardRow | null> {
    const card = await this.prisma.rateCard.findUnique({ where: { id } });
    return card;
  }

  async findCardByTenant(tenantId: string): Promise<RateCardRow | null> {
    return this.prisma.rateCard.findUnique({ where: { tenantId } });
  }

  async listCards(): Promise<RateCardRow[]> {
    return this.prisma.rateCard.findMany({ orderBy: { createdAt: 'asc' } });
  }

  async tenantExists(tenantId: string): Promise<boolean> {
    const count = await this.prisma.tenant.count({ where: { id: tenantId } });
    return count === 1;
  }

  /** Insert a tenant card. Null if the tenant already has one. */
  async createTenantCard(
    tenantId: string,
    name: string,
  ): Promise<RateCardRow | null> {
    const rows = await this.prisma.$queryRaw<RateCardRow[]>(Prisma.sql`
      INSERT INTO rate_cards (tenant_id, name)
      VALUES (${tenantId}::uuid, ${name})
      ON CONFLICT (tenant_id) DO NOTHING
      RETURNING id::text AS id, tenant_id::text AS "tenantId", name,
                created_at AS "createdAt"
    `);
    return rows[0] ?? null;
  }

  /**
   * Insert a future version and its items in one transaction. The card row
   * is locked (FOR UPDATE), so concurrent calls are serialised: each sees
   * the version the previous one appended, `guard` judges the new version
   * against that latest version, and version numbers are max + 1.
   * effective_from is checked against the DB clock.
   */
  async createVersion(
    rateCardId: string,
    input: NewVersion,
    guard: VersionGuard,
  ): Promise<CreateVersionResult> {
    return this.prisma.$transaction(async (tx) => {
      const cards = await tx.$queryRaw<
        Array<{ is_default: boolean; db_now: Date }>
      >(Prisma.sql`
        SELECT (tenant_id IS NULL) AS is_default, now() AS db_now
        FROM rate_cards WHERE id = ${rateCardId}::uuid FOR UPDATE
      `);
      if (cards.length === 0) return { kind: 'card_not_found' };
      const { is_default: isDefault, db_now: dbNow } = cards[0];
      if (input.effectiveFrom.getTime() <= dbNow.getTime()) {
        return { kind: 'not_in_future', dbNow };
      }

      const rejection = guard(await this.latestVersion(tx, rateCardId));
      if (rejection) return { kind: 'rejected', rejection };

      const last = await tx.rateCardVersion.aggregate({
        where: { rateCardId },
        _max: { version: true },
      });
      const created = await tx.rateCardVersion.create({
        data: {
          rateCardId,
          version: (last._max.version ?? 0) + 1,
          effectiveFrom: input.effectiveFrom,
          markupBps: input.markupBps,
        },
      });
      await tx.rateCardItem.createMany({
        data: input.items.map((item) => ({
          versionId: created.id,
          provider: item.provider,
          model: item.model,
          direction: item.direction,
          tierStartTokens: item.tierStartTokens,
          ucrPer1kTokens: item.ucrPer1kTokens,
        })),
      });
      return {
        kind: 'created',
        version: {
          rateCardId,
          versionId: created.id,
          version: created.version,
          effectiveFrom: created.effectiveFrom,
          markupBps: created.markupBps,
          isDefault,
          createdAt: created.createdAt,
          items: sortItems(input.items),
        },
      };
    });
  }

  /** Every version of a card, newest first, with items. */
  async listVersions(rateCardId: string): Promise<VersionWithItems[]> {
    const card = await this.prisma.rateCard.findUnique({
      where: { id: rateCardId },
      include: {
        versions: { orderBy: { version: 'desc' }, include: { items: true } },
      },
    });
    if (!card) return [];
    return card.versions.map((v) => ({
      rateCardId,
      versionId: v.id,
      version: v.version,
      effectiveFrom: v.effectiveFrom,
      markupBps: v.markupBps,
      isDefault: card.tenantId === null,
      createdAt: v.createdAt,
      items: sortItems(
        v.items.map((i) => ({
          provider: i.provider,
          model: i.model,
          direction: i.direction as Direction,
          tierStartTokens: i.tierStartTokens,
          ucrPer1kTokens: i.ucrPer1kTokens,
        })),
      ),
    }));
  }

  /** The card's version with the greatest effective_from (effective or not). */
  private async latestVersion(
    db: DbClient,
    rateCardId: string,
  ): Promise<LatestVersion | null> {
    const latest = await db.rateCardVersion.findFirst({
      where: { rateCardId },
      orderBy: { effectiveFrom: 'desc' },
      select: { id: true, version: true, effectiveFrom: true },
    });
    if (!latest) return null;
    const models = await db.rateCardItem.findMany({
      where: { versionId: latest.id },
      distinct: ['provider', 'model'],
      select: { provider: true, model: true },
    });
    return {
      version: latest.version,
      effectiveFrom: latest.effectiveFrom,
      models,
    };
  }

  /** The DB clock (versions are effective against it, not the app's). */
  async dbNow(): Promise<Date> {
    const [{ now }] = await this.prisma.$queryRaw<Array<{ now: Date }>>(
      Prisma.sql`SELECT now() AS now`,
    );
    return now;
  }

  private async itemsOf(versionId: string): Promise<ItemRow[]> {
    const items = await this.prisma.rateCardItem.findMany({
      where: { versionId },
    });
    return sortItems(
      items.map((i) => ({
        provider: i.provider,
        model: i.model,
        direction: i.direction as Direction,
        tierStartTokens: i.tierStartTokens,
        ucrPer1kTokens: i.ucrPer1kTokens,
      })),
    );
  }
}

function toEffectivePrice(rows: PriceRow[]): EffectivePrice | null {
  if (rows.length === 0) return null;
  const tiersFor = (direction: Direction): Tier[] =>
    rows
      .filter((r) => r.direction === direction)
      .map((r) => ({
        startTokens: r.tier_start_tokens,
        ucrPer1k: r.ucr_per_1k_tokens,
      }));
  const input = tiersFor('input');
  const output = tiersFor('output');
  // A card that prices only one direction of a model does not price it.
  if (input.length === 0 || output.length === 0) return null;
  const first = rows[0];
  return {
    rateCardId: first.rate_card_id,
    versionId: first.version_id,
    version: first.version,
    effectiveFrom: first.effective_from,
    isDefault: first.is_default,
    markupBps: first.markup_bps,
    input,
    output,
  };
}

function sortItems(items: ItemRow[]): ItemRow[] {
  return [...items].sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      a.model.localeCompare(b.model) ||
      a.direction.localeCompare(b.direction) ||
      (a.tierStartTokens < b.tierStartTokens
        ? -1
        : a.tierStartTokens > b.tierStartTokens
          ? 1
          : 0),
  );
}
