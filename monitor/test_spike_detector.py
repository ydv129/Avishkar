import subprocess
import sys
import types
import unittest
from dataclasses import dataclass
from unittest.mock import Mock, patch
from urllib.error import URLError

from spike_detector import (
    COOLDOWN_S,
    CONTROL_POLL_INTERVAL_S,
    DISCOVERY_START_S,
    MANAGED_WINDOW_S,
    MONITOR_BATCH_WRITE_INTERVAL_S,
    MONITOR_WINDOW_S,
    STOPPED_CONTROL_POLL_INTERVAL_S,
    UPLOAD_CONTROL_START_S,
    CaptureState,
    _channel_width_args,
    _control_url,
    _ensure_managed_wifi,
    _get_control_status,
    _managed_window,
    _record_packet,
    _scan_shared_devices,
    capture_window,
    enter_monitor_mode,
    leave_monitor_mode,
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

    def test_record_packet_decodes_raw_radiotap_80211_data_frames(self) -> None:
        class FakeRawPacket:
            def __init__(self, data: bytes) -> None:
                self._data = data

            def haslayer(self, _layer: object) -> bool:
                return False

            def __bytes__(self) -> bytes:
                return self._data

            def __len__(self) -> int:
                return len(self._data)

        dot11_type = type("Dot11", (), {})
        state = CaptureState()

        # 12-byte RadioTap header (version=0, len=12) + ToDS Data frame (0x08 0x01)
        rt_header = b"\x00\x00\x0c\x00" + (b"\x00" * 8)
        ap_mac = bytes.fromhex("56bbb5358fba")
        client_mac = bytes.fromhex("168252ff4c62")
        to_ds_frame = rt_header + b"\x08\x01\x00\x00" + ap_mac + client_mac + (b"\xaa" * 20)
        from_ds_frame = rt_header + b"\x08\x02\x00\x00" + client_mac + ap_mac + (b"\xbb" * 30)

        self.assertFalse(_record_packet(FakeRawPacket(to_ds_frame), state, dot11_type))
        self.assertFalse(_record_packet(FakeRawPacket(from_ds_frame), state, dot11_type))

        report = state.report("routine_report")
        self.assertEqual(len(report["devices"]), 1)
        self.assertEqual(report["devices"][0]["mac"], "16:82:52:ff:4c:62")
        self.assertEqual(report["devices"][0]["transmitted_bytes"], len(to_ds_frame))
        self.assertEqual(report["devices"][0]["received_bytes"], len(from_ds_frame))
        self.assertEqual(report["devices"][0]["bytes"], len(to_ds_frame) + len(from_ds_frame))

    def test_record_packet_decodes_raw_8023_ethernet_frames(self) -> None:
        class FakeRawPacket:
            def __init__(self, data: bytes) -> None:
                self._data = data

            def haslayer(self, _layer: object) -> bool:
                return False

            def __bytes__(self) -> bytes:
                return self._data

            def __len__(self) -> int:
                return len(self._data)

        dot11_type = type("Dot11", (), {})
        state = CaptureState()

        # Exact observed broadcast IPv4 IGMP frame from Uno Q: dst=ff:ff:ff:ff:ff:ff, src=14:b5:cd:f2:0a:19
        bcast_igmp = bytes.fromhex("ffffffffffff14b5cdf20a19080046c00028000040000102")
        # Unicast IPv4 frame between client and gateway
        unicast = bytes.fromhex("56bbb5358fba168252ff4c620800" + "aa" * 20)

        self.assertFalse(_record_packet(FakeRawPacket(bcast_igmp), state, dot11_type))
        self.assertFalse(_record_packet(FakeRawPacket(unicast), state, dot11_type))

        report = state.report("routine_report")
        by_mac = {entry["mac"]: entry for entry in report["devices"]}
        self.assertNotIn("ff:ff:ff:ff:ff:ff", by_mac)
        self.assertEqual(by_mac["14:b5:cd:f2:0a:19"]["transmitted_bytes"], len(bcast_igmp))
        self.assertEqual(by_mac["16:82:52:ff:4c:62"]["transmitted_bytes"], len(unicast))
        self.assertEqual(by_mac["56:bb:b5:35:8f:ba"]["received_bytes"], len(unicast))


class ControlStatusTests(unittest.TestCase):
    def test_control_url_uses_the_stats_endpoint_when_app_base_is_unset(self) -> None:
        with (
            patch("spike_detector.API_BASE_URL", ""),
            patch("spike_detector.STATS_ENDPOINT", "https://netguard.example/api/wifi-stats"),
            patch("spike_detector.API_KEY", "client-key"),
        ):
            self.assertEqual(_control_url(), "https://netguard.example/api/control")

    @patch("spike_detector._control_request", side_effect=URLError("offline"))
    @patch("builtins.print")
    def test_control_failure_does_not_default_to_start_or_claim_managed_mode(
        self,
        print_result: object,
        _request: object,
    ) -> None:
        self.assertEqual(_get_control_status(), (None, None))
        logged = "\n".join(str(call.args[0]) for call in print_result.call_args_list)
        self.assertIn("status unavailable", logged)
        self.assertNotIn("remaining in managed mode", logged)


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
            patch("spike_detector.enter_monitor_mode", return_value=True),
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
            patch("spike_detector.enter_monitor_mode", return_value=True),
            patch("spike_detector.leave_monitor_mode"),
            patch("spike_detector._record_packet", side_effect=record_packet),
            patch("spike_detector.time.monotonic", side_effect=lambda: clock[0]),
        ):
            capture_window(writes.append)

        self.assertEqual(len(writes), MONITOR_WINDOW_S // MONITOR_BATCH_WRITE_INTERVAL_S + 1)
        self.assertEqual(writes[0]["devices"][0]["bytes"], 500)
        self.assertEqual(writes[-1]["devices"], [])

    def test_managed_phases_discover_and_upload_without_extra_control_polls(self) -> None:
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
        self.assertEqual(CONTROL_POLL_INTERVAL_S, 180)
        self.assertEqual(events[0], ("discover", DISCOVERY_START_S))
        self.assertEqual(events[1], ("upload", UPLOAD_CONTROL_START_S))
        self.assertEqual([event for event in events if event[0] == "upload"], [("upload", UPLOAD_CONTROL_START_S)])
        self.assertNotIn(("control", 0.0), events)

    def test_stopped_managed_mode_returns_when_start_is_observed(self) -> None:
        clock = [0.0]
        statuses = iter((("STOPPED", "STOPPED"), ("START", None)))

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
        self.assertEqual(clock[0], STOPPED_CONTROL_POLL_INTERVAL_S * 2)

    def test_monitor_switch_disables_network_manager_before_changing_type(self) -> None:
        calls: list[tuple[str, ...]] = []
        mode = {"value": "managed"}

        def run(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            calls.append(args)
            if args == ("iw", "dev", "wlan0", "info"):
                return subprocess.CompletedProcess(args, 0, f"type {mode['value']}\n", "")
            if args == ("iw", "dev", "wlan0", "set", "type", "monitor"):
                mode["value"] = "monitor"
            return subprocess.CompletedProcess(args, 0, "", "")

        with (
            patch("spike_detector._connected_frequency", return_value="2412"),
            patch("spike_detector._run", side_effect=run),
        ):
            self.assertTrue(enter_monitor_mode())

        expected = [
            ("nmcli", "device", "set", "wlan0", "managed", "no"),
            ("nmcli", "device", "disconnect", "wlan0"),
            ("ip", "link", "set", "wlan0", "down"),
            ("iw", "dev", "wlan0", "set", "type", "monitor"),
            ("ip", "link", "set", "wlan0", "up"),
            ("iw", "dev", "wlan0", "set", "freq", "2412"),
        ]
        ordered_calls = [call for call in calls if call in expected]
        self.assertEqual(ordered_calls, expected)

    def test_monitor_switch_skips_type_change_when_already_monitor(self) -> None:
        calls: list[tuple[str, ...]] = []

        def run(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            calls.append(args)
            if args == ("iw", "dev", "wlan0", "info"):
                return subprocess.CompletedProcess(args, 0, "type monitor\n", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        with (
            patch("spike_detector._connected_frequency") as connected_frequency,
            patch("spike_detector._run", side_effect=run),
        ):
            self.assertTrue(enter_monitor_mode())

        connected_frequency.assert_not_called()
        self.assertNotIn(("iw", "dev", "wlan0", "set", "type", "monitor"), calls)

    @patch("spike_detector.time.sleep")
    def test_monitor_switch_retries_type_once_after_two_seconds(self, sleep: object) -> None:
        calls: list[tuple[str, ...]] = []
        mode = {"value": "managed"}
        type_attempts = 0

        def run(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            nonlocal type_attempts
            calls.append(args)
            if args == ("iw", "dev", "wlan0", "info"):
                return subprocess.CompletedProcess(args, 0, f"type {mode['value']}\n", "")
            if args == ("iw", "dev", "wlan0", "set", "type", "monitor"):
                type_attempts += 1
                if type_attempts == 1:
                    raise RuntimeError("Device or resource busy (-16)")
                mode["value"] = "monitor"
            return subprocess.CompletedProcess(args, 0, "", "")

        with (
            patch("spike_detector._connected_frequency", return_value="2412"),
            patch("spike_detector._run", side_effect=run),
        ):
            self.assertTrue(enter_monitor_mode())

        self.assertEqual(type_attempts, 2)
        sleep.assert_called_once_with(2)

    @patch("spike_detector.time.sleep")
    @patch("spike_detector.leave_monitor_mode")
    @patch("spike_detector._run")
    def test_monitor_switch_skips_capture_after_retry_still_fails(
        self,
        run: object,
        leave: object,
        sleep: object,
    ) -> None:
        type_attempts = 0

        def command(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            nonlocal type_attempts
            if args == ("iw", "dev", "wlan0", "info"):
                return subprocess.CompletedProcess(args, 0, "type managed\n", "")
            if args == ("iw", "dev", "wlan0", "set", "type", "monitor"):
                type_attempts += 1
                raise RuntimeError("Device or resource busy (-16)")
            return subprocess.CompletedProcess(args, 0, "", "")

        run.side_effect = command
        with (
            patch("spike_detector._connected_frequency", return_value="2412"),
            patch("builtins.print") as print_result,
        ):
            self.assertFalse(enter_monitor_mode())

        self.assertEqual(type_attempts, 2)
        sleep.assert_called_once_with(2)
        leave.assert_called_once_with()
        logged = "\n".join(str(call.args[0]) for call in print_result.call_args_list)
        self.assertIn("skipping capture cycle", logged)

    @patch("spike_detector.time.sleep")
    @patch("spike_detector._run")
    def test_managed_wifi_skips_set_type_and_uses_existing_connection(
        self,
        run: object,
        sleep: object,
    ) -> None:
        mode = {"value": "monitor"}
        connection_attempts = 0
        calls: list[tuple[str, ...]] = []

        def command(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            nonlocal connection_attempts
            calls.append(args)
            if args == ("iw", "dev", "wlan0", "info"):
                return subprocess.CompletedProcess(args, 0, f"type {mode['value']}\n", "")
            if args == ("iw", "dev", "wlan0", "set", "type", "managed"):
                mode["value"] = "managed"
            if args == ("nmcli", "con", "up", "MyHotspot"):
                connection_attempts += 1
                if connection_attempts < 3:
                    raise RuntimeError("hotspot not found")
            return subprocess.CompletedProcess(args, 0, "", "")

        run.side_effect = command
        with patch("spike_detector.WIFI_CONNECTION", "MyHotspot"):
            _ensure_managed_wifi()

        self.assertEqual(connection_attempts, 3)
        self.assertEqual(calls[:5], [
            ("ip", "link", "set", "wlan0", "down"),
            ("iw", "dev", "wlan0", "info"),
            ("iw", "dev", "wlan0", "set", "type", "managed"),
            ("ip", "link", "set", "wlan0", "up"),
            ("nmcli", "device", "set", "wlan0", "managed", "yes"),
        ])
        self.assertIn(("nmcli", "con", "up", "MyHotspot"), calls)
        self.assertNotIn(("nmcli", "dev", "connect", "wlan0"), calls)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [5, 5])

    @patch("spike_detector.time.sleep")
    @patch("spike_detector._run")
    def test_managed_wifi_auto_detects_active_connection_when_env_unset(
        self,
        run: object,
        _sleep: object,
    ) -> None:
        calls: list[tuple[str, ...]] = []

        def command(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            calls.append(args)
            if args == ("iw", "dev", "wlan0", "info"):
                return subprocess.CompletedProcess(args, 0, "type managed\n", "")
            if args == ("nmcli", "-g", "GENERAL.CONNECTION", "device", "show", "wlan0"):
                return subprocess.CompletedProcess(args, 0, "AnyPhoneHotspot\n", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        run.side_effect = command
        with (
            patch("spike_detector.WIFI_CONNECTION", ""),
            patch("spike_detector._remembered_connection", None),
        ):
            _ensure_managed_wifi()

        self.assertIn(("nmcli", "con", "up", "AnyPhoneHotspot"), calls)

    def test_channel_width_args_preserves_80mhz_40mhz_and_20mhz_widths(self) -> None:
        vht80_info = "\tchannel 36 (5180 MHz), width: 80 MHz, center1: 5210 MHz\n"
        ht40_plus_info = "\tchannel 6 (2437 MHz), width: 40 MHz, center1: 2447 MHz\n"
        ht40_minus_info = "\tchannel 11 (2462 MHz), width: 40 MHz, center1: 2452 MHz\n"
        ht20_info = "\tchannel 1 (2412 MHz), width: 20 MHz, center1: 2412 MHz\n"

        self.assertEqual(_channel_width_args(vht80_info, "5180"), ("5180", "80MHz", "5210"))
        self.assertEqual(_channel_width_args(ht40_plus_info, "2437"), ("2437", "HT40+"))
        self.assertEqual(_channel_width_args(ht40_minus_info, "2462"), ("2462", "HT40-"))
        self.assertEqual(_channel_width_args(ht20_info, "2412"), ("2412", "HT20"))
        self.assertEqual(_channel_width_args("type managed\n", "2412"), ("2412",))

    def test_enter_monitor_mode_uses_virtual_mon0_when_supported(self) -> None:
        calls: list[tuple[str, ...]] = []
        mon0_created = {"value": False}

        def run(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
            calls.append(args)
            if args == ("iw", "dev", "wlan0", "info"):
                return subprocess.CompletedProcess(args, 0, "type managed\n", "")
            if args == ("iw", "dev", "wlan0", "interface", "add", "mon0", "type", "monitor", "flags", "otherbss"):
                mon0_created["value"] = True
                return subprocess.CompletedProcess(args, 0, "", "")
            if args == ("iw", "dev", "mon0", "info"):
                return subprocess.CompletedProcess(args, 0, "type monitor\n" if mon0_created["value"] else "", "")
            if args == ("ip", "link", "show", "mon0"):
                return subprocess.CompletedProcess(args, 0, "link/ieee802.11\n", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        with (
            patch("spike_detector._connected_frequency", return_value="2427"),
            patch("spike_detector._run", side_effect=run),
            patch("spike_detector._ensure_managed_wifi") as ensure_managed,
        ):
            self.assertTrue(enter_monitor_mode())
            import spike_detector
            self.assertEqual(spike_detector._capture_iface, "mon0")
            leave_monitor_mode()
            self.assertEqual(spike_detector._capture_iface, "wlan0")

        self.assertIn(("iw", "dev", "mon0", "del"), calls)
        self.assertIn(("iw", "dev", "wlan0", "interface", "add", "mon0", "type", "monitor", "flags", "otherbss"), calls)
        self.assertNotIn(("nmcli", "device", "disconnect", "wlan0"), calls)
        ensure_managed.assert_called_once()


if __name__ == "__main__":
    unittest.main()
