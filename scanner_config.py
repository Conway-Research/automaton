"""Scanner thresholds. None means operator configuration is required.

No freshness or spread threshold is inferred by this module. Until explicit
values are supplied, the scanner safely rejects candidates requiring them.

The score is abs(momentum) / ATR with ATR required to be strictly positive.
Therefore the minimum score threshold may be any finite numeric value >= 0;
the scoring algorithm defines no finite upper bound.
"""
from dataclasses import dataclass
import math
from typing import Optional


# The scanner strategy reads M5 candles. Accepting an arbitrary positive integer
# would let a caller silently change the strategy's timeframe without changing
# its momentum/ATR semantics.
SUPPORTED_TIMEFRAMES = frozenset({5})


@dataclass(frozen=True)
class ScannerSettings:
    max_tick_age_seconds: Optional[float] = None
    max_candle_age_seconds: Optional[float] = None
    max_spread: Optional[float] = None
    min_normalized_momentum: float = 0.55
    candle_count: int = 25
    timeframe: int = 5  # MT5 TIMEFRAME_M5
    strategy_version: str = "momentum-atr-v1"


def validate_settings(settings: ScannerSettings) -> list[str]:
    """Return stable configuration error codes; never coerce bad settings."""
    if not isinstance(settings, ScannerSettings):
        return ["CONFIG_SETTINGS_INVALID"]
    errors = []
    for name, value, required in (
        ("max_tick_age_seconds", settings.max_tick_age_seconds, True),
        ("max_candle_age_seconds", settings.max_candle_age_seconds, True),
        ("max_spread", settings.max_spread, True),
        # The strategy compares this value directly with the score. None would
        # crash that comparison, so it is a required setting, not "disabled".
        ("min_normalized_momentum", settings.min_normalized_momentum, True),
    ):
        if value is None:
            if required:
                errors.append(f"CONFIG_{name.upper()}_UNSET")
            continue
        # Exact built-in numeric types only: bool is an int subclass, and
        # strings/containers must never become numbers through coercion.
        if type(value) not in (int, float):
            errors.append(f"CONFIG_{name.upper()}_TYPE_INVALID")
            continue
        try:
            finite = math.isfinite(value)
        except OverflowError:
            errors.append(f"CONFIG_{name.upper()}_OUT_OF_RANGE")
            continue
        if not finite:
            errors.append(f"CONFIG_{name.upper()}_NOT_FINITE")
        elif value < 0:
            errors.append(f"CONFIG_{name.upper()}_NEGATIVE")
    if type(settings.candle_count) is not int or settings.candle_count < 14:
        errors.append("CONFIG_CANDLE_COUNT_INVALID")
    if type(settings.timeframe) is not int or settings.timeframe not in SUPPORTED_TIMEFRAMES:
        errors.append("CONFIG_TIMEFRAME_INVALID")
    if type(settings.strategy_version) is not str or not settings.strategy_version.strip():
        errors.append("CONFIG_STRATEGY_VERSION_INVALID")
    return errors
