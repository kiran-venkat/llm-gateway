import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export type SlotClaim =
  | { ok: true; sessionId: string }
  | { ok: false; reason: 'ip_limit' | 'daily_limit' };

export interface SlotLimits {
  perIpPerDay: number;
  perDay: number;
}

/**
 * DB access for the public demo. Does not extend BaseRepository: demo
 * sessions are a platform table (the caps span all tenants), and the purge
 * works on whole tenants. Every tenant-owned write still names its tenant.
 */
@Injectable()
export class DemoRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Count today's sessions (UTC day) for this IP hash and in total, and
   * insert a new session row if both are under their cap. One transaction
   * under a transaction-level advisory lock, so two concurrent requests
   * cannot both take the last slot. Session creation is rare (caps of 3 per
   * IP and 100 a day), so serialising it costs nothing.
   */
  async claimSessionSlot(
    ipHash: string,
    dayStart: Date,
    limits: SlotLimits,
  ): Promise<SlotClaim> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('llmgw.demo_sessions'))`;
      const [counts] = await tx.$queryRaw<Array<{ ip: bigint; total: bigint }>>`
        SELECT count(*) FILTER (WHERE ip_hash = ${ipHash})::bigint AS ip,
               count(*)::bigint AS total
        FROM demo_sessions
        WHERE created_at >= ${dayStart}`;
      if (Number(counts.total) >= limits.perDay) {
        return { ok: false as const, reason: 'daily_limit' as const };
      }
      if (Number(counts.ip) >= limits.perIpPerDay) {
        return { ok: false as const, reason: 'ip_limit' as const };
      }
      const session = await tx.demoSession.create({ data: { ipHash } });
      return { ok: true as const, sessionId: session.id };
    });
  }

  /** Link the session to the tenant it produced (informational). */
  async attachTenant(sessionId: string, tenantId: string): Promise<void> {
    await this.prisma.demoSession.update({
      where: { id: sessionId },
      data: { tenantId },
    });
  }

  /** Give the slot back when provisioning failed on our side. */
  async releaseSlot(sessionId: string): Promise<void> {
    await this.prisma.demoSession.deleteMany({ where: { id: sessionId } });
  }

  /**
   * Requests without max_tokens reserve and send default_max_tokens (D5);
   * for a demo tenant that is the demo cap.
   */
  async setDefaultMaxTokens(
    tenantId: string,
    maxTokens: number,
  ): Promise<void> {
    await this.prisma.billingAccount.update({
      where: { tenantId },
      data: { defaultMaxTokens: maxTokens },
    });
  }

  /** Demo tenants created before `cutoff`, oldest first. */
  async findDemoTenantsCreatedBefore(
    cutoff: Date,
    limit: number,
  ): Promise<string[]> {
    const rows = await this.prisma.tenant.findMany({
      where: { isDemo: true, createdAt: { lt: cutoff } },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /**
   * Delete a demo tenant and every row it owns (demo_purge_tenant(), see
   * the 20261224120000_demo_tenants migration). Refused by the database for
   * a tenant that is not a demo tenant. False if it was already gone.
   */
  async purgeTenant(tenantId: string): Promise<boolean> {
    const [row] = await this.prisma.$queryRaw<Array<{ purged: boolean }>>`
      SELECT demo_purge_tenant(${tenantId}::uuid) AS purged`;
    return row.purged;
  }

  /** Drop session rows (salted IP hashes) older than `cutoff`. */
  async deleteSessionsBefore(cutoff: Date): Promise<number> {
    const { count } = await this.prisma.demoSession.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
    return count;
  }
}
