"""Local-only parity checks for the Python and TypeScript deployment universe."""
import re
import unittest
from pathlib import Path

from market_universe import (
    APPROVED_BROKER_SYMBOLS,
    APPROVED_INSTRUMENT_IDS,
    INSTRUMENT_ALLOWED_SYMBOLS,
    enabled_instruments,
)


CONTRACT = (Path(__file__).resolve().parents[1] / "src" / "market-data" / "contract.ts")


class MarketUniverseParityTests(unittest.TestCase):
    def setUp(self):
        self.source = CONTRACT.read_text(encoding="utf-8")

    def test_approved_symbol_and_instrument_sets_match(self):
        self.assertEqual(
            APPROVED_BROKER_SYMBOLS,
            {"XAUUSD", "XAGUSD", "EURUSD"},
        )
        self.assertEqual(
            APPROVED_INSTRUMENT_IDS,
            {"GOLD", "SILVER", "EURUSD"},
        )
        self.assertEqual(
            INSTRUMENT_ALLOWED_SYMBOLS,
            {
                "GOLD": frozenset({"XAUUSD"}),
                "SILVER": frozenset({"XAGUSD"}),
                "EURUSD": frozenset({"EURUSD"}),
            },
        )
        for symbol in sorted(APPROVED_BROKER_SYMBOLS):
            self.assertIn(f'"{symbol}"', self.source)
        for symbol in ("USTEC", "NAS100", "BTCUSD", "US100", "NAS100m", "USTECm", "XAUUSDm"):
            self.assertNotIn(symbol, APPROVED_BROKER_SYMBOLS)
            self.assertNotIn(f'"{symbol}"', self.source)

    def test_nasdaq_is_disabled_and_three_instruments_returned(self):
        default_symbols = [item.broker_symbol for item in enabled_instruments()]
        self.assertEqual(default_symbols, ["XAUUSD", "XAGUSD", "EURUSD"])
        for rejected in ("USTEC", "NAS100", "BTCUSD"):
            with self.assertRaises(ValueError):
                enabled_instruments(rejected)

    def test_no_duplicate_or_extra_instrument_identity_in_contract(self):
        instrument_ids = re.findall(r'instrumentId: "([A-Z0-9]+)"', self.source)
        self.assertEqual(instrument_ids, ["GOLD", "SILVER", "EURUSD"])


if __name__ == "__main__":
    unittest.main()
