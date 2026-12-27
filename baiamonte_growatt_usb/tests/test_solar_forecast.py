import sys
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from astral import Observer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from solar_forecast import (
    display_forecast_values, fresh_solar_reading, irradiance_response, live_solar_adjustment,
    local_forecast, midnight, reconstructed_days, revise_today, solcast_forecast, weather_hours,
)


class LocalForecastTests(unittest.TestCase):
    def test_uses_five_complete_prior_days_and_keeps_the_profile_energy(self):
        today = date(2026, 11, 21)
        observer = Observer(37.9, 15.0)
        data = {"load": [], "bank": []}
        # Today is incomplete. Yesterday has a daylight gap. The next five days
        # have 100 to 500 W of charge and 200 W of AC load throughout daylight.
        for offset in range(7):
            start = midnight(today - timedelta(days=offset))
            for hour in range(24):
                if offset == 1 and hour == 11:
                    continue
                stamp = (start + timedelta(hours=hour)).isoformat()
                data["load"].append({"start": stamp, "mean": 200})
                data["bank"].append({"start": stamp, "mean": -100 * (offset - 1)})
        forecast = local_forecast(reconstructed_days(data, ["load", "bank"], observer, today), observer, today)
        self.assertEqual(forecast["days_used"], 5)
        self.assertEqual(forecast["training_dates"][0], "2026-11-19")
        powers = [point["power_w"] for point in forecast["points"]]
        self.assertEqual((len(powers), powers[0], powers[-1], max(powers)), (24, 0, 0, 500))
        self.assertAlmostEqual(sum(powers) / 1000, forecast["total_kwh"], places=2)

    def test_missing_coverage_leaves_forecast_unavailable(self):
        result = local_forecast({}, Observer(37.9, 15.0), date(2026, 11, 21))
        self.assertEqual(result["points"], [])
        self.assertNotIn("total_kwh", result)


    def test_solcast_and_cloud_weight_hourly_panel_shape(self):
        today = date(2026, 11, 21)
        observer = Observer(37.9, 15.0)
        data = {"load": [], "bank": []}
        for offset in range(1, 6):
            start = midnight(today - timedelta(days=offset))
            for hour in range(24):
                stamp = (start + timedelta(hours=hour)).isoformat()
                data["load"].append({"start": stamp, "mean": 200})
                data["bank"].append({"start": stamp, "mean": -500})
        day = today + timedelta(days=1)
        start = midnight(day)
        forecast_rows = [
            {"period_start": (start + timedelta(hours=hour)).isoformat(), "pv_estimate": 2 if hour < 12 else 1}
            for hour in range(7, 17)
        ]
        solcast = solcast_forecast({"state": "12", "attributes": {"detailedHourly": forecast_rows}}, day)
        covered = start + timedelta(hours=9)
        cloud = weather_hours([{"datetime": covered.isoformat(), "cloud_coverage": 100}])
        profiles = reconstructed_days(data, ["load", "bank"], observer, today)
        baseline = local_forecast(profiles, observer, today, target_day=day)
        hybrid = local_forecast(
            profiles, observer, today, target_day=day,
            solcast=solcast, cloud_hours=cloud,
        )
        self.assertTrue(hybrid["solcast_used"])
        self.assertEqual(hybrid["weather_hours"], 1)
        self.assertGreater(hybrid["total_kwh"], baseline["total_kwh"])
        self.assertLess(hybrid["points"][9]["power_w"], hybrid["points"][10]["power_w"])
        self.assertEqual(hybrid["points"][1]["power_w"], 0)
        self.assertAlmostEqual(sum(p["power_w"] for p in hybrid["points"]) / 1000, hybrid["total_kwh"], places=2)

    def test_display_values_use_the_same_curve_and_prorate_the_current_hour(self):
        now = datetime.fromisoformat("2026-11-21T11:30:00+01:00")
        values = display_forecast_values({
            "target_day": "2026-11-21",
            "points": [{"observed_at": f"2026-11-21T{hour}:00:00+01:00", "power_w": power}
                       for hour, power in ((10, 500), (11, 1000), (12, 2000))],
        }, {"target_day": "2026-11-22", "total_kwh": 7.22}, now)
        self.assertEqual(values, {
            "power_now": 1000, "remaining": 2.5, "tomorrow": 7.22,
            "peak": 2000, "peak_time": "2026-11-21T11:00:00+00:00",
        })
        self.assertIsNone(display_forecast_values({"target_day": "2026-11-20"}, {}, now)["remaining"])


class IntradayForecastTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 27, 12, 14, tzinfo=timezone.utc)
        self.forecast = {
            "target_day": "2026-12-27", "total_kwh": 4.85,
            "points": [
                {"observed_at": f"2026-12-27T{hour:02}:00:00+00:00", "power_w": watts}
                for hour, watts in [(11, 1715), (12, 720), (13, 500), (14, 270), (15, 100)]
            ],
        }

    def test_live_production_revises_total_without_rewriting_past_hours(self):
        ratio, fitted = live_solar_adjustment(self.forecast, self.now, 1590.5, 188.63, {13: 6})
        revised = revise_today(self.forecast, self.now, 6.576, "estimated", ratio, fitted)
        remaining = display_forecast_values(revised, {}, self.now)["remaining"]
        self.assertEqual(revised["total_kwh"], round(6.576 + remaining, 2))
        self.assertEqual(revised["intraday"]["day_forecast_kwh"], 4.85)
        self.assertTrue(revised["intraday"]["irradiance_fit_used"])
        self.assertGreater(revised["points"][1]["power_w"], self.forecast["points"][1]["power_w"])
        self.assertEqual(revised["points"][0], self.forecast["points"][0])
        self.assertEqual(revised["points"][-1], self.forecast["points"][-1])
        self.assertEqual(self.forecast["total_kwh"], 4.85)

    def test_stale_data_leaves_the_original_outlook(self):
        sample = {
            "state": "6.576", "last_updated": "2026-12-27T11:59:00+00:00",
            "attributes": {"unit_of_measurement": "kWh"},
        }
        self.assertIsNone(fresh_solar_reading(sample, "kWh", self.now))
        sample["last_updated"] = "2026-12-27T12:14:30+00:00"
        self.assertIsNone(fresh_solar_reading(sample, "kWh", self.now))
        sample["last_updated"] = "2026-12-27T12:12:00+00:00"
        self.assertEqual(fresh_solar_reading(sample, "kWh", self.now), 6.576)
        self.assertIsNone(fresh_solar_reading(sample, "W", self.now))
        result = revise_today(self.forecast, self.now, None, "", None, False)
        self.assertEqual(result["total_kwh"], 4.85)
        self.assertEqual(result["intraday"]["mode"], "forecast_only")

    def test_no_live_weather_or_bright_zero_power_keeps_the_baseline_tail(self):
        for power, irradiance in [(800, None), (0, 200)]:
            self.assertEqual(live_solar_adjustment(self.forecast, self.now, power, irradiance, {}), (None, False))
        result = revise_today(self.forecast, self.now, 6.576, "estimated", None, False)
        self.assertEqual(result["points"], self.forecast["points"])
        self.assertEqual(result["intraday"]["mode"], "production_so_far")

    def test_fits_a_repeatable_hour_and_rejects_inverse_or_undersampled_hours(self):
        watts, irradiance = [], []
        for index in range(7):
            sun = 80 + index * 20
            for hour, output in [(8, 1200 - sun * 3), (12, 4 * sun), (14, 4 * sun)]:
                if hour == 14 and index > 2:
                    continue
                at = datetime(2026, 12, 18 + index, hour, tzinfo=timezone.utc).isoformat()
                watts.append({"start": at, "mean": output})
                irradiance.append({"start": at, "mean": sun})
        self.assertEqual(irradiance_response(watts, irradiance), {13: 4})
