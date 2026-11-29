import sqlite3
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

import collector


class CollectorUsageTests(unittest.TestCase):
    def setUp(self) -> None:
        self.connection = sqlite3.connect(":memory:")
        self.connection.row_factory = sqlite3.Row
        self.connection.executescript(
            """
            CREATE TABLE usage (
                mac TEXT PRIMARY KEY,
                ip TEXT NOT NULL,
                hostname TEXT NOT NULL,
                bytes INTEGER NOT NULL,
                alerted INTEGER NOT NULL,
                daily_date TEXT NOT NULL,
                daily_bytes INTEGER NOT NULL,
                online INTEGER NOT NULL,
                live_kbps REAL NOT NULL,
                first_seen TEXT NOT NULL,
                last_seen TEXT NOT NULL
            );
            CREATE TABLE usage_samples (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                mac TEXT NOT NULL,
                sampled_at TEXT NOT NULL,
                bytes_total INTEGER NOT NULL,
                daily_bytes INTEGER NOT NULL,
                live_kbps REAL NOT NULL,
                online INTEGER NOT NULL
            );
            """
        )

    def tearDown(self) -> None:
        self.connection.close()

    def device(self, total: int) -> dict[str, object]:
        return self.device_for_mac("02:00:00:00:00:01", "10.77.0.20", total)

    def device_for_mac(self, mac: str, ip: str, total: int) -> dict[str, object]:
        return {
            "mac": mac,
            "ip": ip,
            "hostname": f"client-{mac[-2:]}",
            "bytes_total": total,
            "live_kbps": 0.0,
            "online": True,
            "first_seen": "",
            "last_seen": "",
        }

    def record(self, total: int, sample_number: int) -> tuple[list[dict[str, object]], list[str]]:
        return collector.save_and_build_payload(
            self.connection,
            [self.device(total)],
            f"2025-01-01T00:00:{sample_number:02d}+00:00",
        )

    def record_devices(
        self,
        devices: list[dict[str, object]],
        sample_number: int,
    ) -> tuple[list[dict[str, object]], list[str]]:
        return collector.save_and_build_payload(
            self.connection,
            devices,
            f"2025-01-01T00:00:{sample_number:02d}+00:00",
        )

    def test_limit_alerts_once_and_counter_reset_adds_new_bytes(self) -> None:
        with patch.object(collector, "LIMIT_BYTES", 100):
            first, first_alerts = self.record(100, 1)
            second, second_alerts = self.record(150, 2)
            after_reset, reset_alerts = self.record(10, 3)

        self.assertEqual(len(first_alerts), 1)
        self.assertEqual(second_alerts, [])
        self.assertEqual(reset_alerts, [])
        self.assertTrue(first[0]["warn"])
        self.assertEqual(second[0]["daily_bytes"], 150)
        self.assertEqual(after_reset[0]["daily_bytes"], 160)
        self.assertEqual(after_reset[0]["bytes_total"], 10)

    def test_usage_totals_and_alert_state_are_independent_per_mac(self) -> None:
        with patch.object(collector, "LIMIT_BYTES", 100):
            payload, alerts = self.record_devices([
                self.device_for_mac("02:00:00:00:00:01", "10.77.0.20", 150),
                self.device_for_mac("02:00:00:00:00:02", "10.77.0.21", 50),
            ], 1)

        self.assertEqual([device["daily_bytes"] for device in payload], [150, 50])
        self.assertEqual([device["warn"] for device in payload], [True, False])
        self.assertEqual(len(alerts), 1)
        self.assertIn("02:00:00:00:00:01", alerts[0])

    def test_device_missing_from_next_sample_is_marked_offline(self) -> None:
        first, _ = self.record(100, 1)
        payload, _ = self.record_devices([], 2)

        self.assertTrue(first[0]["online"])
        self.assertEqual(len(payload), 1)
        self.assertFalse(payload[0]["online"])
        self.assertEqual(payload[0]["live_kbps"], 0)
        self.assertEqual(payload[0]["bytes_total"], 100)

    def test_daily_counter_resets_at_utc_day_boundary(self) -> None:
        class FixedDateTime(datetime):
            current = datetime(2025, 1, 1, tzinfo=timezone.utc)

            @classmethod
            def now(cls, tz: timezone | None = None) -> datetime:
                return cls.current

        with patch.object(collector, "datetime", FixedDateTime):
            first, _ = self.record(100, 1)
            FixedDateTime.current = datetime(2025, 1, 2, tzinfo=timezone.utc)
            next_day, _ = self.record(130, 2)

        self.assertEqual(first[0]["daily_bytes"], 100)
        self.assertEqual(next_day[0]["daily_bytes"], 30)

    def test_sample_history_is_capped_per_device(self) -> None:
        for sample in range(1, collector.SAMPLE_LIMIT + 3):
            self.record(sample, sample)

        count = self.connection.execute(
            "SELECT COUNT(*) FROM usage_samples WHERE mac = ?",
            ("02:00:00:00:00:01",),
        ).fetchone()[0]
        oldest = self.connection.execute(
            "SELECT sampled_at FROM usage_samples WHERE mac = ? ORDER BY sampled_at LIMIT 1",
            ("02:00:00:00:00:01",),
        ).fetchone()[0]

        self.assertEqual(count, collector.SAMPLE_LIMIT)
        self.assertEqual(oldest, "2025-01-01T00:00:03+00:00")

    def test_rejects_boolean_byte_counter(self) -> None:
        device = self.device(10)
        device["bytes_total"] = True
        with self.assertRaises(ValueError):
            collector.valid_device(device)


if __name__ == "__main__":
    unittest.main()
