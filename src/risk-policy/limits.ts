/**
 * Shared, dependency-free risk limits.
 *
 * This module imports nothing. It is the single authoritative definition of
 * both constants, so `risk-policy/policy.ts` and
 * `research-contract/contract.ts` can depend on it in the same direction
 * without an import cycle.
 *
 * Values are unchanged from their original definitions. Neither is a
 * permissive configuration value.
 */

/** Maximum planned risk per trade, in USD. */
export const MAX_PLANNED_RISK_USD = 2;

/** Minimum reward-to-risk ratio required by the risk policy. */
export const MIN_REWARD_RISK = 1.5 as const;
