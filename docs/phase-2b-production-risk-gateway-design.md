# ExnessAI Phase 2B — Production Risk Gateway Design Review

**Status: design and audit only.** This document proposes a production boundary;
it does not implement a risk gateway, execution adapter, account lock, ledger,
approval signer, or broker integration. The repository is not production-ready
for ExnessAI execution.

## Document status update (2026-11-17)

The authoritative policy is `docs/security/exnessai/3.7-R.md`. Historical
evidence citations below are retained, with these superseded statements updated
in place:

- The permitted universe is four instruments: `XAUUSD`, `XAGUSD`, `NASDAQ100`,
  and `EURUSD`. This deployment configures the exact Nasdaq-100 default
  `USTEC`. `NAS100` is an enumerated exact compatibility alias accepted only
  when supplied explicitly; it is never selected automatically. `BTCUSD`,
  `US100`, `NAS100m`, `USTECm`, and all other spellings remain rejected.
  `BTCUSD` remains disabled by default.
- The order-capable `sphere_bot.py` is contained and absent from the repository;
  residual copies use the `.py.disabled` suffix. The direct-order findings in §1
  are historical evidence about that removed file, not a current code path. No
  execution adapter or order path exists in the current repository.
- The $20 daily limit is a configurable design target, inactive by default. The
  $2 cap, mandatory stop, one global position, deterministic fail-closed
  validation, explicit human approval, and Option A are unchanged.

## Current implementation status

**Implemented today (research-only):** read-only market-data validation, a
frozen four-instrument allowlist, the `USTEC` deployment default with explicit
`NAS100` compatibility, deterministic advisory risk checks over caller-supplied
inputs, fail-closed freshness bounds, emergency-policy definitions, and no
broker execution pathway.

**Not implemented today:** broker-authoritative position reconciliation,
verified monetary risk calculation, a durable daily-loss ledger, authenticated
human approvals, a production risk gateway, an execution adapter, and positive
demo-account verification. The advisory risk module is not a production-ready
risk gateway; it cannot enforce its limits against a broker.

The TypeScript research market-data contract copies and freezes its freshness
policy and rejects malformed or oversized values. The reviewed research-only
upper bounds are **30 seconds** for quotes and **15 minutes** for candles.
These bounds keep research observations current and prevent a caller from
widening freshness arbitrarily; they are not broker execution requirements.
The provider status is a closed enum (`OK`, `REJECTED`, `STALE`, `UNAVAILABLE`);
an unknown or missing status fails as `INVALID_PROVIDER_STATUS`, never as usable
data. The service also validates its timeout, clock, and correlation IDs and
reports audit-sink failure as `AUDIT_UNAVAILABLE`.

The Python scanner separately requires explicit tick, candle, and spread limits
and fails closed when they are unset. Its settings validator requires a real
`ScannerSettings`, accepts only the M5 timeframe, and rejects a `None`
normalized-momentum threshold rather than disabling the filter. Both
`run_cycle()` and the diagnostic entry point validate local configuration and
the exact Nasdaq symbol before importing or initializing MT5; invalid
configuration causes zero MT5 calls.

## 1. Scope, evidence, and approved market universe

The approved default instruments are exact canonical broker symbols `XAUUSD`,
`XAGUSD`, `NASDAQ100`, and `EURUSD`. The Nasdaq-100 instrument is one instrument
with two enumerated exact broker spellings. This deployment defaults to
`USTEC`; `NAS100` is an explicit compatibility alias that is never selected
automatically. The operator must still verify which exact spelling the demo
account actually provides. Do not accept other aliases, prefixes, suffixes, or
inferred symbol substitutions. `BTCUSD` remains disabled unless the user
explicitly enables it; it is not in scope for this design by default.

This document uses these evidence labels:

- **Verified repository fact** means source was inspected statically at the
  cited path and line. It does not imply runtime behavior was exercised.
- **Design proposal** means a future implementation requirement, not an
  existing control.
- **Assumption / unresolved** means evidence or a policy decision is still
  needed before implementation or operation.

### Verified repository facts

**Historical evidence note (2026-11-17):** the bullets below describe
`sphere_bot.py` as it existed before containment. The file is now absent from the
repository and its residual copies use the `.py.disabled` suffix. None of these
bullets describes a current code path.

- `docs/phase-2-execution-boundary.md:3-7, 140-151` explicitly describes a
  specification-only boundary, says no production gateway or adapter exists,
  and limits the meaning of reference tests and AST inspection.
- `tests/test_phase2_contract.py:54-81` uses an in-process `threading.Lock` and
  fixture state that only simulates persistence. It is not durable or
  cross-process storage.
- `tests/test_phase2_contract.py:160-185` uses `tick_size`, `tick_value`,
  `contract_size`, `account_to_usd`, and one `execution_cost_per_lot_usd` in an
  explicitly illustrative calculation. `contract_size` is validated but is not
  used in that formula (`:162-175`). The model checks a spread limit in
  `:151-157`, but the illustrative sizing formula does not add spread as a
  separately modeled cost.
- `tests/test_phase2_contract.py:187-242` is test-local approval workflow code.
  It checks demo/session/candidate/economics, reserves its test lock before
  reading positions and ledger, and records a simulated approval. This is not
  production enforcement.
- `tests/test_phase2_contract.py:244-281` now serializes test-local approval
  consumption under the in-memory guard and checks candidate/account/session/
  expiry/revocation/version bindings. The test-local `repr` digest described at
  `:108-111` is not cryptographic authentication.
- `sphere_bot.py:10-47` defines an order-capable `execute_top_trade()` and calls
  `mt5.order_send()` at line 43. It checks only whether the symbol is disabled
  (`:16-18`), sets volume to `max(info.volume_min, RISK_LOT)` (`:32`), and tries
  multiple filling modes (`:27-45`). It does not use a risk gateway or global
  lock. A `None` result proceeds to another `order_send()` attempt; this is an
  unsafe retry if the prior request's outcome is ambiguous. It can also raise
  at `:47` if `res` remains `None`.
- `sphere_bot.py:49-74` initializes MT5 in `main()`, loops, invokes
  `mt5_skill_bridge.py` with `subprocess.check_output()` (`:62`), and calls
  `execute_top_trade()` if legacy `top_market` and `direction` fields appear
  (`:65-68`). It can be launched directly through its `__main__` block
  (`:74-75`). It checks a percentage drawdown from starting balance
  (`MAX_DAILY_LOSS_PCT = 0.035`, `:6-7, 53-60`), not a fixed $20 threshold,
  and does not verify demo-account mode in the inspected flow.
- The current `mt5_skill_bridge.py` returns `CANDIDATES` or `NO_TRADE` with a
  candidate array (`:229-237`) and initializes/shuts down MT5 for scanning
  (`:240-257`). That schema does not match `sphere_bot.py`'s expected
  `scanned_4_markets` status and `top_market` fields (`:65-68`), so this
  particular current scanner output does not satisfy the bot's trigger
  condition. The direct `execute_top_trade()` path remains present and can be
  called by another Python caller or an older/other producer.
- Static search found no direct order-submission call in `mt5_skill_bridge.py`
  or `detect_4_markets.py`; the direct production Python hit was
  `sphere_bot.py:43`. This is a source search, not proof against dynamically
  constructed calls or external launchers.
- `src/agent/tools.ts:112-145` exposes a generic `exec` tool and passes the
  command to `ctx.conway.exec()` after command filters. The general harness
  also exposes shell execution at `src/agent/harnesses/general-harness.ts:104-132`.
  `src/conway/client.ts:107-134` has a local execution branch when
  `sandboxId` is empty and executes the command through `execSync`. Whether the
  deployed runtime uses that local branch, and whether a given policy permits a
  particular Python command, was not established here. Treat it as a possible
  launch surface until verified and constrained.
- The source search did not establish the state of Windows Task Scheduler,
  startup entries, external services, broker-terminal settings, or other host
  launchers. Those require a separate host audit.

## 2. Proposed architecture

```text
Read-only scanner / research / strategy / news agents
             │ candidate data only
             ▼
Candidate intake and deterministic risk gateway
             │ signed, short-lived approval ID
             ▼
Durable approval + account-lock + daily-ledger store
             │ authenticated local IPC; one active adapter owner
             ▼
Isolated MT5 execution adapter (future; only order-submission component)
             │ broker requests and read-only reconciliation
             ▼
Exness demo account → reconciliation records → gateway/store
```

**Design proposal:** Run one privileged, supervised local service as the only
component allowed to access MT5 with trade permission. Agents and scanners send
candidate data to the gateway through a narrowly scoped local IPC endpoint.
The gateway does not expose an `order_send` method. A separate adapter accepts
only approval identifiers and uses the broker API; only that adapter may contain
order-submission calls. The adapter independently verifies approval
authenticity and state before it acts. Do not pass terminal handles, MT5 Python
objects, credentials, or unrestricted shell access to agents.

The former `sphere_bot.py` direct order path has been neutralized by containment
and is absent from the repository; any residual `.py.disabled` copy must not be
executed. Scanner output must remain candidate-only and must not be treated as an
execution instruction.

## 3. Trust boundaries and permissions

| Component | Permitted access | Explicitly denied |
|---|---|---|
| Scanner and research/strategy/news agents | Read market data; produce candidate/evidence payloads | Account mutation, approval creation, execution IPC, broker trade permission |
| Candidate intake | Parse, size-bound, validate candidate schema | Trust scanner validation as authorization; mint approval |
| Risk gateway | Read account/symbol/quote/position/ledger state; calculate deterministic risk; reserve lock; sign and revoke approvals | Submit, modify, or close orders; let an LLM decide a check |
| Approval/lock/ledger store | Durable atomic state under a dedicated service identity | Agent write access; direct user edits while service is running |
| Execution adapter (future) | Consume one approval, submit one request, inspect broker state and reconcile | Create or widen approvals; accept candidate-only requests; blind retry |
| Operator control plane | Explicitly authorize/revoke a bounded demo session; activate optional daily limit | Arbitrary model-generated authorization; unlogged changes |
| Automaton shell / child agents / scheduler | No access to gateway or broker execution capability | Launch or reach the adapter except through a reviewed operator-controlled path |

Windows ACLs should limit the MT5 terminal profile, adapter IPC, database, and
signing-key handle to dedicated service identities. Network egress and process
permissions should be deny-by-default for the adapter host. Do not rely on
prompt text, an agent role label, or a shell command filter as the execution
boundary.

## 4. Candidate and account validation

The gateway must validate every field independently of scanner checks. Require
an immutable, versioned schema with: unique candidate ID; exact canonical symbol
and broker symbol; BUY/SELL direction; source and quote timestamps; executable
entry reference; mandatory stop; optional take profit; strategy/version ID;
bounded evidence references; and validation status. Reject unknown fields if
they could change interpretation, malformed/non-finite/boolean-as-number
values, naive or non-UTC timestamps, future timestamps, stale quotes,
inconsistent prices, duplicate IDs with different content, and oversized
payloads.

Only exact configured mappings for XAUUSD, XAGUSD, NAS100/USTEC, and EURUSD are
permitted. The Nasdaq-100 instrument must resolve from one enumerated exact
broker spelling (`NAS100` or `USTEC`); it is not permanently disabled, and no
prefix, alias, fuzzy lookup, suffix, or silent substitution is permitted. Verify
symbol availability, trade permissions, direction mode, volume rules, tick
size/value, and relevant contract/calculation metadata on every approval cycle.

Demo verification must be positive and fail closed. At minimum, inspect MT5
account metadata to require the broker's explicit demo account type, exact
configured Exness demo server/company identity, and the expected account
identity; do not infer demo from a display name or a user-provided Boolean.
Bind the verified account identity and demo state to the session, approval, and
account-state version. Reject real, contest, unknown, missing, stale, or
conflicting metadata. The exact Exness demo server identifiers and the
authoritative verification procedure remain unresolved and must be confirmed
without exposing credentials.

Operator authorization must be a human-controlled, out-of-band action. A
session has a unique ID, exact account binding, `DEMO_ONLY` mode, narrow scope,
creation time, expiry, revocation state, and audit event. Require explicit
authorization for each bounded run/session; require a separate action to enable
the optional daily threshold. LLMs and agents cannot create, extend, or revoke
operator sessions.

## 5. Approval lifecycle and authentication

**Current limitation:** no approval lifecycle, approval record, signer, or
single-use credential is implemented. The advisory policy returns only
`PENDING_HUMAN_APPROVAL` with `executionPermitted: false`,
`authorization: "NOT_GRANTED"`, and `requiresHumanApproval: true`. That result
must never be described or treated as an authorization. The lifecycle below is a
future design proposal.

1. Gateway validates account/demo state, unexpired operator authorization,
   candidate schema, exact instrument, quote quality, spread, prices, mandatory
   stop, and complete broker economics.
2. Gateway reserves the account-wide lock durably before reading mutable account
   positions or ledger state; it checks those states while holding the
   reservation.
3. Gateway computes conservative risk and volume, verifies the account has no
   open position, verifies ledger health/limit state, then creates an approval
   bound to a candidate digest, symbol, direction, volume, exact stop, account,
   session, quote version, account version, and risk-ledger version.
4. Approval record is committed atomically with the reserved lock. It has a
   cryptographically random unique ID, creation time, short expiry, and
   `ISSUED` status. Any check failure releases a pre-submission reservation
   safely; it must not leave an approval active.
5. Adapter receives only the approval ID over authenticated local IPC. It loads
   the canonical payload and verifies the signature, expiry, revocation,
   account/session, state versions, and single-use state. It rechecks broker
   position and relevant price/metadata immediately before submission.
6. Adapter atomically changes approval from `ISSUED` to `CONSUMED/SUBMITTING`
   and records the request correlation ID before making exactly one submission
   attempt. The one-time transition and lock state share a durable transaction.
7. Broker result moves state to `CONFIRMED`, `REJECTED`, or `UNCERTAIN`. Only
   authoritative reconciliation can release an uncertain reservation.

### Canonicalization and cryptographic integrity

Use a versioned canonical serialization (for example, deterministic CBOR or a
strict canonical JSON profile) with an explicit schema version and domain
separator. Normalize timestamps to UTC with fixed precision; encode monetary
amounts and prices as fixed-point decimal strings or integer ticks rather than
binary floats; reject duplicate keys, unknown critical fields, and alternate
spellings. Include every approval field and bound version in the signed bytes.

**Design proposal:** Sign approvals with an asymmetric scheme such as Ed25519.
Keep the private signing key in a non-exportable Windows CNG/DPAPI-backed key
store accessible only to the gateway service identity. The adapter receives
only the public verification key. Define key ID, rotation, revocation,
backup/recovery, audit, and compromise procedures before rollout. A MAC shared
with the adapter is weaker because the adapter could mint approvals if its
secret were compromised. A signature alone does not stop replay: the durable
approval store must atomically consume each approval ID once and persist
revocations. Do not treat the reference model's `repr` digest as cryptographic
integrity.

Approval expiry should be short and bound to the operator session expiry. Reject
when `now >= approval_expiry` or `now >= session_expiry`. Any account, quote,
spread, symbol metadata, position, ledger, configuration, or session version
change invalidates the approval. Revocation and consumption must serialize in
the same durable store; whichever transaction commits first determines the
result, and revoked approvals cannot be consumed.

## 6. Risk calculation specification

### Fixed policy

**Current advisory limitation (2026-11-20):** the implemented
`src/risk-policy/policy.ts` module does not calculate risk from broker
economics. `plannedRiskUsd` and the open-position count remain caller-supplied
and unverified. Daily-loss policy state is **not** accepted from the agent
payload: it is a separate host-owned argument, and an input carrying
`dailyPnlUsd`, `dailyLossLimitUsd`, `dailyLossLimitActive`, or a nested `config`
is rejected as `CONFIG_INVALID`. The default `$20` limit is inactive and no
durable ledger exists, so any host PnL figure is host-asserted, not
ledger-verified. The module therefore cannot enforce the limits below. It does
validate finite positive risk values, exact approved symbol-to-instrument
mappings, and required execution-denial fields, and it freezes the returned
objects at runtime. It is still a deterministic advisory check only; a frozen
`PENDING_HUMAN_APPROVAL` object is not authenticated authorization.

- Maximum planned loss per entry: **USD 2**, after conservative execution-cost
  assumptions and account-currency conversion.
- Stop loss is mandatory, finite, valid for the direction, submitted with the
  opening request, and confirmed by broker state after fill.
- Round volume down to a broker-valid increment. Never raise volume to the
  broker minimum. Reject if minimum volume exceeds the USD 2 budget, if the
  volume grid is ambiguous, or if any metadata/calculation is unavailable.
- The risk cap is planned risk, not a guaranteed maximum. Gaps, slippage,
  liquidity, rejected stop amendments, and broker execution rules can produce
  greater realized loss.

### Inputs and unresolved broker semantics

For each exact symbol, require verified current broker metadata for price digits,
tick size, loss-side tick value (or a validated broker profit calculator),
contract size, profit and margin currencies, volume min/step/max, permitted
trade mode, and calculation mode. Record metadata source, timestamp, and
version. Missing, stale, zero, non-finite, inconsistent, or unknown semantics
reject approval.

Do not assume `tick_value` is denominated in account currency, is symmetric for
profits and losses, or already incorporates contract size. Verify Exness's
meaning for each symbol and account type. In the reference model,
`contract_size` is required but unused in its formula; multiplying a value that
already represents value-per-tick-per-lot by contract size would double count.
Resolve this from broker documentation and controlled demo calculations before
production sizing.

### Conservative calculation

Preferred implementation is a broker-validated one-lot loss calculation for
the exact symbol, direction, executable entry and stressed exit, plus explicit
costs. If implemented from tick economics, define and validate all units first.
Conceptually:

```text
one_lot_market_loss_account = max(0, -broker_pnl_account(
    exact_symbol, direction, executable_entry, stressed_stop_exit, 1 lot))
one_lot_cost_account = commissions + fees + conservative_slippage_cost
one_lot_total_account = one_lot_market_loss_account + one_lot_cost_account
one_lot_total_usd = conservative_convert_to_usd(one_lot_total_account)
raw_volume = min(2 USD / one_lot_total_usd, broker_volume_max)
volume = floor_to_broker_volume_step(raw_volume)
planned_risk_usd = volume * one_lot_total_usd
```

Use BUY entry at the executable ask and SELL entry at the executable bid. Model
the stop exit using the broker's actual triggering/closing-side rules plus
conservative adverse slippage. If the calculation uses midpoint prices, include
spread explicitly; if executable entry and exit already incorporate spread,
do not count spread again. Configure a maximum spread per exact symbol and
reject when missing, stale, or exceeded. Keep costs in explicit components
(round-trip commission schedule, per-order/volume fees, swap where relevant,
and slippage stress); do not hide them in an unexplained scalar.

If tick value is used instead of a broker calculator, determine whether it is
account-currency per tick per lot or in another currency and whether it is
loss-side. Convert using a fresh, trusted, conservative FX rate in the correct
direction. Verify contract size's role for the symbol's calculation mode; use
it only where the broker formula requires it. Use decimal/integer arithmetic
for volume step rounding and a documented safety buffer for conversion and
cost uncertainty. Reject stale FX rates, unsupported calculation modes, missing
commission schedules, and unbounded slippage assumptions.

The current test-local formula
`((distance / tick_size) * tick_value * account_to_usd + execution_cost_per_lot_usd)`
is only illustrative (`tests/test_phase2_contract.py:170-185`). It does not
define whether `tick_value` is account-currency or USD; does not use
`contract_size`; and does not explicitly include spread, separate commissions,
fees, or a slippage model. It is insufficient as production sizing logic.

### Daily loss ledger

The $20 daily threshold is optional, **inactive by default**, and becomes
enforceable only after a separate explicit operator activation following demo
observation. Below -$20 alone must not enable it. Activation, threshold, account,
effective server-day, operator, and config version must be auditable and
persisted. At or beyond the activated loss threshold, block new approvals and
revoke outstanding entry approvals; do not automatically close existing
positions. The threshold is a new-entry shutdown control, not a guarantee loss
cannot exceed $20.

Maintain an append-only, idempotent ledger for each account and Exness
server-day. Include realized deal P&L, commissions, fees, swaps, and current
floating P&L across all account positions, including manual and other-EA
positions. Convert each item to USD using a fresh trusted rate and documented
conservative convention. Track deposits and withdrawals as external cash flows
separately so they cannot mask trading P&L. Reconcile deal tickets, account
history, balance/equity snapshots, positions, and fees without double-counting.
Persist source IDs, ingestion cursor, source timestamp, conversion quote/version,
calculation version, reconciliation state, and correction history. Determine
day boundary using verified Exness server time and timezone/DST behavior, not
local workstation time.

Missing, corrupt, stale, duplicate-conflicted, or unreconciled ledger state,
unknown server-day boundary, or unavailable conversion blocks new approvals.
Restart recovery must rebuild/reconcile before enabling entries. No automatic
reset at restart or local midnight.

## 7. Durable cross-process position lock and ledger storage

### Proposed mechanism

Use one authoritative local transactional database on the dedicated Windows
host (for example, SQLite on local NTFS with strict ACLs, WAL mode, durable
sync settings, and tested crash behavior). Do not put a SQLite database on a
network share. If execution spans machines, use one authenticated central SQL
service with serializable transactions/row locks instead. A named OS mutex can
be an additional process coordination aid, but it is not the durable source of
truth: it disappears on process exit and cannot represent an uncertain broker
submission by itself.

Store a single account lock row keyed by a stable account identifier, plus an
append-only event journal. Reservation uses one atomic transaction (e.g.
`BEGIN IMMEDIATE`, conditional update/insert, uniqueness constraint): succeed
only if there is no active/reserved/uncertain state, assign an unguessable owner
instance ID and monotonically increasing fencing epoch, record candidate,
process/host identity, state, timestamps, heartbeat/lease, and commit before
reading positions. All gateway/adapter instances use this same store. Give only
the service identity write permission; agents cannot write the lock table.

Suggested states: `FREE`, `RESERVED`, `APPROVAL_ISSUED`, `SUBMITTING`,
`UNCERTAIN`, `POSITION_OPEN`, `RECONCILING`, and `MANUAL_HOLD`. Every transition
is compare-and-swap/transactional against owner ID and fencing epoch. The
adapter must prove current ownership and epoch immediately before a submission.
The gateway checks positions and account/ledger state while its reservation is
held; the adapter performs another account-wide position/order check immediately
before submission.

### Crash recovery and external actors

Use leases/heartbeats for detecting a dead owner, not for automatically freeing
an uncertain trade. A crash in `RESERVED` can be released only after proving the
durable journal never entered `SUBMITTING` and no request could have escaped. A
crash after entering `SUBMITTING`, any timeout/null/disconnect, or an unknown
result moves to `UNCERTAIN`; lease expiry does not release it. On restart, a
reconciler checks broker open positions, active orders, and deal/history records
using request correlation, account, symbol, side, volume, and time window. If
broker history may be delayed or evidence conflicts, remain in `MANUAL_HOLD` and
require operator review. Release only after authoritative evidence proves the
order did not execute and no equivalent position/order exists, or after the
known position is closed and reconciled.

A local database lock cannot prevent a human or unrelated EA from trading
directly through MT5. The final account-wide guarantee therefore requires an
Exness demo account dedicated to this system, no manual trading, removal or
disablement of other EAs, restrictive terminal/account access, and recurring
position reconciliation. If external actors retain independent trading access,
the system can detect conflicts but cannot guarantee a race-free one-position
maximum; this is an unresolved operational risk. A broker-side account-wide
mutex is not assumed to exist.

## 8. Failure handling and threat model

### Approved emergency-response policy: Option A

The approved default is **no automatic emergency position closure**. This is a
design policy only; it does not authorize trading or any position action.

The gateway must enter a locked, fail-closed state if post-fill verification
finds any of the following:

- actual stressed risk exceeds the approved USD 2 planned-risk budget;
- the position's protective stop is missing, incorrect, or cannot be confirmed
  against broker-side state; or
- execution, position identity, filled volume, stop state, or reconciliation
  outcome is uncertain.

While locked, the system must block all new entries, retain the account-wide
execution reservation, revoke or invalidate outstanding entry approvals,
preserve the relevant execution and broker evidence, and alert the operator
immediately through the configured escalation path. Evidence should include
the intent and approval IDs, approved request fields, timestamps, broker
response and identifiers when available, quote and symbol-metadata versions,
position/order/deal snapshots, reconciliation results, and audit events. Do not
include credentials or secrets in the alert or audit record.

The lock is not released merely because a lease expires, a process restarts, or
an alert is acknowledged. Release requires reconciliation that resolves the
broker state and an authorized recovery decision. If closure is chosen, require
explicit human authorization bound to the verified account/server and exact
position; the adapter must validate that authorization and persist a separate
close intent. An ambiguous close outcome remains locked and must be reconciled
before any further close attempt. This policy does not grant automatic stop
modification authority; that would require a separately reviewed and explicitly
authorized policy.

Blocking new entries is distinct from managing an existing position. Under
Option A the system does not automatically close or modify an existing
position. Alerting and locking reduce the chance of compounding exposure but do
not protect an open position or cap its loss. The operator response deadline
and escalation SLA remain unresolved and must be approved before any future
execution authorization.

This approved default supersedes the earlier design language below that
allowed a separately pre-authorized automatic protective action or emergency
flattening. Any future proposal for automatic modification or closure requires
a new, explicit policy decision; it must not be inferred from Option A.

| Threat/failure | Required response |
|---|---|
| Missing/ambiguous demo, symbol, quote, spread, tick, contract, FX, or cost data | Fail closed; no approval or submission; record reason without secrets. |
| Stale quote or quote changes after approval | Invalidate approval; re-evaluate from fresh data. |
| Approval alteration, replay, expiry, revocation, or wrong account/session | Reject atomically; audit event; preserve lock state as appropriate. |
| Daily ledger unavailable or limit activated/reached | Block new entries; revoke outstanding approvals; no automatic close. |
| Competing local process | Database reservation fails; do not inspect-and-then-race outside lock. |
| Manual/other-EA position appears | Reject new entry; reconcile; alert. External actor can still race absent account isolation. |
| Adapter crashes before request | Release only if durable state proves no request could have started. |
| Timeout, null response, disconnect, ambiguous retcode | Mark `UNCERTAIN`, retain lock, reconcile; never blindly retry. |
| Filled order without broker-confirmed SL, incorrect SL, or actual stressed risk above USD 2 | Keep the lock; block new entries; immediately reconcile the exact position and preserve evidence; alert/escalate the operator. No automatic stop modification or close under Option A. Closure requires explicit human authorization bound to the exact reconciled position. |
| Stop state or execution outcome uncertain | Keep the lock and block new entries; preserve evidence and reconcile. Never automatically retry an ambiguous order submission. Any later close attempt requires explicit human authorization and its own durable intent; an ambiguous close is reconciled before further action. |
| Service/database/key compromise | Halt execution, revoke sessions/approvals, isolate host, preserve evidence, rotate/revoke keys only under incident procedure. |
| Generic shell/child agent launches direct bot | Remove launch capability from the execution host and enforce OS/service ACL boundary; code-level policy filters are defense in depth only. |

**Assumptions to validate:** MT5 may return partial or delayed state; broker
history may lag; price gaps can exceed planned risk; stop execution behavior,
commissions, swaps, and symbol calculation modes are broker-specific. A broker
confirmation response is not necessarily proof that a protective SL remains
attached; verify the actual position state after fill and after any modification.

## 9. Implementation sequence and acceptance tests

No execution adapter should be considered until each prior phase passes review.

1. **Contain current paths (completed for the named bots):** inventory host
   tasks/services/startup entries and all process launchers; restrict shell tools
   and child agents from the MT5 host; direct `sphere_bot.py` and
   `apex_gold_agent.py` copies are now absent or use the `.py.disabled` suffix;
   establish dedicated demo-account ownership. No trades.
2. **Define typed contracts/config:** exact symbol map, quote/spread policy,
   risk settings, account/session models, broker metadata schema, UTC/server-day
   convention, and explicit missing-config errors. Add mocked tests only.
3. **Implement candidate-only gateway core:** deterministic validation and
   risk sizing with a pure calculation layer and versioned inputs. No broker
   write API imports. Verify every calculation against broker documentation
   and manually reviewed demo observations (no order placement at this phase).
4. **Implement durable state:** transactional cross-process lock, approval
   store, revocation, idempotent P&L journal, restart/reconciliation state,
   ACLs, key custody and backup/recovery tests. Run multi-process and crash
   fault-injection tests on the target Windows filesystem.
5. **Validate read-only broker observation:** demo account identity, exact
   symbol metadata, quote/cost conversion, history and position reconciliation
   under a separately approved controlled setup. No order submission.
6. **Independent security review:** verify no alternate order path or shell
   reachability, approve emergency policy and account isolation, review threat
   model and recovery evidence. Any future adapter requires separate approval.

### Required acceptance tests before adapter review

- Exact allowlist: XAUUSD/XAGUSD/EURUSD plus exactly one enumerated Nasdaq-100
  spelling (NAS100 or USTEC) accepted; every alias/prefix/suffix/unknown symbol
  and BTCUSD rejected.
- Demo: only exact configured Exness demo account/server passes; real, contest,
  unknown, missing, stale, mismatched, or changed account metadata rejects.
- Operator session: explicit authorization required; wrong account, wrong mode,
  expiry, revocation, replay, scope mismatch, and clock uncertainty reject.
- Candidate schema: malformed, duplicate-conflict, incomplete, oversized,
  non-finite, Boolean-as-number, non-UTC/future/stale timestamps and inconsistent
  quote/stop/TP reject with no uncaught exception.
- Quote/spread: bid/ask validity, exact symbol/time binding, maximum age,
  market-specific spread limit, missing config and changed version all fail
  closed.
- Stop: missing or wrong-side stop rejects; approval binds exact stop. Simulate
  fill with missing/rejected/unconfirmed stop and verify lock retention, halt,
  alert, and no automatic modification or closure under Option A; a close is
  possible only after explicit human authorization bound to the exact position.
- Sizing: independent broker-reviewed examples for each enabled symbol and
  direction; account currencies; tick sizes/values; contract modes; volume
  steps/min/max; commission/fee schedules; spread; slippage; conversion source
  and adverse rates. Prove planned USD risk never exceeds $2, minimum volume
  above budget rejects, and rounding never increases size.
- Position lock: multiple OS processes contend; exactly one reservation wins;
  position checks occur after reservation; all manual/other-EA positions block;
  owner fencing, lease expiry and stale owner recovery behave correctly.
- Daily ledger: inactive by default; activation requires explicit audited
  action; at/over activated $20 blocks new approvals and revokes pending ones;
  realized/floating P&L, commissions, fees, swaps, FX conversion and external
  deposits/withdrawals reconcile idempotently at server-day boundary; restart,
  duplicate events, missing data and corrupt state fail closed.
- Approval integrity: canonical serialization vectors; signature tampering,
  key rotation/revocation, candidate/account/symbol/direction/size/stop/version
  mismatch, expiry, concurrent consume, replay, and revoke-vs-consume race.
- Ambiguous outcomes: timeout/null/disconnect/unknown retcode produces one
  attempt only, durable `UNCERTAIN` state, held lock, and restart reconciliation;
  no blind retry.
- Isolation: scanners/agents cannot import adapter or access signing key/IPC;
  shell, MCP, CLI, heartbeat, scheduler and child-agent launch paths are denied
  by OS/service boundary; static searches and runtime permission tests both
  cover direct, aliased and indirect paths. Document residual limits of static
  analysis.
- Stop-loss confirmation: broker state after fill confirms exact stop price and
  position binding; absence or mismatch triggers the approved emergency
  procedure and blocks all new entries.

## 10. Outstanding questions and unresolved risks

1. What exact Exness demo server/company metadata and account mode fields are
   authoritative for positive demo verification? Which exact account is
   dedicated to this service?
2. Which exact broker symbol metadata semantics apply to each instrument,
   especially loss-side tick value, profit currency, contract size, and
   calculation mode? The Nasdaq-100 default `USTEC` remains subject to
   broker-symbol verification before any future execution use.
3. What are the actual per-symbol spread ceilings, quote freshness bounds,
   slippage stress, commission/fee schedules, and conversion source policy?
   They must be explicit, reviewed settings; none should be invented as a
   permissive default.
4. What Exness server timezone/DST rule defines the daily P&L boundary, and what
   is the authoritative source for commissions, fees, swaps, deposits, and
   withdrawals?
5. Who may activate the optional $20 limit after demo observation, and what
   observation period/evidence is required? Threshold activation is not part of
   the default behavior.
6. Option A is the approved default: no automatic closure; lock new entries,
   preserve evidence, alert, and require explicit human authorization to close
   an exact reconciled position. What operator response deadline and escalation
   SLA will apply? Is any future automatic protective modification or closure
   policy to be proposed separately? Neither is authorized by this document. A
   system cannot guarantee a safe result if the broker rejects a protective
   action or an explicitly authorized close.
7. Is the execution host/account truly exclusive, including manual terminal
   use and other EAs? Without this, a database lock cannot guarantee one
   account-wide position against external actors.
8. Will state remain on one Windows host/local NTFS or require a central service?
   What are recovery point, backup, key loss, disk failure, and operator
   availability requirements?
9. Does the production Automaton runtime use a non-empty remote sandbox ID, or
   can its generic shell reach the local host? Which MCP/CLI/heartbeat/task
   identities can invoke shell tools? Host-level scheduled launch surfaces
   remain unaudited in this review.
10. **Resolved by containment:** `sphere_bot.py` and `apex_gold_agent.py` are
    absent from the repository; residual copies use the `.py.disabled` suffix.
    A future adapter must still be reviewed against duplicate order-capable code
    and any external launcher.

### Final assessment

The Phase 2 document and tests describe requirements and a test-only model, not
production controls. The previously order-capable `sphere_bot.py` is contained
and absent from the repository; generic shell execution still creates a
potential launch surface whose active local/remote scope is not fully verified.
Resolve that surface, broker-specific economics, account isolation, and durable
state decisions before any execution adapter is proposed. This review does not
establish production readiness.
