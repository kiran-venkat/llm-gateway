import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { UsageEvent } from './usage-event.types';

/** occurred_at further than this ahead of the DB clock is clamped (§4.5). */
export const CLOCK_SKEW_TOLERANCE = '5 minutes';

export interface StoredPayloadHash {
  tenantId: string;
  payloadHash: string;
}

/**
 * All SQL for usage_events and usage_ingest_conflicts. usage_events is
 * append-only (a trigger rejects UPDATE and DELETE), so this repository only
 * ever inserts and reads.
 */
@Injectable()
export class UsageEventsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * INSERT … ON CONFLICT (id) DO NOTHING. True if the row was inserted.
   *
   * Clock skew is handled here, against the DB clock: received_at = now(),
   * and an occurred_at more than 5 minutes after it is replaced by
   * received_at (completed_at too, it came from the same clock) with
   * clock_skew_clamped = true. Late events keep their true time.
   */
  async insertIfAbsent(
    event: UsageEvent,
    payloadHash: string,
  ): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(
      Prisma.sql`
        WITH clock AS (
          SELECT
            now() AS received_at,
            ${event.occurredAt}::timestamptz
              > now() + ${CLOCK_SKEW_TOLERANCE}::interval AS skewed
        )
        INSERT INTO usage_events (
          id, tenant_id, api_key_id, client_request_id,
          provider, model, requested_model, stream, cache_hit,
          outcome, prompt_tokens, completion_tokens, usage_source,
          occurred_at, completed_at, received_at,
          payload_hash, provider_cost_usd_micros, clock_skew_clamped
        )
        SELECT
          ${event.id}::uuid, ${event.tenantId}::uuid, ${event.apiKeyId}::uuid,
          ${event.clientRequestId},
          ${event.provider}, ${event.model}, ${event.requestedModel},
          ${event.stream}, ${event.cacheHit},
          ${event.outcome}, ${event.promptTokens}::int,
          ${event.completionTokens}::int, ${event.usageSource},
          CASE WHEN clock.skewed THEN clock.received_at
               ELSE ${event.occurredAt}::timestamptz END,
          CASE WHEN clock.skewed THEN clock.received_at
               ELSE ${event.completedAt}::timestamptz END,
          clock.received_at,
          ${payloadHash}, ${BigInt(event.providerCostUsdMicros)}::bigint,
          clock.skewed
        FROM clock
        ON CONFLICT (id) DO NOTHING
        RETURNING id::text AS id
      `,
    );
    return rows.length === 1;
  }

  /**
   * The stored hash for an event id. Deliberately NOT tenant-scoped: the id
   * is a global idempotency key, and a hit under another tenant is exactly
   * the kind of conflict this lookup must surface.
   */
  async findPayloadHash(id: string): Promise<StoredPayloadHash | null> {
    const rows = await this.prisma.$queryRaw<
      Array<{ tenant_id: string; payload_hash: string }>
    >(Prisma.sql`
      SELECT tenant_id::text AS tenant_id, payload_hash
      FROM usage_events WHERE id = ${id}::uuid
    `);
    if (rows.length === 0) return null;
    return { tenantId: rows[0].tenant_id, payloadHash: rows[0].payload_hash };
  }

  /**
   * Record "same id, different payload". Idempotent per
   * (usage_event_id, incoming_payload_hash). True if a row was inserted.
   */
  async insertConflict(
    event: UsageEvent,
    existingPayloadHash: string,
    incomingPayloadHash: string,
  ): Promise<boolean> {
    const count = await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO usage_ingest_conflicts (
        usage_event_id, tenant_id, existing_payload_hash,
        incoming_payload_hash, incoming_payload
      ) VALUES (
        ${event.id}::uuid, ${event.tenantId}::uuid, ${existingPayloadHash},
        ${incomingPayloadHash}, ${JSON.stringify(event)}::jsonb
      )
      ON CONFLICT (usage_event_id, incoming_payload_hash) DO NOTHING
    `);
    return count === 1;
  }
}
