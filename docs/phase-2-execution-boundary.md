# Phase 2 — Candidate and Execution Boundary Contract

**Status: specification only.** No risk gateway, execution adapter, account lock,
ledger, authorization service, or order path is implemented by this document.
The mocked tests under `tests/test_phase2_contract.py` exercise a test-only
reference model. They do not prove that the current production application
enforces any requirement in this contract.

## Document status update (2026-11-17)

The authoritative policy is `docs/security/exnessai/3.7-R.md`. Since this
specification was written:

- The permitted universe is four instruments: `XAUUSD`, `XAGUSD`, `NASDAQ100`
  (one Nasdaq-100 instrument), and `EURUSD`. This deployment configures the
  exact Nasdaq-100 default `USTEC`. `NAS100` remains an enumerated exact
  compatibility alias that is accepted only when supplied explicitly; it is
  never selected automatically. `BTCUSD`, `US100`, `NAS100m`, `USTECm`, and all
  other spellings remain rejected. `BTCUSD` remains disabled by default.
- The order-capable `sphere_bot.py` and `apex_gold_agent.py` are contained and
  absent from the repository; residual copies use the non-executable
  `.py.disabled` suffix. No execution adapter or order path exists.
- `tests/test_phase2_contract.py` no longer parses a bot file. Its static
  inventory asserts that no order-capable root script exists.
- The $20 daily-loss limit remains a configurable design target that is inactive
  by default. The $2 planned-risk cap, mandatory stop, one-global-position
  maximum, deterministic fail-closed validation, explicit human approval, and
  Option A emergency policy are unchanged.

## Implemented today versus not implemented

**Implemented today (research-only):**

- Read-only market-data request validation with structural validity distinct
  from data usability.
- An explicit provider-status whitelist (`OK`, `REJECTED`, `STALE`,
  `UNAVAILABLE`); unknown or missing statuses fail with
  `INVALID_PROVIDER_STATUS` and never expose quote or candle payloads.
- Runtime response validation for schema, request ID, timestamps, finite
  numbers, freshness, enum values, error codes, quotes, metadata, and candle
  series. Responses are sanitized to approved fields only.
- Service-boundary validation of timeout, injected clock, and correlation IDs.
  An audit-sink failure returns `AUDIT_UNAVAILABLE`; it is never treated as a
  successful record.
- A four-instrument allowlist with frozen TypeScript definitions and fail-closed
  Python universe validation.
- Python scanner preflight that validates settings, the selected Nasdaq symbol,
  and the approved universe before importing or initializing MT5.
- A default Nasdaq-100 broker symbol of `USTEC`, with `NAS100` as an explicit
  exact compatibility alias.
- Deterministic, advisory risk checks using caller-supplied inputs, with runtime
  validation and frozen approval/rejection objects.
- Fail-closed handling for malformed, missing, stale, or unapproved data.
- Emergency-policy definitions that block entries, lock the gateway, preserve
  evidence, alert the operator, and require human authorization before closing.
- No broker execution pathway, order submission, order modification, automatic
  closing, or automatic retry.

**Not implemented today:**

- Broker-authoritative position reconciliation.
- Verified monetary risk calculation from broker contract economics.
- A durable daily-loss ledger.
- Authenticated, short-lived, single-use human approval records.
- A production risk gateway or execution adapter.
- Demo-account identity verification.
- Candidate quote/source timestamp and provenance binding in the policy module.

The current `src/risk-policy/policy.ts` is an advisory calculator, not a trusted
production gateway. Its `plannedRiskUsd`, `openPositions`, and daily P&L inputs
are supplied by the caller and are not independently verified. A
`PENDING_HUMAN_APPROVAL` result is not an authorization and contains no
approval credential.

## Freshness policy

The TypeScript market-data contract copies and freezes the caller-supplied
freshness policy and rejects malformed, negative, non-finite, or oversized
values. The reviewed research-only upper bounds are:

- Quote maximum age: **30 seconds**.
- Candle maximum age: **15 minutes**.

The quote bound keeps research observations reasonably current without implying
execution readiness. The candle bound accommodates completed M15 research
candles and the scanner's reviewed 10-minute candle-age limit with margin while
preventing an untrusted caller from widening freshness to effectively
"never stale". These are research-data bounds, not broker execution rules.

## Response validation and service boundary

The TypeScript validator treats the provider status as a closed enum. Only
`OK`, `REJECTED`, `STALE`, and `UNAVAILABLE` are recognized. A missing or
unknown status is `INVALID_PROVIDER_STATUS`, never `OK`, and cannot produce
usable market data.

Structural validity is separate from usability. A well-formed non-OK response is
`valid: true, usable: false`, carries no quote, metadata, or candle payload, and
is returned only as an error report. Malformed timestamps (including impossible
calendar dates), non-finite numbers, invalid freshness, invalid enum values,
malformed error codes, and operation-specific payloads that do not match the
declared schema are rejected.

`ReadOnlyMarketDataService` validates `requestTimeoutMs` at construction (finite
safe integer, 1–30,000 ms), validates the injected clock result, and validates
generated correlation IDs as non-empty bounded strings. One clock reading is used
for a response and the audit events derived from it where practical. An audit
sink failure raises `AUDIT_UNAVAILABLE`; the service does not report a delivered
response when the audit record was not written.

## Python scanner preflight

`mt5_skill_bridge.run_cycle()` and `detect_4_markets.main()` validate local
configuration before importing or initializing MT5. The order is settings (where
applicable), Nasdaq symbol, approved instrument universe, and only then MT5.
Invalid configuration returns a `CONFIG_ERROR` (or diagnostic `ERROR`) with zero
MT5 calls.

`validate_settings()` requires a real `ScannerSettings` instance. Unset tick,
candle, spread, and normalized-momentum thresholds fail closed. `None` is
rejected for `min_normalized_momentum` because the strategy compares it directly;
it is not a way to disable the filter. The only supported scanner timeframe is
M5 (`5`). Candle count retains its reviewed minimum of 14. Symbol-name
collections must be iterables of non-empty strings; strings and bytes are not
accepted as collections, and malformed entries are rejected without prefix,
fuzzy, or alias substitution.

## A. `MarketCandidate`

A candidate is immutable research data, never an instruction or authorization.
The proposed typed record contains:

| Field | Contract |
|---|---|
| `candidate_id` | Unique opaque ID; duplicate IDs with different content reject. |
| `symbol` | Exact symbol only: `XAUUSD`, `XAGUSD`, `NAS100`/`USTEC` (one Nasdaq-100 instrument), or `EURUSD`. |
| `direction` | Exactly `BUY` or `SELL`. |
| `source_timestamp` | UTC timestamp of the strategy/source observation. |
| `quote_timestamp` | UTC timestamp associated with the entry reference quote. |
| `entry_price` | Finite positive price from the referenced quote. |
| `stop_loss` | Finite positive protective stop on the loss side of entry. |
| `take_profit` | Optional finite positive price; if supplied, on the profit side. |
| `strategy_id` | Non-empty source/version identifier, treated as untrusted metadata. |
| `evidence` | Immutable, size-bounded evidence and measurement references. |
| `validation_status` | Scanner result only; cannot assert authorization. |

The Nasdaq-100 instrument is permitted. This deployment's default exact broker
spelling is `USTEC`; `NAS100` is an explicit compatibility alias only and must
never be selected automatically. Any suffix, other alias, prefix, or spelling
(`US100`, `NAS100m`, `USTECm`) rejects. BTC is outside this contract and remains
disabled. No alias, fuzzy match, prefix match, or silent substitution is
allowed. The gateway independently rechecks schema, symbol, quote freshness,
spread and price/stop consistency; scanner validation is not trusted as a safety
decision. Missing, malformed, stale, internally inconsistent or unrecognized
data rejects. A candidate never contains an approval token or calls an execution
interface.

**Current limitation:** the advisory risk module does not yet carry or verify
source/quote timestamps, a quote version, evidence digests, or other candidate
provenance. A future gateway must bind those fields before approval.

## B. `ExecutionApproval`

Only the deterministic risk gateway can mint an approval after all required
checks pass. A proposed immutable, single-use record binds:

- unique approval ID and creation/expiry timestamps;
- exact candidate ID and cryptographic digest of canonical immutable candidate
  contents. A test-local `repr` digest is only an equality binding, not
  cryptographic verification, an authenticated signature or production
  tamper-proofing; production needs reviewed canonical serialization and an
  authenticated integrity mechanism with defined key custody and rotation;
- exact symbol, direction, approved volume and stop-loss price;
- maximum permitted monetary risk (at most USD 2 planned risk);
- account identity and verified demo status;
- operator session authorization ID and its expiry;
- relevant quote/account/risk-state version identifiers.

Approvals are short-lived, non-transferable, single-use and atomically recorded.
Missing, expired, duplicated, revoked, replayed or altered approvals reject.
Any relevant quote, account, risk, candidate, or authorization change invalidates
the approval and requires a new gateway evaluation. LLMs, scanners, research,
news and strategy agents cannot create, edit, extend, or revoke approvals.

**Current limitation:** this approval record is not implemented. The advisory
policy returns only `PENDING_HUMAN_APPROVAL` with `executionPermitted: false`,
`authorization: "NOT_GRANTED"`, and `requiresHumanApproval: true`. It is not an
authenticated approval, has no identifier, expiry, revocation, account binding,
candidate digest, or single-use consumption. A future execution gateway would
need a separate authenticated, short-lived, single-use approval mechanism bound
to the exact candidate, demo account, session, and broker/risk state versions.

## C. Deterministic risk-gateway contract

The gateway must run these checks in this order and fail closed at any step:

1. Account connection and positive demo-account verification.
2. Explicit operator session authorization; verify not expired or revoked.
3. Candidate schema and exact enabled-symbol validation.
4. Configured quote freshness and spread limits; verify both are satisfied.
5. Entry price, stop-loss, and take-profit direction/validity; a missing or
   direction-invalid take-profit rejects.
6. Broker symbol metadata and contract economics.
7. Calculate risk-based volume from actual stop distance and broker economics.
8. Ensure planned risk is no more than USD 2.
9. Round volume down to broker step; enforce min/max and reject when the minimum
   volume exceeds the risk budget. Never raise volume to minimum automatically.
10. Reserve the persistent account-wide lock before reading mutable position or
    account/ledger state.
11. While holding the reservation, verify no account position (including
    manual/other-EA positions) and validate persistent daily-ledger health and
    remaining configured daily risk.
12. Create, bind and persist the approval atomically with the reservation. On
    rejection before possible submission, release the reservation safely.

Every exception, timeout, missing setting/data, ambiguous state or failed check
rejects approval. Safety limits must be explicit; no permissive fallback values.
The gateway is not implemented in this phase.

## D. Risk limits and daily ledger

- Maximum planned risk per trade: **USD 2**.
- Planned daily loss threshold: **USD 20**, configurable but **inactive by
  default**. Enforce it only after separate explicit activation following demo
  observation. P&L below -$20 alone must not activate the threshold.
- Daily P&L includes realized and floating P&L, commissions, fees, swaps and
  account-currency conversion using a trusted, fresh conversion source.
- Production risk sizing must conservatively include account-currency
  conversion, spread, expected slippage, commissions, fees and other execution
  costs. Test-model arithmetic is illustrative, not a production risk formula.
- Deposits and withdrawals are tracked and reconciled separately; they must not
  mask trading P&L.
- Reaching an activated limit blocks new entries and revokes outstanding entry
  approvals. It does not automatically close existing positions. Any close
  action needs separate authorization.
- Ledger state is durable across restarts and must be reconciled before new
  approvals. Missing, corrupt, stale or unreconciled state blocks entries.
- The $20 threshold is a new-entry shutdown trigger, not a guarantee that losses
  cannot exceed $20.

**Current implementation limitation:** none of the durable-ledger or
broker-authoritative requirements in this section is implemented. The daily-loss
policy is host-owned state, passed to `evaluateRiskPolicy` as a separate
argument rather than through the agent-supplied candidate/portfolio payload. An
agent payload that carries `dailyPnlUsd`, `dailyLossLimitUsd`,
`dailyLossLimitActive`, or a nested `config` holding those fields is rejected as
`CONFIG_INVALID`. Agent input can neither supply nor disable the control.

That separation is structural — separate arguments in one process — not a
cryptographic or process-isolated trust boundary. The default host policy is
inactive; the $20 threshold is a design reference, not an activated demo limit.
No durable daily-loss ledger exists, and the host-supplied PnL figure is a single
unverified snapshot, not account-wide proof. Nothing here reconciles broker P&L
or enforces the threshold independently, so these values are suitable only for
research and review, not as a production risk gateway.

**Reward-to-risk is a gross price ratio.** The advisory policy computes
`rewardRisk` from validated entry, stop-loss and take-profit prices only
(`|target - entry| / |entry - stop|`, mirrored for SELL) and rejects a value
below the 1.5 minimum with `REWARD_RISK_TOO_LOW`. The approval request labels
that value with `rewardRiskBasis: "GROSS_PRICE_ONLY_UNVERIFIED_ECONOMICS"`. It is
a preliminary, informational metric: it is **not** net reward-to-risk. Entry is
not bound to an executable bid/ask, and the ratio includes no spread,
commission, fee, swap, financing, slippage or account-currency conversion. The
approved minimum net R:R of 1.5, and the net-risk and net-reward requirements,
remain unimplemented until an approved economics and cost model exists; a
`PENDING_HUMAN_APPROVAL` carrying a gross ratio does not satisfy them.

## E. Global position lock

There is one maximum active position across the entire account, including
manual trades and other EAs. A process-local Boolean or mutex is insufficient.
The future design must use a durable OS-level named mutex or a dedicated lock
service/database transaction that all execution-capable processes share. It
must reserve the account before reading positions or mutable account/ledger
state, inspect those states while holding the reservation, serialize competing
approvals, and define lease ownership, crash recovery and operator
reconciliation. If approval fails before an ambiguous submission, release the
reservation safely; if execution may have occurred, preserve it through
reconciliation. Recheck broker state immediately before any future submission
because a manual trade can occur outside the gateway.

An ambiguous result or timeout keeps the reservation held and blocks new entries
until broker orders, positions and deal history are reconciled. Restart recovery
must recover the lock/uncertain state rather than treating it as free.

## F. Future execution-adapter boundary

No adapter is implemented here. In the future, only the isolated adapter module
may contain order-submission functionality. It accepts a valid single-use
approval, independently verifies the approval signature/binding, expiry,
revocation, account, candidate digest, symbol, direction, size and stop, then
atomically consumes it before a single submission attempt.

The adapter reconciles broker response and resulting position state. A timeout,
null result, disconnect or ambiguous response is potentially executed: retain
the account lock, mark execution uncertain, reconcile broker state, and never
blindly retry. Retry is permitted only after authoritative evidence proves the
previous request did not execute and no equivalent order exists. Scanner, LLM,
research, news and strategy components have no adapter import, IPC permission,
credential, shell route or other order-submission path.

## Current implementation boundary

The repository contains read-only market-data/scanner components and a
deterministic, non-executing advisory risk-policy module; no production risk
gateway or execution adapter exists. The risk module is a calculator over
caller-supplied state, not a trusted gateway, and the emergency response is
advisory until a real trusted gateway exists. The module validates finite
positive monetary inputs, exact approved symbol mappings, and freezes its
returned objects, but a frozen `PENDING_HUMAN_APPROVAL` value is not
authenticated authorization: it does not verify broker positions, monetary
risk, demo-account status, or a durable daily ledger. The previously order-capable `sphere_bot.py` and
`apex_gold_agent.py` are contained and absent; residual copies use the
`.py.disabled` suffix and must not be executed. The read-only Python scanner and
diagnostic never call an order API. The test-local thread lock exercises only
same-process serialization; it does not prove cross-process safety. Static AST
checks inspect the scanner, diagnostic, universe and configuration modules for
direct order calls, direct import aliases and simple local function aliases. They
cannot prove absence of dynamic dispatch, reflection, indirect imports,
subprocess execution, native calls, obfuscation or external launch paths. Do not
connect the scanner to any execution component or interpret a candidate as
permission to trade.
