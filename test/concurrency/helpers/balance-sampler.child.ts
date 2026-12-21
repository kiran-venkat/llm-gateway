/**
 * Forked by BalanceSampler. Samples one tenant's customer_available and
 * customer_reserved on its own connection, in its own process, so the busy
 * test process (Nest app + 1,000 requests) cannot stretch the interval.
 *
 * IPC: parent sends {type:'start', tenantId, intervalMs}, then
 * {type:'stop'}; the child replies {type:'summary', ...} and exits.
 */
import { PrismaClient } from '@prisma/client';

interface StartMessage {
  type: 'start';
  tenantId: string;
  intervalMs: number;
  databaseUrl: string;
}
interface StopMessage {
  type: 'stop';
}

interface Row {
  code: string;
  balance: bigint;
  min_balance: bigint | null;
}

async function main(start: StartMessage): Promise<void> {
  const url = new URL(start.databaseUrl);
  url.searchParams.set('connection_limit', '1');
  const prisma = new PrismaClient({ datasourceUrl: url.toString() });
  await prisma.$connect();

  let stopping = false;
  let samples = 0;
  let maxGapMs = 0;
  const gaps: number[] = [];
  let last = 0;
  let minAvailable: bigint | null = null;
  let maxReserved: bigint | null = null;
  const violations: string[] = [];

  process.on('message', (m: StopMessage) => {
    if (m.type === 'stop') stopping = true;
  });

  while (!stopping) {
    const rows = await prisma.$queryRaw<Row[]>`
      SELECT code, balance, min_balance FROM ledger_accounts
      WHERE tenant_id = ${start.tenantId}::uuid
        AND code IN ('customer_available', 'customer_reserved')`;
    const now = performance.now();
    if (last > 0) {
      const gap = now - last;
      gaps.push(gap);
      if (gap > maxGapMs) maxGapMs = gap;
    }
    last = now;
    samples += 1;
    for (const r of rows) {
      const floor = r.code === 'customer_reserved' ? 0n : (r.min_balance ?? 0n);
      if (r.balance < floor && violations.length < 20) {
        violations.push(`${r.code}=${r.balance} < ${floor}`);
      }
      if (r.code === 'customer_available') {
        if (minAvailable === null || r.balance < minAvailable)
          minAvailable = r.balance;
      } else if (maxReserved === null || r.balance > maxReserved) {
        maxReserved = r.balance;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, start.intervalMs));
  }

  gaps.sort((a, b) => a - b);
  const p99 = gaps.length
    ? gaps[Math.min(gaps.length - 1, Math.ceil(gaps.length * 0.99) - 1)]
    : 0;
  await prisma.$disconnect();
  process.send?.({
    type: 'summary',
    samples,
    maxGapMs,
    p99GapMs: p99,
    violations,
    minAvailable: minAvailable?.toString() ?? null,
    maxReserved: maxReserved?.toString() ?? null,
  });
  process.exit(0);
}

process.once('message', (m: StartMessage) => {
  if (m.type === 'start') void main(m);
});
