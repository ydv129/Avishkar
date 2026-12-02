import sys
import threading
import types
import unittest
from dataclasses import dataclass
from unittest.mock import Mock, patch
from urllib.error import URLError

from spike_detector import (
    MANAGED_WINDOW_S,
    MONITOR_WINDOW_S,
    CaptureState,
    _ensure_managed_wifi,
    _get_control_status,
    _scan_shared_devices,
    _start_shared_device_scan,
    _wait_for_shared_device_scan,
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


class SharedModeDiscoveryTests(unittest.TestCase):
    def test_scans_real_devices_and_logs_the_discovery_result(self) -> None:
        @dataclass(frozen=True)
        class FakeDevice:
            ip_address: str
            mac_address: str
            interface: str
            reachable: bool

        @dataclass(frozen=True)
        class FakeResult:
            devices: tuple[FakeDevice, ...]
            message: str | None

        device_tracker = types.ModuleType("device_tracker")
        sync_module = types.ModuleType("sync")
        sync_module.queue_payload = Mock()
        device_tracker.discover_devices = lambda: FakeResult(
            devices=(
                FakeDevice(
                    ip_address="192.168.1.20",
                    mac_address="02:00:00:00:00:01",
                    interface="wlan0",
                    reachable=True,
                ),
            ),
            message=None,
        )

        with (
            patch.dict(sys.modules, {"device_tracker": device_tracker, "sync": sync_module}),
            patch("builtins.print") as print_result,
        ):
            _scan_shared_devices()

        logged = "\n".join(str(call.args[0]) for call in print_result.call_args_list)
        self.assertIn("shared-mode ARP discovery", logged)
        self.assertIn("192.168.1.20", logged)
        self.assertIn("02:00:00:00:00:01", logged)
        sync_module.queue_payload.assert_called_once()
        payload = sync_module.queue_payload.call_args.args[0]
        self.assertEqual(payload["event_type"], "device_discovery")
        self.assertEqual(payload["devices"][0]["bytes"], 0)
        self.assertEqual(payload["devices"][0]["received_bytes"], 0)
        self.assertEqual(payload["devices"][0]["transmitted_bytes"], 0)
        self.assertEqual(payload["devices"][0]["ip_address"], "192.168.1.20")
        self.assertTrue(payload["devices"][0]["reachable"])

    def test_shared_scan_runs_in_background_and_can_be_waited_on(self) -> None:
        finished = threading.Event()
        with patch("spike_detector._scan_shared_devices", side_effect=finished.set):
            _start_shared_device_scan()
            self.assertTrue(finished.wait(timeout=1))
            _wait_for_shared_device_scan()

    def test_shared_scan_is_rate_limited_to_30_seconds(self) -> None:
        with (
            patch("spike_detector.SHARED_LAST_SCAN_AT", None),
            patch("spike_detector.time.monotonic", side_effect=(100.0, 129.0, 130.0)),
            patch("spike_detector._scan_shared_devices") as scan,
        ):
            _start_shared_device_scan()
            _wait_for_shared_device_scan()
            _start_shared_device_scan()
            _start_shared_device_scan()
            _wait_for_shared_device_scan()

        self.assertEqual(scan.call_count, 2)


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
