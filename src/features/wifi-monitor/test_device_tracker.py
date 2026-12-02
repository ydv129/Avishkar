import ipaddress
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import device_tracker


class DeviceTrackerTests(unittest.TestCase):
    def test_route_info_returns_the_connected_subnet(self) -> None:
        route_table = SimpleNamespace(
            read_text=lambda encoding: (
                "Iface Destination Gateway Flags RefCnt Use Metric Mask\n"
                "wlan0 00000000 0101A8C0 0003 0 0 0 00000000 0 0 0\n"
                "wlan0 0A01A8C0 0101A8C0 0003 0 0 0 FFFFFFFF 0 0 0\n"
                "wlan0 0000A8C0 00000000 0001 0 0 0 00FEFFFF 0 0 0\n"
            )
        )
        with patch.object(device_tracker, "ROUTE_TABLE", route_table):
            interface, gateway, network = device_tracker._route_info("192.168.1.10")

        self.assertEqual(interface, "wlan0")
        self.assertEqual(gateway, "192.168.1.1")
        self.assertEqual(network, ipaddress.ip_network("192.168.0.0/23"))

    def test_discovery_keeps_arp_neighbors_on_the_connected_subnet(self) -> None:
        connected_network = ipaddress.ip_network("192.168.0.0/23")
        arp_entries = [
            ("192.168.0.25", "02:00:00:00:00:01", "wlan0"),
            ("192.168.2.25", "02:00:00:00:00:02", "wlan0"),
        ]
        with (
            patch.object(device_tracker, "_local_ip", return_value="192.168.1.10"),
            patch.object(
                device_tracker,
                "_route_info",
                return_value=("wlan0", "192.168.1.1", connected_network),
            ),
            patch.object(device_tracker, "_interface_mac", return_value="02:00:00:00:00:10"),
            patch.object(device_tracker, "_read_neighbor_table", return_value=arp_entries),
            patch.object(device_tracker, "which", return_value=None),
        ):
            result = device_tracker.discover_devices()

        self.assertEqual(
            {device.ip_address for device in result.devices},
            {"192.168.1.10", "192.168.0.25", "192.168.1.1"},
        )


if __name__ == "__main__":
    unittest.main()
