import unittest
from types import SimpleNamespace
from unittest.mock import patch

import router


class NeighborDiscoveryTests(unittest.TestCase):
    @patch.object(
        router,
        "run_command",
        return_value=SimpleNamespace(
            stdout=(
                "10.77.0.24 dev wlan0 lladdr 02:00:00:00:00:02 REACHABLE\n"
                "10.77.0.25 dev wlan0 lladdr invalid FAILED\n"
                "10.77.0.26 dev wlan0 INCOMPLETE\n"
            )
        ),
    )
    def test_reads_valid_arp_neighbors(self, _run_command: object) -> None:
        self.assertEqual(
            router.read_neighbors(),
            {
                "02:00:00:00:00:02": {
                    "mac": "02:00:00:00:00:02",
                    "ip": "10.77.0.24",
                    "hostname": "",
                }
            },
        )


class RouterTelemetryTests(unittest.TestCase):
    def test_device_telemetry_merges_leases_and_neighbors_by_mac(self) -> None:
        leased_mac = "02:00:00:00:00:01"
        neighbor_mac = "02:00:00:00:00:02"
        with (
            patch.object(router, "SECRET", b"x" * 32),
            patch.object(router, "read_leases", return_value={
                leased_mac: {"mac": leased_mac, "ip": "10.77.0.20", "hostname": "phone"},
            }),
            patch.object(router, "read_neighbors", return_value={
                leased_mac: {"mac": leased_mac, "ip": "10.77.0.99", "hostname": ""},
                neighbor_mac: {"mac": neighbor_mac, "ip": "10.77.0.21", "hostname": ""},
            }),
            patch.object(router, "associated_macs", return_value={leased_mac}),
            patch.object(router, "cleanup_stale_accounting_rules") as cleanup,
            patch.object(router, "ensure_accounting_chain", side_effect=lambda mac, _ip: mac),
            patch.object(router, "chain_total", side_effect=lambda chain: 100 if chain == leased_mac else 250),
            patch.object(router, "run_command", return_value=SimpleNamespace(returncode=0)),
            patch.dict(router.previous_counts, {}, clear=True),
            patch.dict(router.seen, {}, clear=True),
        ):
            devices = router.telemetry_devices()

        self.assertEqual([device["mac"] for device in devices], [leased_mac, neighbor_mac])
        self.assertEqual(devices[0]["ip"], "10.77.0.20")
        self.assertEqual(devices[0]["hostname"], "phone")
        self.assertTrue(devices[0]["online"])
        self.assertFalse(devices[1]["online"])
        self.assertEqual([device["bytes_total"] for device in devices], [100, 250])
        cleanup.assert_called_once_with({leased_mac, neighbor_mac})

    def test_rejects_malformed_mac_when_naming_accounting_chain(self) -> None:
        with self.assertRaises(ValueError):
            router.chain_name("not-a-mac")

    def test_removes_accounting_rules_for_expired_clients_only(self) -> None:
        active_chain = "NG_020000000001"
        stale_chain = "NG_020000000002"
        forward_rules = "\n".join((
            f"-A FORWARD -i wlan0 -o eth0 -s 10.77.0.20 -j {active_chain}",
            f"-A FORWARD -i wlan0 -o eth0 -s 10.77.0.21 -j {stale_chain}",
        ))
        with patch.object(
            router,
            "run_command",
            return_value=SimpleNamespace(stdout=forward_rules, returncode=0),
        ) as run_command:
            router.cleanup_stale_accounting_rules({"02:00:00:00:00:01"})

        run_command.assert_any_call(
            "iptables", "-D", "FORWARD", "-i", "wlan0", "-o", "eth0",
            "-s", "10.77.0.21", "-j", stale_chain,
        )
        run_command.assert_any_call("iptables", "-F", stale_chain)
        run_command.assert_any_call("iptables", "-X", stale_chain)
        run_command.assert_any_call("iptables", "-S", "FORWARD")
        self.assertFalse(any(
            call.args[-1] == active_chain and "-D" in call.args
            for call in run_command.call_args_list
        ))


if __name__ == "__main__":
    unittest.main()
