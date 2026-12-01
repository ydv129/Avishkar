import sys
import types
import unittest
from unittest.mock import patch
from urllib.error import URLError

from spike_detector import (
    MANAGED_WINDOW_S,
    MONITOR_WINDOW_S,
    CaptureState,
    _ensure_managed_wifi,
    _get_control_status,
    capture_window,
)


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


class ControlStatusTests(unittest.TestCase):
    @patch("spike_detector._control_request", side_effect=URLError("offline"))
    def test_control_failure_does_not_default_to_start(self, _request: object) -> None:
        self.assertEqual(_get_control_status(), (None, None))


class RuntimeWindowTests(unittest.TestCase):
    def test_monitor_window_saves_payload_before_reconnecting(self) -> None:
        scapy_module = types.ModuleType("scapy")
        scapy_all = types.ModuleType("scapy.all")
        scapy_all.Dot11 = type("Dot11", (), {})
        scapy_all.sniff = lambda **_kwargs: None
        scapy_module.all = scapy_all
        order: list[str] = []

        with (
            patch.dict(sys.modules, {"scapy": scapy_module, "scapy.all": scapy_all}),
            patch("spike_detector.enter_monitor_mode"),
            patch("spike_detector.leave_monitor_mode", side_effect=lambda: order.append("managed")),
            patch("spike_detector._record_packet", return_value=False),
            patch("spike_detector.time.monotonic", side_effect=(0.0, 0.0, 0.0, 60.0)),
        ):
            payload = capture_window(lambda value: order.append(f"saved:{value['event_id']}"))

        self.assertEqual(MONITOR_WINDOW_S, 60)
        self.assertEqual(MANAGED_WINDOW_S, 20)
        self.assertEqual(order, [f"saved:{payload['event_id']}", "managed"])

    @patch("spike_detector.time.sleep")
    @patch("spike_detector._run")
    def test_managed_wifi_retries_connection_three_times(self, run: object, _sleep: object) -> None:
        run.side_effect = [
            None,
            None,
            None,
            None,
            RuntimeError("hotspot not found"),
            RuntimeError("hotspot not found"),
            None,
        ]

        _ensure_managed_wifi()

        connect_calls = [
            call for call in run.call_args_list
            if call.args == ("nmcli", "dev", "connect", "wlan0")
        ]
        self.assertEqual(len(connect_calls), 3)


if __name__ == "__main__":
    unittest.main()
