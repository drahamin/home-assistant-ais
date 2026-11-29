import importlib.util
import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from datetime import timedelta
from unittest.mock import MagicMock, patch

MODULE_PATH = Path(__file__).resolve().parents[1] / "growatt_usb.py"
sys.path.insert(0, str(MODULE_PATH.parent))
SPEC = importlib.util.spec_from_file_location("growatt_usb", MODULE_PATH)
growatt = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(growatt)


class GrowattUsbTests(unittest.TestCase):
    def test_missing_forecast_after_core_restart_invalidates_only_forecast_publish_cache(self):
        forecast = "sensor.example_forecast"
        remaining = "sensor.example_forecast_remaining"
        solar = "sensor.example_solar_power"
        with (
            patch.object(growatt, "RUNNING", True),
            patch.object(growatt, "FORECAST_WAKE") as wake,
            patch.object(growatt, "get_home_assistant_state", return_value=None),
            patch.object(growatt, "PUBLISHED_STATES", dict.fromkeys((forecast, remaining, solar))),
        ):
            wake.wait.return_value = False
            growatt.wait_for_forecast_refresh(forecast, [forecast, remaining])
            wake.wait.assert_called_once_with(growatt.FORECAST_STATE_CHECK_SECONDS)
            self.assertEqual(set(growatt.PUBLISHED_STATES), {solar})

    def test_present_forecast_retains_normal_model_refresh_interval(self):
        with (
            patch.object(growatt, "RUNNING", True),
            patch.object(growatt, "FORECAST_WAKE") as wake,
            patch.object(growatt, "get_home_assistant_state", return_value={"state": "4.95"}),
        ):
            wake.wait.return_value = False
            growatt.wait_for_forecast_refresh("sensor.example_forecast", ["sensor.example_forecast"])
            self.assertEqual(
                wake.wait.call_count * growatt.FORECAST_STATE_CHECK_SECONDS,
                growatt.FORECAST_INTERVAL_SECONDS,
            )


    def test_power_balance_adds_charging_and_subtracts_discharge(self):
        self.assertEqual(growatt.derive_incoming_power(500, -200), 700.0)
        self.assertEqual(growatt.derive_incoming_power(500, 200), 300.0)
        self.assertEqual(growatt.derive_incoming_power(200, 300), 0.0)

    def test_power_balance_supports_opposite_battery_sign(self):
        self.assertEqual(
            growatt.derive_incoming_power(500, 200, positive_battery_power_is_discharge=False),
            700.0,
        )

    def test_numeric_home_assistant_state_rejects_stale_and_unavailable(self):
        now = growatt.datetime(2026, 10, 8, 12, 0, tzinfo=growatt.timezone.utc)
        fresh = {"state": "723.5", "last_updated": "2026-10-08T11:59:30+00:00"}
        stale = {"state": "723.5", "last_updated": "2026-10-08T11:55:00+00:00"}
        self.assertEqual(growatt.numeric_home_assistant_state(fresh, 120, now), 723.5)
        self.assertIsNone(growatt.numeric_home_assistant_state(stale, 120, now))
        self.assertIsNone(growatt.numeric_home_assistant_state({"state": "unavailable"}, 120, now))

    def test_continuity_holds_only_the_measured_load_during_normal_report_gaps(self):
        now = growatt.datetime.now(growatt.timezone.utc)
        load = {
            "state": "250", "last_updated": (now - timedelta(minutes=20)).isoformat(),
        }
        fresh_bank = {"state": "-1500", "last_updated": now.isoformat()}
        stale_bank = {"state": "-1500", "last_updated": load["last_updated"]}

        for bank, expected in ((fresh_bank, 1750.0), (stale_bank, None)):
            with (
                self.subTest(expected=expected),
                patch.object(growatt, "RUNNING", True),
                patch.object(growatt, "STATUS", {"connected": False}),
                patch.object(growatt, "load_options", return_value={
                    "fallback_load_power_entity": growatt.LEGACY_ESTATE_LOAD_ENTITY,
                }),
                patch.object(growatt, "load_incoming_energy", return_value={}),
                patch.object(growatt, "save_incoming_energy"),
                patch.object(growatt, "get_home_assistant_state", side_effect=[load, bank]) as read,
                patch.object(growatt, "publish_incoming_sample"),
                patch.object(growatt, "publish_solar_sample") as publish,
                patch.object(growatt, "CONTINUITY_WAKE") as wake,
            ):
                wake.wait.side_effect = lambda _seconds: setattr(growatt, "RUNNING", False)
                growatt.incoming_continuity_loop()

            self.assertEqual(read.call_args_list[0].args, (growatt.ESTATE_MAIN_LOAD_ENTITY,))
            self.assertEqual(publish.call_args.args[0]["power_w"], expected)

    @patch.object(growatt, "direct_growatt_power", return_value=1000.0)
    def test_held_load_does_not_train_calibration(self, _direct):
        state = {"calibration_factor": 1.0}
        growatt.calculate_incoming_sample(
            {"connected": True, "readings": {}}, 250.0, -500.0, state, {},
            load_is_fresh=False,
        )
        self.assertEqual(state["calibration_factor"], 1.0)

    def test_direct_power_is_not_used_when_generator_or_grid_is_active(self):
        status = {
            "connected": True,
            "last_success_epoch": growatt.time.time(),
            "readings": {
                "ac_input_voltage": {"value": 230.0},
                "pv_input_power": {"value": 1500.0},
            },
        }
        self.assertIsNone(growatt.direct_growatt_power(status, 45))

    @patch.object(growatt, "direct_growatt_power", return_value=None)
    def test_offline_sample_uses_calibrated_power_balance(self, _direct):
        state = {"calibration_factor": 1.05}
        sample = growatt.calculate_incoming_sample(
            {"connected": False, "readings": {}},
            500.0,
            -200.0,
            state,
            {"fallback_enabled": True, "fallback_battery_power_positive_is_discharge": True},
        )
        self.assertEqual(sample["power_w"], 735.0)
        self.assertEqual(sample["source"], "estimated_power_balance")
        self.assertEqual(sample["quality"], "estimated")

    @patch.object(growatt, "direct_growatt_power", return_value=800.0)
    def test_online_sample_prefers_direct_power_and_reports_comparison(self, _direct):
        state = {"calibration_factor": 1.0}
        sample = growatt.calculate_incoming_sample(
            {"connected": True, "readings": {"ac_input_voltage": {"value": 0}}},
            500.0,
            -200.0,
            state,
            {"fallback_enabled": True, "fallback_learning_enabled": False},
        )
        self.assertEqual(sample["power_w"], 800.0)
        self.assertEqual(sample["source"], "direct_growatt")
        self.assertEqual(sample["difference_w"], -100.0)

    @patch.object(growatt, "direct_growatt_power", return_value=None)
    def test_offline_solar_subtracts_generator_and_grid_from_total_incoming(self, _direct):
        sample = growatt.calculate_solar_sample(
            {"connected": False, "readings": {}},
            {"power_w": 2403.6},
            310.0,
            0.0,
            {"fallback_enabled": True},
        )
        self.assertEqual(sample["power_w"], 2093.6)
        self.assertEqual(sample["source"], "estimated_power_balance")
        self.assertEqual(sample["quality"], "estimated")

    def test_mislabeled_breakers_are_never_used_as_generator_input(self):
        for entity_id in (
            "sensor.bluetti_main_breaker_power",
            "sensor.generator_main_breaker_phase_a_power",
        ):
            self.assertEqual(
                growatt.configured_generator_power_entity(
                    {"fallback_generator_power_entity": entity_id}
                ),
                "",
            )

    @patch.object(growatt, "direct_growatt_power", return_value=1800.0)
    def test_online_solar_prefers_direct_growatt_pv(self, _direct):
        sample = growatt.calculate_solar_sample(
            {"connected": True, "readings": {}},
            {"power_w": 2400.0},
            300.0,
            0.0,
            {"fallback_enabled": True},
        )
        self.assertEqual(sample["power_w"], 1800.0)
        self.assertEqual(sample["source"], "direct_growatt")

    @patch.object(growatt, "direct_growatt_power", return_value=None)
    def test_offline_solar_is_unavailable_without_generator_meter(self, _direct):
        sample = growatt.calculate_solar_sample(
            {"connected": False, "readings": {}},
            {"power_w": 2400.0},
            None,
            0.0,
            {"fallback_enabled": True},
        )
        self.assertIsNone(sample["power_w"])
        self.assertEqual(sample["source"], "unavailable")

    def test_incoming_energy_is_monotonic_and_does_not_bridge_missing_data(self):
        state = {
            "date": growatt.datetime.now().astimezone().date().isoformat(),
            "today_wh": 0.0,
            "total_wh": 10_000.0,
            "last_power": 0.0,
            "last_at": None,
        }
        growatt.update_incoming_energy(state, 1000.0, 10, now_epoch=100.0)
        growatt.update_incoming_energy(state, 1000.0, 10, now_epoch=110.0)
        self.assertAlmostEqual(state["today_wh"], 1000.0 * 10.0 / 3600.0)
        self.assertGreater(state["total_wh"], 10_000.0)
        total_after_valid = state["total_wh"]
        growatt.update_incoming_energy(state, None, 10, now_epoch=120.0)
        growatt.update_incoming_energy(state, 1000.0, 10, now_epoch=1000.0)
        self.assertEqual(state["total_wh"], total_after_valid)

    def test_solar_energy_is_monotonic_and_does_not_bridge_missing_data(self):
        state = {
            "date": growatt.datetime.now().astimezone().date().isoformat(),
            "solar_today_wh": 0.0,
            "solar_total_wh": 5000.0,
            "solar_last_power": 0.0,
            "solar_last_at": None,
        }
        growatt.update_solar_energy(state, 2000.0, 10, now_epoch=100.0)
        growatt.update_solar_energy(state, 2000.0, 10, now_epoch=110.0)
        self.assertAlmostEqual(state["solar_today_wh"], 2000.0 * 10.0 / 3600.0)
        total_after_valid = state["solar_total_wh"]
        growatt.update_solar_energy(state, None, 10, now_epoch=120.0)
        growatt.update_solar_energy(state, 2000.0, 10, now_epoch=1000.0)
        self.assertEqual(state["solar_total_wh"], total_after_valid)

    def test_shared_daily_state_resets_solar_before_incoming_advances_date(self):
        state = {
            "date": "2000-01-01",
            "today_wh": 1200.0,
            "total_wh": 40_000.0,
            "last_power": 600.0,
            "last_at": 50.0,
            "solar_today_wh": 7800.0,
            "solar_total_wh": 35_000.0,
            "solar_last_power": 900.0,
            "solar_last_at": 50.0,
        }

        growatt.update_incoming_energy(state, 400.0, 10, now_epoch=100.0)
        growatt.update_solar_energy(state, 700.0, 10, now_epoch=100.0)

        self.assertEqual(state["today_wh"], 0.0)
        self.assertEqual(state["solar_today_wh"], 0.0)
        self.assertEqual(state["total_wh"], 40_000.0)
        self.assertEqual(state["solar_total_wh"], 35_000.0)
        self.assertEqual(state["last_power"], 400.0)
        self.assertEqual(state["solar_last_power"], 700.0)

    def test_loading_legacy_shared_state_discards_only_corrupt_daily_totals(self):
        with tempfile.TemporaryDirectory() as directory:
            state_path = Path(directory) / "incoming-energy-state.json"
            state_path.write_text(json.dumps({
                "date": growatt.datetime.now().astimezone().date().isoformat(),
                "today_wh": 1200.0,
                "total_wh": 40_000.0,
                "solar_today_wh": 7800.0,
                "solar_total_wh": 35_000.0,
                "calibration_factor": 1.015,
            }))
            with patch.object(growatt, "INCOMING_STATE_PATH", state_path):
                state = growatt.load_incoming_energy()

        self.assertEqual(state["daily_state_version"], 2)
        self.assertEqual(state["today_wh"], 0.0)
        self.assertEqual(state["solar_today_wh"], 0.0)
        self.assertEqual(state["total_wh"], 40_000.0)
        self.assertEqual(state["solar_total_wh"], 35_000.0)
        self.assertEqual(state["calibration_factor"], 1.015)

    def test_retry_delay_backs_off_and_caps_at_five_minutes(self):
        self.assertEqual(growatt.retry_delay(10, 1), 10)
        self.assertEqual(growatt.retry_delay(10, 4), 80)
        self.assertEqual(growatt.retry_delay(10, 20), 300)

    def test_failed_firmware_poll_retries_before_six_hour_refresh(self):
        now = 100000.0
        self.assertTrue(growatt.firmware_poll_due(now, 0.0, 0.0))
        self.assertFalse(growatt.firmware_poll_due(now + 899, 0.0, now))
        self.assertTrue(growatt.firmware_poll_due(now + 900, 0.0, now))
        self.assertFalse(growatt.firmware_poll_due(now + 900, now, now))

    @patch.object(growatt, "run_query")
    def test_initial_direct_usb_firmware_read_uses_discovered_connection(self, query):
        query.side_effect = [
            {"main_cpu_firmware_version": {"value": "00072.40", "unit": None}},
            {"secondary_cpu_firmware_version": {"value": "00001.01", "unit": None}},
        ]
        with growatt.STATUS_LOCK:
            old = dict(growatt.STATUS)
            growatt.STATUS.update({"connected": False, "device": None, "protocol": None})
        try:
            firmware = growatt.run_direct_firmware("/dev/ttyUSB0", "PI30", 2400, "serial")
            self.assertEqual(firmware["main_cpu_firmware_version"]["value"], "00072.40")
            self.assertEqual(query.call_count, 2)
            self.assertEqual(query.call_args_list[0].args[:4], ("/dev/ttyUSB0", "PI30", 2400, "QVFW"))
            self.assertEqual(query.call_args_list[1].args[:4], ("/dev/ttyUSB0", "PI30", 2400, "QVFW2"))
        finally:
            with growatt.STATUS_LOCK:
                growatt.STATUS.clear()
                growatt.STATUS.update(old)

    @patch.object(growatt, "run_direct_firmware", return_value={"firmware": {"value": "1.0", "unit": None}})
    @patch.object(growatt, "load_options", return_value={"baud_rate": 2400, "transport": "auto"})
    def test_manual_firmware_read_prefers_active_recovered_baud(self, _options, direct_firmware):
        with growatt.STATUS_LOCK:
            old = dict(growatt.STATUS)
            growatt.STATUS.update({
                "connected": True, "device": "/dev/ttyUSB0", "protocol": growatt.RAW_PI_PROTOCOL,
                "active_baud": 19200,
            })
        try:
            growatt.read_firmware_now()
            direct_firmware.assert_called_once_with("/dev/ttyUSB0", growatt.RAW_PI_PROTOCOL, 19200, "auto")
        finally:
            with growatt.STATUS_LOCK:
                growatt.STATUS.clear()
                growatt.STATUS.update(old)

    @patch.object(growatt.time, "monotonic", return_value=100.0)
    @patch.object(growatt, "candidate_devices", return_value=["/dev/ttyUSB0"])
    def test_dashboard_device_discovery_cache_avoids_repeated_globs(self, candidates, _monotonic):
        growatt.DEVICE_CACHE.update({"configured": None, "at": 0.0, "devices": []})
        self.assertEqual(growatt.cached_candidate_devices("auto"), ["/dev/ttyUSB0"])
        self.assertEqual(growatt.cached_candidate_devices("auto"), ["/dev/ttyUSB0"])
        candidates.assert_called_once_with("auto")

    def test_home_assistant_publish_is_rate_limited_and_heartbeated(self):
        old_token = growatt.TOKEN
        growatt.TOKEN = "test"
        growatt.PUBLISHED_STATES.clear()
        response = MagicMock()
        response.__enter__.return_value = response
        try:
            with patch.object(growatt.time, "monotonic", side_effect=[100.0, 110.0, 131.0, 440.0]), patch.object(growatt.urllib.request, "urlopen", return_value=response) as opened:
                self.assertTrue(growatt.publish_state("sensor.test", 1, {"name": "Test"}, 30))
                self.assertFalse(growatt.publish_state("sensor.test", 2, {"name": "Test"}, 30))
                self.assertTrue(growatt.publish_state("sensor.test", 2, {"name": "Test"}, 30))
                self.assertTrue(growatt.publish_state("sensor.test", 2, {"name": "Test"}, 30))
                self.assertEqual(opened.call_count, 3)
        finally:
            growatt.TOKEN = old_token
            growatt.PUBLISHED_STATES.clear()

    def test_energy_state_is_buffered_between_disk_writes(self):
        energy = {"date": growatt.datetime.now().astimezone().date().isoformat(), "wh": 0.0, "last_power": 0.0, "last_at": None}
        old_save = growatt.LAST_ENERGY_SAVE
        growatt.LAST_ENERGY_SAVE = 0.0
        try:
            with patch.object(growatt.time, "monotonic", side_effect=[100.0, 100.0, 110.0, 170.0, 170.0]), patch.object(growatt.Path, "write_text", return_value=1) as write:
                growatt.update_energy(energy, {"pv_input_power": {"value": 1000}}, 10)
                growatt.update_energy(energy, {"pv_input_power": {"value": 1000}}, 10)
                growatt.update_energy(energy, {"pv_input_power": {"value": 1000}}, 10)
                self.assertEqual(write.call_count, 2)
        finally:
            growatt.LAST_ENERGY_SAVE = old_save

    def test_parse_json_units(self):
        output = 'warning on stderr\n{"ac_output_active_power":{"value":823,"unit":"W"},"Battery Capacity":{"value":76,"unit":"%"}}\n'
        parsed = growatt.parse_mpp_json(output)
        self.assertEqual(parsed["ac_output_active_power"], {"value": 823, "unit": "W"})
        self.assertEqual(parsed["battery_capacity"]["value"], 76)

    def test_parse_plain_json(self):
        parsed = growatt.parse_mpp_json('{"device_mode":"Line","pv_input_power":1200}')
        self.assertEqual(parsed["device_mode"]["value"], "Line")
        self.assertEqual(parsed["pv_input_power"]["unit"], None)

    def test_parse_mppsolar_list_values(self):
        parsed = growatt.parse_mpp_json('{"AC Output Active Power":[823,"W"],"Battery Capacity":[76,"%"]}')
        self.assertEqual(parsed["ac_output_active_power"], {"value": 823, "unit": "W"})
        self.assertEqual(parsed["battery_capacity"], {"value": 76, "unit": "%"})

    def test_parse_rejects_empty_response_diagnostic(self):
        with self.assertRaisesRegex(ValueError, "no valid response"):
            growatt.parse_mpp_json('{"Validity Check":["Error: Response was empty",""]}')

    def test_parse_rejects_nak_error(self):
        with self.assertRaisesRegex(ValueError, "rejected"):
            growatt.parse_mpp_json('{"ERROR":["NAK",""]}')

    def test_parse_rejects_non_json(self):
        with self.assertRaises(ValueError):
            growatt.parse_mpp_json("timeout waiting for response")

    def test_transport_detection_covers_tty_acm_by_id_and_hid(self):
        self.assertEqual(growatt.transport_for("/dev/ttyACM0"), "serial")
        self.assertEqual(growatt.transport_for("/dev/serial/by-id/usb-Growatt"), "serial")
        self.assertEqual(growatt.transport_for("/dev/hidraw0"), "usb")
        self.assertEqual(growatt.transport_for("/dev/hidraw0", "serial"), "serial")

    def test_auto_protocols_cover_spf_variants(self):
        discovered = growatt.protocols("auto")
        self.assertIn("PI30", discovered)
        self.assertIn("PI30MAX", discovered)
        self.assertIn("PI30M044", discovered)
        self.assertIn("PI41", discovered)

    def test_growatt_modbus_v014_decoder(self):
        registers = [0] * 91
        registers[0] = 12
        registers[1] = 1825
        registers[2] = 1760
        registers[4] = 12345
        registers[6] = 2345
        registers[7] = 42
        registers[8] = 11
        registers[10] = 9876
        registers[12] = 11000
        registers[17] = 5234
        registers[18] = 76
        registers[19] = 3850
        registers[20] = 2301
        registers[21] = 6001
        registers[22] = 2298
        registers[23] = 5999
        registers[25] = 431
        registers[26] = 398
        registers[27] = 197
        registers[41] = (1 << 2) | (1 << 14)
        registers[49] = 15
        registers[53] = 5
        registers[78] = 5234
        registers[83] = 127
        readings, mode, warnings = growatt.decode_modbus_input(registers)
        self.assertEqual(mode, "PV charge and discharge")
        self.assertEqual(readings["pv_input_power"]["value"], 1469.0)
        self.assertEqual(readings["battery_voltage"]["value"], 52.34)
        self.assertEqual(readings["ac_output_active_power"]["value"], 987.6)
        self.assertEqual(readings["battery_discharge_current"]["value"], 10.0)
        self.assertTrue(warnings["battery_voltage_low"]["value"])
        self.assertTrue(warnings["bms_communication_error"]["value"])

    def test_raw_modbus_decoder_accepts_echo_before_reply(self):
        registers = list(range(91))
        request_body = bytes((1, 4, 0, 0, 0, 91))
        request = request_body + growatt.modbus_crc(request_body)
        data = b"".join(value.to_bytes(2, "big") for value in registers)
        response_body = bytes((1, 4, len(data))) + data
        response = response_body + growatt.modbus_crc(response_body)
        self.assertEqual(growatt.decode_raw_modbus_response(request + response, 1, 91), registers)

    def test_raw_modbus_decoder_rejects_bad_crc(self):
        with self.assertRaisesRegex(ConnectionError, "no valid direct Modbus reply"):
            growatt.decode_raw_modbus_response(bytes((1, 4, 2, 0, 1, 0, 0)), 1, 1)

    def test_modbus_address_probe_accepts_normal_and_exception_frames(self):
        normal_body = bytes((17, 4, 2, 0, 12))
        normal = normal_body + growatt.modbus_crc(normal_body)
        exception_body = bytes((23, 0x84, 2))
        exception = exception_body + growatt.modbus_crc(exception_body)
        self.assertTrue(growatt._valid_modbus_probe(normal, 17))
        self.assertTrue(growatt._valid_modbus_probe(exception, 23))
        self.assertFalse(growatt._valid_modbus_probe(normal, 18))
        self.assertFalse(growatt._valid_modbus_probe(normal[:-1] + b"\x00", 17))

    def test_raw_qpigs_decoder_ignores_echo_and_noise(self):
        fields = b"230.0 60.0 230.0 60.0 1000 800 20 400 52.0 10 75 40 5 180.0 52.0 2 00000000 00 00 900"
        payload = b"(" + fields
        frame = payload + growatt.pi_crc(payload) + b"\r"
        readings, mode, warnings = growatt.decode_raw_qpigs(b"QPIGS\x00\rgarbage" + frame + b"tail")
        self.assertEqual(readings["ac_output_active_power"]["value"], 800.0)
        self.assertEqual(readings["pv_input_power"]["value"], 900.0)
        self.assertEqual(mode, "Live")
        self.assertEqual(warnings, {})

    def test_raw_qpigs_decoder_reports_non_pi_preview(self):
        with self.assertRaisesRegex(ValueError, "51 50 49 47 53"):
            growatt.decode_raw_qpigs(b"QPIGS\r")

    def test_growatt_modbus_holding_decoder(self):
        registers = [0] * 114
        registers[1] = 2
        registers[2] = 1
        registers[8] = 1
        registers[18] = 2
        registers[19] = 1
        registers[30] = 1
        registers[34] = 80
        registers[35] = 564
        registers[36] = 540
        registers[37] = 480
        registers[38] = 30
        registers[39] = 3
        registers[73] = 207
        registers[82] = 440
        registers[95] = 520
        settings = growatt.decode_modbus_holding(registers)
        self.assertEqual(settings["output_source_priority"]["value"], "Utility first")
        self.assertEqual(settings["battery_type"]["value"], "Lithium")
        self.assertEqual(settings["battery_bulk_charge_voltage"]["value"], 56.4)
        self.assertEqual(settings["modbus_version"]["value"], 2.07)

    def test_raw_pi_crc_and_qpigs_decoder(self):
        payload = b"(230.0 50.0 229.8 50.0 1000 823 18 390 52.40 12 76 43.0 4.2 180.0 53.0 10 00000000 0 0 756"
        frame = payload + growatt.pi_crc(payload) + b"\r"
        readings, mode, warnings = growatt.decode_raw_qpigs(frame)
        self.assertEqual(mode, "Live")
        self.assertEqual(readings["ac_output_active_power"]["value"], 823.0)
        self.assertEqual(readings["battery_voltage"]["value"], 52.4)
        self.assertEqual(readings["pv_input_power"]["value"], 756.0)
        self.assertEqual(warnings, {})

    @patch.object(growatt.Path, "exists", return_value=True)
    @patch.object(growatt, "candidate_devices", return_value=["/dev/serial/by-id/usb-Silicon_Labs_CP2102N"])
    @patch.object(growatt, "run_modbus_read")
    def test_auto_discovery_prefers_modbus_for_cp2102_serial_adapter(self, modbus_read, _candidates, _exists):
        modbus_read.return_value = ({"battery_voltage": {"value": 52.4, "unit": "V"}}, "PV charge", {})
        device, protocol, identity = growatt.discover({"device": "auto", "protocol": "auto", "transport": "auto"})
        self.assertEqual(device, "/dev/serial/by-id/usb-Silicon_Labs_CP2102N")
        self.assertEqual(protocol, growatt.MODBUS_PROTOCOL)
        self.assertEqual(identity["inverter_address"]["value"], 1)
        modbus_read.assert_called_once_with(device, 9600, 1)

    @patch.object(growatt.Path, "exists", return_value=True)
    @patch.object(growatt, "candidate_devices", return_value=["/dev/ttyUSB0"])
    @patch.object(growatt, "run_query")
    def test_discovery_falls_back_to_live_status_when_identity_is_unsupported(self, query, _candidates, _exists):
        query.side_effect = [ValueError("identity inquiry unavailable"), {"battery_voltage": {"value": 52.4, "unit": "V"}}]
        device, protocol, identity = growatt.discover({
            "device": "auto", "protocol": "PI30", "baud_rate": 2400, "transport": "auto",
        })
        self.assertEqual(device, "/dev/ttyUSB0")
        self.assertEqual(protocol, "PI30")
        self.assertEqual(identity["protocol_probe"]["value"], "live status")
        self.assertEqual(query.call_args_list[1].args[3], "QPIGS")

    def test_setting_command_whitelist_and_ranges(self):
        self.assertEqual(growatt.build_setting_command("output_source_priority", "sbu_first"), "POP02")
        self.assertEqual(growatt.build_setting_command("battery_bulk_charge_voltage", "56.4"), "PCVV56.4")
        self.assertEqual(growatt.build_setting_command("max_charging_current", 60), "MCHGC060")
        self.assertEqual(growatt.build_setting_command("buzzer", False), "PDa")
        with self.assertRaises(ValueError):
            growatt.build_setting_command("battery_bulk_charge_voltage", 60)
        with self.assertRaises(ValueError):
            growatt.build_setting_command("battery_bulk_charge_voltage", "nan")
        with self.assertRaises(ValueError):
            growatt.build_setting_command("buzzer", "maybe")
        with self.assertRaises(ValueError):
            growatt.build_setting_command("raw_command", "PF")

    def test_setting_catalog_requires_both_safety_gates(self):
        self.assertFalse(growatt.setting_catalog({"read_only": True, "allow_setting_changes": True})["writable"])
        self.assertFalse(growatt.setting_catalog({"read_only": False, "allow_setting_changes": False})["writable"])
        self.assertTrue(growatt.setting_catalog({"read_only": False, "allow_setting_changes": True})["writable"])

    @patch.object(growatt.glob, "glob")
    @patch.object(growatt.os.path, "realpath")
    def test_candidates_prefer_growatt_by_id_and_exclude_can_and_gps(self, mocked_realpath, mocked_glob):
        values = {
            "/dev/serial/by-id/*": [
                "/dev/serial/by-id/usb-CANable",
                "/dev/serial/by-id/usb-u-blox_GNSS_receiver",
                "/dev/serial/by-id/usb-Silicon_Labs_CP2102N",
            ],
            "/dev/ttyUSB*": ["/dev/ttyUSB0"], "/dev/ttyACM*": ["/dev/ttyACM0"], "/dev/hidraw*": ["/dev/hidraw0"],
        }
        mocked_glob.side_effect = lambda pattern: values.get(pattern, [])
        targets = {
            "/dev/serial/by-id/usb-CANable": "/dev/ttyACM9",
            "/dev/serial/by-id/usb-u-blox_GNSS_receiver": "/dev/ttyACM0",
            "/dev/serial/by-id/usb-Silicon_Labs_CP2102N": "/dev/ttyUSB0",
        }
        mocked_realpath.side_effect = lambda path: targets.get(path, path)
        candidates = growatt.candidate_devices()
        self.assertEqual(candidates[0], "/dev/serial/by-id/usb-Silicon_Labs_CP2102N")
        self.assertNotIn("/dev/serial/by-id/usb-CANable", candidates)
        self.assertNotIn("/dev/serial/by-id/usb-u-blox_GNSS_receiver", candidates)
        self.assertNotIn("/dev/ttyACM0", candidates)
        self.assertNotIn("/dev/ttyUSB0", candidates)

    @patch.object(growatt, "candidate_devices", return_value=[])
    def test_usb_missing_health(self, _candidates):
        health, diagnosis, steps = growatt.classify_health({"connected": False}, {"device": "auto"})
        self.assertEqual(health, "usb_missing")
        self.assertIn("USB", diagnosis)
        self.assertGreaterEqual(len(steps), 3)

    @patch.object(growatt, "candidate_devices", return_value=["/dev/ttyUSB0"])
    def test_no_response_health(self, _candidates):
        health, _, steps = growatt.classify_health({"connected": False}, {"device": "auto"})
        self.assertEqual(health, "no_response")
        self.assertTrue(any("manual" in step for step in steps))

    @patch.object(growatt, "candidate_devices", return_value=["/dev/ttyUSB0"])
    @patch.object(growatt.time, "time", return_value=1000)
    def test_healthy_status(self, _time, _candidates):
        health, _, _ = growatt.classify_health({"connected": True, "last_success_epoch": 990, "warnings": {}}, {"stale_after_seconds": 45, "device": "auto"})
        self.assertEqual(health, "healthy")

    @patch.object(growatt, "candidate_devices", return_value=["/dev/ttyUSB0"])
    @patch.object(growatt.time, "time", return_value=1000)
    def test_string_zero_warning_is_not_active(self, _time, _candidates):
        status = {"connected": True, "last_success_epoch": 990, "warnings": {"overload": {"value": "0"}}}
        health, _, _ = growatt.classify_health(status, {"stale_after_seconds": 45, "device": "auto"})
        self.assertEqual(health, "healthy")

    def test_daily_energy_resets_on_new_date(self):
        with tempfile.TemporaryDirectory() as directory:
            old = growatt.STATE_PATH
            try:
                growatt.STATE_PATH = Path(directory) / "energy.json"
                growatt.STATE_PATH.write_text(json.dumps({"date": "2000-01-01", "wh": 9999}))
                state = growatt.load_energy()
                self.assertEqual(state["wh"], 0.0)
            finally:
                growatt.STATE_PATH = old

    def test_firmware_package_requires_checksum_and_exact_model(self):
        package = b"Growatt official test package" * 20
        digest = hashlib.sha256(package).hexdigest()
        with tempfile.TemporaryDirectory() as directory:
            old = growatt.FIRMWARE_DIR
            growatt.FIRMWARE_DIR = Path(directory)
            try:
                with patch.object(growatt, "load_options", return_value={"firmware_tools_enabled": True, "firmware_max_package_mb": 1}):
                    staged = growatt.stage_firmware_package("official.bin", package, digest, "SPF 5000 ES")
                    self.assertEqual(staged["sha256"], digest)
                    self.assertFalse(staged["flash_supported"])
                    self.assertTrue((Path(directory) / staged["stored_filename"]).is_file())
                    with self.assertRaises(ValueError):
                        growatt.stage_firmware_package("official.bin", package, "0" * 64, "SPF 5000 ES")
                    with self.assertRaises(ValueError):
                        growatt.stage_firmware_package("official.bin", package, digest, "SPF 6000 ES")
            finally:
                growatt.FIRMWARE_DIR = old

    def test_firmware_tools_gate_blocks_package_staging(self):
        package = b"x" * 256
        with patch.object(growatt, "load_options", return_value={"firmware_tools_enabled": False}):
            with self.assertRaises(PermissionError):
                growatt.stage_firmware_package("official.bin", package, hashlib.sha256(package).hexdigest(), "SPF 5000 ES")

    def test_official_firmware_url_is_strictly_growatt_https(self):
        self.assertTrue(growatt.is_official_growatt_url("https://en.growatt.com/upload/file/SPF5000.bin"))
        self.assertTrue(growatt.is_official_growatt_url("https://growatt.com/SPF5000.fw"))
        self.assertFalse(growatt.is_official_growatt_url("http://en.growatt.com/file.bin"))
        self.assertFalse(growatt.is_official_growatt_url("https://growatt.com.example.net/file.bin"))
        self.assertFalse(growatt.is_official_growatt_url("https://user@growatt.com/file.bin"))

    def test_firmware_backup_contains_identity_versions_and_settings(self):
        with growatt.STATUS_LOCK:
            old = dict(growatt.STATUS)
            growatt.STATUS.update({"identity": {"serial": "test"}, "firmware": {"cpu1": {"value": "1.0"}}, "settings": {"buzzer": {"value": "on"}}})
        try:
            backup = growatt.firmware_backup()
            self.assertEqual(backup["inverter"]["identity"]["serial"], "test")
            self.assertEqual(backup["inverter"]["firmware"]["cpu1"]["value"], "1.0")
            self.assertIn("settings", backup["inverter"])
        finally:
            with growatt.STATUS_LOCK:
                growatt.STATUS.clear()
                growatt.STATUS.update(old)


if __name__ == "__main__":
    unittest.main()
