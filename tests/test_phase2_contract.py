"""SPECIFICATION TESTS ONLY: test-local reference model, not production security.

No MT5 package, production gateway, or adapter is imported or initialized here.
Passing these tests does not demonstrate enforcement in the current system.
"""
import ast
import math
import threading
import unittest
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timedelta, timezone
from pathlib import Path


NOW = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc)
ENABLED = {"XAUUSD", "XAGUSD", "EURUSD"}


@dataclass(frozen=True)
class Candidate:
    candidate_id: str = "cand-1"
    symbol: str = "XAUUSD"
    direction: str = "BUY"
    source_timestamp: datetime = NOW
    quote_timestamp: datetime = NOW
    entry_price: float = 100.0
    stop_loss: float = 99.0
    take_profit: float | None = 102.0
    strategy_id: str = "test-strategy-v1"
    evidence: tuple = ("mock-evidence",)
    validation_status: str = "valid"


@dataclass(frozen=True)
class Approval:
    approval_id: str
    candidate_id: str
    candidate_digest: str
    symbol: str
    direction: str
    volume: float
    stop_loss: float
    max_risk_usd: float
    account_id: str
    demo: bool
    session_id: str
    created: datetime
    expires: datetime
    quote_version: str
    account_version: str
    risk_version: str


class SharedLock:
    """In-process test double only; does not establish cross-process safety."""
    def __init__(self):
        self.guard = threading.Lock()
        self.reserved = False

    def reserve(self):
        with self.guard:
            if self.reserved:
                return False
            self.reserved = True
            return True

    def release(self):
        with self.guard:
            self.reserved = False


class PersistentState:
    """Shared test fixture that simulates persisted reservation/reconcile state."""
    def __init__(self):
        self.lock = SharedLock()
        self.ambiguous = False
        self.approvals = {}
        self.used_approval_ids = set()
        self.revoked_sessions = set()
        self.ledger = {"healthy": True, "daily_pnl_usd": 0.0,
                       "limit_active": False, "risk_version": "risk-v1"}


def numeric(value, *, positive=False, nonnegative=False):
    if type(value) not in (int, float):
        return False
    try:
        finite = math.isfinite(value)
    except OverflowError:
        return False
    if not finite:
        return False
    return value > 0 if positive else value >= 0 if nonnegative else True


def valid_utc(value):
    return (type(value) is datetime and value.tzinfo is not None and
            value.utcoffset() == timedelta(0))


class ReferenceContractModel:
    """Test-only specification model; no broker or production implementation."""
    def __init__(self, state=None):
        self.state = state or PersistentState()
        self.lock = self.state.lock
        self.submit_attempts = 0

    @staticmethod
    def _digest(candidate):
        # Deterministic test binding only, NOT cryptographic verification.
        return repr(tuple(asdict(candidate).items()))

    def _candidate_errors(self, candidate, env):
        if type(candidate) is not Candidate:
            return "CANDIDATE_SCHEMA_INVALID"
        for field in (candidate.candidate_id, candidate.symbol, candidate.direction,
                      candidate.strategy_id, candidate.validation_status):
            if type(field) is not str or not field.strip():
                return "CANDIDATE_FIELD_INVALID"
        if type(candidate.symbol) is not str or candidate.symbol not in ENABLED:
            return "SYMBOL_NOT_APPROVED"
        if candidate.direction not in ("BUY", "SELL"):
            return "DIRECTION_INVALID"
        if not valid_utc(candidate.source_timestamp) or not valid_utc(candidate.quote_timestamp):
            return "TIMESTAMP_INVALID"
        if candidate.source_timestamp > NOW or candidate.quote_timestamp > NOW:
            return "TIMESTAMP_FUTURE"
        max_age = env.get("max_quote_age")
        if not numeric(max_age, nonnegative=True):
            return "QUOTE_AGE_CONFIG_INVALID"
        if (NOW-candidate.quote_timestamp).total_seconds() > max_age:
            return "QUOTE_STALE"
        if candidate.validation_status != "valid":
            return "CANDIDATE_NOT_VALIDATED"
        if not numeric(candidate.entry_price, positive=True) or not numeric(candidate.stop_loss, positive=True):
            return "PRICE_INVALID"
        if candidate.direction == "BUY" and candidate.stop_loss >= candidate.entry_price:
            return "STOP_INVALID"
        if candidate.direction == "SELL" and candidate.stop_loss <= candidate.entry_price:
            return "STOP_INVALID"
        if candidate.take_profit is not None:
            if not numeric(candidate.take_profit, positive=True):
                return "TAKE_PROFIT_INVALID"
            if candidate.direction == "BUY" and candidate.take_profit <= candidate.entry_price:
                return "TAKE_PROFIT_INVALID"
            if candidate.direction == "SELL" and candidate.take_profit >= candidate.entry_price:
                return "TAKE_PROFIT_INVALID"
        if type(candidate.evidence) is not tuple or not candidate.evidence or any(
                type(item) is not str or not item.strip() for item in candidate.evidence):
            return "EVIDENCE_INVALID"
        spread, max_spread = env.get("spread"), env.get("max_spread")
        if max_spread is None:
            return "SPREAD_CONFIG_MISSING"
        if not numeric(max_spread, nonnegative=True) or not numeric(spread, nonnegative=True):
            return "SPREAD_INVALID"
        if spread > max_spread:
            return "SPREAD_TOO_WIDE"
        return None

    def _economics_and_size(self, candidate, env):
        meta = env.get("metadata")
        required = ("tick_size", "tick_value", "contract_size", "account_to_usd",
                    "execution_cost_per_lot_usd")
        if not isinstance(meta, dict) or any(not numeric(meta.get(k), positive=True) for k in required):
            return None, "BROKER_ECONOMICS_INVALID"
        volume_min, volume_step, volume_max = (env.get(k) for k in
                                              ("volume_min", "volume_step", "volume_max"))
        if not all(numeric(v, positive=True) for v in (volume_min, volume_step, volume_max)):
            return None, "VOLUME_METADATA_INVALID"
        distance = abs(candidate.entry_price-candidate.stop_loss)
        # Illustrative test math only: production must confirm symbol-specific
        # tick-value semantics, convert to account currency/USD, and include
        # slippage, commissions, fees and other execution costs conservatively.
        per_lot_risk_usd = ((distance/meta["tick_size"])*meta["tick_value"]*
                            meta["account_to_usd"] + meta["execution_cost_per_lot_usd"])
        if not numeric(per_lot_risk_usd, positive=True):
            return None, "RISK_CALCULATION_INVALID"
        raw_volume = min(2.0/per_lot_risk_usd, volume_max)
        volume = math.floor(raw_volume/volume_step)*volume_step
        if volume < volume_min:
            return None, "MIN_VOLUME_EXCEEDS_RISK"
        planned_risk = volume*per_lot_risk_usd
        if not numeric(planned_risk, nonnegative=True) or planned_risk > 2.0 + 1e-9:
            return None, "RISK_LIMIT_EXCEEDED"
        return (volume, planned_risk), None

    def approve(self, candidate, env):
        # Checks that do not read mutable account/position state run first.
        if env.get("connected") is not True or env.get("demo") is not True:
            return None, "ACCOUNT_NOT_VERIFIED_DEMO"
        auth = env.get("authorization")
        if not isinstance(auth, dict) or type(auth.get("id")) is not str or not auth["id"]:
            return None, "SESSION_AUTH_MISSING"
        if auth["id"] in self.state.revoked_sessions:
            return None, "SESSION_AUTH_REVOKED"
        if not valid_utc(auth.get("expiry")) or auth["expiry"] <= NOW:
            return None, "SESSION_AUTH_EXPIRED"
        error = self._candidate_errors(candidate, env)
        if error:
            return None, error
        size, error = self._economics_and_size(candidate, env)
        if error:
            return None, error

        # Reserve before inspecting positions or mutable account/ledger state.
        if not self.lock.reserve():
            return None, "GLOBAL_LOCK_BUSY"
        approval_created = False
        try:
            if env.get("positions") is None:
                return None, "POSITION_STATE_UNKNOWN"
            if len(env["positions"]) > 0:
                return None, "POSITION_EXISTS"
            ledger = self.state.ledger
            if not isinstance(ledger, dict) or ledger.get("healthy") is not True:
                return None, "LEDGER_UNHEALTHY"
            if not numeric(ledger.get("daily_pnl_usd")):
                return None, "LEDGER_UNHEALTHY"
            if ledger.get("limit_active") is True and ledger["daily_pnl_usd"] <= -20:
                return None, "DAILY_LIMIT_REACHED"
            if type(ledger.get("risk_version")) is not str or not ledger["risk_version"]:
                return None, "LEDGER_VERSION_INVALID"
            account_id = env.get("account_id")
            if type(account_id) is not str or not account_id:
                return None, "ACCOUNT_ID_INVALID"
            quote_version, account_version = env.get("quote_version"), env.get("account_version")
            if not all(type(v) is str and v for v in (quote_version, account_version)):
                return None, "STATE_VERSION_MISSING"
            approval_id = f"approval-{len(self.state.approvals)+1}"
            approval = Approval(
                approval_id, candidate.candidate_id, self._digest(candidate),
                candidate.symbol, candidate.direction, size[0], candidate.stop_loss,
                2.0, account_id, True, auth["id"], NOW, NOW+timedelta(seconds=30),
                quote_version, account_version, ledger["risk_version"],
            )
            self.state.approvals[approval_id] = approval
            approval_created = True
            return approval, None
        finally:
            # Successful approvals reserve the account. Rejected paths release.
            if not approval_created:
                self.lock.release()

    def consume(self, approval, candidate, env, now=NOW):
        # Use the same in-process synchronization primitive as SharedLock's
        # reservation state. This makes the test model's check-and-consume
        # operation atomic among threads sharing this object; it is not durable
        # or cross-process production storage.
        with self.lock.guard:
            if type(approval) is not Approval:
                return False
            stored = self.state.approvals.get(approval.approval_id)
            if (stored is None or stored != approval or
                    approval.approval_id in self.state.used_approval_ids):
                return False
            if not valid_utc(now) or approval.expires <= now:
                return False
            if approval.account_id != env.get("account_id") or env.get("demo") is not True:
                return False
            auth = env.get("authorization")
            if (not isinstance(auth, dict) or type(auth.get("id")) is not str or
                    not auth["id"] or auth["id"] != approval.session_id):
                return False
            session_expiry = auth.get("expiry")
            if not valid_utc(session_expiry) or session_expiry <= now:
                return False
            if approval.session_id in self.state.revoked_sessions:
                return False
            if (approval.quote_version != env.get("quote_version") or
                    approval.account_version != env.get("account_version") or
                    approval.risk_version != self.state.ledger.get("risk_version")):
                return False
            if approval.candidate_id != getattr(candidate, "candidate_id", None):
                return False
            if approval.candidate_digest != self._digest(candidate):
                return False
            if (approval.symbol != candidate.symbol or approval.direction != candidate.direction or
                    approval.stop_loss != candidate.stop_loss):
                return False
            self.state.used_approval_ids.add(approval.approval_id)
            return True

    def observe_submission_outcome(self, outcome):
        if outcome in ("timeout", "null", "ambiguous", "disconnect"):
            self.state.ambiguous = True
            self.lock.reserved = True
            return "RECONCILE_REQUIRED"
        return "KNOWN_RESULT_REQUIRES_RECONCILIATION"

    def retry_submission(self):
        if self.state.ambiguous or self.lock.reserved:
            return False
        self.submit_attempts += 1
        return True


def good_env(**overrides):
    env = {
        "connected": True, "demo": True, "account_id": "demo-account-1",
        "authorization": {"id": "session-1", "expiry": NOW+timedelta(hours=1)},
        "max_quote_age": 60, "spread": 0.1, "max_spread": 0.5,
        "metadata": {"tick_size": 0.01, "tick_value": 1.0, "contract_size": 1.0,
                     "account_to_usd": 1.0, "execution_cost_per_lot_usd": 0.01},
        "volume_min": 0.01, "volume_step": 0.01, "volume_max": 100.0,
        "positions": [], "quote_version": "quote-v1", "account_version": "acct-v1",
    }
    env.update(overrides)
    return env


class Phase2ContractSpecificationTests(unittest.TestCase):
    """Tests exercise only the test-local reference model, never production gateway code."""
    def setUp(self):
        self.model = ReferenceContractModel()
        self.candidate = Candidate()
        self.env = good_env()

    def rejected(self, candidate=None, env=None, expected=None):
        approval, reason = self.model.approve(self.candidate if candidate is None else candidate,
                                              self.env if env is None else env)
        self.assertIsNone(approval)
        if expected:
            self.assertEqual(reason, expected)
        return reason

    def test_01_valid_candidate_enters_approval_workflow(self):
        approval, error = self.model.approve(self.candidate, self.env)
        self.assertIsNone(error); self.assertIsInstance(approval, Approval)

    def test_02_unapproved_symbol_rejected(self):
        self.rejected(replace(self.candidate, symbol="DXY"), expected="SYMBOL_NOT_APPROVED")

    def test_03_nasdaq_and_btc_rejected(self):
        self.assertEqual(ENABLED, {"XAUUSD", "XAGUSD", "EURUSD"})
        for symbol in ("NAS100", "USTEC", "BTCUSD", "US100", "NAS100m", "USTECm"):
            self.rejected(replace(self.candidate, symbol=symbol),
                          expected="SYMBOL_NOT_APPROVED")

    def test_04_stale_quote_rejected(self):
        self.rejected(replace(self.candidate, quote_timestamp=NOW-timedelta(minutes=5)), expected="QUOTE_STALE")

    def test_05_missing_or_invalid_stop_rejected(self):
        self.rejected(replace(self.candidate, stop_loss=None), expected="PRICE_INVALID")
        self.rejected(replace(self.candidate, stop_loss=float("nan")), expected="PRICE_INVALID")

    def test_06_inconsistent_stop_rejected(self):
        self.rejected(replace(self.candidate, stop_loss=101), expected="STOP_INVALID")

    def test_07_missing_spread_configuration_rejected(self):
        self.rejected(env=good_env(max_spread=None), expected="SPREAD_CONFIG_MISSING")

    def test_08_missing_account_verification_rejected(self):
        self.rejected(env=good_env(connected=False), expected="ACCOUNT_NOT_VERIFIED_DEMO")

    def test_09_live_account_rejected(self):
        self.rejected(env=good_env(demo=False), expected="ACCOUNT_NOT_VERIFIED_DEMO")

    def test_10_unknown_account_type_rejected(self):
        self.rejected(env=good_env(demo=None), expected="ACCOUNT_NOT_VERIFIED_DEMO")

    def test_11_missing_session_authorization_rejected(self):
        self.rejected(env=good_env(authorization=None), expected="SESSION_AUTH_MISSING")

    def test_12_expired_authorization_rejected(self):
        auth = {"id": "session-1", "expiry": NOW-timedelta(seconds=1)}
        self.rejected(env=good_env(authorization=auth), expected="SESSION_AUTH_EXPIRED")

    def test_13_revoked_authorization_rejected(self):
        self.model.state.revoked_sessions.add("session-1")
        self.rejected(expected="SESSION_AUTH_REVOKED")

    def test_14_planned_risk_is_bounded_to_two_dollars(self):
        approval, error = self.model.approve(self.candidate, self.env)
        self.assertIsNone(error); self.assertLessEqual(approval.max_risk_usd, 2.0)

    def test_15_minimum_volume_exceeding_budget_rejected(self):
        env = good_env(volume_min=1.0, volume_step=1.0)
        self.rejected(env=env, expected="MIN_VOLUME_EXCEEDS_RISK")

    def test_16_missing_or_invalid_contract_economics_rejected(self):
        cases = ({"tick_size": 0}, {"tick_value": float("nan")},
                 {"contract_size": -1}, {"account_to_usd": None},
                 {"execution_cost_per_lot_usd": -1})
        for patch in cases:
            meta = dict(self.env["metadata"]); meta.update(patch)
            self.rejected(env=good_env(metadata=meta), expected="BROKER_ECONOMICS_INVALID")

    def test_17_manual_position_blocks_candidate(self):
        self.rejected(env=good_env(positions=[{"origin": "manual"}]), expected="POSITION_EXISTS")

    def test_18_other_ea_position_blocks_candidate(self):
        self.rejected(env=good_env(positions=[{"origin": "other-ea"}]), expected="POSITION_EXISTS")

    def test_19_daily_limit_is_inactive_by_default_even_beyond_threshold(self):
        self.model.state.ledger["daily_pnl_usd"] = -25.0
        approval, error = self.model.approve(self.candidate, self.env)
        self.assertIsNone(error); self.assertIsNotNone(approval)

    def test_20_activated_daily_limit_blocks_new_entries(self):
        self.model.state.ledger.update(daily_pnl_usd=-20.0, limit_active=True)
        self.rejected(expected="DAILY_LIMIT_REACHED")

    def test_21_missing_or_corrupt_ledger_blocks_entries(self):
        self.model.state.ledger = None
        self.rejected(expected="LEDGER_UNHEALTHY")

    def test_22_duplicate_approval_replay_rejected(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        self.assertTrue(self.model.consume(approval, self.candidate, self.env))
        self.assertFalse(self.model.consume(approval, self.candidate, self.env))

    def test_23_altered_approval_rejected(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        altered = replace(approval, volume=approval.volume + 1)
        self.assertFalse(self.model.consume(altered, self.candidate, self.env))

    def test_24_altered_candidate_rejected(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        altered = replace(self.candidate, entry_price=100.5)
        self.assertFalse(self.model.consume(approval, altered, self.env))

    def test_25_approval_rejects_expiry_revocation_and_account_mismatch(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        self.assertFalse(self.model.consume(approval, self.candidate, self.env,
                                           now=approval.expires+timedelta(seconds=1)))
        self.model.state.revoked_sessions.add(approval.session_id)
        self.assertFalse(self.model.consume(approval, self.candidate, self.env))
        self.model.state.revoked_sessions.clear()
        self.assertFalse(self.model.consume(approval, self.candidate,
                                           good_env(account_id="other-account")))

    def test_25a_consume_rejects_expired_session_authorization(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        env = good_env(authorization={"id": approval.session_id,
                                     "expiry": NOW+timedelta(seconds=15)})
        self.assertFalse(self.model.consume(approval, self.candidate, env,
                                            now=NOW+timedelta(seconds=20)))
        self.assertNotIn(approval.approval_id, self.model.state.used_approval_ids)

    def test_25b_consume_rejects_missing_or_malformed_session_authorization(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        invalid_authorizations = (
            None,
            "session-1",
            {},
            {"id": approval.session_id},
            {"id": approval.session_id, "expiry": "later"},
            {"id": True, "expiry": NOW+timedelta(hours=1)},
            {"id": "other-session", "expiry": NOW+timedelta(hours=1)},
        )
        for authorization in invalid_authorizations:
            with self.subTest(authorization=authorization):
                self.assertFalse(self.model.consume(
                    approval, self.candidate,
                    good_env(authorization=authorization)))
                self.assertNotIn(approval.approval_id,
                                 self.model.state.used_approval_ids)

    def test_25c_consume_rejects_revoked_session_authorization(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        self.model.state.revoked_sessions.add(approval.session_id)
        self.assertFalse(self.model.consume(approval, self.candidate, self.env))
        self.assertNotIn(approval.approval_id, self.model.state.used_approval_ids)

    def test_26_approval_binds_quote_account_and_risk_versions(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        self.assertFalse(self.model.consume(approval, self.candidate,
                                           good_env(quote_version="quote-v2")))
        self.assertFalse(self.model.consume(approval, self.candidate,
                                           good_env(account_version="acct-v2")))
        self.model.state.ledger["risk_version"] = "risk-v2"
        self.assertFalse(self.model.consume(approval, self.candidate, self.env))

    def test_27_symbol_and_direction_transfer_rejected(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        self.assertFalse(self.model.consume(approval, replace(self.candidate, symbol="EURUSD"), self.env))
        sell = replace(self.candidate, direction="SELL", stop_loss=101, take_profit=98)
        self.assertFalse(self.model.consume(approval, sell, self.env))

    def test_28_ambiguous_outcomes_hold_lock_and_require_reconcile(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        self.assertIsNotNone(approval)
        for outcome in ("timeout", "null", "ambiguous", "disconnect"):
            self.assertEqual(self.model.observe_submission_outcome(outcome), "RECONCILE_REQUIRED")
            self.assertTrue(self.model.lock.reserved)
            self.assertFalse(self.model.retry_submission())
        self.assertEqual(self.model.submit_attempts, 0)

    def test_29_restart_recovers_persistent_ambiguous_state(self):
        approval, _ = self.model.approve(self.candidate, self.env)
        self.assertIsNotNone(approval)
        self.model.observe_submission_outcome("timeout")
        restarted = ReferenceContractModel(state=self.model.state)
        self.assertTrue(restarted.lock.reserved)
        new, reason = restarted.approve(replace(self.candidate, candidate_id="after-restart"), self.env)
        self.assertIsNone(new); self.assertEqual(reason, "GLOBAL_LOCK_BUSY")

    def test_30_failed_approval_releases_reservation(self):
        reason = self.rejected(env=good_env(positions=[{"origin": "manual"}]))
        self.assertEqual(reason, "POSITION_EXISTS")
        self.assertFalse(self.model.lock.reserved)

    def test_31_lock_is_reserved_before_positions_and_ledger_are_read(self):
        class ObservedState(PersistentState):
            @property
            def ledger(self):
                if not self.lock.reserved:
                    raise AssertionError("ledger read before reservation")
                return self._ledger
            @ledger.setter
            def ledger(self, value):
                self._ledger = value
        model = ReferenceContractModel(ObservedState())
        class ObservedEnv(dict):
            def get(self, key, default=None):
                if key in ("positions",) or key == "account_snapshot":
                    self.assert_reserved()
                return super().get(key, default)
            def assert_reserved(self):
                if not model.lock.reserved:
                    raise AssertionError("mutable account/position read before lock")
        env = ObservedEnv(self.env)
        approval, error = model.approve(self.candidate, env)
        self.assertIsNone(error); self.assertIsNotNone(approval)

    def test_32_concurrent_attempts_serialize_in_reference_model(self):
        lock = SharedLock()
        state = PersistentState(); state.lock = lock
        models = [ReferenceContractModel(state), ReferenceContractModel(state)]
        barrier = threading.Barrier(2); results = []
        def attempt(model):
            barrier.wait()
            results.append(model.approve(self.candidate, self.env))
        workers = [threading.Thread(target=attempt, args=(m,)) for m in models]
        for worker in workers: worker.start()
        for worker in workers: worker.join()
        self.assertEqual(sum(a is not None for a, _ in results), 1)
        self.assertEqual(sum(e == "GLOBAL_LOCK_BUSY" for _, e in results), 1)

    def test_33_scanner_diagnostic_static_order_path_inventory(self):
        forbidden = {"order_send", "order_send_async", "order_modify", "order_close",
                     "position_modify", "position_close", "trade_transaction"}
        observed = {}
        for filename in ("mt5_skill_bridge.py", "detect_4_markets.py",
                         "market_universe.py", "scanner_config.py"):
            tree = ast.parse(Path(filename).read_text(encoding="utf-8-sig"))
            direct = {node.func.attr for node in ast.walk(tree)
                      if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)}
            # Detect basic aliases such as send = mt5.order_send; send(...).
            aliases = {node.targets[0].id for node in ast.walk(tree)
                       if isinstance(node, ast.Assign) and len(node.targets) == 1
                       and isinstance(node.targets[0], ast.Name)
                       and isinstance(node.value, ast.Attribute)
                       and node.value.attr in forbidden}
            aliases |= {alias.asname or alias.name for node in ast.walk(tree)
                        if isinstance(node, ast.ImportFrom)
                        for alias in node.names if alias.name in forbidden}
            direct |= {node.func.id for node in ast.walk(tree)
                       if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)} & aliases
            observed[filename] = direct & forbidden
        for filename, found in observed.items():
            self.assertFalse(found, f"direct order path in {filename}")
        # The previously order-capable scripts are contained and absent from
        # the repository, so this inventory must not find them at the root.
        for filename in ("sphere_bot.py", "apex_gold_agent.py"):
            self.assertFalse(Path(filename).exists(), f"{filename} must stay absent")

    def test_34_research_role_cannot_mint_approval_in_reference_contract(self):
        class ResearchRole:
            def propose(self, candidate): return candidate
        self.assertFalse(hasattr(ResearchRole(), "approve"))

    def test_35_malformed_candidate_fields_reject_without_exception(self):
        malformed = (replace(self.candidate, candidate_id=""),
                     replace(self.candidate, strategy_id=""),
                     replace(self.candidate, source_timestamp="now"),
                     replace(self.candidate, quote_timestamp=NOW.replace(tzinfo=None)),
                     replace(self.candidate, entry_price=True),
                     replace(self.candidate, evidence=(object(),)))
        for candidate in malformed:
            approval, error = self.model.approve(candidate, self.env)
            self.assertIsNone(approval); self.assertIsNotNone(error)

    def test_36_concurrent_consumers_consume_approval_exactly_once(self):
        approval, error = self.model.approve(self.candidate, self.env)
        self.assertIsNone(error)
        self.assertIsNotNone(approval)
        worker_count = 12
        barrier = threading.Barrier(worker_count)
        results = []
        results_guard = threading.Lock()

        def consume_once():
            barrier.wait()
            result = self.model.consume(approval, self.candidate, self.env)
            with results_guard:
                results.append(result)

        workers = [threading.Thread(target=consume_once)
                   for _ in range(worker_count)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join()

        self.assertEqual(sum(result is True for result in results), 1)
        self.assertEqual(sum(result is False for result in results), worker_count-1)
        self.assertFalse(self.model.consume(approval, self.candidate, self.env))

if __name__ == "__main__":
    unittest.main()
