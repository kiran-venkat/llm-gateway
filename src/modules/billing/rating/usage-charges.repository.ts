import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { DbClient } from '../db-client';
import { NonBillableReason } from './charge-policy';

export interface PeriodKey {
  tenantId: string;
  periodStart: Date;
  provider: string;
  model: string;
}

export interface PeriodBefore {
  inputBefore: bigint;
  outputBefore: bigint;
}

export interface NewCharge {
  usageEventId: string;
  tenantId: string;
  rateCardVersionId: string | null;
  periodStart: Date;
  inputUcr: bigint;
  outputUcr: bigint;
  markupUcr: bigint;
  totalUcr: bigint;
  billable: boolean;
  nonBillableReason: NonBillableReason | null;
  /** The settle journal of a billable charge (null when non-billable). */
  journalEntryId: string | null;
}

/**
 * SQL for usage_period_totals and usage_charges. Always runs on the caller's
 * transaction (UsageRecorder.record), never on its own.
 */
@Injectable()
export class UsageChargesRepository {
  /**
   * Add an event's billable tokens to the period total and return the totals
   * BEFORE this event. INSERT … ON CONFLICT DO UPDATE takes the row lock, so
   * concurrent events on the same (tenant, period, provider, model) row
   * serialize here: each sees the previous ones' tokens, and the lock is
   * held until the caller's transaction commits.
   */
  async addToPeriodTotals(
    db: DbClient,
    key: PeriodKey,
    inputTokens: number,
    outputTokens: number,
  ): Promise<PeriodBefore> {
    const rows = await db.$queryRaw<
      Array<{ input_before: bigint; output_before: bigint }>
    >(Prisma.sql`
      INSERT INTO usage_period_totals (
        tenant_id, period_start, provider, model,
        input_tokens, output_tokens, updated_at
      ) VALUES (
        ${key.tenantId}::uuid, ${key.periodStart}::timestamptz,
        ${key.provider}, ${key.model},
        ${inputTokens}::bigint, ${outputTokens}::bigint, now()
      )
      ON CONFLICT (tenant_id, period_start, provider, model) DO UPDATE SET
        input_tokens = usage_period_totals.input_tokens + EXCLUDED.input_tokens,
        output_tokens = usage_period_totals.output_tokens + EXCLUDED.output_tokens,
        updated_at = now()
      RETURNING
        input_tokens - ${inputTokens}::bigint AS input_before,
        output_tokens - ${outputTokens}::bigint AS output_before
    `);
    return {
      inputBefore: rows[0].input_before,
      outputBefore: rows[0].output_before,
    };
  }

  /**
   * Current period totals WITHOUT a row lock (reservation pricing, plan 6a):
   * zero when the period has no row yet. Totals only grow, so a bound priced
   * on these never exceeds the settle-time charge.
   */
  async periodTotals(db: DbClient, key: PeriodKey): Promise<PeriodBefore> {
    const rows = await db.$queryRaw<
      Array<{ input_tokens: bigint; output_tokens: bigint }>
    >(Prisma.sql`
      SELECT input_tokens, output_tokens FROM usage_period_totals
      WHERE tenant_id = ${key.tenantId}::uuid
        AND period_start = ${key.periodStart}::timestamptz
        AND provider = ${key.provider} AND model = ${key.model}
    `);
    return {
      inputBefore: rows[0]?.input_tokens ?? 0n,
      outputBefore: rows[0]?.output_tokens ?? 0n,
    };
  }

  /** usage_charges is append-only and keyed by the event: one per event. */
  async insertCharge(db: DbClient, charge: NewCharge): Promise<void> {
    await db.$executeRaw(Prisma.sql`
      INSERT INTO usage_charges (
        usage_event_id, tenant_id, rate_card_version_id, period_start,
        input_ucr, output_ucr, markup_ucr, total_ucr,
        billable, non_billable_reason, journal_entry_id
      ) VALUES (
        ${charge.usageEventId}::uuid, ${charge.tenantId}::uuid,
        ${charge.rateCardVersionId}::uuid, ${charge.periodStart}::timestamptz,
        ${charge.inputUcr}::bigint, ${charge.outputUcr}::bigint,
        ${charge.markupUcr}::bigint, ${charge.totalUcr}::bigint,
        ${charge.billable}, ${charge.nonBillableReason},
        ${charge.journalEntryId}::uuid
      )
    `);
  }
}
