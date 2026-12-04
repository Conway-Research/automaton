import {
  ACTIONABLE_SCORE_THRESHOLD,
  INSTRUMENT_ORDER,
  MAX_TOTAL_SCORE,
  SCORE_SUBSCORE_MAX,
  SCORE_SUBSCORE_MIN,
  SCORE_WEIGHTS,
  type ResearchCandidateInput,
  type ResearchScorecard,
} from "./contract.js";

const SCORE_KEYS = Object.keys(SCORE_WEIGHTS) as Array<keyof typeof SCORE_WEIGHTS>;

export function isValidScorecard(value: unknown): value is ResearchScorecard {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== SCORE_KEYS.length || keys.some((key) => !SCORE_KEYS.includes(key as keyof typeof SCORE_WEIGHTS))) return false;
  return SCORE_KEYS.every((key) => {
    const score = (value as Record<string, unknown>)[key];
    return typeof score === "number" && Number.isInteger(score)
      && score >= SCORE_SUBSCORE_MIN && score <= SCORE_SUBSCORE_MAX;
  });
}

/** Integer-only weighted score. Invalid shape or fractional/out-of-range inputs throw. */
export function computeTotalScore(scorecard: ResearchScorecard): number {
  if (!isValidScorecard(scorecard)) throw new RangeError("R_SCORE_INVALID");
  const total = SCORE_KEYS.reduce((sum, key) => sum + scorecard[key] * SCORE_WEIGHTS[key], 0);
  if (!Number.isInteger(total) || total < 0 || total > MAX_TOTAL_SCORE) {
    throw new RangeError("R_SCORE_INVALID");
  }
  return total;
}

/**
 * Pure scoring and ranking helpers. Candidate tiers are produced only by
 * `evaluateCandidateRun` in `validation.ts`; this module deliberately exports
 * no actionability predicate.
 */
export function isActionableScore(score: unknown): score is number {
  return typeof score === "number" && Number.isInteger(score)
    && score >= ACTIONABLE_SCORE_THRESHOLD && score <= MAX_TOTAL_SCORE;
}

function compareDescending(a: number, b: number): number {
  return a === b ? 0 : a > b ? -1 : 1;
}

/** Negative means `a` ranks ahead of `b`; ordering has no time or locale dependency. */
export function compareCandidates(a: ResearchCandidateInput, b: ResearchCandidateInput): number {
  let byStopAndRR = 0;
  let byDataQuality = 0;
  try { byStopAndRR = compareDescending(a.scorecard.stopAndRR, b.scorecard.stopAndRR); } catch { /* invalid values rank last */ }
  try { byDataQuality = compareDescending(a.scorecard.dataQuality, b.scorecard.dataQuality); } catch { /* invalid values rank last */ }
  if (byStopAndRR !== 0) return byStopAndRR;
  if (byDataQuality !== 0) return byDataQuality;

  const riskA = Number.isSafeInteger(a.plannedRiskCents) && a.plannedRiskCents >= 0 ? a.plannedRiskCents : Number.MAX_SAFE_INTEGER;
  const riskB = Number.isSafeInteger(b.plannedRiskCents) && b.plannedRiskCents >= 0 ? b.plannedRiskCents : Number.MAX_SAFE_INTEGER;
  if (riskA !== riskB) return riskA < riskB ? -1 : 1;

  const orderA = INSTRUMENT_ORDER.indexOf(a.instrumentId);
  const orderB = INSTRUMENT_ORDER.indexOf(b.instrumentId);
  if (orderA !== orderB) return (orderA < 0 ? Number.MAX_SAFE_INTEGER : orderA) < (orderB < 0 ? Number.MAX_SAFE_INTEGER : orderB) ? -1 : 1;
  const idA = typeof a.candidateId === "string" ? a.candidateId : "";
  const idB = typeof b.candidateId === "string" ? b.candidateId : "";
  return idA === idB ? 0 : idA < idB ? -1 : 1;
}

