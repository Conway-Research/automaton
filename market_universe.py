"""Authoritative, candidate-only ExnessAI market universe.

Strictly three instruments are permitted: XAUUSD, XAGUSD, EURUSD.

NASDAQ100 (USTEC/NAS100), BTCUSD, and every instrument outside this fixed
list remain disabled and rejected fail-closed.
"""
from collections.abc import Iterable as IterableABC
from dataclasses import dataclass
from typing import Optional, Tuple


# Every broker symbol the read-only components may ever resolve.
APPROVED_BROKER_SYMBOLS = frozenset(
    {"XAUUSD", "XAGUSD", "EURUSD"}
)

APPROVED_INSTRUMENT_IDS = frozenset(
    {"GOLD", "SILVER", "EURUSD"}
)

# Instrument identity to exact allowed broker spelling(s). Used to validate
# caller-supplied universes; it is deliberately not an alias resolver.
INSTRUMENT_ALLOWED_SYMBOLS = {
    "GOLD": frozenset({"XAUUSD"}),
    "SILVER": frozenset({"XAGUSD"}),
    "EURUSD": frozenset({"EURUSD"}),
}


@dataclass(frozen=True)
class Instrument:
    instrument_id: str
    broker_symbol: Optional[str]
    enabled: bool


CORE_INSTRUMENTS = (
    Instrument("GOLD", "XAUUSD", True),
    Instrument("SILVER", "XAGUSD", True),
    Instrument("EURUSD", "EURUSD", True),
)


def _canonical_universe() -> Tuple[Instrument, ...]:
    return CORE_INSTRUMENTS


def enabled_instruments(nasdaq_symbol: Optional[str] = None) -> Tuple[Instrument, ...]:
    """Return the enabled three-instrument fixed universe (`XAUUSD`, `XAGUSD`, `EURUSD`).

    `NASDAQ100` (`USTEC` / `NAS100`) is disabled per approved operator policy;
    passing any non-None `nasdaq_symbol` raises ``ValueError`` fail-closed.
    """
    if nasdaq_symbol is not None:
        raise ValueError("NASDAQ_SYMBOL_NOT_ALLOWED")
    return _canonical_universe()


def validate_instrument_universe(instruments) -> Tuple[Instrument, ...]:
    """Return the validated three-instrument universe or raise fail-closed."""
    if isinstance(instruments, (str, bytes)) or not isinstance(instruments, IterableABC):
        raise ValueError("INSTRUMENT_UNIVERSE_NOT_APPROVED")
    try:
        candidate = tuple(instruments)
    except Exception:
        raise ValueError("INSTRUMENT_UNIVERSE_NOT_APPROVED") from None
    if any(type(item) is not Instrument for item in candidate):
        raise ValueError("INSTRUMENT_UNIVERSE_NOT_APPROVED")
    if candidate != CORE_INSTRUMENTS:
        raise ValueError("INSTRUMENT_UNIVERSE_NOT_APPROVED")
    return candidate
