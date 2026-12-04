"""Read-only market scanner; emits candidate information, never orders."""
import json
import math
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, Optional

from market_universe import enabled_instruments, validate_instrument_universe
from scanner_config import ScannerSettings, validate_settings


REQUIRED_TRADE_MODE_CONSTANTS = {
    "SYMBOL_TRADE_MODE_DISABLED": 0,
    "SYMBOL_TRADE_MODE_LONGONLY": 1,
    "SYMBOL_TRADE_MODE_SHORTONLY": 2,
    "SYMBOL_TRADE_MODE_CLOSEONLY": 3,
    "SYMBOL_TRADE_MODE_FULL": 4,
}


def validate_trade_mode_constants(mt5) -> tuple[Optional[dict], list[str]]:
    """Require the complete canonical, unambiguous MT5 trade-mode enum."""
    values = {}
    errors = []
    for name, expected in REQUIRED_TRADE_MODE_CONSTANTS.items():
        value = getattr(mt5, name, None)
        if type(value) is not int:
            errors.append("TRADE_MODE_CONSTANTS_MISSING" if value is None
                          else "TRADE_MODE_CONSTANTS_INVALID")
        elif value != expected:
            errors.append("TRADE_MODE_CONSTANTS_INVALID")
        else:
            values[name] = value
    if len(set(values.values())) != len(values):
        errors.append("TRADE_MODE_CONSTANTS_AMBIGUOUS")
    if errors:
        return None, sorted(set(errors))
    return values, []


def _is_number(value: Any) -> bool:
    """Accept only exact native ``int`` and ``float`` instances.

    Exact type identity rejects ``bool``, numeric strings, ``Decimal``,
    containers, and every ``int``/``float`` subclass, including subclasses that
    override ``__float__``. No custom numeric protocol is trusted.
    """
    return type(value) in (int, float)


def _finite(value: Any) -> bool:
    if not _is_number(value):
        return False
    try:
        return math.isfinite(float(value))
    except (TypeError, ValueError, OverflowError):
        return False


def _utc_from_epoch(value: Any) -> Optional[datetime]:
    if not _finite(value):
        return None
    try:
        return datetime.fromtimestamp(float(value), tz=timezone.utc)
    except (ValueError, OverflowError, OSError):
        return None


def _field(record: Any, key: str) -> Any:
    try:
        return record[key]
    except (KeyError, TypeError, IndexError, ValueError):
        return getattr(record, key, None)


def available_symbol_names(raw_symbols) -> tuple[str, ...]:
    """Convert an injected ``symbols_get()`` result to exact string names.

    A string or bytes value is rejected as a collection so a single broker name
    can never be iterated character-by-character. No arbitrary size cap is
    imposed; real MT5 symbol lists can contain many thousands of entries.
    """
    if raw_symbols is None or isinstance(raw_symbols, (str, bytes)):
        raise ValueError("SYMBOL_NAME_COLLECTION_INVALID")
    try:
        items = tuple(raw_symbols)
    except TypeError:
        raise ValueError("SYMBOL_NAME_COLLECTION_INVALID") from None
    names = []
    for item in items:
        name = getattr(item, "name", None)
        if type(name) is not str or not name:
            raise ValueError("SYMBOL_NAME_INVALID")
        names.append(name)
    return tuple(names)


def resolve_exact_symbols(
    available_names: Iterable[str],
    instruments: Optional[Iterable] = None,
) -> Dict[str, dict]:
    """Resolve only exact configured names; no aliases or prefix fallback.

    A caller-supplied universe is accepted only when it is one of the canonical
    approved universes. Arbitrary instrument lists raise ``ValueError`` so they
    cannot bypass the approved four-instrument allowlist or inject a broker
    symbol that was not enumerated in ``market_universe``.
    """
    if available_names is None or isinstance(available_names, (str, bytes)):
        raise ValueError("SYMBOL_NAME_COLLECTION_INVALID")
    try:
        names = tuple(available_names)
    except TypeError:
        raise ValueError("SYMBOL_NAME_COLLECTION_INVALID") from None
    for name in names:
        if type(name) is not str or not name:
            raise ValueError("SYMBOL_NAME_INVALID")
    if instruments is None:
        instruments = enabled_instruments()
    else:
        instruments = validate_instrument_universe(instruments)
    result = {}
    for item in instruments:
        if not item.enabled or item.broker_symbol is None:
            result[item.instrument_id] = {"status": "disabled", "broker_symbol": None}
            continue
        matches = [name for name in names if name == item.broker_symbol]
        if len(matches) != 1:
            result[item.instrument_id] = {
                "status": "unavailable" if not matches else "ambiguous",
                "broker_symbol": item.broker_symbol,
                "reason_codes": ["SYMBOL_NOT_FOUND" if not matches else "SYMBOL_AMBIGUOUS"],
            }
        else:
            result[item.instrument_id] = {
                "status": "available", "broker_symbol": item.broker_symbol
            }
    return result


def _validate_market(mt5, instrument, info, settings: ScannerSettings, now: datetime):
    symbol = instrument.broker_symbol
    reasons = []
    if info is None:
        return None, ["SYMBOL_INFO_UNAVAILABLE"]
    trade_mode = getattr(info, "trade_mode", None)
    constants, constant_errors = validate_trade_mode_constants(mt5)
    if constant_errors:
        return None, constant_errors
    known_modes = {
        constants["SYMBOL_TRADE_MODE_DISABLED"]: "disabled",
        constants["SYMBOL_TRADE_MODE_LONGONLY"]: "long_only",
        constants["SYMBOL_TRADE_MODE_SHORTONLY"]: "short_only",
        constants["SYMBOL_TRADE_MODE_CLOSEONLY"]: "close_only",
        constants["SYMBOL_TRADE_MODE_FULL"]: "full",
    }
    if trade_mode is None:
        return None, ["TRADE_MODE_MISSING"]
    if type(trade_mode) is not int:
        return None, ["TRADE_MODE_INVALID_TYPE"]
    if trade_mode not in known_modes:
        return None, ["TRADE_MODE_UNKNOWN"]
    if known_modes[trade_mode] == "disabled":
        return None, ["SYMBOL_TRADING_DISABLED"]

    tick = mt5.symbol_info_tick(symbol)
    if tick is None:
        return None, ["TICK_UNAVAILABLE"]
    bid, ask = getattr(tick, "bid", None), getattr(tick, "ask", None)
    tick_time = _utc_from_epoch(getattr(tick, "time", None))
    if not _finite(bid) or not _finite(ask) or float(bid) <= 0 or float(ask) <= 0:
        return None, ["INVALID_BID_ASK"]
    if float(ask) < float(bid):
        return None, ["CROSSED_MARKET"]
    if tick_time is None:
        return None, ["INVALID_TICK_TIME"]
    if settings.max_tick_age_seconds is None:
        return None, ["TICK_FRESHNESS_LIMIT_UNCONFIGURED"]
    tick_age = (now - tick_time).total_seconds()
    if tick_age < 0 or tick_age > settings.max_tick_age_seconds:
        return None, ["STALE_TICK"]

    spread = float(ask) - float(bid)
    if spread < 0:
        return None, ["NEGATIVE_SPREAD"]
    if settings.max_spread is None:
        return None, ["SPREAD_LIMIT_UNCONFIGURED"]
    if spread > settings.max_spread:
        return None, ["SPREAD_TOO_WIDE"]

    rates = mt5.copy_rates_from_pos(symbol, settings.timeframe, 0, settings.candle_count)
    if rates is None or len(rates) < settings.candle_count:
        return None, ["INSUFFICIENT_CANDLES"]
    candle_times = []
    highs, lows, closes = [], [], []
    for row in rates:
        ts = _utc_from_epoch(_field(row, "time"))
        o, h, low, close = (_field(row, k) for k in ("open", "high", "low", "close"))
        if ts is None or not all(_finite(v) for v in (o, h, low, close)):
            return None, ["INVALID_CANDLE"]
        o, h, low, close = map(float, (o, h, low, close))
        if low <= 0 or min(o, close) < low or max(o, close) > h or h < low:
            return None, ["INVALID_OHLC"]
        candle_times.append(ts)
        highs.append(h); lows.append(low); closes.append(close)
    if any(later <= earlier for earlier, later in zip(candle_times, candle_times[1:])):
        return None, ["CANDLE_TIMES_NOT_ORDERED"]
    if settings.max_candle_age_seconds is None:
        return None, ["CANDLE_FRESHNESS_LIMIT_UNCONFIGURED"]
    candle_age = (now - candle_times[-1]).total_seconds()
    if candle_age < 0 or candle_age > settings.max_candle_age_seconds:
        return None, ["STALE_CANDLES"]

    # ATR is the mean high-low range across the latest 14 complete records.
    atr = sum(h - low for h, low in zip(highs[-14:], lows[-14:])) / 14.0
    if not _finite(atr) or atr <= 0:
        return None, ["INVALID_ATR"]
    momentum = closes[-1] - closes[-6]
    direction = "BUY" if momentum > 0 else "SELL" if momentum < 0 else None
    mode = known_modes[trade_mode]
    if mode == "close_only":
        return None, ["SYMBOL_CLOSE_ONLY"]
    if mode == "long_only" and direction == "SELL":
        return None, ["SHORT_NOT_PERMITTED"]
    if mode == "short_only" and direction == "BUY":
        return None, ["LONG_NOT_PERMITTED"]
    score = abs(momentum) / atr
    if not _finite(score):
        return None, ["INVALID_SCORE"]
    candidate = {
        "instrument_id": instrument.instrument_id,
        "broker_symbol": symbol,
        "direction": direction,
        "score": score,
        "tick_timestamp_utc": tick_time.isoformat(),
        "candle_timestamp_utc": candle_times[-1].isoformat(),
        "bid": float(bid), "ask": float(ask), "spread": spread,
        "configured_spread_limit": settings.max_spread,
        "data_quality_status": "valid",
        "strategy_version": settings.strategy_version,
        "reason_codes": [],
    }
    if candidate["direction"] is None:
        return None, ["NO_DIRECTIONAL_MOMENTUM"]
    if score < settings.min_normalized_momentum:
        return None, ["BELOW_SCORE_THRESHOLD"]
    return candidate, reasons


def scan(mt5, settings: Optional[ScannerSettings] = None,
         now: Optional[datetime] = None,
         nasdaq_symbol: Optional[str] = None) -> dict:
    """Scan enabled exact symbols through an injected read-only MT5 API.

    Only the three approved instruments (``XAUUSD``, ``XAGUSD``, ``EURUSD``)
    are permitted. Any non-``None`` ``nasdaq_symbol`` fails closed with
    ``CONFIG_ERROR`` and reason code ``NASDAQ_SYMBOL_NOT_ALLOWED``.
    """
    # Explicit None handling: a supplied but falsey/malformed object must not be
    # silently replaced by defaults.
    settings = ScannerSettings() if settings is None else settings
    now = datetime.now(timezone.utc) if now is None else now
    config_errors = validate_settings(settings)
    if config_errors:
        return {"status": "CONFIG_ERROR", "candidates": [], "diagnostics": [],
                "reason_codes": config_errors}
    if (not isinstance(now, datetime) or now.tzinfo is None
            or now.utcoffset() is None):
        return {"status": "CONFIG_ERROR", "candidates": [], "diagnostics": [],
                "reason_codes": ["CLOCK_INVALID"]}
    try:
        instruments = enabled_instruments(nasdaq_symbol)
    except ValueError:
        return {"status": "CONFIG_ERROR", "candidates": [], "diagnostics": [],
                "reason_codes": ["NASDAQ_SYMBOL_NOT_ALLOWED"]}
    _, mode_errors = validate_trade_mode_constants(mt5)
    if mode_errors:
        return {"status": "CONFIG_ERROR", "candidates": [], "diagnostics": [],
                "reason_codes": mode_errors}
    try:
        available_names = available_symbol_names(mt5.symbols_get())
        resolved = resolve_exact_symbols(available_names, instruments)
    except ValueError as exc:
        reason = str(exc) or "SYMBOL_RESOLUTION_INVALID"
        return {"status": "CONFIG_ERROR", "candidates": [], "diagnostics": [],
                "reason_codes": [reason]}
    candidates, diagnostics = [], []
    for instrument in instruments:
        resolution = resolved[instrument.instrument_id]
        if resolution["status"] != "available":
            diagnostics.append({"instrument_id": instrument.instrument_id,
                                "broker_symbol": instrument.broker_symbol,
                                "data_quality_status": resolution["status"],
                                "reason_codes": resolution.get("reason_codes", [])})
            continue
        info = mt5.symbol_info(instrument.broker_symbol)
        candidate, reasons = _validate_market(mt5, instrument, info, settings, now)
        if candidate:
            candidates.append(candidate)
        else:
            diagnostics.append({"instrument_id": instrument.instrument_id,
                                "broker_symbol": instrument.broker_symbol,
                                "data_quality_status": "rejected",
                                "reason_codes": reasons})
    candidates.sort(key=lambda item: (-item["score"], item["instrument_id"]))
    result = {
        "status": "CANDIDATES" if candidates else "NO_TRADE",
        "strategy_version": settings.strategy_version,
        "candidates": candidates,
        "diagnostics": diagnostics,
        "reason_codes": [] if candidates else sorted({code for d in diagnostics for code in d["reason_codes"]}) or ["NO_VALID_CANDIDATE"],
    }
    return result


def run_cycle(settings: Optional[ScannerSettings] = None,
              nasdaq_symbol: Optional[str] = None) -> dict:
    """Preflight local configuration, then initialize MT5 for read-only data.

    Validation happens before the MetaTrader5 import and initialization so an
    invalid configuration causes zero terminal or broker calls.
    """
    settings = ScannerSettings() if settings is None else settings
    config_errors = validate_settings(settings)
    if config_errors:
        return {"status": "CONFIG_ERROR", "candidates": [], "diagnostics": [],
                "reason_codes": config_errors}
    try:
        instruments = enabled_instruments(nasdaq_symbol)
    except ValueError:
        return {"status": "CONFIG_ERROR", "candidates": [], "diagnostics": [],
                "reason_codes": ["NASDAQ_SYMBOL_NOT_ALLOWED"]}
    try:
        validate_instrument_universe(instruments)
    except ValueError:
        return {"status": "CONFIG_ERROR", "candidates": [], "diagnostics": [],
                "reason_codes": ["INSTRUMENT_UNIVERSE_NOT_APPROVED"]}
    try:
        import MetaTrader5 as mt5
    except ImportError:
        return {"status": "NO_TRADE", "candidates": [], "diagnostics": [],
                "reason_codes": ["MT5_MODULE_UNAVAILABLE"]}
    if not mt5.initialize():
        return {"status": "NO_TRADE", "candidates": [], "diagnostics": [],
                "reason_codes": ["MT5_INITIALIZATION_FAILED"]}
    try:
        return scan(mt5, settings, nasdaq_symbol=nasdaq_symbol)
    finally:
        mt5.shutdown()


if __name__ == "__main__":
    print(json.dumps(run_cycle(), sort_keys=True))
