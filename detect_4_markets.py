"""Read-only diagnostic for the approved exact market universe."""
import json

from market_universe import (
    CORE_INSTRUMENTS,
    enabled_instruments,
    validate_instrument_universe,
)
from mt5_skill_bridge import (
    available_symbol_names,
    resolve_exact_symbols,
    validate_trade_mode_constants,
)


def _unavailable_report(reason_codes, enabled=None):
    """Report all approved three instruments (`GOLD`, `SILVER`, `EURUSD`) unavailable."""
    return {
        item.instrument_id: {
            "status": "unavailable",
            "broker_symbol": item.broker_symbol if enabled is not None or item.instrument_id != "NASDAQ100" else None,
            "reason_codes": list(reason_codes),
        }
        for item in CORE_INSTRUMENTS
    }


def inspect_symbols(mt5, nasdaq_symbol=None):
    try:
        enabled = enabled_instruments(nasdaq_symbol)
    except ValueError:
        return _unavailable_report(["NASDAQ_SYMBOL_NOT_ALLOWED"])
    enabled_ids = {item.instrument_id for item in enabled}
    _, constant_errors = validate_trade_mode_constants(mt5)
    if constant_errors:
        return _unavailable_report(constant_errors, enabled)
    raw = mt5.symbols_get()
    try:
        names = available_symbol_names(raw)
        resolved = resolve_exact_symbols(names, enabled)
    except ValueError as exc:
        reason = str(exc) or "SYMBOL_RESOLUTION_INVALID"
        return _unavailable_report([reason], enabled)
    result = {}
    for instrument in CORE_INSTRUMENTS:
        if instrument.instrument_id not in enabled_ids:
            result[instrument.instrument_id] = {
                "status": "disabled", "broker_symbol": None,
                "reason_codes": ["SYMBOL_NOT_CONFIGURED"],
            }
            continue
        item = resolved[instrument.instrument_id]
        result[instrument.instrument_id] = item
        # Read metadata only. Do not mutate Market Watch selection state.
        if item["status"] == "available":
            info = mt5.symbol_info(item["broker_symbol"])
            if info is None:
                item.update(status="unavailable", reason_codes=["SYMBOL_INFO_UNAVAILABLE"])
                continue
            mode = getattr(info, "trade_mode", None)
            constants, _ = validate_trade_mode_constants(mt5)
            modes = set(constants.values())
            if mode is None:
                item.update(status="unavailable", reason_codes=["TRADE_MODE_MISSING"])
            elif type(mode) is not int:
                item.update(status="unavailable", reason_codes=["TRADE_MODE_INVALID_TYPE"])
            elif mode not in modes:
                item.update(status="unavailable", reason_codes=[
                    "TRADE_MODE_UNKNOWN"])
            elif mode == getattr(mt5, "SYMBOL_TRADE_MODE_CLOSEONLY", object()):
                item.update(status="unavailable", reason_codes=["SYMBOL_CLOSE_ONLY"])
            elif mode == getattr(mt5, "SYMBOL_TRADE_MODE_DISABLED", object()):
                item.update(status="unavailable", reason_codes=["SYMBOL_TRADING_DISABLED"])
    return result


def main(nasdaq_symbol=None):
    # Validate all local configuration before importing or initializing MT5.
    try:
        instruments = enabled_instruments(nasdaq_symbol)
    except ValueError:
        print(json.dumps({"status": "ERROR", "reason_codes": ["NASDAQ_SYMBOL_NOT_ALLOWED"]}))
        return 1
    try:
        validate_instrument_universe(instruments)
    except ValueError:
        print(json.dumps({"status": "ERROR", "reason_codes": ["INSTRUMENT_UNIVERSE_NOT_APPROVED"]}))
        return 1
    try:
        import MetaTrader5 as mt5
    except ImportError:
        print(json.dumps({"status": "ERROR", "reason_codes": ["MT5_MODULE_UNAVAILABLE"]}))
        return 1
    if not mt5.initialize():
        print(json.dumps({"status": "ERROR", "reason_codes": ["MT5_INITIALIZATION_FAILED"]}))
        return 1
    try:
        print(json.dumps({"markets": inspect_symbols(mt5, nasdaq_symbol)}, sort_keys=True))
        return 0
    finally:
        mt5.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
