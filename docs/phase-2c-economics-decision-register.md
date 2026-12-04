# ExnessAI Phase 2C — Economics Specification Decision Register

**Status: partially approved decision register.** This document records decisions
that have been approved by the operator, proposals that remain under review, and
evidence that must be obtained before ExnessAI can define or implement
broker-grounded instrument economics, verified monetary risk, or net
reward-to-risk. Approval of a decision here is **policy approval only**: it does
not implement any capability and does not change any existing behaviour.

**Recording an approved decision does not approve its implementation. No
economics specification, calculator, coordinator service, gateway, evidence
store, or execution capability is implemented or authorized by this document.**

---

## 1. Document control and status

| Field | Value |
|---|---|
| Document | `docs/phase-2c-economics-decision-register.md` |
| Scope | ExnessAI Scope 1F — Economics Specification Decision Register (parent scope) |
| Classification | Specification and documentation only |
| Repository baseline | Working tree, branch `main` at `d8f8168` (27 modified tracked files, 78 untracked; all ExnessAI modules untracked) |
| Source review | Scope 1E economics investigation, rechecked against the current tree |
| Refinement | Scope 1F.1 — documentation-only refinement of the Scope 1F register (evidence roles, slippage evidence/policy, executable sides, FX rules, audit persistence, precision, snapshot skew, margin classification, gross-only information, `ECONOMICS_CERTIFIED` label) |
| Implementation status | None. Approved decisions are policy only; no calculator, separate coordinator service, gateway, evidence store, or execution path exists |
| Approval status | Partially approved. A-1–A-8, E-9–E-12, E-14A, and R-1–R-4 are approved policy. E-1–E-8, E-13, and E-14B remain `BLOCKED_PENDING_EVIDENCE`. No approval enables implementation |
| Batch 1 remediation | Documentation-only reconciliation of operator-approved decisions into this register (2026-11-20). No source, test, dependency, configuration, permission, or broker access changed |
| Supersedes | Nothing |
| Related documents | `docs/phase-2-execution-boundary.md`, `docs/phase-2b-production-risk-gateway-design.md`, `docs/phase-3/3.0-contract-freeze.md`, `docs/phase-3/3.1-coordinator-foundation.md`, `docs/security/exnessai/3.7-R.md` |

### 1.1 Status vocabulary

| Label | Meaning |
|---|---|
| `IMPLEMENTED` | The behaviour exists in the current working tree and was statically observed |
| `APPROVED_EXISTING` | Already approved in an earlier scope; restated here without change |
| `APPROVED` | Approved by the operator as policy on 2026-11-20 (Batch 1). Approval is not implementation and grants no execution authority |
| `PROPOSED` | A concrete proposal awaiting user approval; not in force |
| `BLOCKED_PENDING_EVIDENCE` | Cannot be decided safely without broker/account evidence |
| `UNRESOLVED` | The question is identified but neither decided nor safely proposable yet |
| `EVIDENCE_MISSING` | The referenced authoritative artefact is absent from the repository |

### 1.2 Change control for this document

Any future edit that changes a decision status, a proposed value, or an
acceptance criterion must record the approver, date, and the evidence reference
that justified the change. A document edit alone never enables code.

The approvals recorded by Batch 1 on 2026-11-20 were granted by the operator in
the Scope 1F.3 reconciliation instruction of the same date. That instruction is
the evidence reference for each approval recorded in §14.6. No approver name,
broker value, numerical tolerance, or technical specification is invented here.

### 1.3 Approved architectural policy

The following two architecture decisions are approved policy. They are recorded
here without change. Neither is implemented, and neither grants execution
authority.

| ID | Approved decision | Status |
|---|---|---|
| DEC-A | **Option B — separate trusted services with one coordinator.** The architecture must demonstrate OS/process isolation, authenticated IPC, fencing, coordinator failure and recovery handling, protection against conflicting/delayed/duplicated/replayed messages, clear execution-authority ownership, and independently verifiable guarantees. Running components in separate processes does not by itself establish isolation | `APPROVED` (policy only; not implemented) |
| DEC-B | **Option B — freeze-level constraints are execution-readiness checks only.** Economics certification may succeed when all economic certification requirements are met, but order submission remains blocked until execution readiness is independently verified. Economic validity is not execution permission | `APPROVED` (policy only; not implemented) |

Phase 3.1 remains an Option A in-process foundation and does not implement DEC-A
(see §12.5). No isolation, IPC authentication, fencing, coordinator recovery, or
replay protection is claimed to exist.

---

## 2. Purpose and scope

### 2.1 Purpose

Convert the Scope 1E findings into individually reviewable decisions covering:

- broker-verified instrument specifications;
- executable entry and exit pricing;
- conservative, volume-aware monetary risk;
- net reward-to-risk;
- account-currency conversion;
- freshness and snapshot consistency;
- evidence provenance and rejection behaviour.

### 2.2 In scope

- Architecture-level decisions that can be approved without inventing broker
  values (Group A).
- Broker/account evidence-dependent decisions E-1 through E-14B (Group B).
- The four mandatory refinements R-1 through R-4.
- Future certification conditions, outcome states, dependencies, and the
  approval checklist.

### 2.3 Out of scope

- Any source-code, test, or contract change.
- Any economics calculation or prototype.
- Any edit to an existing document.
- Any broker, MT5, account, credential, or external-service interaction.
- Any execution, authorization, live-trading, or gateway capability.

---

## 3. Evidence and terminology conventions

### 3.1 Evidence labels

| Label | Definition | May certify risk or net R:R? |
|---|---|---|
| **Verified repository fact** | Statically observed in the current working tree at the cited path | Not applicable |
| **Approved existing decision** | Recorded as approved in an earlier scope (e.g. D-16) | Only within its stated limits |
| **Approved decision (policy)** | Approved by the operator on 2026-11-20; policy only, not implementation | Only as an approved classification, never as broker evidence |
| **Proposed decision** | A recommendation in this register awaiting approval | No |
| **Broker/account evidence** | Data that must be retrieved from an authenticated broker context under a separately approved read-only procedure | Only when classified `BROKER_VERIFIED` for a broker-derived fact |
| **Project-approved parameter** | A modelling or risk-policy parameter approved through the project's decision process (e.g. a stress assumption), not a broker observation | Only as an approved modelling input, under its recorded approval and applicability |
| **Assumption / unresolved** | No evidence; must not enter a certification calculation | No |

### 3.2 Data evidence classes

Three things must be distinguished: the **role** of the parameter, its **source
class**, and its **consistency state**. Source class alone is not sufficient, and
a single "operator-configured" label must not collapse two very different kinds
of input.

#### 3.2.1 Parameter roles

| Role | Examples | Requirement to participate in certification |
|---|---|---|
| **Broker-derived economic fact** | Contract size, tick size, tick value, volume constraints, commission schedule, swap terms, account currency, instrument calculation mode | An authoritative broker source; source class `BROKER_VERIFIED` and consistency `CONSISTENT` |
| **Project-controlled policy or modelling parameter** | Approved slippage stress, spread ceilings, freshness limits, maximum timestamp skew, conservative rounding rules, safety buffers | Explicit project approval, a version, defined applicability, and traceable provenance; source class `PROJECT_APPROVED` and consistency `CONSISTENT` |

A project parameter is not a broker fact and must never be labelled
`BROKER_VERIFIED`. Where the approved methodology requires it, a project
parameter may participate in certification without being misrepresented as a
broker observation. "Project-approved" means approved through this register's
decision process, not merely configured on a machine.

#### 3.2.2 Source classes

| Class | Definition |
|---|---|
| `BROKER_VERIFIED` | Retrieved from the authenticated broker context for the exact account/server/symbol and bound to a retrieval record |
| `PROJECT_APPROVED` | A project policy or modelling parameter approved under a recorded decision, with version, applicability, and owner; never a broker fact |
| `OPERATOR_CONFIGURED` | Entered or selected by an operator but not yet approved as a project parameter or verified as a broker fact; estimate-only until promoted by the relevant decision |
| `ASSUMED` | No recorded source; never usable in certification |
| `UNKNOWN` | Not established |

#### 3.2.3 Consistency state (aligned with `src/exnessai-coordinator/types.ts`)

| State | Definition |
|---|---|
| `CONSISTENT` | Mutually consistent and within its approved validity window |
| `STALE` | Exists but is outside its approved validity window |
| `CONFLICTING` | Two or more authoritative sources disagree |
| `UNKNOWN` | Cannot be established |
| `UNAVAILABLE` | Source cannot be reached or returned no usable value |

#### 3.2.4 Certification rule

| Role | Certifiable source class | Anything else |
|---|---|---|
| Broker-derived fact | `BROKER_VERIFIED` + `CONSISTENT` | `OPERATOR_CONFIGURED`, `ASSUMED`, or `UNKNOWN` is at most `ESTIMATE_ONLY` |
| Project parameter | `PROJECT_APPROVED` + `CONSISTENT`, within its recorded applicability and version | `OPERATOR_CONFIGURED` is a proposal, not certification-grade, until approved and reclassified |

`OPERATOR_CONFIGURED` is therefore **not automatically** an `ESTIMATE_ONLY`
outcome for the whole calculation. Its effect depends on the parameter's role
and approval status: an operator-configured broker fact is an estimate, while an
operator-configured project parameter becomes certification-grade only when the
relevant decision promotes it to `PROJECT_APPROVED`. No promotion is implied by
this document, and missing provenance is itself a rejection reason.

### 3.3 Terminology

| Term | Definition for this register |
|---|---|
| Instrument specification | The broker's per-symbol trading parameters (tick, contract, volume grid, calculation mode, currencies, constraints) |
| Point | The smallest price display increment reported as `metadata.point`; not assumed equal to tick size |
| Tick size | The broker's price increment used by its P&L formula |
| Tick value | The broker's monetary value of one tick for one lot; currency and directionality must be verified |
| Contract size | The broker's lot definition; its role depends on the calculation mode |
| Calculation mode | The broker's formula family for a symbol (FX, CFD, futures-style, etc.) |
| Executable price | The side of the quote at which an order would transact now (Ask for BUY, Bid for SELL) |
| Spread | `ask − bid`; already embedded in executable prices |
| Slippage | Adverse difference between an assumed price and a realised fill; always an estimate or stress bound |
| Commission | A broker charge per volume and/or per order, often per side or round turn |
| Fee | Any other broker charge (per order, conversion, inactivity, minimum) |
| Swap / financing | A holding charge or credit applied according to the broker's schedule and server day |
| Profit currency | The currency in which a symbol's P&L accrues |
| Account currency | The currency of the trading account |
| FX conversion | Conversion from profit/account currency to USD for the `$2` cap |
| Gross R:R | Directional reward distance divided by directional risk distance, price-only; defined in §3.3.1 |
| Net R:R | `net potential reward / net potential loss`, in USD, after all applicable costs and conversion |
| Planned risk | A conservative **model** of loss under approved stressed assumptions |
| Realised loss | The actual account loss after execution |
| Decision snapshot | One coherent set of account, symbol, quote, cost, FX, and policy inputs with matching identity, per-input timestamps, and a consistency result |
| Certification | The determination that all approved **economics** certification conditions are satisfied for one candidate; it does not authorize, approve, or prove execution readiness |

#### 3.3.1 Gross price-only reward-to-risk

For a validated direction, entry `E`, stop `S`, and take-profit `T`:

```text
rewardDistance = BUY ? (T - E) : (E - T)
riskDistance   = BUY ? (E - S) : (S - E)
grossRR        = rewardDistance / riskDistance
```

A valid BUY has `T > E > S`; a valid SELL has `T < E < S`; both distances are
therefore strictly positive. The ratio uses prices only and is computed
**before** spread, commission, fees, swap, financing, slippage,
volume-dependent costs, and currency conversion. It is informational: it is not
net R:R and it is not verified monetary risk.

Direction must be exactly `BUY` or `SELL`, and `E`, `S`, and `T` must each be a
finite, positive price. If the direction is invalid, any input price is
non-finite or non-positive, the direction/price ordering is invalid (for BUY not
`T > E > S`; for SELL not `T < E < S`), or either distance is non-positive or
non-finite, the gross R:R is **unavailable**. An unavailable result is never
coerced to zero, a default, or a passing value, and no partial calculation is
emitted.

### 3.4 Symbol and naming constraints

The fixed universe is strictly `XAUUSD`, `XAGUSD`, and `EURUSD`. `NASDAQ100` (`USTEC` / `NAS100`) and `BTCUSD` remain disabled by default and may be enabled only by a separate approved decision. Every symbol string must match the broker's exact spelling; no prefix, suffix, or fuzzy match is introduced here.

---

## 4. Current implementation baseline

### 4.1 Verified repository facts

| Area | Evidence | Fact |
|---|---|---|
| Risk limits | `src/risk-policy/limits.ts` L14, L17 | `MAX_PLANNED_RISK_USD = 2`; `MIN_REWARD_RISK = 1.5`; single definitions, no imports |
| Trust flags | `src/risk-policy/policy.ts` `RISK_POLICY_TRUST` | `advisoryOnly: true`; `verifiedMonetaryRisk: false`; `durableDailyLedger: false`; `executionPermitted: false`; all production capabilities false |
| Approval shape | `policy.ts` `RiskApprovalRequest` | `plannedRiskUsd`, `maxPlannedRiskUsd`, `rewardRisk`, `rewardRiskBasis`, `plannedRiskBasis`, execution-denial literals |
| Gross R:R | `policy.ts` `evaluateRiskPolicy` | Computed from validated prices; `< 1.5` rejects with `REWARD_RISK_TOO_LOW` |
| Gross basis | `policy.ts` L165, L274 | `rewardRiskBasis: "GROSS_PRICE_ONLY_UNVERIFIED_ECONOMICS"` on every approval |
| Planned risk basis | `policy.ts` L170, L275 | `plannedRiskBasis: "CALLER_DECLARED_UNVERIFIED"` |
| Daily loss | `policy.ts` `HostDailyLossPolicy` | Separate host argument; default inactive; agent-supplied fields reject as `CONFIG_INVALID`; host snapshot only |
| Research candidate | `src/research-contract/contract.ts` L315–333 | `entryPrice`, `stopLoss`, `targetPrice`, `rewardRisk`, `plannedRiskCents`; no economics |
| Research provenance | `contract.ts` L250–251 | `TRUSTED_BROKER_RECONCILIATION_AVAILABLE = false`; `PLANNED_RISK_VERIFICATION_AVAILABLE = false` |
| Research validation | `src/research-contract/validation.ts` L360–370, L411–419, L443–446 | Gross ratio checked twice; `R_PORTFOLIO_UNVERIFIED`; ACTIONABLE unreachable |
| Quote shape | `src/market-data/contract.ts` L50–68 | `bid`, `ask`, `spread`, `metadata {digits, point}` only |
| Quote validation | `contract.ts` L207–217 | Finite/positive bid/ask, `ask ≥ bid`, `spread ≥ 0`, `ask − bid − spread ≤ 1e-9` |
| Freshness | `contract.ts` L88–93 | Quote ≤ 30 s, candles ≤ 15 min; research bounds, not execution rules |
| Service | `src/market-data/service.ts` L15–20, L189–196 | Read-only provider: health, quote, metadata, candles; whitelisted assembly |
| Transport | `src/market-data/transport.ts` L8–17 | Authenticated read-only client; credential held outside harnesses |
| Coordinator vocabulary | `src/exnessai-coordinator/types.ts` L13–43 | `CONSISTENT/STALE/CONFLICTING/UNKNOWN/UNAVAILABLE`; limits include `MONETARY_RISK_NOT_VERIFIED` |
| Reference sizing | `tests/test_phase2_contract.py` L160–185 | Test double only; self-labelled illustrative; not production logic |
| MR-03 | Repository-wide search | **Absent.** No file, heading, or reference. Recorded as `EVIDENCE_MISSING` |

### 4.2 What the baseline does and does not establish

- It establishes deterministic, fail-closed **shape** validation and an advisory
  approval object.
- It does **not** establish broker economics, executable-price binding,
  volume-aware costs, account currency, FX, net R:R, or monetary verification.
- `plannedRiskUsd` is echoed, not computed, and must not be reclassified as
  broker-verified.
- Gross R:R is a price-geometry pre-filter, not a net metric.

### 4.3 Working-tree preservation

The repository contains pre-existing modified and untracked work, including all
ExnessAI modules and historical `.bak-*` files. None was inspected as
disposable, moved, renamed, or deleted by this scope.

---

## 5. Architecture decision register (Group A)

Group A decisions can be reasoned about without inventing broker-specific
values. Their status is recorded individually; `APPROVED` means approved policy,
not implemented behaviour. Approval of a Group A item does not approve any
Group B evidence value.

| ID | Decision | Approved direction | Basis | Status |
|---|---|---|---|---|
| A-1 | Host-only economics authority | A trusted host-side component owns the economics snapshot and certification; agents and research candidates may propose a trade but may not authoritatively supply specifications, account economics, costs, FX, verification flags, or verified risk. The existing caller-declared `plannedRiskUsd` is unchanged and is not treated as verified risk | Consistent with D-16 (`docs/phase-3/3.0-contract-freeze.md` L116) and the current separation in `policy.ts` | `APPROVED` (restates an existing approved direction) |
| A-2 | Input provenance | Every economics input carries `{role, sourceClass, consistency, sourceId, version, observedAtUtc, applicability}`; broker facts require `BROKER_VERIFIED`, project parameters require `PROJECT_APPROVED`; `OPERATOR_CONFIGURED` is estimate-only until promoted by an approval; `ASSUMED` never enters certification | — | `APPROVED` |
| A-3 | Unknown economics fails closed | Missing, stale, contradictory, unavailable, or unverifiable required input yields a rejection or incomplete result with an explicit reason; never zero, never a permissive default, no silent downgrade or bypass | Consistent with existing market-data fail-closed behaviour | `APPROVED` |
| A-4 | Gross versus net R:R | Preserve `rewardRisk` and its gross basis label exactly; introduce net R:R only as additive fields with their own basis and verification state; never substitute one for the other; if required costs are unavailable, net economics is not presented as verified | Gross behaviour is `IMPLEMENTED`; additive net API is not | `APPROVED` |
| A-5 | Risk classification | Keep verified risk (calculated from validated host-owned inputs and applicable broker facts), modelled/stressed risk, and realised risk separate in names, types, and UI wording; caller-declared `$2` is not verified risk; none guarantees maximum loss | — | `APPROVED` |
| A-6 | Minimum tradable volume | Determine the broker minimum; respect minimum, maximum, and step; evaluate risk at the actual permitted volume, never at an artificially reduced volume; reject when the minimum permitted volume exceeds the approved risk constraint; keep architecture separate from broker values under E-14B | — | `APPROVED` |
| A-7 | Persisted evidence and governance | Persist full evidence for accepted and rejected attempts; retain for at least seven years; apply incident/legal holds; restrict and audit access; use a cryptographic integrity hash and tamper-evident hash chain; support independent verification and alert on failure. These are approved requirements, not current capabilities | Market-data audit sink is a partial precedent | `APPROVED` |
| A-8 | Advisory and execution separation | Certification produces a non-authorizing result only; it cannot bypass the execution gateway or override risk-policy, portfolio, market-data, or execution-readiness checks; no gateway or trading enablement | `IMPLEMENTED` boundary, restated | `APPROVED` (restates existing boundary) |

### A-1 — Host-only economics authority

**Decision.** The economics snapshot and certification function are host-owned.
Agents, research roles, and candidate payloads may supply the trade thesis and
candidate prices, but they are never authoritative for broker specifications,
account identity/currency, cost schedules, FX, verification flags, or the
certified risk result.

**Trust boundary.** This is a **structural** boundary: a separate component and
a separate code path. It is not process isolation, cryptographic attestation, or
a capability system. Same-process code could in principle construct a forged
snapshot unless a later approved scope adds authentication. This limitation must
be stated wherever the boundary is cited.

**Consequence.** The certification function must accept only a host-produced
snapshot object, and the policy must not read economics from the candidate.

### A-2 — Evidence classification

**Decision.** Every field in the snapshot carries `{role, sourceClass,
consistency, sourceId, version, observedAtUtc, applicability}`. Certification
requires:

- for a **broker-derived economic fact**: `BROKER_VERIFIED` and `CONSISTENT`;
- for a **project-controlled policy or modelling parameter**: `PROJECT_APPROVED`
  and `CONSISTENT`, within its approved version and applicability.

`OPERATOR_CONFIGURED` is not a permanent outcome class. An operator-configured
broker fact is an estimate; an operator-configured project parameter is a
proposal awaiting approval and becomes certification-grade only when the
relevant decision promotes it to `PROJECT_APPROVED`. The label used at the time
of calculation must reflect the actual approval state, not the intention behind
the value.

A project parameter may participate in certification, because the approved
methodology requires it, without ever being described as broker-verified.

**Consequence.** A missing provenance field, version, applicability statement,
or approval reference is itself a rejection reason.

### A-3 — Unknown economics

**Decision.** Required-input failure produces a deterministic rejection or
incomplete result. Zero, `1.0` FX, "typical" tick values, and silent defaults
are prohibited. This applies symmetrically to loss and reward sides.

**Consequence.** The absence of a cost is not evidence that the cost is zero.

### A-4 — Gross versus net R:R

**Decision.** `rewardRisk` remains the gross price-only ratio and retains
`rewardRiskBasis: "GROSS_PRICE_ONLY_UNVERIFIED_ECONOMICS"`. Net R:R, if added
later, uses new additive fields (illustrative names only; not approved:
`netRewardRisk`, `netRewardRiskBasis`, `netRewardRiskVerified`) and never
overwrites the gross value.

**Consequence.** No existing consumer changes meaning. A future net gate is
additional, not a reinterpretation.

### A-5 — Risk classification and terminology

**Decision.** Three distinct classifications must be kept separate in names,
types, and UI wording:

1. **Verified risk** — monetary risk calculated by the host-only calculator from
   validated host-owned inputs and applicable broker facts. Verified risk is not
   a guarantee of maximum loss.
2. **Modelled/stressed risk** — the conservative output of an approved model
   using explicit assumptions or stress scenarios. It must never be represented
   as verified risk or as a guaranteed maximum loss.
3. **Realised risk** — the actual observed result after execution and trade
   closure, supported by available evidence.

The existing `$2` design reference is unchanged: it constrains planned risk and
is never a guarantee about realised loss.

The existing caller-declared `plannedRiskUsd` (`$2` design reference) is **not**
verified monetary risk. It remains `CALLER_DECLARED_UNVERIFIED`, and the current
implementation continues to report `verifiedMonetaryRisk: false`. None of these
classifications guarantees maximum loss.

### A-6 — Minimum tradable volume

**Decision.** Determine the applicable broker minimum volume and respect the
broker minimum, maximum, and step. Volume is selected from the broker grid by
flooring, using exact decimal or scaled-integer arithmetic; never round up.
Risk must be evaluated at the **actual permitted volume**: volume may not be
reduced below the broker minimum merely to fit the `$2` budget. If the minimum
permitted volume produces risk above the approved constraint, certification is
rejected. If the grid is ambiguous (non-finite, zero, non-aligned, min > max,
step not representable), reject. `0.1 + 0.2`-style floating error must not
decide a volume or a threshold.

**Separation.** These architecture rules are distinct from the broker-specific
values, which remain blocked under **E-14B**.

### A-7 — Persisted evidence and governance

**Decision.** For every certification attempt — accepted or rejected — persist a
record sufficient to reconstruct and review the decision. The requirements below
are **approved policy**; none is currently implemented.

| Requirement | Approved handling |
|---|---|
| Unique identifiers | A unique calculation id and a unique snapshot id, plus the input-record ids they reference |
| Decision-to-source correlation | Each result links to the exact snapshot versions, input records, and parameter versions used |
| Identifiers and identity | Account, server, account type, symbol, and source ids (non-secret) recorded with the decision |
| Calculation version | The model/calculator version and the approved project-parameter versions applied |
| Inputs used | The values used, their source class, consistency state, timestamps, and applicability |
| Result | Outcome state, verified/modelled risk, net R:R if available, and gross R:R if shown |
| Rejection reasons | Stable reason codes and the failing condition(s); rejected attempts are retained, not discarded |
| Supersession | Links from superseded snapshots/calculation versions to their replacements, so earlier evidence is not silently reused |
| Retention period | Retain accepted and rejected records for at least seven years from creation. Retention may be extended but not shortened below seven years without a separately approved policy change |
| Retention holds | Do not automatically delete records associated with unresolved incidents, investigations, or legal holds |
| Deletion | Expired records may be deleted only through an explicitly authorized retention process. Record retention and deletion events for audit |
| Integrity hash | Every evidence record receives a cryptographic integrity hash |
| Hash chain | Records are linked through a tamper-evident hash chain; modifications, deletions, and sequence breaks must be detectable |
| Independent verification | Integrity verification must be independently repeatable; retain hashes and verification results alongside the evidence |
| Verification failure | A verification failure must trigger an alert and prevent the affected evidence from being trusted for certification |
| Creation authority | Only authorized host-side services may create or modify evidence |
| Agent access | Agents may read only the evidence necessary for assigned tasks; they cannot modify, overwrite, or delete persisted evidence |
| Administrative access | Administrative access is restricted and auditable; successful and denied access attempts are logged |
| Secret redaction | Never persist credentials, tokens, or raw broker payloads containing secrets; redact before persistence and protect sensitive account information from unnecessary exposure |
| Recalculation auditability | A later recalculation can be traced to the evidence and version that produced the original decision |

**Limitation.** This requirement does not claim protection against a privileged
attacker able to rewrite records and all integrity anchors. Stronger protection
requires separately protected or externally anchored integrity data.

**Consequence.** A decision without a persisted, correlatable, integrity-checked
evidence record is not certification-grade, even if its arithmetic was correct.

### A-8 — Advisory and execution separation

**Decision.** Certification returns a result object with no authorization
fields beyond an explicit denial. Existing `advisoryOnly`, `approvalIsAuthorization:
false`, `executionPermitted: false`, and `authorization: "NOT_GRANTED"` remain.
No execution gateway, order path, or live-trading enablement is introduced.

---

## 6. Evidence-dependent decision register (E-1–E-14B)

Legend for the fields below: **Blocking** = blocks a future certification
implementation. **Arch-approvable** = whether the decision's structure can be
approved without the actual broker value.

### E-1 — Instrument specification authority

| Field | Detail |
|---|---|
| Exact question | Which exact `(broker company, server, account type, account scope, symbol)` tuple is authoritative, and how is a specification retrieved, validated, versioned, and invalidated? |
| Why it matters | A specification from the wrong server/account type can differ in tick value, volume grid, and stops level, silently mis-sizing risk |
| Proposed direction | Verified snapshot per exact account and symbol; manual values allowed only as `OPERATOR_CONFIGURED`; a version or retrieval timestamp change invalidates prior evidence |
| Evidence required | Read-only specification export for each approved symbol on the intended demo account type; account/server identity; retrieval timestamp |
| Authoritative source | Broker terminal/account metadata for the exact account (not third-party websites) |
| Blocking | Yes |
| Arch-approvable | Partially — authority/validation/versioning model yes; values no |
| Acceptance criteria | Snapshot accepted only if identity matches the bound account, all required fields are present and internally consistent, and the version is current; any mismatch rejects |
| Status | `BLOCKED_PENDING_EVIDENCE` |

### E-2 — Tick-value semantics

| Field | Detail |
|---|---|
| Exact question | What are tick size, tick value, tick-value currency, profit currency, and loss-side semantics for each symbol, and are they directional, dynamic, or conditional? |
| Why it matters | A wrong denomination or a profit-side value used for loss silently understates risk |
| Proposed direction | Prefer broker-native P&L calculation; if tick values are used, verify currency and loss-side meaning and reconcile against a broker-calculated P&L for the same inputs |
| Evidence required | Broker documentation plus read-only broker P&L comparisons across representative prices, directions, and volumes for each symbol |
| Authoritative source | Broker specification plus broker-native calculation output |
| Blocking | Yes |
| Arch-approvable | No |
| Acceptance criteria | Modelled one-lot P&L equals broker-calculated P&L within an approved tolerance for every approved symbol and both directions; otherwise the formula is invalid |
| Status | `BLOCKED_PENDING_EVIDENCE` |

### E-3 — Contract size and calculation mode

| Field | Detail |
|---|---|
| Exact question | What is the contract size and calculation mode per symbol, when does contract size participate, and when must broker-native calculation be preferred? |
| Why it matters | Multiplying a per-lot tick value by contract size can double-count; one universal formula across FX, metals, and index CFDs is unsafe |
| Proposed direction | Use broker-native calculation as the primary path; a formula path is allowed only per verified mode; unsupported modes reject |
| Evidence required | Broker calculation-mode identifiers and formula documentation per symbol; reconciliation cases |
| Authoritative source | Broker specification and broker-native calculation |
| Blocking | Yes |
| Arch-approvable | No |
| Acceptance criteria | For each symbol, the chosen mode is supported, the formula is documented, and reconciliation matches broker P&L; otherwise reject |
| Status | `BLOCKED_PENDING_EVIDENCE` |

### E-4 — Commission and fee schedule

| Field | Detail |
|---|---|
| Exact question | What are the opening and closing commissions, minimum charges, per-order fees, volume tiers, and other nonlinear costs per symbol and account type? |
| Why it matters | Net R:R and $2 sizing are wrong if costs are missing, assumed linear, or applied only once |
| Proposed direction | Versioned schedule with explicit components; evaluate at the actual candidate volume; unknown schedule rejects certification |
| Evidence required | Broker fee/commission schedule and an account statement sample demonstrating the charge pattern |
| Authoritative source | Broker contract/schedule and broker account history |
| Blocking | Yes |
| Arch-approvable | Partially — component model yes; values no |
| Acceptance criteria | Reconstructed cost for a historical trade matches the broker statement within an approved tolerance; all nonlinear components are representable |
| Status | `BLOCKED_PENDING_EVIDENCE` |

### E-5 — Swap and financing

| Field | Detail |
|---|---|
| Exact question | What are the long/short swap rates, charging time, server-day boundary, and triple-swap or special-day rules; when may swap be excluded? |
| Why it matters | Multi-day holds change net reward; assuming zero because a trade is "short-lived" is not evidence |
| Proposed direction | Swap included for any holding horizon that can cross a charge point; exclusion only under an approved, enforceable closure-before-charge policy |
| Evidence required | Broker swap specification, server timezone/day boundary, and account-history examples |
| Authoritative source | Broker swap specification and account history |
| Blocking | Yes (conditional on the approved holding horizon) |
| Arch-approvable | Partially — treatment model yes; rates and boundary no |
| Acceptance criteria | For the approved horizon, swap treatment is explicit and reconciled; an unbounded horizon rejects |
| Status | `BLOCKED_PENDING_EVIDENCE` |

### E-6 — Slippage model

| Field | Detail |
|---|---|
| Exact question | What adverse entry and exit slippage bounds or stress methodology apply per symbol, and how is each counted exactly once? |
| Why it matters | Slippage can dominate a tight stop; unbounded assumptions make the $2 model meaningless |
| Proposed direction | Keep three inputs distinct: historical broker execution observations (evidence, not a bound), a project-approved slippage stress model (policy), and the selected adverse assumptions actually applied to entry and stop exit for this candidate. Apply the approved model to both sides; if slippage is embedded in a stressed price, do not add it again; no order type is assumed to guarantee a fill price |
| Evidence required | Historical broker execution records for calibration; a separately approved stress model with declared limitations; the selected assumptions recorded per calculation |
| Authoritative source | Broker execution history (observations); project approval (stress model and selected assumptions) |
| Blocking | Yes |
| Arch-approvable | Partially — mechanism and record structure yes; model and values no |
| Acceptance criteria | The model is explicitly approved and versioned; each calculation records which historical evidence informed it and which assumptions it applied; one and only one slippage contribution per side is counted; assumptions and their limitations are disclosed |
| Status | `BLOCKED_PENDING_EVIDENCE` |

#### E-6.1 Slippage evidence versus slippage policy

| Item | What it is | What it can establish | What it cannot establish |
|---|---|---|---|
| Historical broker execution records | Observations of past fills for a symbol/account/period | Empirical context for calibration; examples of adverse excursions | A guaranteed maximum slippage bound for any future order |
| Project-approved slippage stress model | A modelling and risk-policy choice approved under this register's decision process | A repeatable, disclosed assumption set for planned-risk calculations | An empirical fact, or a promise that fills will fall within the assumption |
| Selected adverse slippage assumptions | The specific values from the approved model applied to this candidate's entry and stop exit | Inputs to a conservative modelled risk and net R:R | A guarantee of the actual execution price or a cap on actual loss |

Historical observations may inform calibration but never by themselves become
the approved bound. The approved stress model is a project parameter
(`PROJECT_APPROVED` per §3.2), not a broker fact. A stress assumption is not a
guarantee of the actual execution price or of maximum possible loss; the
disclosures in R-1 and R-3 apply.

### E-7 — Spread convention

| Field | Detail |
|---|---|
| Exact question | Which executable-side convention applies, and what per-symbol spread limits and execution-time checks are required? |
| Why it matters | Double-counting spread overstates costs; ignoring it understates them |
| Proposed direction | BUY enters at Ask and exits at Bid; SELL enters at Bid and exits at Ask, subject to broker verification; spread is already embedded, so never added again; a per-symbol maximum spread and stale-quote check gate certification |
| Evidence required | Broker execution conventions; approved per-symbol spread ceilings; historical spread data |
| Authoritative source | Broker documentation/execution reports for the convention; project approval for spread ceilings (a project parameter, not a broker fact) |
| Blocking | Yes |
| Arch-approvable | Partially — convention yes; ceilings no |
| Acceptance criteria | Prices used are executable sides from one coherent quote; the spread is counted once; a quote above the ceiling or outside freshness rejects |
| Status | `BLOCKED_PENDING_EVIDENCE` |

### E-8 — Account-currency conversion

| Field | Detail |
|---|---|
| Exact question | What is the authoritative account currency, profit currency, conversion path, FX source, quote side, direction, freshness, and conservative rounding for each conversion used? |
| Why it matters | The $2 cap is USD; a non-USD account or profit currency without conversion silently misstates risk |
| Proposed direction | Identify account and profit currencies; record an explicit per-conversion rule (source, destination, pair orientation, direct/inverse, side, loss-versus-reward, formula, rounding) for every hop; use one approved FX source; convert losses upward and rewards downward; reject on missing/stale/inconsistent FX; never use 1.0 |
| Evidence required | Broker account metadata; approved FX source, TTL, and rounding policy; sample conversions reconciled to an approved reference |
| Authoritative source | Broker account metadata and an approved FX quote source |
| Blocking | Yes |
| Arch-approvable | Partially — record structure and rules yes; source and rates no |
| Acceptance criteria | Every non-USD component has a complete per-conversion record (below); each record states why its chosen side is conservative; a reconciliation example matches an approved reference |
| Status | `BLOCKED_PENDING_EVIDENCE` |

#### E-8.1 Required per-conversion record

No conversion may be left as "use the conservative side". Each conversion used
in a calculation must record:

| Field | Meaning |
|---|---|
| Source currency | Currency the amount is currently expressed in |
| Destination currency | Currency required for the calculation (USD for the `$2` cap, or the next hop) |
| Pair orientation | The quoted pair as sourced (for example `EURUSD` versus `USDEUR`) |
| Conversion kind | Direct or inverse relative to the quoted pair |
| Quote side | Bid or Ask, with the reason it is conservative for this conversion |
| Amount type | Loss (converted upward) or reward (converted downward) |
| Direction and formula | The arithmetic applied, including whether the rate multiplies or divides |
| Rounding | Conservative rounding direction consistent with E-9 |
| Source, freshness, consistency | FX source identity, observation time, validity window, and consistency state |

**No universal Bid/Ask rule is asserted.** The conservative side depends on the
pair orientation, the conversion direction, and whether the amount is a loss or
a reward. A single hard-coded "always Ask" or "always Bid" rule would be wrong
for at least one orientation. The approved rule must be derived per conversion
and stated explicitly.

**Chained conversions** (for example profit currency → account currency → USD)
must record each hop separately and apply conservative rounding at each hop, not
only at the end. A missing, stale, inconsistent, or unapproved hop rejects the
calculation; there is no implicit `1.0` and no implicit fallback pair.

### E-9 — Precision and rounding

| Field | Detail |
|---|---|
| Exact question | What decimal/integer arithmetic, precision, and boundary-comparison rules apply to price, volume, currency, and ratio? |
| Why it matters | Direct float comparison at `1.5` and float volume flooring can accept or reject incorrectly |
| Approved direction | Define scaled-integer or decimal semantics per quantity; losses round up, rewards round down, volume floors. Represent each threshold comparison so it cannot admit a value that is genuinely below the threshold: prefer exact decimal/integer arithmetic, or a comparison proven conservative (for example integer cross-multiplication of scaled values). An arbitrary floating-point epsilon is not acceptable if it can let a true ratio below `1.5` pass |
| Evidence required | None from the broker; requires an explicit architecture choice and approval |
| Authoritative source | Project decision |
| Blocking | Yes |
| Arch-approvable | Yes |
| Acceptance criteria | A test vector set exists covering boundary, rounding, and representation edge cases, including ratio values immediately below, at, and above `1.5`; no sub-threshold value is accepted; the chosen rule is documented and deterministic; no numerical library is selected by this document |
| Status | `APPROVED` |

**Monetary basis.** The reward-to-risk ratio must be calculated from validated
monetary values, not from price distances alone. The existing approved minimum
of **1.5:1** is enforced: a ratio below `1.5` is rejected and is never rounded
upward to pass. If a reliable calculation cannot be performed, certification is
rejected.

**Boundary semantics.** The comparison must preserve the meaning of
`net R:R ≥ 1.5`: a value mathematically below `1.5` must never be accepted
because of representation tolerance. Two acceptable families are (a) exact
integer/decimal arithmetic on scaled values, and (b) a comparison whose error
bound is proven not to cross the threshold in the accepting direction. The
specific method, precision, and any epsilon are left to a later approved
implementation decision; no library is chosen here.

### E-10 — Calculator location and policy consumption

| Field | Detail |
|---|---|
| Exact question | Where does the host-only economics service and risk calculator live, and what exactly may the advisory policy consume from it? |
| Why it matters | Mixing agent inputs with host facts reintroduces the trust problem; a policy that computes its own economics becomes an unverified gateway |
| Approved direction | Host-only snapshot producer and calculator; the policy consumes an immutable, already-computed result plus its provenance; agents supply no economic inputs |
| Evidence required | None from the broker; architecture approval |
| Authoritative source | Project decision, consistent with D-16 |
| Blocking | Yes |
| Arch-approvable | Yes |
| Acceptance criteria | A data-flow diagram and interface sketch show no path from candidate payload to economic facts or certification flags; the policy has no broker client |
| Status | `APPROVED` |

### E-11 — Field naming and migration

| Field | Detail |
|---|---|
| Exact question | How do gross and net fields coexist without changing existing meanings? |
| Why it matters | Renaming `rewardRisk` or reinterpreting `plannedRiskUsd` would silently change every consumer and report |
| Approved direction | Preserve `rewardRisk`, `rewardRiskBasis`, `plannedRiskUsd`, `plannedRiskBasis`, `verifiedMonetaryRisk`; add net and verification fields additively (illustrative names only); keep the existing literal `false` until a coordinated, separately approved contract change |
| Evidence required | None from the broker |
| Authoritative source | Project decision |
| Blocking | No for certification; yes for integration |
| Arch-approvable | Yes |
| Acceptance criteria | Existing tests and consumers compile unchanged; gross and net values are distinguishable in type and label; no field changes meaning |
| Status | `APPROVED` |

### E-12 — Gross R:R display

| Field | Detail |
|---|---|
| Exact question | How is gross R:R retained and labelled so it cannot be mistaken for net R:R or certification? |
| Why it matters | A passing `rewardRisk` next to a `$2` claim invites over-trust |
| Approved direction | Display as "gross price R:R (preliminary, excludes costs)" with the basis value shown; never adjacent to a "certified" label; never used as the net gate |
| Evidence required | None from the broker |
| Authoritative source | Project decision |
| Blocking | No |
| Arch-approvable | Yes |
| Acceptance criteria | Every rendered instance carries the gross label; no UI or report calls it net or certified |
| Status | `APPROVED` |

### E-13 — Account identity and currency

| Field | Detail |
|---|---|
| Exact question | Which account attributes bind economics to the correct account, and what happens when the account/server/currency changes? |
| Why it matters | Evidence from another account or server invalidates every cost and conversion |
| Proposed direction | Bind to broker company, server, account id, account type, account currency, and demo/live mode; any change invalidates the snapshot; persist identifiers but never credentials |
| Evidence required | Broker account metadata (non-secret identifiers only) |
| Authoritative source | Broker account context |
| Blocking | Yes |
| Arch-approvable | Partially — fields yes; values no |
| Acceptance criteria | A snapshot used for certification matches all bound identity fields exactly; mismatch or change yields `STALE`/`CONFLICTING` and rejection |
| Status | `BLOCKED_PENDING_EVIDENCE` |

### E-14A — Broker trading constraints (architecture)

| Field | Detail |
|---|---|
| Exact question | Which broker, account, and symbol constraints must economics certification validate, and which belong to execution readiness? |
| Why it matters | A mathematically valid stop or volume can still be rejected by the broker, and an order can be unaffordable despite valid economics; certification must not claim executability it cannot establish |
| Approved direction | Identify the applicable broker, account, and symbol. Validate volume minimum, maximum, and step; permitted order types; stop-distance constraints; and execution/filling-mode constraints. A trade-mode permission is a separate direction check: an impermissible direction blocks certification for that direction and is not reported as a volume-grid failure. A stops level that makes the stop unreachable blocks certification. Reject certification when a required certification-blocking constraint is missing, invalid, or inconsistent. Classify freeze-level constraints as **execution-readiness** checks only: they never invalidate an otherwise valid economics certification and never authorize submission. Distinguish economics certification from execution readiness; certification never grants permission to submit an order |
| Evidence required | The constraint set is architecture; the values are E-14B |
| Authoritative source | Project decision for classification; broker specification for values |
| Blocking | Architecture: no. Values: yes (E-14B) |
| Arch-approvable | Yes for the architecture and classification; values are not |
| Acceptance criteria | Every constraint has a recorded classification; a candidate violating a certification-blocking constraint is rejected; an execution-readiness constraint (including freeze level) is never presented as satisfied by economics certification; no certification result carries order-submission authority |
| Status | `APPROVED` |

#### E-14A.1 Freeze level and execution readiness

Freeze level at submission time is an **execution-readiness** check under the
approved Decision B. Economics certification may succeed while freeze level is
missing, invalid, stale, contradictory, or unverifiable; order submission must
then remain blocked. Freeze-level information must never be used to invalidate
an otherwise valid economics certification, and economics certification must
never be treated as evidence that freeze level is satisfied.

### E-14B — Broker-specific constraint values

| Field | Detail |
|---|---|
| Exact question | What are the actual broker, account, and symbol constraint values? |
| Why it matters | No architecture decision can substitute for observed broker values |
| Approved direction | Verify actual values separately for each broker, account, and symbol. Record source, observation time, and applicability. Do not invent or assume values. Do not transfer specifications between symbols or accounts without evidence. Missing or unreliable required evidence prevents certification |
| Evidence required | Broker specification and account metadata, per broker/account/symbol |
| Authoritative source | Broker specification |
| Blocking | Yes |
| Arch-approvable | No |
| Acceptance criteria | Each value is traceable to a recorded source, observation time, and applicability; a missing or unreliable value rejects |
| Status | `BLOCKED_PENDING_EVIDENCE` |

**Scope note.** Acquiring this evidence requires a separate, explicitly approved
read-only evidence-acquisition scope. Nothing in this register authorizes broker
access.

#### E-14A.2 Margin and execution readiness

Margin requirement, free margin, and margin-level checks are **execution
readiness** concerns, not economics certification. They depend on account state
and open positions at and after submission, change between certification and
execution, and cannot be established by a static economics snapshot.

Consequences:

- Economics certification must not imply that the account can afford the trade.
- A certified candidate may still be unexecutable for margin or session reasons.
- The certification-blocking versus execution-readiness split is approved for
  architecture: volume grid, minimum/maximum/step, permitted order types, and
  stop distance are certification-blocking; freeze level, margin requirement,
  free margin, margin level, and session state are execution-readiness.
- Passing all economics certification conditions remains necessary but never
  sufficient for execution, which is separately denied in the current system.

### 6.1 E-decision status summary

| ID | Status | Blocking for certification | Arch-approvable without broker evidence |
|---|---|---|---|
| E-1 | `BLOCKED_PENDING_EVIDENCE` | Yes | Partially |
| E-2 | `BLOCKED_PENDING_EVIDENCE` | Yes | No |
| E-3 | `BLOCKED_PENDING_EVIDENCE` | Yes | No |
| E-4 | `BLOCKED_PENDING_EVIDENCE` | Yes | Partially |
| E-5 | `BLOCKED_PENDING_EVIDENCE` | Yes (conditional) | Partially |
| E-6 | `BLOCKED_PENDING_EVIDENCE` | Yes | Partially |
| E-7 | `BLOCKED_PENDING_EVIDENCE` | Yes | Partially |
| E-8 | `BLOCKED_PENDING_EVIDENCE` | Yes | Partially |
| E-9 | `APPROVED` | Yes | Yes |
| E-10 | `APPROVED` | Yes | Yes |
| E-11 | `APPROVED` | No (blocks integration) | Yes |
| E-12 | `APPROVED` | No | Yes |
| E-13 | `BLOCKED_PENDING_EVIDENCE` | Yes | Partially |
| E-14A | `APPROVED` | Yes | Yes |
| E-14B | `BLOCKED_PENDING_EVIDENCE` | Yes | No |

---

## 7. Mandatory refinements R-1–R-4

These refinements are **APPROVED** policy, binding on any future specification.
They are not optional guidance.

### R-1 — Entry, stop-exit and take-profit-exit execution uncertainty

**Requirement.** The model must cover adverse slippage at **all three execution
points** — entry, stop-loss exit, and take-profit exit — and must make the
executable side explicit for each direction. Covering only the stop is
insufficient.

| Leg | Executable side | Adverse adjustment | Rationale |
|---|---|---|---|
| BUY entry | Ask | Add the approved entry slippage (price moves against the buyer) | A buyer pays the Ask |
| BUY stop exit | Bid | Subtract the approved exit slippage (price moves against the seller) | Selling to close hits the Bid |
| BUY take-profit exit | Bid | Subtract the approved exit slippage (price moves against the seller) | A take-profit close also sells at the Bid and can fill worse than the target |
| SELL entry | Bid | Subtract the approved entry slippage (price moves against the seller) | A seller receives the Bid |
| SELL stop exit | Ask | Add the approved exit slippage (price moves against the buyer) | Buying to close pays the Ask |
| SELL take-profit exit | Ask | Add the approved exit slippage (price moves against the buyer) | A take-profit close also buys at the Ask and can fill worse than the target |

**Spread is not counted twice.** The Ask and Bid already contain the spread. A
round trip crosses the spread through side selection on entry and exit (BUY
Ask→Bid, SELL Bid→Ask). Slippage is a separate adverse movement applied on top
of the selected side; it must not be re-expressed as an extra spread charge.

| Element | Required handling |
|---|---|
| Observed quote | A point-in-time Bid/Ask observation; evidence of a price, not a promise of a fill |
| Requested order price | What the system asks for (e.g. a limit price); not a fill, and may never trade |
| Actual fill | The broker's executed price; known only after the fact and never assumed during certification |
| Stressed execution assumption | The modelled price after the approved adverse adjustment; used for planned risk and net R:R |
| Order types | No market, stop, limit, or stop-limit order is assumed to guarantee a price; a limit may not fill; a stop becomes a market instruction after trigger and can fill worse |
| Partial fills | If the eventual model permits them, risk is computed on filled volume and the unfilled remainder must be explicitly resolved; partial fills are not assumed away |
| Counting | Each uncertainty and cost appears exactly once; if slippage is already embedded in a stressed price, it is not added again as a separate cost |

**Disclosure.** Certification must state that the fill price is modelled, not
guaranteed. A stop-loss does not guarantee the stressed exit price and does not
cap actual loss; see R-3.

### R-2 — Nonlinear and volume-dependent costs

**Requirement.** Costs must be evaluated at the actual candidate volume. One-lot
cost multiplied by volume is not a valid general rule.

| Element | Required handling |
|---|---|
| Minimum commission | Modelled as a floor, not a per-unit rate |
| Per-order fees | Applied once per order/side, not per lot |
| Opening and closing charges | Evaluated separately for entry and exit |
| Volume tiers | Evaluated at the candidate volume, including piecewise boundaries |
| Other nonlinear costs | Represented explicitly; no opaque scalar |
| Volume search | The valid volume set is the broker grid; the calculator must find a volume satisfying the risk bound using a deterministic bounded method |
| Monotonicity | Binary search is permitted only when the relevant cost/risk function is proven monotonic (in the required direction) over the search interval, with the proof or test basis recorded |
| Non-monotonic costs | Where minimum commissions, tiers, fixed fees, or other effects make total risk non-monotonic in volume, binary search is not valid; use a deterministic bounded search or another demonstrably correct method |
| Termination | The method must be bounded and deterministic; no unbounded iteration; the search order and tie-break must be defined |
| Unknown schedule | Reject |

**Note.** Fixed fees and tier boundaries can make total risk non-monotonic in
volume, so a single closed-form division, or a binary search assumed to be
monotonic, is insufficient. This document does not prescribe or implement an
algorithm; it requires that whichever method is approved be justified for the
actual cost shape.

### R-3 — Modelled risk is not a guaranteed maximum loss

**Terminology (binding).**

1. **Broker-verified input facts** — what the broker reports.
2. **Conservative modelled/stressed planned risk** — the approved model's output.
3. **Actual realised P&L/loss** — what the account experiences.

**Criterion.** A future certification may require
`modelled/stressed planned risk <= $2`. It must never be described as an
unconditional guarantee that realised loss cannot exceed `$2`.

**Conditions that can cause realised loss to exceed the model:**

- price gaps through the stop;
- slippage beyond the approved bound;
- stop rejection, requote, or broker-side failure to place/modify;
- freeze level preventing modification near the market;
- abnormal spreads around news, rollover, or thin liquidity;
- partial fills and delayed execution;
- weekend or session gaps;
- swap and financing on longer holds;
- FX movement between entry and settlement;
- platform or connectivity outage;
- manual intervention or account-level restrictions;
- broker or counterparty actions outside the system's control.

**Constraint.** The `$2` design reference is not changed by this document.

### R-4 — Snapshot consistency and freshness

**Requirement.** Freshness is not merely a set of independent maximum ages, and
it does not require every observation to share one identical timestamp. A
certification uses one coherent decision snapshot assembled from inputs that
each carry their own timestamp, freshness window, and identity.

| Element | Required handling |
|---|---|
| Snapshot identity | One snapshot id bound to one account and one symbol |
| Per-input timestamp | Every required input records its own observation time (`observedAtUtc`) and source |
| Per-class maximum age | Separate age limits for specification, cost schedule, quote, FX, account identity, and any other required class; each input is checked against its own limit |
| Maximum permitted skew | An explicitly approved maximum timestamp difference between related inputs used together (for example quote versus FX in the same calculation); the value requires approval |
| Identity consistency | Account, server, account type, symbol, and source identity must match across all inputs |
| Version and validity coherence | Specification, cost-schedule, FX, and project-parameter versions must be current, mutually compatible, and within their validity periods |
| Quote/FX coherence | Each observed within its own window, with the timestamp difference no greater than the approved skew; simultaneous capture is not required |
| Cost-schedule validity | Schedule must be current and applicable to the account type |
| Stale input | An input beyond its approved age makes the snapshot unusable for certification (`STALE`) |
| Conflicting input | Two authoritative sources that disagree make the snapshot `CONFLICTING`; no "latest wins" silently |
| Superseded input | A changed or superseded specification or version invalidates older evidence and prior certification; the supersession is recorded |
| Unavailable or unknown input | `UNAVAILABLE` or `UNKNOWN` for any required input blocks certification |
| Conflict handling | Any of `STALE`, `CONFLICTING`, `UNKNOWN`, or `UNAVAILABLE` on a required input blocks certification |

**Explicit note.** No numeric freshness or skew threshold is approved here.
Proposed thresholds must be marked "REQUIRES APPROVAL" and supported by
evidence; none may be copied from a default. Different input classes may
legitimately have different ages: freshness is a per-input property combined
with a cross-input skew constraint, not a single shared timestamp.

---

## 8. Future certification contract

These are **future** requirements. The current system meets none of them and
must not be described as certified.

A future implementation may label a candidate economically certified only when
**all** of the following hold for one coherent snapshot.

| # | Condition | On failure |
|---|---|---|
| 1 | Account identity matches the bound account/server/type/currency and demo mode is positively established | Reject (`identity`) |
| 2 | Complete, current instrument specification for the exact symbol | Reject (`spec unavailable/stale`) |
| 3 | Verified tick-value and calculation-mode semantics, or an approved broker-native calculation reconciled to broker P&L | Reject (`economics unverified`) |
| 4 | Valid executable entry-side and exit-side prices from one quote | Reject (`quote invalid`) |
| 5 | Approved adverse entry and exit slippage treatment on the explicit BUY/SELL sides (R-1), each counted once | Reject (`slippage unbounded`) |
| 6 | Complete volume-dependent commission and fee treatment evaluated at the candidate volume | Reject (`cost incomplete`) |
| 7 | Swap/financing treatment appropriate to the approved holding horizon | Reject (`swap unresolved`) |
| 8 | Valid account-currency conversion, with the per-conversion record required by E-8.1 (source, direction, conservative side, freshness, rounding) | Reject (`fx unavailable`) |
| 9 | Coherent snapshot satisfying identity, age, skew, and version rules | Reject (`snapshot inconsistent`) |
| 10 | Volume-grid validity: a volume exists satisfying the broker minimum, maximum, and step. Trade-mode permission: the requested direction is permitted for the symbol. These are separate checks (E-14A architecture; E-14B values). | Reject (`volume invalid`) for the grid; reject (`trade mode`) for direction permission |
| 11 | Conservative modelled/stressed planned risk ≤ $2 | Reject (`risk limit`) |
| 12 | Net potential reward strictly positive after applicable costs | Reject (`net reward not positive`) |
| 13 | Net R:R ≥ 1.5 under the approved precision rule | Reject (`net R:R too low`) |
| 14 | No unresolved contradictory, missing, stale, or unverifiable required input | Reject (`incomplete`) |
| 15 | Evidence and calculation provenance persisted | Reject (`evidence unavailable`) |

**Rejection is per-condition and deterministic.** The result must name the first
failed condition or the complete failing set under a defined ordering; it must
not emit a numeric risk or net R:R that appears usable when a required input is
missing.

**Explicit statement.** Conditions 1–15 are not implemented. Conditions 11–13
in particular cannot be satisfied by the current gross `rewardRisk` and
caller-declared `plannedRiskUsd`.

### 8.1 Gross information when net economics are unavailable

Missing required economics prevent **net** certification. They must not cause
net risk or net R:R to be fabricated, defaulted, or silently replaced by gross
values. The information states are distinct:

| Item | When net inputs are available | When net inputs are missing |
|---|---|---|
| Gross R:R | Retained and labelled as gross price-only | **May remain available** as explicitly labelled informational data, if the prices themselves are valid |
| Net R:R | Computed and labelled under the approved model | **Unavailable** — no numeric value; displayed as unavailable |
| Modelled monetary risk | Computed and labelled as modelled/stressed | **Unavailable** — never zero, never the caller-declared value relabelled as verified |
| Overall outcome | `ECONOMICS_CERTIFIED`, `ESTIMATE_ONLY`, or `REJECTED` per §9 | `INCOMPLETE` or `REJECTED` per §9 |

**Prohibition.** A gross value is never displayed, stored, or reported in a net
field, and is never described as net R:R, certified risk, or a passed net gate.
Where the overall outcome is `INCOMPLETE`, any gross R:R shown must be adjacent
to an explicit net-unavailable statement.

---

## 9. Outcome-state definitions

Proposed names: `ECONOMICS_CERTIFIED`, `ESTIMATE_ONLY`, `INCOMPLETE`,
`REJECTED`. The label `ECONOMICS_CERTIFIED` is used instead of a bare
`CERTIFIED` so that it cannot be read as certifying execution, approval, or
guaranteed loss. The names describe evidence completeness rather than
profitability.

**Prominent limitation.** `ECONOMICS_CERTIFIED` means only that the approved
economics model was satisfied using the defined, approved inputs and a current
snapshot. It does **not** authorize an order, does **not** grant human approval,
does **not** prove execution readiness, and does **not** guarantee actual
execution prices or maximum loss.

**What drives `ESTIMATE_ONLY`.** This state is determined by the source class
and approval status of the required inputs, not by the presence of project
modelling parameters. Operator-configured broker facts and unapproved
assumptions are estimate-grade and prevent certification. An applicable,
consistent `PROJECT_APPROVED` parameter (for example an approved slippage stress
assumption) participates in certification normally and does not by itself
prevent `ECONOMICS_CERTIFIED`.

| State | Definition | Permitted use | Prohibited use | Net R:R display | Monetary risk "certified"? | Execution authorization | Execution readiness proven? |
|---|---|---|---|---|---|---|---|
| `ECONOMICS_CERTIFIED` | All 15 conditions satisfied under an approved model and current snapshot | Human review with a "modelled, not guaranteed" disclosure; later, a separately approved gateway input | Order submission; any claim of guaranteed maximum loss; any claim of execution readiness | Yes, labelled | Yes, as *modelled/stressed planned risk*, never as guaranteed | Never implied | No |
| `ESTIMATE_ONLY` | One or more required broker-derived facts are operator-configured or assumed rather than `BROKER_VERIFIED`, or a required parameter is not `PROJECT_APPROVED`, and a useful estimate exists. An applicable, consistent `PROJECT_APPROVED` modelling parameter does not by itself produce this state. | Research display; planning; ranking with a visible label | Certification; actionability; any net-gate claim | Only with a clear "estimate" label, and only per §8.1 | No | Never implied | No |
| `INCOMPLETE` | A required input is missing, stale, or unavailable | Show which inputs are missing; show gross R:R only if valid and labelled (§8.1) | Numeric net certification; net-gate claim; actionability | No numeric net ratio | No | Never implied | No |
| `REJECTED` | Inputs are contradictory, invalid, or violate a limit | Show rejection reasons and preserve evidence | Any reuse as if valid | No | No | Never implied | No |

**Invariant.** No state grants order authorization. Each state object must carry
an explicit execution denial consistent with the existing policy literals.

---

## 10. Decision dependency and approval matrix

Legend: `✓` = required/blocking; `—` = not applicable; `P` = partial or
conditional.

| Decision | Architecture-only | Broker/account evidence | Both | Blocks economics contract | Blocks net R:R | Blocks modelled $2 | Blocks execution integration | Depends on |
|---|---|---|---|---|---|---|---|---|
| A-1 | ✓ | — | — | ✓ | ✓ | ✓ | ✓ | — |
| A-2 | ✓ | — | — | ✓ | ✓ | ✓ | ✓ | A-1 |
| A-3 | ✓ | — | — | ✓ | ✓ | ✓ | ✓ | A-1 |
| A-4 | ✓ | — | — | — | ✓ | P | P | A-2 |
| A-5 | ✓ | — | — | ✓ | ✓ | ✓ | ✓ | — |
| A-6 | ✓ | — | — | ✓ | ✓ | ✓ | ✓ | E-9, E-14A, E-14B |
| A-7 | ✓ | — | — | ✓ | ✓ | ✓ | ✓ | A-1 |
| A-8 | ✓ | — | — | — | — | — | ✓ | — |
| E-1 | — | ✓ | P | ✓ | ✓ | ✓ | ✓ | E-13 |
| E-2 | — | ✓ | — | ✓ | ✓ | ✓ | ✓ | E-1 |
| E-3 | — | ✓ | — | ✓ | ✓ | ✓ | ✓ | E-1 |
| E-4 | — | ✓ | P | ✓ | ✓ | ✓ | ✓ | E-1, E-13 |
| E-5 | — | ✓ | P | ✓ | ✓ | P | ✓ | E-1, E-14B |
| E-6 | — | ✓ | P | ✓ | ✓ | ✓ | ✓ | E-7 |
| E-7 | — | ✓ | P | ✓ | ✓ | ✓ | ✓ | E-1 |
| E-8 | — | ✓ | P | ✓ | ✓ | ✓ | ✓ | E-13 |
| E-9 | ✓ | — | — | ✓ | ✓ | ✓ | ✓ | — |
| E-10 | ✓ | — | — | ✓ | ✓ | ✓ | ✓ | A-1, A-8 |
| E-11 | ✓ | — | — | — | ✓ | P | ✓ | A-4 |
| E-12 | ✓ | — | — | — | — | — | P | A-4 |
| E-13 | — | ✓ | P | ✓ | ✓ | ✓ | ✓ | — |
| E-14A | ✓ | — | — | ✓ | ✓ | ✓ | ✓ | — |
| E-14B | — | ✓ | P | ✓ | ✓ | ✓ | ✓ | E-1, E-13 |
| R-1 | ✓ | P | ✓ | ✓ | ✓ | ✓ | ✓ | E-6, E-7 |
| R-2 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | E-4, E-14A, E-14B |
| R-3 | ✓ | — | — | ✓ | ✓ | ✓ | ✓ | — |
| R-4 | ✓ | P | ✓ | ✓ | ✓ | ✓ | ✓ | E-1…E-8, E-13 |

### 10.1 Dependency reading

- No E-item can be resolved by a generic default. Each requires the exact
  account/server/symbol evidence named in §6.
- A-1–A-8, E-9–E-12, and E-14A are approved as architecture and do not depend
  on broker values. E-1–E-8, E-13, and E-14B remain blocked pending evidence.
- E-13 is the foundational root: account identity and currency must be bound
  before other economics evidence is meaningful. E-1 depends on E-13 (a
  specification is authoritative only for the identified account/server), and
  E-13 does not depend on E-1. There is no cycle.
- The `$2` gate depends on E-1…E-10, E-13, E-14A, and E-14B.
- Net R:R additionally depends on the cost and reward-side treatment in E-4,
  E-5, and E-6.
- Margin requirement and free-margin sufficiency are classified in E-14A.2 as
  execution readiness, not economics certification; they cannot unlock the
  `$2` or net-R:R gates, and passing those gates does not establish them.
- Execution integration remains blocked regardless of economics approval,
  because no authorization or gateway capability exists.

---

## 11. Blocking conditions and unresolved evidence

### 11.1 Evidence acquisition list

| Evidence | Needed for | Source | Blocking |
|---|---|---|---|
| Exact account identity, server/company, account type, account currency | E-1, E-8, E-13 | Broker account context (non-secret identifiers) | Yes |
| Per-symbol specification export (tick size/value, contract size, calculation mode, currencies, digits/point, volume grid, trade mode, stops/freeze levels, sessions) | E-1, E-2, E-3, E-14B | Broker specification | Yes |
| Broker-native P&L reconciliation cases | E-2, E-3 | Broker calculation output | Yes |
| Commission/fee schedule and sample statements | E-4 | Broker schedule/history | Yes |
| Swap schedule and server-day boundary | E-5 | Broker swap specification/history | Yes |
| Slippage bound or stress model approval, plus the observations used to calibrate it | E-6, R-1 | Project approval plus demo/historical execution evidence | Yes |
| Per-symbol spread ceilings and execution convention | E-7 | Project approval plus broker data | Yes |
| FX source, per-conversion direction/side rules, freshness, rounding | E-8 | Approved FX source and project-approved conversion policy | Yes |
| Precision and boundary policy | E-9 | Project decision | Yes |
| Freshness and skew thresholds | R-4 | Project approval plus evidence | Yes |
| Certification versus execution-readiness classification and its values | E-14A (classification); E-14B (values) | Project decision for classification; broker specification for values | Values only; classification approved |
| `MR-03` or equivalent authoritative economics requirements | All | Not in repository | Yes for requirements traceability |

### 11.2 Items that cannot become approved by silence

The following remain unresolved until explicitly decided: broker data source
authority, tick-value semantics, contract-size role, cost schedule shape,
slippage bound and stress model, spread ceilings, FX source and per-conversion
side rules, freshness and skew values, the specific precision method and
tolerances, new reason codes, final API names, and any field rename. The
certification versus execution-readiness classification and the evidence
retention, access, and tamper-evidence policy are no longer in this list; they
are approved in A-7 and E-14A.

### 11.3 No default substitution

If an evidence item is unavailable, the affected decision stays
`BLOCKED_PENDING_EVIDENCE`. It does not become approved by choosing a plausible
value.

---

## 12. Documentation reconciliation findings

These findings were reported in Scope 1F.2. Batch 1 applied the two
documentation corrections in §12.1 and §12.2. The architectural mismatch in
§12.5 remains open and requires a separate approved scope.

### 12.1 Take-profit described as optional

- **File:** `docs/phase-2-execution-boundary.md`
- **Current location:** §C, numbered check 5 (lines 201–202)
- **Wording before Batch 1:** "5. Entry price and stop-loss direction/validity;
  validate optional take-profit."
- **Why it is stale:** `src/risk-policy/policy.ts` now rejects a missing
  take-profit with `TAKE_PROFIT_INVALID`; take-profit became mandatory under
  Scope 1B. The research contract also emits `R_TARGET_REQUIRED`.
- **Batch 1 correction (applied 2026-11-20):** the check now requires a
  take-profit valid for the direction, and states that omission rejects.
- **Status:** corrected in `docs/phase-2-execution-boundary.md`.

### 12.2 Caller-supplied daily P&L described as accepted

- **File:** `docs/phase-2b-production-risk-gateway-design.md`
- **Current location:** §6 "Fixed policy", "Current advisory limitation"
  (lines 294–306)
- **Exact current wording:** "... It accepts a caller-supplied `plannedRiskUsd`,
  a caller-supplied open-position count, and caller-supplied daily P&L/activation
  values. ..."
- **Why it is stale:** Scope 1A moved daily-loss policy to a separate
  host-owned argument. Agent payloads carrying `dailyPnlUsd`,
  `dailyLossLimitUsd`, `dailyLossLimitActive`, or a nested `config` are rejected
  as `CONFIG_INVALID`. The default policy is inactive and no ledger exists.
- **Batch 1 correction (applied 2026-11-20):** the passage now describes the
  separate host-owned argument, the rejection of agent-supplied daily-loss
  fields, the inactive default, and the absence of a durable ledger. Caller
  `plannedRiskUsd` and open-position count remain caller-supplied and unverified.
- **Status:** corrected in `docs/phase-2b-production-risk-gateway-design.md`.

### 12.3 Additional directly relevant inconsistency

- **File:** `docs/phase-2-execution-boundary.md` §"Implemented today"
  (line 51) still says "Deterministic, advisory risk checks using
  caller-supplied inputs." This is broadly true of the candidate and position
  snapshot but omits that daily-loss state is now host-supplied and that
  agent-supplied daily-loss fields are rejected. It does not contradict a
  safety rule, but it is imprecise.
- **Status:** not changed in Batch 1. The statement remains imprecise but does
  not contradict a safety rule; a future documentation scope may clarify it.

### 12.4 No other economics contradiction found

The remaining economics statements in `docs/phase-2b` are design proposals and
are labelled as such. `MR-03` remains absent; its contents were not
reconstructed.

### 12.5 Option A implementation versus approved Option B architecture

- **File:** `docs/phase-3/3.1-coordinator-foundation.md` (line 4)
- **Wording:** "Architecture: Option A — one centralized Trusted Host
  Coordinator design, internally separated into pure TypeScript modules."
- **Why it conflicts:** Decision A approves **Option B** — separate trusted
  services with one coordinator, requiring OS/process isolation, authenticated
  IPC, fencing, coordinator failure/recovery handling, replay protection, clear
  execution-authority ownership, and independently verifiable guarantees.
  Phase 3.1 implements the in-process alternative.
- **Status:** unresolved in Batch 1. This register records the approval; it does
  not change Phase 3.1, and no isolation, IPC authentication, fencing, recovery,
  or replay protection is claimed to exist. Correcting the architecture requires
  a separate approved scope.

---

## 13. Explicit non-goals and safety boundaries

This register does **not**:

- implement or approve an economics model, calculator, prototype, or formula;
- supply any broker specification, tick value, contract size, commission, fee,
  swap, spread, slippage, or FX value;
- reclassify `plannedRiskUsd` as verified;
- change the `$2`, `1.5`, or `$20` references;
- change `rewardRisk`, `rewardRiskBasis`, `plannedRiskBasis`, or
  `verifiedMonetaryRisk`;
- change research actionability or provenance switches;
- add reason codes or final API names;
- treat gross R:R as net R:R, or display a gross value in a net field;
- treat margin requirement, free margin, or session state as part of economics
  certification, or claim execution readiness from certification;
- wire the risk policy into production;
- add a gateway, ledger, authorization, or MT5 adapter;
- enable live or demo trading;
- introduce automatic emergency closure or automatic retry of an ambiguous
  order.

**Preserved boundaries.** Advisory-only output remains; human approval is not
authorization; the emergency response remains block entries, lock the execution
gateway, preserve evidence, alert the operator, and require human authorization
before closure; ambiguous execution status is never retried automatically.

---

## 14. Approval checklist and decision log

The register is ready for review when each line below is explicitly decided.
A checkbox is not approved until an approver, date, and evidence reference are
recorded. Items checked below were approved by the operator on 2026-11-20 and
are recorded in §14.6. A checked item is approved policy, not implementation.

### 14.1 Architecture decisions

- [x] A-1 Host-only economics authority (including the structural-only trust
      limitation)
- [x] A-2 Evidence classification: role, source class, and consistency state,
      including `PROJECT_APPROVED` and the promotion rule for
      `OPERATOR_CONFIGURED`
- [x] A-3 Fail-closed unknown economics
- [x] A-4 Gross/net coexistence and additive fields
- [x] A-5 Verified risk / modelled risk / realised risk classification
- [x] A-6 Minimum tradable volume, actual permitted volume, and ambiguity
      rejection
- [x] A-7 Persisted evidence and governance, including rejected attempts,
      seven-year retention, holds, access control, hash chain, independent
      verification, and tamper detection
- [x] A-8 Advisory/execution separation unchanged

### 14.2 Evidence-dependent decisions

- [ ] E-1 Instrument specification authority
- [ ] E-2 Tick-value semantics
- [ ] E-3 Contract size and calculation mode
- [ ] E-4 Commission and fee schedule
- [ ] E-5 Swap and financing
- [ ] E-6 Slippage model (history vs stress model vs selected assumptions)
- [ ] E-7 Spread convention
- [ ] E-8 Account-currency conversion (per-conversion records, no universal
      side rule)
- [x] E-9 Precision and rounding, deterministic monetary arithmetic, and
      no sub-`1.5` acceptance
- [x] E-10 Calculator location and policy consumption
- [x] E-11 Field naming and migration
- [x] E-12 Gross R:R display
- [ ] E-13 Account identity and currency
- [x] E-14A Broker trading-constraint architecture and the certification versus
      execution-readiness classification
- [ ] E-14B Broker-specific constraint values (blocked pending read-only
      evidence acquisition)

### 14.3 Mandatory refinements

- [x] R-1 Entry, stop-exit, and take-profit-exit execution uncertainty
      (explicit BUY/SELL sides; spread counted once)
- [x] R-2 Nonlinear volume-dependent costs (binary search only with proven
      monotonicity)
- [x] R-3 Modelled risk is not guaranteed maximum loss
- [x] R-4 Snapshot consistency and freshness (per-input ages plus approved
      skew; numeric thresholds still require separate approval)

### 14.4 Certification and states

- [ ] The 15 certification conditions in §8
- [ ] The gross-information rule in §8.1 (gross may remain; net and monetary
      risk must not be fabricated)
- [ ] The four outcome states in §9, including the `ECONOMICS_CERTIFIED`
      label and its prominent limitation
- [ ] No state grants execution authorization or proves execution readiness

### 14.5 Evidence and documentation

- [ ] Evidence acquisition list in §11.1 assigned an owner and a read-only
      retrieval method
- [x] A-7 retention period, access rule, and tamper-evidence approach explicitly
      decided
- [ ] `MR-03` recorded as unavailable, or supplied
- [x] The two documentation corrections in §12 applied in Batch 1 as
      documentation-only corrections
- [x] No item promoted from `PROPOSED` to approved without explicit sign-off

### 14.6 Decision log

| Date | Decision ID | New status | Approver | Evidence reference | Notes |
|---|---|---|---|---|---|
| 2026-11-20 | A-1 | `APPROVED` | Operator | Scope 1F.3 instruction | Host-owned trust boundary; structural only |
| 2026-11-20 | A-2 | `APPROVED` | Operator | Scope 1F.3 instruction | Seven-field input provenance |
| 2026-11-20 | A-3 | `APPROVED` | Operator | Scope 1F.3 instruction | Fail closed with explicit reason |
| 2026-11-20 | A-4 | `APPROVED` | Operator | Scope 1F.3 instruction | Gross/net separation |
| 2026-11-20 | A-5 | `APPROVED` | Operator | Scope 1F.3 instruction | Verified/modelled/realised risk |
| 2026-11-20 | A-6 | `APPROVED` | Operator | Scope 1F.3 instruction | Minimum and actual permitted volume |
| 2026-11-20 | A-7 | `APPROVED` | Operator | Scope 1F.3 instruction | Seven-year retention; hash chain; access control |
| 2026-11-20 | A-8 | `APPROVED` | Operator | Scope 1F.3 instruction | Non-authorizing certification |
| 2026-11-20 | E-9 | `APPROVED` | Operator | Scope 1F.3 instruction | Deterministic monetary arithmetic; 1.5:1 |
| 2026-11-20 | E-10 | `APPROVED` | Operator | Scope 1F.3 instruction | Host-only calculator |
| 2026-11-20 | E-11 | `APPROVED` | Operator | Scope 1F.3 instruction | Preserve existing fields; additive change |
| 2026-11-20 | E-12 | `APPROVED` | Operator | Scope 1F.3 instruction | Explicit gross/net labels |
| 2026-11-20 | E-14A | `APPROVED` | Operator | Scope 1F.3 instruction | Constraint architecture; freeze level is readiness-only |
| 2026-11-20 | R-1 | `APPROVED` | Operator | Scope 1F.3 instruction | Entry, stop exit, take-profit exit slippage |
| 2026-11-20 | R-2 | `APPROVED` | Operator | Scope 1F.3 instruction | Costs at actual volume |
| 2026-11-20 | R-3 | `APPROVED` | Operator | Scope 1F.3 instruction | Modelled risk is not guaranteed maximum loss |
| 2026-11-20 | R-4 | `APPROVED` | Operator | Scope 1F.3 instruction | Freshness and timestamp consistency |
| 2026-11-20 | E-1–E-8, E-13, E-14B | `BLOCKED_PENDING_EVIDENCE` | Operator | Scope 1F.3 instruction | Remain blocked; no broker access authorized |

---

## Appendix A — Repository evidence index

| Reference | Used for |
|---|---|
| `src/risk-policy/limits.ts` | `$2` and `1.5` constants |
| `src/risk-policy/policy.ts` | Advisory approval shape, gross R:R, trust flags, host daily-loss separation |
| `src/research-contract/contract.ts` | Candidate fields, provenance switches, reason bridge |
| `src/research-contract/validation.ts` | Gross ratio gate, planned-risk cap, actionability block |
| `src/market-data/contract.ts` | Quote, metadata, freshness, validation |
| `src/market-data/service.ts` | Read-only service boundary and audit events |
| `src/market-data/transport.ts` | Authenticated read-only transport |
| `src/exnessai-coordinator/types.ts` | Consistency vocabulary and limitations |
| `tests/test_phase2_contract.py` | Illustrative test-local sizing double |
| `docs/phase-2-execution-boundary.md` | Phase 2 boundary and mandatory take-profit rule |
| `docs/phase-2b-production-risk-gateway-design.md` | Design-only risk/economics prose and host-owned daily-loss wording |
| `docs/phase-3/3.0-contract-freeze.md` | D-16 host-only authorization and provenance switches |
| `docs/phase-3/3.1-coordinator-foundation.md` | Deferred economics decisions and scope exclusions |
| `docs/security/exnessai/3.7-R.md` | Security invariants; no economics content found |
| `MR-03` | **Not present**; recorded as `EVIDENCE_MISSING` |

---

**Scope 1F, as refined by Scope 1F.1 and reconciled by Batch 1, records the
operator-approved policy decisions (A-1–A-8, E-9–E-12, E-14A, R-1–R-4) and the
decisions still blocked pending evidence. No economics specification,
calculator, gateway, evidence store, or execution capability is implemented or
authorized by this document.**
