import {
  BalanceDrift,
  UnbalancedEntry,
} from '../../../src/modules/billing/invariants/invariant-checks';
import { CheckScope } from '../../../src/modules/billing/invariants/invariants.repository';
import {
  InvariantReport,
  InvariantsService,
  RunAllOptions,
} from '../../../src/modules/billing/invariants/invariants.service';
import { TestApp } from './app';

/**
 * Test-side access to the production invariant checks (billing/invariants).
 * The SQL lives in InvariantsRepository; these helpers only fetch the
 * service from the booted app.
 */
export function invariantsOf(t: TestApp): InvariantsService {
  return t.app.get(InvariantsService);
}

/** I1 rows (empty = holds). */
export function findUnbalancedEntries(
  t: TestApp,
  scope: CheckScope = {},
): Promise<UnbalancedEntry[]> {
  return invariantsOf(t).unbalancedEntries(scope);
}

/** I2 rows (empty = holds). */
export function findBalanceDrift(
  t: TestApp,
  scope: CheckScope = {},
): Promise<BalanceDrift[]> {
  return invariantsOf(t).balanceDrift(scope);
}

/** Every check; the violating checks only, for a readable failure diff. */
export async function failingChecks(
  t: TestApp,
  options: RunAllOptions = {},
): Promise<InvariantReport['checks']> {
  const report = await invariantsOf(t).runAll(options);
  return report.checks.filter((c) => c.violations.length > 0);
}
