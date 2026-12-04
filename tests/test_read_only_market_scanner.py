import ast
import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from market_universe import (
    CORE_INSTRUMENTS,
    Instrument,
    enabled_instruments,
    validate_instrument_universe,
)
from mt5_skill_bridge import (
    _finite,
    _is_number,
    _utc_from_epoch,
    available_symbol_names,
    resolve_exact_symbols,
    run_cycle,
    scan,
)
from scanner_config import SUPPORTED_TIMEFRAMES, ScannerSettings, validate_settings


NOW = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc)


class FakeMT5:
    SYMBOL_TRADE_MODE_DISABLED = 0
    SYMBOL_TRADE_MODE_LONGONLY = 1
    SYMBOL_TRADE_MODE_SHORTONLY = 2
    SYMBOL_TRADE_MODE_CLOSEONLY = 3
    SYMBOL_TRADE_MODE_FULL = 4
    TIMEFRAME_M5 = 5

    def __init__(self, names=None, ticks=None, rates=None, trade_mode=4, missing_constants=()):
        self.names = names or ["XAUUSD", "XAGUSD", "EURUSD", "XAUUSDm", "US100"]
        self.ticks = ticks or {}
        self.rates = rates or {}
        self.trade_mode = trade_mode
        self.info_requests = []
        self.tick_requests = []
        self.rate_requests = []
        self.symbol_list_requests = 0
        self.missing_constants = set(missing_constants)

    def __getattribute__(self, name):
        if name in object.__getattribute__(self, "missing_constants"):
            raise AttributeError(name)
        return object.__getattribute__(self, name)

    def symbols_get(self):
        self.symbol_list_requests += 1
        return [SimpleNamespace(name=name) for name in self.names]

    def symbol_info(self, symbol):
        self.info_requests.append(symbol)
        if self.trade_mode == "MISSING":
            return SimpleNamespace()
        return SimpleNamespace(trade_mode=self.trade_mode)

    def symbol_info_tick(self, symbol):
        self.tick_requests.append(symbol)
        return self.ticks.get(symbol, SimpleNamespace(
            bid=99.9, ask=100.0, time=NOW.timestamp()))

    def copy_rates_from_pos(self, symbol, timeframe, start, count):
        self.rate_requests.append(symbol)
        return self.rates.get(symbol, valid_rates())


class PreflightFakeMT5(FakeMT5):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.initialize_calls = 0
        self.shutdown_calls = 0

    def initialize(self):
        self.initialize_calls += 1
        return False

    def shutdown(self):
        self.shutdown_calls += 1


class BadNamesMT5(FakeMT5):
    def __init__(self, names):
        super().__init__()
        self.bad_names = names

    def symbols_get(self):
        self.symbol_list_requests += 1
        return self.bad_names


class PerSymbolMT5(FakeMT5):
    """Fake terminal with per-symbol availability and trade modes."""

    def __init__(self, names, modes):
        super().__init__(names=names)
        self.modes = modes

    def symbol_info(self, symbol):
        self.info_requests.append(symbol)
        if symbol not in self.modes:
            return None
        return SimpleNamespace(trade_mode=self.modes[symbol])


def valid_rates(count=25, last_time=None):
    last_time = last_time if last_time is not None else NOW.timestamp()
    rows = []
    for i in range(count):
        close = 100.0 + i * 0.2
        rows.append({"time": last_time - (count - i - 1) * 300,
                     "open": close - 0.05, "high": close + 0.1,
                     "low": close - 0.1, "close": close})
    return rows


def settings(**kwargs):
    base = dict(max_tick_age_seconds=120, max_candle_age_seconds=600,
                max_spread=0.5, min_normalized_momentum=0.1,
                candle_count=25, timeframe=5)
    base.update(kwargs)
    return ScannerSettings(**base)


class ScannerTests(unittest.TestCase):
    def test_default_universe_has_strictly_three_instruments(self):
        self.assertEqual([i.broker_symbol for i in enabled_instruments()],
                         ["XAUUSD", "XAGUSD", "EURUSD"])
        self.assertEqual([i.instrument_id for i in CORE_INSTRUMENTS],
                         ["GOLD", "SILVER", "EURUSD"])

    def test_universe_rejects_nasdaq_and_btc(self):
        self.assertNotIn("BTCUSD", {i.broker_symbol for i in CORE_INSTRUMENTS})
        self.assertNotIn("USTEC", {i.broker_symbol for i in CORE_INSTRUMENTS})
        self.assertNotIn("NAS100", {i.broker_symbol for i in CORE_INSTRUMENTS})
        for rejected in ("NAS100", "USTEC", "BTCUSD", "US100", "NAS100m", "USTECm", "ustec", "", "XAUUSDm"):
            with self.assertRaises(ValueError):
                enabled_instruments(rejected)

    def test_exact_matching_and_unknown_alias_rejection(self):
        instruments = enabled_instruments()
        resolved = resolve_exact_symbols(["XAUUSDm", "GOLD", "SILVER", "EURUSD"], instruments)
        self.assertEqual(resolved["GOLD"]["status"], "unavailable")
        self.assertEqual(resolved["SILVER"]["status"], "unavailable")
        self.assertEqual(resolved["EURUSD"]["status"], "available")
        self.assertNotIn("NASDAQ100", resolved)

    def test_caller_injected_instrument_universe_is_rejected(self):
        canonical = enabled_instruments()
        injected = (
            canonical + (Instrument("EXTRA", "BTCUSD", True),),
            canonical + (Instrument("NASDAQ100", "USTEC", True),),
            tuple(item for item in canonical if item.instrument_id != "EURUSD"),
            (Instrument("GOLD", "XAUUSD", True), Instrument("SILVER", "XAGUSD", True), Instrument("EURUSD", "EURUSDm", True)),
            canonical + (canonical[0],),
            [Instrument("GOLD", "XAUUSD", True)],
            canonical[:-1],
            "XAUUSD",
            123,
        )
        for instruments in injected:
            with self.subTest(instruments=instruments):
                with self.assertRaises(ValueError):
                    validate_instrument_universe(instruments)
                with self.assertRaises(ValueError):
                    resolve_exact_symbols(["XAUUSD", "XAGUSD", "EURUSD"],
                                          instruments)

    def test_canonical_default_universe_is_accepted_and_nasdaq_rejected(self):
        instruments = enabled_instruments()
        self.assertEqual(validate_instrument_universe(instruments), instruments)
        for rejected in ("USTEC", "NAS100"):
            with self.assertRaises(ValueError):
                enabled_instruments(rejected)

    def test_scanner_queries_only_approved_three_and_ignores_nasdaq(self):
        api = FakeMT5(names=["XAUUSD", "XAGUSD", "EURUSD", "USTEC", "NAS100", "US100"])
        scan(api, settings(), now=NOW)
        self.assertEqual(api.info_requests, ["XAUUSD", "XAGUSD", "EURUSD"])
        for calls in (api.tick_requests, api.rate_requests):
            self.assertNotIn("USTEC", calls)
            self.assertNotIn("NAS100", calls)
            self.assertNotIn("US100", calls)

    def test_explicit_nasdaq_symbol_fails_closed(self):
        api = FakeMT5(names=["XAUUSD", "XAGUSD", "EURUSD", "USTEC", "US100"])
        for sym in ("USTEC", "NAS100", "USTECm"):
            rejected = scan(api, settings(), now=NOW, nasdaq_symbol=sym)
            self.assertEqual(rejected["status"], "CONFIG_ERROR")
            self.assertEqual(rejected["reason_codes"], ["NASDAQ_SYMBOL_NOT_ALLOWED"])
        from detect_4_markets import inspect_symbols
        api2 = FakeMT5()
        diagnostic = inspect_symbols(api2, "BTCUSD")
        self.assertTrue(all(item["status"] == "unavailable"
                            for item in diagnostic.values()))
        self.assertEqual(api2.symbol_list_requests, 0)

    def test_invalid_bid_ask_rejected(self):
        for tick in (SimpleNamespace(bid=0, ask=1, time=NOW.timestamp()),
                     SimpleNamespace(bid=2, ask=1, time=NOW.timestamp()),
                     SimpleNamespace(bid=float("nan"), ask=1, time=NOW.timestamp())):
            api = FakeMT5(ticks={"XAUUSD": tick})
            result = scan(api, settings(), now=NOW)
            expected = "CROSSED_MARKET" if tick.bid > tick.ask else "INVALID_BID_ASK"
            self.assertIn(expected, result["reason_codes"] +
                          [c for d in result["diagnostics"] for c in d["reason_codes"]])

    def test_stale_tick_rejected(self):
        api = FakeMT5(ticks={"XAUUSD": SimpleNamespace(bid=99.9, ask=100,
                                                        time=NOW.timestamp()-1000)})
        result = scan(api, settings(), now=NOW)
        self.assertIn("STALE_TICK", [c for d in result["diagnostics"] for c in d["reason_codes"]])

    def test_stale_candle_rejected(self):
        api = FakeMT5(rates={"XAUUSD": valid_rates(last_time=NOW.timestamp()-10000)})
        result = scan(api, settings(), now=NOW)
        self.assertIn("STALE_CANDLES", [c for d in result["diagnostics"] for c in d["reason_codes"]])

    def test_invalid_ohlc_rejected(self):
        rows = valid_rates(); rows[10]["high"] = rows[10]["low"] - 1
        api = FakeMT5(rates={"XAUUSD": rows})
        result = scan(api, settings(), now=NOW)
        self.assertIn("INVALID_OHLC", [c for d in result["diagnostics"] for c in d["reason_codes"]])

    def test_insufficient_history_rejected(self):
        api = FakeMT5(rates={"XAUUSD": valid_rates(10)})
        result = scan(api, settings(), now=NOW)
        self.assertIn("INSUFFICIENT_CANDLES", [c for d in result["diagnostics"] for c in d["reason_codes"]])

    def test_excessive_spread_rejected(self):
        api = FakeMT5(ticks={"XAUUSD": SimpleNamespace(bid=99, ask=101, time=NOW.timestamp())})
        result = scan(api, settings(max_spread=0.1), now=NOW)
        self.assertIn("SPREAD_TOO_WIDE", [c for d in result["diagnostics"] for c in d["reason_codes"]])

    def test_invalid_atr_rejected(self):
        rows = valid_rates()
        for row in rows[-14:]:
            row["open"] = row["high"] = row["low"] = row["close"] = 100.0
        api = FakeMT5(rates={"XAUUSD": rows})
        result = scan(api, settings(), now=NOW)
        self.assertIn("INVALID_ATR", [c for d in result["diagnostics"] for c in d["reason_codes"]])

    def test_unconfigured_thresholds_fail_closed(self):
        result = scan(FakeMT5(), ScannerSettings(), now=NOW)
        self.assertEqual(result["status"], "CONFIG_ERROR")
        self.assertEqual(set(result["reason_codes"]), {
            "CONFIG_MAX_TICK_AGE_SECONDS_UNSET",
            "CONFIG_MAX_CANDLE_AGE_SECONDS_UNSET",
            "CONFIG_MAX_SPREAD_UNSET",
        })

    def test_each_unset_required_limit_is_explicit(self):
        for key, code in (("max_tick_age_seconds", "CONFIG_MAX_TICK_AGE_SECONDS_UNSET"),
                          ("max_candle_age_seconds", "CONFIG_MAX_CANDLE_AGE_SECONDS_UNSET"),
                          ("max_spread", "CONFIG_MAX_SPREAD_UNSET")):
            result = scan(FakeMT5(), settings(**{key: None}), now=NOW)
            self.assertIn(code, result["reason_codes"])

    def test_nonfinite_configuration_rejected_before_market_calls(self):
        for key in ("max_tick_age_seconds", "max_candle_age_seconds", "max_spread",
                    "min_normalized_momentum"):
            for value in (float("nan"), float("inf"), float("-inf")):
                api = FakeMT5()
                result = scan(api, settings(**{key: value}), now=NOW)
                self.assertEqual(result["status"], "CONFIG_ERROR")
                self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                                 len(api.tick_requests) + len(api.rate_requests), 0)

    def test_negative_configuration_rejected(self):
        for key in ("max_tick_age_seconds", "max_candle_age_seconds", "max_spread",
                    "min_normalized_momentum"):
            result = scan(FakeMT5(), settings(**{key: -0.1}), now=NOW)
            self.assertEqual(result["status"], "CONFIG_ERROR")
            self.assertTrue(any(code.endswith("_NEGATIVE") for code in result["reason_codes"]))

    def test_oversized_integer_configuration_returns_error_before_market_calls(self):
        huge = 10 ** 10000
        for key in ("max_tick_age_seconds", "max_candle_age_seconds", "max_spread",
                    "min_normalized_momentum"):
            for value in (huge, -huge):
                api = FakeMT5()
                result = scan(api, settings(**{key: value}), now=NOW)
                self.assertEqual(result["status"], "CONFIG_ERROR")
                self.assertIn(f"CONFIG_{key.upper()}_OUT_OF_RANGE", result["reason_codes"])
                self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                                 len(api.tick_requests) + len(api.rate_requests), 0)

    def test_wrong_numeric_types_rejected_without_market_data_calls(self):
        invalid_values = ("1.5", True, False, [], {}, object())
        for key in ("max_tick_age_seconds", "max_candle_age_seconds", "max_spread",
                    "min_normalized_momentum"):
            for value in invalid_values:
                api = FakeMT5()
                result = scan(api, settings(**{key: value}), now=NOW)
                self.assertEqual(result["status"], "CONFIG_ERROR")
                self.assertIn(f"CONFIG_{key.upper()}_TYPE_INVALID", result["reason_codes"])
                self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                                 len(api.tick_requests) + len(api.rate_requests), 0)

    def test_run_cycle_validates_settings_before_importing_or_initializing_mt5(self):
        api = PreflightFakeMT5()
        with mock.patch.dict(sys.modules, {"MetaTrader5": api}):
            result = run_cycle(ScannerSettings())
        self.assertEqual(result["status"], "CONFIG_ERROR")
        self.assertIn("CONFIG_MAX_TICK_AGE_SECONDS_UNSET", result["reason_codes"])
        self.assertEqual(api.initialize_calls, 0)
        self.assertEqual(api.shutdown_calls, 0)
        self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                         len(api.tick_requests) + len(api.rate_requests), 0)

    def test_run_cycle_validates_nasdaq_symbol_before_importing_or_initializing_mt5(self):
        api = PreflightFakeMT5()
        with mock.patch.dict(sys.modules, {"MetaTrader5": api}):
            result = run_cycle(settings(), nasdaq_symbol="BTCUSD")
        self.assertEqual(result["status"], "CONFIG_ERROR")
        self.assertEqual(result["reason_codes"], ["NASDAQ_SYMBOL_NOT_ALLOWED"])
        self.assertEqual(api.initialize_calls, 0)
        self.assertEqual(api.shutdown_calls, 0)
        self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                         len(api.tick_requests) + len(api.rate_requests), 0)

    def test_detect_main_validates_nasdaq_symbol_before_importing_or_initializing_mt5(self):
        from detect_4_markets import main
        api = PreflightFakeMT5()
        output = io.StringIO()
        with mock.patch.dict(sys.modules, {"MetaTrader5": api}), redirect_stdout(output):
            code = main("BTCUSD")
        self.assertEqual(code, 1)
        self.assertIn("NASDAQ_SYMBOL_NOT_ALLOWED", output.getvalue())
        self.assertEqual(api.initialize_calls, 0)
        self.assertEqual(api.shutdown_calls, 0)
        self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                         len(api.tick_requests) + len(api.rate_requests), 0)

    def test_falsey_supplied_settings_are_not_replaced_by_defaults(self):
        class FalseyInvalid:
            def __bool__(self):
                return False

        api = FakeMT5()
        result = scan(api, FalseyInvalid(), now=NOW)
        self.assertEqual(result["status"], "CONFIG_ERROR")
        self.assertEqual(result["reason_codes"], ["CONFIG_SETTINGS_INVALID"])
        self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                         len(api.tick_requests) + len(api.rate_requests), 0)

    def test_unsupported_timeframe_is_rejected_before_market_calls(self):
        self.assertEqual(SUPPORTED_TIMEFRAMES, frozenset({5}))
        for timeframe in (1, 6, 15, 60, 0, -5, True, "5", 5.0):
            api = FakeMT5()
            result = scan(api, settings(timeframe=timeframe), now=NOW)
            self.assertEqual(result["status"], "CONFIG_ERROR")
            self.assertIn("CONFIG_TIMEFRAME_INVALID", result["reason_codes"])
            self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                             len(api.tick_requests) + len(api.rate_requests), 0)

    def test_none_momentum_threshold_is_rejected_not_disabled(self):
        api = FakeMT5()
        result = scan(api, settings(min_normalized_momentum=None), now=NOW)
        self.assertEqual(result["status"], "CONFIG_ERROR")
        self.assertIn("CONFIG_MIN_NORMALIZED_MOMENTUM_UNSET", result["reason_codes"])
        self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                         len(api.tick_requests) + len(api.rate_requests), 0)

    def test_malformed_settings_objects_are_rejected(self):
        for value in (object(), 0, False, "", [], {}, {"timeframe": 5}):
            api = FakeMT5()
            result = scan(api, value, now=NOW)
            self.assertEqual(result["status"], "CONFIG_ERROR")
            self.assertEqual(result["reason_codes"], ["CONFIG_SETTINGS_INVALID"])
            self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                             len(api.tick_requests) + len(api.rate_requests), 0)
        self.assertEqual(validate_settings(object()), ["CONFIG_SETTINGS_INVALID"])

    def test_invalid_clock_is_rejected_before_market_calls(self):
        for value in ("not-a-time", 0, datetime(2026, 1, 1)):
            api = FakeMT5()
            result = scan(api, settings(), now=value)
            self.assertEqual(result["status"], "CONFIG_ERROR")
            self.assertEqual(result["reason_codes"], ["CLOCK_INVALID"])
            self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                             len(api.tick_requests) + len(api.rate_requests), 0)

    def test_invalid_symbol_collections_and_entries_are_rejected(self):
        for raw in ("XAUUSD", b"XAUUSD", None, 42, [None], ["XAUUSD", 1],
                    ["XAUUSD", b"XAGUSD"]):
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError):
                    available_symbol_names(raw)
        for names in ("XAUUSD", b"XAUUSD", None, [None], ["XAUUSD", 1]):
            with self.subTest(names=names):
                api = BadNamesMT5(names)
                result = scan(api, settings(), now=NOW)
                self.assertEqual(result["status"], "CONFIG_ERROR")
                self.assertTrue(set(result["reason_codes"]) & {
                    "SYMBOL_NAME_COLLECTION_INVALID", "SYMBOL_NAME_INVALID"})
                self.assertEqual(api.info_requests, [])
                self.assertEqual(api.tick_requests, [])
                self.assertEqual(api.rate_requests, [])
            with self.assertRaises(ValueError):
                resolve_exact_symbols(names)

    def test_diagnostic_rejects_malformed_symbol_collections_before_metadata(self):
        from detect_4_markets import inspect_symbols
        for names in ("XAUUSD", [None], ["XAUUSD", 1]):
            api = BadNamesMT5(names)
            result = inspect_symbols(api)
            self.assertTrue(all(item["status"] == "unavailable"
                                for item in result.values()))
            codes = {code for item in result.values() for code in item["reason_codes"]}
            self.assertTrue(codes & {"SYMBOL_NAME_COLLECTION_INVALID",
                                     "SYMBOL_NAME_INVALID"})
            self.assertEqual(api.info_requests, [])

    def test_diagnostic_invalid_selection_fails_closed(self):
        from detect_4_markets import inspect_symbols

        for selected in ("USTEC", "NAS100", "US100", "NAS100m", "BTCUSD", "", "XAUUSDm", 5):
            api = FakeMT5()
            result = inspect_symbols(api, selected)
            self.assertTrue(all(item["status"] == "unavailable" for item in result.values()))
            self.assertTrue(all(item["reason_codes"] == ["NASDAQ_SYMBOL_NOT_ALLOWED"] for item in result.values()))
            self.assertEqual(api.symbol_list_requests, 0)

    def test_reordered_duplicated_partial_or_expanded_universes_are_rejected(self):
        canonical = enabled_instruments()
        for candidate in (tuple(reversed(canonical)),
                          canonical + (canonical[0],),
                          canonical[:2],
                          canonical + (Instrument("EXTRA", "BTCUSD", True),)):
            with self.subTest(candidate=candidate):
                with self.assertRaises(ValueError):
                    validate_instrument_universe(candidate)

    def test_zero_boundaries_and_zero_momentum_threshold_are_valid(self):
        zero_settings = settings(max_tick_age_seconds=0, max_candle_age_seconds=0,
                                 max_spread=0, min_normalized_momentum=0)
        # Exact zero limits are valid configuration; data at the boundary can
        # qualify when timestamps match and the observed spread is zero.
        rows = valid_rates(last_time=NOW.timestamp())
        api = FakeMT5(ticks={"XAUUSD": SimpleNamespace(
            bid=100.0, ask=100.0, time=NOW.timestamp())}, rates={"XAUUSD": rows})
        result = scan(api, zero_settings, now=NOW)
        self.assertNotEqual(result["status"], "CONFIG_ERROR")
        self.assertNotIn("CONFIG_MAX_TICK_AGE_SECONDS_NEGATIVE", result["reason_codes"])
        self.assertNotIn("CONFIG_MAX_CANDLE_AGE_SECONDS_NEGATIVE", result["reason_codes"])
        self.assertNotIn("CONFIG_MAX_SPREAD_NEGATIVE", result["reason_codes"])

    def test_each_missing_trade_mode_constant_fails_scan_before_market_calls(self):
        names = ("SYMBOL_TRADE_MODE_DISABLED", "SYMBOL_TRADE_MODE_CLOSEONLY",
                 "SYMBOL_TRADE_MODE_FULL", "SYMBOL_TRADE_MODE_LONGONLY",
                 "SYMBOL_TRADE_MODE_SHORTONLY")
        for name in names:
            api = FakeMT5(missing_constants=(name,))
            result = scan(api, settings(), now=NOW)
            self.assertEqual(result["status"], "CONFIG_ERROR")
            self.assertIn("TRADE_MODE_CONSTANTS_MISSING", result["reason_codes"])
            self.assertEqual(api.symbol_list_requests + len(api.info_requests) +
                             len(api.tick_requests) + len(api.rate_requests), 0)

    def test_invalid_or_duplicate_trade_mode_constants_fail_closed(self):
        for value in (True, "4", -1, 5):
            api = FakeMT5(); api.SYMBOL_TRADE_MODE_FULL = value
            result = scan(api, settings(), now=NOW)
            self.assertEqual(result["status"], "CONFIG_ERROR")
            self.assertIn("TRADE_MODE_CONSTANTS_INVALID", result["reason_codes"])
        api = FakeMT5(); api.SYMBOL_TRADE_MODE_FULL = api.SYMBOL_TRADE_MODE_LONGONLY
        result = scan(api, settings(), now=NOW)
        self.assertEqual(result["status"], "CONFIG_ERROR")
        self.assertIn("TRADE_MODE_CONSTANTS_INVALID", result["reason_codes"])

    def test_diagnostic_fails_closed_for_each_missing_constant(self):
        from detect_4_markets import inspect_symbols
        for name in ("SYMBOL_TRADE_MODE_DISABLED", "SYMBOL_TRADE_MODE_CLOSEONLY",
                     "SYMBOL_TRADE_MODE_FULL", "SYMBOL_TRADE_MODE_LONGONLY",
                     "SYMBOL_TRADE_MODE_SHORTONLY"):
            api = FakeMT5(missing_constants=(name,))
            result = inspect_symbols(api)
            self.assertEqual(api.symbol_list_requests, 0)
            self.assertEqual(api.info_requests, [])
            self.assertTrue(all(item["status"] == "unavailable" for item in result.values()))
            self.assertTrue(all("TRADE_MODE_CONSTANTS_MISSING" in item["reason_codes"]
                                for item in result.values()))

    def test_infinite_ask_and_missing_invalid_tick_timestamps_rejected(self):
        ticks = (SimpleNamespace(bid=99, ask=float("inf"), time=NOW.timestamp()),
                 SimpleNamespace(bid=99, ask=100),
                 SimpleNamespace(bid=99, ask=100, time=float("inf")))
        expected = ("INVALID_BID_ASK", "INVALID_TICK_TIME", "INVALID_TICK_TIME")
        for tick, code in zip(ticks, expected):
            result = scan(FakeMT5(ticks={"XAUUSD": tick}), settings(), now=NOW)
            self.assertIn(code, [c for d in result["diagnostics"] for c in d["reason_codes"]])

    def test_missing_and_invalid_candle_timestamps_rejected(self):
        missing = valid_rates(); del missing[0]["time"]
        invalid = valid_rates(); invalid[0]["time"] = float("nan")
        for rows in (missing, invalid):
            result = scan(FakeMT5(rates={"XAUUSD": rows}), settings(), now=NOW)
            self.assertIn("INVALID_CANDLE", [c for d in result["diagnostics"] for c in d["reason_codes"]])

    def test_missing_unknown_disabled_and_closeonly_modes_rejected(self):
        cases = (("MISSING", "TRADE_MODE_MISSING"), (99, "TRADE_MODE_UNKNOWN"),
                 (FakeMT5.SYMBOL_TRADE_MODE_DISABLED, "SYMBOL_TRADING_DISABLED"),
                 (FakeMT5.SYMBOL_TRADE_MODE_CLOSEONLY, "SYMBOL_CLOSE_ONLY"))
        for mode, code in cases:
            result = scan(FakeMT5(trade_mode=mode), settings(), now=NOW)
            self.assertIn(code, [c for d in result["diagnostics"] for c in d["reason_codes"]])

    def test_boolean_trade_mode_metadata_rejected(self):
        for mode in (True, False):
            result = scan(FakeMT5(trade_mode=mode), settings(), now=NOW)
            reasons = [c for d in result["diagnostics"] for c in d["reason_codes"]]
            self.assertIn("TRADE_MODE_INVALID_TYPE", reasons)
        # Valid integer enums retain their explicit semantics.
        full = scan(FakeMT5(trade_mode=FakeMT5.SYMBOL_TRADE_MODE_FULL), settings(), now=NOW)
        self.assertIn("XAUUSD", [candidate["broker_symbol"] for candidate in full["candidates"]])
        disabled = scan(FakeMT5(trade_mode=FakeMT5.SYMBOL_TRADE_MODE_DISABLED), settings(), now=NOW)
        self.assertIn("SYMBOL_TRADING_DISABLED",
                      [c for d in disabled["diagnostics"] for c in d["reason_codes"]])

    def test_diagnostic_rejects_boolean_trade_mode_without_price_apis(self):
        from detect_4_markets import inspect_symbols
        for mode in (True, False):
            api = FakeMT5(trade_mode=mode)
            result = inspect_symbols(api)
            self.assertIn("TRADE_MODE_INVALID_TYPE", result["GOLD"]["reason_codes"])
            self.assertEqual(api.tick_requests, [])
            self.assertEqual(api.rate_requests, [])

    def test_direction_restricted_modes_reject_conflicting_candidate(self):
        short_only = scan(FakeMT5(trade_mode=FakeMT5.SYMBOL_TRADE_MODE_SHORTONLY), settings(), now=NOW)
        self.assertIn("LONG_NOT_PERMITTED", [c for d in short_only["diagnostics"] for c in d["reason_codes"]])
        falling = valid_rates()
        for i, row in enumerate(falling):
            close = 110 - i * 0.2
            row.update(open=close, high=close + 0.1, low=close - 0.1, close=close)
        long_only = scan(FakeMT5(rates={"XAUUSD": falling},
                                 trade_mode=FakeMT5.SYMBOL_TRADE_MODE_LONGONLY), settings(), now=NOW)
        self.assertIn("SHORT_NOT_PERMITTED", [c for d in long_only["diagnostics"] for c in d["reason_codes"]])

    def test_candidates_rank_by_normalized_momentum(self):
        rates = {"XAUUSD": valid_rates(), "XAGUSD": valid_rates(), "EURUSD": valid_rates()}
        for i, row in enumerate(rates["XAGUSD"]):
            close = 100.0 + i
            row.update(open=close - 0.005, high=close + 0.01,
                       low=close - 0.01, close=close)
        api = FakeMT5(rates=rates)
        result = scan(api, settings(), now=NOW)
        self.assertEqual(result["status"], "CANDIDATES")
        scores = [c["score"] for c in result["candidates"]]
        self.assertEqual(scores, sorted(scores, reverse=True))
        self.assertEqual(result["candidates"][0]["instrument_id"], "SILVER")
        self.assertNotIn("top_market", result)
        self.assertNotIn("direction", result)

    def test_no_candidate_returns_no_trade(self):
        result = scan(FakeMT5(), settings(min_normalized_momentum=999), now=NOW)
        self.assertEqual(result["status"], "NO_TRADE")
        self.assertEqual(result["candidates"], [])

    def test_no_persistent_trade_memory_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            previous = os.getcwd()
            try:
                os.chdir(tmp)
                scan(FakeMT5(), settings(), now=NOW)
                self.assertFalse(Path("trade_memory.csv").exists())
            finally:
                os.chdir(previous)

    def test_diagnostic_reads_metadata_without_trade_or_market_mutations(self):
        from detect_4_markets import inspect_symbols
        api = FakeMT5(names=["XAUUSD", "XAGUSD", "EURUSD", "USTEC", "US100"])
        result = inspect_symbols(api)
        self.assertEqual(api.info_requests, ["XAUUSD", "XAGUSD", "EURUSD"])
        self.assertEqual(api.tick_requests, [])
        self.assertEqual(api.rate_requests, [])
        self.assertEqual(result["GOLD"]["status"], "available")
        self.assertNotIn("NASDAQ100", result)

    def test_diagnostic_rejects_closeonly_and_keeps_full_available(self):
        from detect_4_markets import inspect_symbols

        class PerSymbolModeMT5(FakeMT5):
            def symbol_info(self, symbol):
                self.info_requests.append(symbol)
                mode = (self.SYMBOL_TRADE_MODE_CLOSEONLY if symbol == "XAUUSD"
                        else self.SYMBOL_TRADE_MODE_FULL)
                return SimpleNamespace(trade_mode=mode)

        api = PerSymbolModeMT5()
        result = inspect_symbols(api)
        self.assertEqual(result["GOLD"]["status"], "unavailable")
        self.assertEqual(result["GOLD"]["reason_codes"], ["SYMBOL_CLOSE_ONLY"])
        self.assertEqual(result["SILVER"]["status"], "available")
        self.assertEqual(result["EURUSD"]["status"], "available")
        self.assertEqual(api.tick_requests, [])
        self.assertEqual(api.rate_requests, [])
        self.assertFalse(any(hasattr(api, name) for name in (
            "order_send", "order_send_async", "order_modify", "order_close",
            "position_modify", "position_close")))

    def test_non_numeric_tick_fields_rejected(self):
        for bad in ("99.9", True, {}, []):
            api = FakeMT5(ticks={"XAUUSD": SimpleNamespace(
                bid=bad, ask=100.0, time=NOW.timestamp())})
            result = scan(api, settings(), now=NOW)
            reasons = result["reason_codes"] + [
                c for d in result["diagnostics"] for c in d["reason_codes"]]
            self.assertIn("INVALID_BID_ASK", reasons, repr(bad))

    def test_non_numeric_tick_time_rejected(self):
        for bad in ("not-a-time", True, {}, []):
            api = FakeMT5(ticks={"XAUUSD": SimpleNamespace(
                bid=99.9, ask=100.0, time=bad)})
            result = scan(api, settings(), now=NOW)
            reasons = result["reason_codes"] + [
                c for d in result["diagnostics"] for c in d["reason_codes"]]
            self.assertIn("INVALID_TICK_TIME", reasons, repr(bad))

    def test_non_numeric_candle_fields_rejected(self):
        for key in ("open", "high", "low", "close"):
            for bad in ("100", True, {}, []):
                rows = valid_rates()
                rows[-1][key] = bad
                api = FakeMT5(rates={"XAUUSD": rows})
                result = scan(api, settings(), now=NOW)
                reasons = result["reason_codes"] + [
                    c for d in result["diagnostics"] for c in d["reason_codes"]]
                self.assertIn("INVALID_CANDLE", reasons, f"{key}={bad!r}")

    def test_non_numeric_candle_time_rejected(self):
        for bad in ("100", True, {}, []):
            rows = valid_rates()
            rows[-1]["time"] = bad
            api = FakeMT5(rates={"XAUUSD": rows})
            result = scan(api, settings(), now=NOW)
            reasons = result["reason_codes"] + [
                c for d in result["diagnostics"] for c in d["reason_codes"]]
            self.assertIn("INVALID_CANDLE", reasons, repr(bad))

    def test_infinite_market_values_rejected(self):
        for value in (float("inf"), float("-inf")):
            api = FakeMT5(ticks={"XAUUSD": SimpleNamespace(
                bid=value, ask=100.0, time=NOW.timestamp())})
            result = scan(api, settings(), now=NOW)
            reasons = result["reason_codes"] + [
                c for d in result["diagnostics"] for c in d["reason_codes"]]
            self.assertIn("INVALID_BID_ASK", reasons, repr(value))

    def test_native_integer_and_float_market_values_are_accepted(self):
        for bid, ask in ((99, 100), (99.9, 100.0)):
            rates = valid_rates()
            for row in rates:
                row["open"] = int(row["open"])
                row["high"] = int(row["high"])
                row["low"] = int(row["low"])
                row["close"] = int(row["close"])
            api = FakeMT5(
                ticks={"XAUUSD": SimpleNamespace(
                    bid=bid, ask=ask, time=int(NOW.timestamp()))},
                rates={"XAUUSD": rates},
            )
            result = scan(api, settings(max_spread=2), now=NOW)
            reasons = result["reason_codes"] + [
                c for d in result["diagnostics"] for c in d["reason_codes"]]
            self.assertNotIn("INVALID_BID_ASK", reasons)
            self.assertNotIn("INVALID_TICK_TIME", reasons)
            self.assertNotIn("INVALID_CANDLE", reasons)

    def test_scanner_modules_have_no_direct_trade_mutation_calls(self):
        # Static direct-call checks only; they do not prove absence of indirect paths.
        forbidden = {"order_send", "order_send_async", "order_modify", "order_close",
                     "position_modify", "position_close", "trade_transaction"}
        for filename in ("mt5_skill_bridge.py", "detect_4_markets.py"):
            tree = ast.parse(Path(filename).read_text(encoding="utf-8"))
            called = {node.func.attr for node in ast.walk(tree)
                      if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)}
            self.assertFalse(forbidden & called, f"direct order mutation in {filename}")

    def test_boolean_trade_mode_performs_no_order_related_action(self):
        # The injected API deliberately has no order/position mutation methods;
        # scanning boolean metadata must reject before price/history access.
        for mode in (True, False):
            api = FakeMT5(trade_mode=mode)
            scan(api, settings(), now=NOW)
            self.assertEqual(api.tick_requests, [])
            self.assertEqual(api.rate_requests, [])
            self.assertFalse(any(hasattr(api, name) for name in (
                "order_send", "order_send_async", "order_modify", "order_close",
                "position_modify", "position_close")))


class NumericValidatorTests(unittest.TestCase):
    def test_is_number_accepts_only_exact_native_types(self):
        for value in (0, 1, -1, 1.5, 0.0, float("nan"), float("inf")):
            self.assertTrue(_is_number(value), type(value).__name__)
        for value in (True, False, "1", b"1", Decimal("1"), [1], (1,), {1}, None,
                      object()):
            self.assertFalse(_is_number(value), repr(value))

    def test_is_number_rejects_every_int_and_float_subclass(self):
        class IntSubclass(int):
            pass

        class FloatSubclass(float):
            pass

        class MaliciousFloat(float):
            def __float__(self):
                return 1.0

        class MaliciousInt(int):
            def __float__(self):
                return 1.0

        for value in (IntSubclass(1), FloatSubclass(1.5),
                      MaliciousFloat(2.0), MaliciousInt(2)):
            with self.subTest(value=type(value).__name__):
                self.assertFalse(_is_number(value))
                self.assertFalse(_finite(value))
                self.assertIsNone(_utc_from_epoch(value))

    def test_finite_rejects_non_numeric_types(self):
        for value in ("1.5", True, False, [], {}, object(), None, Decimal("1.5")):
            self.assertFalse(_finite(value), repr(value))

    def test_finite_accepts_native_numbers(self):
        for value in (0, 1, -1, 1.5, 0.0):
            self.assertTrue(_finite(value), repr(value))

    def test_finite_rejects_non_finite_and_overflowing_numbers(self):
        for value in (float("nan"), float("inf"), float("-inf"), 10 ** 10000):
            self.assertFalse(_finite(value), type(value).__name__)

    def test_utc_from_epoch_rejects_non_numeric_types(self):
        for value in ("1", True, False, [], {}, object(), None, Decimal("1")):
            self.assertIsNone(_utc_from_epoch(value), repr(value))

    def test_utc_from_epoch_accepts_native_numbers(self):
        self.assertEqual(_utc_from_epoch(NOW.timestamp()), NOW)
        self.assertEqual(_utc_from_epoch(int(NOW.timestamp())), NOW)


if __name__ == "__main__":
    unittest.main()
