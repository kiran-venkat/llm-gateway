import { ChildProcess, fork } from 'child_process';
import { resolve } from 'path';

export interface SamplerSummary {
  samples: number;
  maxGapMs: number;
  p99GapMs: number;
  /** Samples where available < min_balance or reserved < 0 (first 20). */
  violations: string[];
  minAvailable: string | null;
  maxReserved: string | null;
}

/**
 * Samples a tenant's available / reserved balances every `intervalMs` from a
 * separate process (see balance-sampler.child.ts) while a run is going.
 */
export class BalanceSampler {
  private child?: ChildProcess;

  async start(
    tenantId: string,
    databaseUrl: string,
    intervalMs = 2,
  ): Promise<void> {
    const child = fork(resolve(__dirname, 'balance-sampler.child.ts'), [], {
      execArgv: ['-r', 'ts-node/register/transpile-only'],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: process.env,
    });
    this.child = child;
    await new Promise<void>((ok, fail) => {
      child.once('spawn', () => ok());
      child.once('error', fail);
    });
    child.send({ type: 'start', tenantId, intervalMs, databaseUrl });
    // Let it connect and take its first samples before the run starts.
    await new Promise((r) => setTimeout(r, 1_500));
  }

  async stop(): Promise<SamplerSummary> {
    const child = this.child;
    if (!child) throw new Error('sampler not started');
    const summary = new Promise<SamplerSummary>((ok, fail) => {
      child.once('message', (m: SamplerSummary & { type: string }) => ok(m));
      child.once('exit', (code) =>
        fail(new Error(`sampler exited early (code ${code})`)),
      );
    });
    child.send({ type: 'stop' });
    const out = await summary;
    this.child = undefined;
    return out;
  }

  kill(): void {
    this.child?.kill('SIGKILL');
    this.child = undefined;
  }
}
