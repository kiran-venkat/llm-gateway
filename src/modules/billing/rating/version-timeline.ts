/**
 * Rules for appending a version to a rate card's timeline.
 *
 * A version is a complete price list: a model it does not price is
 * `unknown_model` (billable = false) once it is effective. So a new version
 * must re-list every (provider, model) the card's latest version prices, or
 * name it in `remove_models` to drop it on purpose. Versions also form an
 * append-only timeline: a new one must start after the latest one.
 *
 * "Latest" is the version with the greatest effective_from, effective yet or
 * not. Pure: the repository calls it inside the transaction that holds the
 * card row lock, so two concurrent creates cannot both pass it.
 */

export interface ModelRef {
  provider: string;
  model: string;
}

export interface LatestVersion {
  version: number;
  effectiveFrom: Date;
  /** Every (provider, model) the version has items for. */
  models: ModelRef[];
}

export interface NextVersion {
  effectiveFrom: Date;
  /** Every (provider, model) the new version has items for. */
  models: ModelRef[];
  removeModels: ModelRef[];
}

export interface TimelineRejection {
  problems: string[];
  /** Models the latest version prices that the new one neither lists nor removes. */
  missingModels: ModelRef[];
}

const keyOf = (m: ModelRef): string => `${m.provider}/${m.model}`;

function uniqueSorted(models: ModelRef[]): ModelRef[] {
  const byKey = new Map<string, ModelRef>();
  for (const m of models) {
    byKey.set(keyOf(m), { provider: m.provider, model: m.model });
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, m]) => m);
}

/** Null when the new version may be appended; otherwise every problem found. */
export function checkVersionTimeline(
  latest: LatestVersion | null,
  next: NextVersion,
): TimelineRejection | null {
  const problems: string[] = [];
  const priced = new Set(next.models.map(keyOf));
  const previous = new Set((latest?.models ?? []).map(keyOf));
  const removed = new Set(next.removeModels.map(keyOf));
  const latestName = latest ? `the latest version (v${latest.version})` : '';

  if (
    latest &&
    next.effectiveFrom.getTime() <= latest.effectiveFrom.getTime()
  ) {
    problems.push(
      `effective_from must be later than ${latestName}'s ${latest.effectiveFrom.toISOString()}; versions form an append-only timeline`,
    );
  }

  for (const m of uniqueSorted(next.removeModels)) {
    if (priced.has(keyOf(m))) {
      problems.push(
        `remove_models: ${keyOf(m)} is also priced in items; list it in one or the other`,
      );
    } else if (!previous.has(keyOf(m))) {
      problems.push(
        latest
          ? `remove_models: ${keyOf(m)} is not priced by ${latestName}`
          : `remove_models: ${keyOf(m)} is not priced by any earlier version (this card has none)`,
      );
    }
  }

  const missingModels = uniqueSorted(latest?.models ?? []).filter(
    (m) => !priced.has(keyOf(m)) && !removed.has(keyOf(m)),
  );
  if (missingModels.length > 0) {
    problems.push(
      `missing models priced by ${latestName}: ${missingModels.map(keyOf).join(', ')}; re-list them in items or name them in remove_models (an unlisted model is unknown_model, i.e. not billed)`,
    );
  }

  return problems.length > 0 ? { problems, missingModels } : null;
}
