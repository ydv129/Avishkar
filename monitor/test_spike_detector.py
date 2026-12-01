import unittest

from spike_detector import CaptureState


class CaptureStateTests(unittest.TestCase):
    def test_tracks_bytes_and_directions_per_mac(self) -> None:
        state = CaptureState()
        state.add("02:00:00:00:00:01", 120, "transmitted_bytes", 1.0)
        state.add("02:00:00:00:00:01", 80, "received_bytes", 2.0)
        state.add("02:00:00:00:00:02", 30, "received_bytes", 2.0)

        report = state.report("routine_report")
        self.assertEqual(
            report["devices"],
            [
                {
                    "mac": "02:00:00:00:00:01",
                    "bytes": 200,
                    "received_bytes": 80,
                    "transmitted_bytes": 120,
                },
                {
                    "mac": "02:00:00:00:00:02",
                    "bytes": 30,
                    "received_bytes": 30,
                    "transmitted_bytes": 0,
                },
            ],
        )

    def test_rolling_bucket_expires_old_bytes(self) -> None:
        state = CaptureState()
        state.add("02:00:00:00:00:01", 9 * 1024 * 1024, "received_bytes", 0.0)
        self.assertFalse(state.add("02:00:00:00:00:01", 2 * 1024 * 1024, "received_bytes", 5.0))

    def test_spike_threshold_accumulates_packet_bytes_in_bucket(self) -> None:
        state = CaptureState()
        state.add("02:00:00:00:00:01", 6 * 1024 * 1024, "received_bytes", 1.0)
        self.assertTrue(
            state.add("02:00:00:00:00:01", 4 * 1024 * 1024, "received_bytes", 4.0)
        )

    def test_reports_spike_at_or_above_limit(self) -> None:
        state = CaptureState()
        self.assertTrue(
            state.add(
                "02:00:00:00:00:01",
                10 * 1024 * 1024,
                "transmitted_bytes",
                1.0,
            )
        )
        report = state.report("spike_alert")
        self.assertEqual(report["mac"], "02:00:00:00:00:01")
        self.assertEqual(report["bytes"], 10 * 1024 * 1024)
        self.assertTrue(report["event_id"])

    def test_rejects_bad_packet_direction(self) -> None:
        with self.assertRaises(ValueError):
            CaptureState().add("02:00:00:00:00:01", 1, "unknown", 1.0)


if __name__ == "__main__":
    unittest.main()
