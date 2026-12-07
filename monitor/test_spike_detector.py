import sys
import types
import unittest
from dataclasses import dataclass
from unittest.mock import Mock, patch
from urllib.error import URLError

from spike_detector import (
    COOLDOWN_S,
    DISCOVERY_START_S,
    MANAGED_WINDOW_S,
    MONITOR_BATCH_WRITE_INTERVAL_S,
    MONITOR_WINDOW_S,
    UPLOAD_CONTROL_START_S,
    CaptureState,
    _control_url,
    _ensure_managed_wifi,
    _get_control_status,
    _managed_window,
    _scan_shared_devices,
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

    def test_batch_drain_preserves_spike_window_and_resets_reported_bytes(self) -> None:
        state = CaptureState()
        state.add("02:00:00:00:00:01", 120, "received_bytes", 1.0)

        report = state.drain_report()

        self.assertEqual(report["devices"][0]["bytes"], 120)
        self.assertEqual(state.report("routine_report")["devices"], [])
        self.assertEqual(state.bucket_totals["02:00:00:00:00:01"], 120)


class ControlStatusTests(unittest.TestCase):
    def test_control_url_uses_the_stats_endpoint_when_app_base_is_unset(self) -> None:
        with (
            patch("spike_detector.API_BASE_URL", ""),
            patch("spike_detector.STATS_ENDPOINT", "https://netguard.example/api/wifi-stats"),
            patch("spike_detector.API_KEY", "client-key"),
        ):
            self.assertEqual(_control_url(), "https://netguard.example/api/control")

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
            patch("spike_detector.time.monotonic", side_effect=(0.0, 0.0, 0.0, 120.0, 120.0)),
        ):
            payload = capture_window(lambda value: order.append(f"saved:{value['event_id']}"))

        self.assertEqual(MONITOR_WINDOW_S, 120)
        self.assertEqual(MANAGED_WINDOW_S, 60)
        self.assertEqual(MONITOR_BATCH_WRITE_INTERVAL_S, 5)
        self.assertEqual(COOLDOWN_S, 60)
        self.assertEqual(order, [f"saved:{payload['event_id']}", "managed"])

    def test_capture_batches_packet_counters_every_five_seconds(self) -> None:
        scapy_module = types.ModuleType("scapy")
        scapy_all = types.ModuleType("scapy.all")
        scapy_all.Dot11 = type("Dot11", (), {})
        scapy_module.all = scapy_all
        clock = [0.0]
        writes: list[dict[str, object]] = []

        def sniff(**kwargs: object) -> None:
            kwargs["stop_filter"](object())
            clock[0] += kwargs["timeout"]

        def record_packet(_packet: object, state: CaptureState, _dot11: type[object]) -> bool:
            state.add("02:00:00:00:00:01", 100, "received_bytes", clock[0])
            return False

        scapy_all.sniff = sniff
        with (
            patch.dict(sys.modules, {"scapy": scapy_module, "scapy.all": scapy_all}),
            patch("spike_detector.enter_monitor_mode"),
            patch("spike_detector.leave_monitor_mode"),
            patch("spike_detector._record_packet", side_effect=record_packet),
            patch("spike_detector.time.monotonic", side_effect=lambda: clock[0]),
        ):
            capture_window(writes.append)

        self.assertEqual(len(writes), MONITOR_WINDOW_S // MONITOR_BATCH_WRITE_INTERVAL_S + 1)
        self.assertEqual(writes[0]["devices"][0]["bytes"], 500)
        self.assertEqual(writes[-1]["devices"], [])

    def test_managed_phases_discover_then_upload_and_poll_control(self) -> None:
        clock = [0.0]
        events: list[tuple[str, float]] = []

        def record_event(name: str) -> None:
            events.append((name, clock[0]))

        with (
            patch("spike_detector.time.monotonic", side_effect=lambda: clock[0]),
            patch("spike_detector.time.sleep", side_effect=lambda duration: clock.__setitem__(0, clock[0] + duration)),
            patch("spike_detector._scan_shared_devices", side_effect=lambda: record_event("discover")),
            patch("spike_detector._get_control_status", side_effect=lambda: (record_event("control") or ("START", None))),
        ):
            delivered = _managed_window(MANAGED_WINDOW_S, lambda: record_event("upload") or True)

        self.assertTrue(delivered)
        self.assertEqual(events[0], ("discover", DISCOVERY_START_S))
        self.assertEqual(events[1], ("upload", UPLOAD_CONTROL_START_S))
        self.assertEqual(events[2], ("control", UPLOAD_CONTROL_START_S))
        self.assertEqual(events[-1], ("control", MANAGED_WINDOW_S))

    def test_stopped_managed_mode_returns_when_start_is_observed(self) -> None:
        clock = [0.0]
        statuses = iter((("STOP", None), ("START", None)))

        with (
            patch("spike_detector.time.monotonic", side_effect=lambda: clock[0]),
            patch("spike_detector.time.sleep", side_effect=lambda duration: clock.__setitem__(0, clock[0] + duration)),
            patch("spike_detector._get_control_status", side_effect=lambda: next(statuses)),
            patch("spike_detector._scan_shared_devices"),
        ):
            delivered = _managed_window(
                MANAGED_WINDOW_S,
                lambda: False,
                wait_for_start=True,
            )

        self.assertFalse(delivered)
        self.assertEqual(clock[0], 5.0)

    @patch("spike_detector.time.sleep")
    @patch("spike_detector._run")
    def test_managed_wifi_retries_connection_three_times(self, run: object, sleep: object) -> None:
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
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [5, 5])


if __name__ == "__main__":
    unittest.main()
