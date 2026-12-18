"""Home Assistant app for read-only Growatt CAN and Felicity RS485 monitoring."""

from __future__ import annotations

import glob
import json
import mimetypes
import os
import signal
import sys
import threading
import time
from collections import Counter, deque
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import can

from can_decoder import Reading, decode_frame
from battery_bank import derive_bank_readings, derive_parallel_link_readings
from energy_meter import EnergyMeter
from felicity_rs485 import FelicityRs485Receiver
from recovery_control import RecoveryController, assess_recovery
from state_publisher import StatePublisher
from history_api import HistoryClient, HistoryError


ENTITY_PREFIX = "baiamonte_can"
GROWATT_HEARTBEAT_ID = 0x301
GROWATT_HEARTBEAT_DATA = bytes.fromhex("11 22 33 44 55 66 77 88")
TOKEN = os.environ.get("SUPERVISOR_TOKEN", "")
API_BASE = "http://supervisor/core/api/states"
RUNNING = True
WEB_ROOT = Path("/web")
STARTED_AT = time.time()
STATUS_LOCK = threading.Lock()
STATUS: dict[str, object] = {
    "service": "starting",
    "adapter_connected": False,
    "bus_active": False,
    "adapter": "searching",
    "bitrate": 500000,
    "transport": "CAN",
    "bus_mode": "listen_only",
    "heartbeat_enabled": False,
    "heartbeats_sent": 0,
    "last_heartbeat_at": None,
    "frames_received": 0,
    "last_id": None,
    "last_frame_at": None,
    "last_error": None,
    "readings": {},
    "battery_addresses": [],
    "active_battery_addresses": [],
    "battery_last_seen": {},
    "communication": {},
}
RECENT_FRAMES: deque[dict[str, object]] = deque(maxlen=24)
FRAME_TIMES: deque[float] = deque(maxlen=4000)
ID_COUNTS: Counter[str] = Counter()
PUBLISHER: StatePublisher | None = None
RECOVERY_CONTROLLER: RecoveryController | None = None
HISTORY = HistoryClient(TOKEN)


def log(message: str) -> None:
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}", flush=True)


def iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def update_status(**values: object) -> None:
    with STATUS_LOCK:
        STATUS.update(values)


def dashboard_status() -> dict[str, object]:
    now = time.time()
    with STATUS_LOCK:
        status = dict(STATUS)
        status["readings"] = dict(STATUS.get("readings", {}))
        recent_frames = list(RECENT_FRAMES)
        while FRAME_TIMES and now - FRAME_TIMES[0] > 60:
            FRAME_TIMES.popleft()
        last_five = sum(1 for timestamp in FRAME_TIMES if now - timestamp <= 5)
        traffic_ids = [{"id": can_id, "count": count} for can_id, count in ID_COUNTS.most_common()]
    frames = int(status.get("frames_received", 0) or 0)
    adapter_connected = bool(status.get("adapter_connected"))
    bus_active = bool(status.get("bus_active"))
    transport = str(status.get("transport", "CAN"))
    is_rs485 = transport == "RS485"
    if not adapter_connected:
        health = "adapter_missing"
        diagnosis = f"The {transport} adapter is not available. Check USB, the selected adapter mode, and the serial device."
    elif frames == 0:
        health = "no_traffic"
        diagnosis = (
            "The RS485 adapter is ready but the battery has not returned a CRC-valid Modbus reply. "
            "Check battery power/address, pins 5-B and 6-A, and swap A/B if the adapter uses opposite labels."
            if is_rs485 else
            "The adapter is ready but no valid CAN frames have arrived. Check CAN-H/CAN-L, equipment power, 500 kbit/s, and termination."
        )
    elif not bus_active:
        health = "stale"
        diagnosis = f"{transport} traffic was seen but has stopped. Check the battery master, cable, and connectors."
    else:
        health = "healthy"
        diagnosis = f"Live read-only {transport} traffic is being decoded normally."
    bank_health = status.get("readings", {}).get("bank_health", {}).get("value")
    if is_rs485 and bus_active and bank_health == "attention":
        online = status.get("readings", {}).get("bank_online_batteries", {}).get("value", 0)
        configured = status.get("readings", {}).get("bank_configured_batteries", {}).get("value", 0)
        health = "attention"
        soc_difference = status.get("readings", {}).get("bank_soc_difference", {}).get("value", "—")
        cell_spread = status.get("readings", {}).get("bank_maximum_cell_spread", {}).get("value", "—")
        bank_soc = status.get("readings", {}).get("bank_soc", {}).get("value")
        full_bank = isinstance(bank_soc, (int, float)) and bank_soc >= 98
        diagnosis = (
            f"Only {online} of {configured} configured batteries is responding. Check the offline battery and RS485 address."
            if online != configured else
            "The bank is full and the BMS is tapering or stopping charge normally while cells top-balance. "
            f"The largest cell spread is {cell_spread} mV; monitor that it settles, but do not force more current."
            if full_bank else
            "All active batteries are communicating, but their balance needs attention: "
            f"SOC differs by {soc_difference}% and the largest cell spread is {cell_spread} mV."
        )
    status.update({
        "health": health,
        "diagnosis": diagnosis,
        "receive_only": not bool(status.get("heartbeat_enabled")),
        "control_transmit": False,
        "uptime_seconds": max(0, int(time.time() - STARTED_AT)),
        "recent_frames": recent_frames,
        "frames_per_second": round(last_five / 5, 1),
        "frames_last_minute": len(FRAME_TIMES),
        "traffic_ids": traffic_ids,
        "server_time": iso_now(),
        "recovery_control": RECOVERY_CONTROLLER.status() if RECOVERY_CONTROLLER else {"enabled": False},
    })
    return status


class DashboardHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        request_path = parsed.path
        if request_path.rstrip("/").endswith("/api/status"):
            payload = json.dumps(dashboard_status(), separators=(",", ":")).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        if request_path.rstrip("/").endswith("/api/history"):
            query = parse_qs(parsed.query)
            chart = query.get("chart", [""])[0]
            range_name = query.get("range", [None])[0]
            try:
                result = HISTORY.chart(chart, range_name)
                payload = json.dumps(result, separators=(",", ":")).encode()
                status = 200
            except KeyError:
                payload = json.dumps({"error": "Unknown chart. Use charging, pack_power, health, battery1_cells, battery2_cells, battery3_cells, or multi_day."}).encode()
                status = 400
            except ValueError:
                payload = json.dumps({"error": "Unknown range. Use day, week, or month."}).encode()
                status = 400
            except HistoryError as exc:
                payload = json.dumps({"error": str(exc)}).encode()
                status = 503
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        relative = request_path.rstrip("/").rsplit("/", 1)[-1] if "." in request_path.rsplit("/", 1)[-1] else "index.html"
        target = (WEB_ROOT / relative).resolve()
        if WEB_ROOT not in target.parents or not target.is_file():
            self.send_error(404)
            return
        payload = target.read_bytes()
        content_type = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_POST(self) -> None:
        request_path = urlparse(self.path).path.rstrip("/")
        if request_path.endswith("/api/recovery/emergency-stop"):
            if RECOVERY_CONTROLLER is None:
                self.send_error(503, "Recovery controller is unavailable")
                return
            try:
                RECOVERY_CONTROLLER.emergency_stop()
            except Exception as exc:
                payload = json.dumps({"ok": False, "error": str(exc)}).encode()
                self.send_response(503)
            else:
                payload = json.dumps({"ok": True, "state": "off"}).encode()
                self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_error(405, "Only the guarded emergency-stop action is available")

    def log_message(self, _format: str, *_args: object) -> None:
        return


def start_dashboard(port: int = 8098) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer(("0.0.0.0", port), DashboardHandler)
    threading.Thread(target=server.serve_forever, name="baiamonte-can-dashboard", daemon=True).start()
    log(f"Baiamonte CAN status dashboard ready on port {port}")
    return server


def load_options() -> dict:
    path = Path(os.environ.get("CAN_MONITOR_OPTIONS", "/data/options.json"))
    if not path.exists():
        return {}
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def friendly_name(key: str) -> str:
    words = key.replace("_", " ").title()
    if key.startswith("bank_"):
        return "Baiamonte Battery Bank " + words.removeprefix("Bank ")
    if key.startswith("battery_") and len(key.split("_")) > 2 and key.split("_")[1].isdigit():
        address = key.split("_")[1]
        detail_key = "_".join(key.split("_")[2:])
        detail = {
            "battery_soc": "State of Charge",
            "battery_voltage": "Voltage",
            "battery_current": "Current",
            "battery_power": "Power",
            "battery_status": "Status",
            "bms_version": "BMS Version",
        }.get(detail_key, detail_key.replace("_", " ").title())
        return f"Felicity Battery {address} {detail}"
    return "Battery " + words


def publish(key: str, reading: Reading, binary: bool = False) -> None:
    if PUBLISHER is None:
        return
    domain = "binary_sensor" if binary else "sensor"
    icon = "mdi:car-battery" if not binary else "mdi:check-network-outline"
    if key in {"bank_charging", "bank_charge_verdict"}:
        icon = "mdi:battery-charging"
    elif key == "bank_discharging":
        icon = "mdi:battery-arrow-up-outline"
    elif key == "bank_flow_direction":
        icon = "mdi:swap-vertical-bold"
    elif key in {"bank_power_magnitude", "bank_current_magnitude"}:
        icon = "mdi:transmission-tower-import"
    elif key == "bank_time_to_empty_current_load":
        icon = "mdi:battery-clock-outline"
    elif key == "bank_time_to_full_current_input":
        icon = "mdi:battery-charging-100"
    attributes: dict[str, object] = {
        "friendly_name": friendly_name(key),
        "icon": icon,
        "attribution": "Growatt BMS CAN / Felicity Modbus RTU, read-only",
    }
    if reading.unit:
        attributes["unit_of_measurement"] = reading.unit
    if reading.device_class:
        attributes["device_class"] = reading.device_class
    if reading.state_class:
        attributes["state_class"] = reading.state_class
    PUBLISHER.queue(
        f"{domain}.{ENTITY_PREFIX}_{key}",
        {"state": reading.value, "attributes": attributes},
    )


def publish_connection(connected: bool, adapter: str, frames: int, last_id: int | None) -> None:
    details = f"{adapter}; {frames} valid messages"
    if last_id is not None:
        details += f"; last ID 0x{last_id:03X}"
    publish("connected", Reading("on" if connected else "off"), binary=True)
    publish("connection_details", Reading(details))
    publish("frames_received", Reading(frames, None, None, "total_increasing"))


def binary_reading(key: str) -> bool:
    return (
        key in {"bank_charging", "bank_discharging", "recovery_charge_safe", "recovery_full_rate_safe"}
        or
        key.endswith("_allowed")
        or
        key.endswith("_active")
        or key.endswith("_enabled")
        or key.endswith("_online")
        or key.endswith("_warning")
        or key.endswith("_verified")
        or key.startswith("force_charge")
    )


def serial_candidates(configured: str) -> list[str]:
    if configured and configured != "auto":
        return [configured]
    stable = sorted(glob.glob("/dev/serial/by-id/*CAN*")) + sorted(glob.glob("/dev/serial/by-id/*can*"))
    # Do not claim arbitrary ttyACM devices: the estate GPS receiver is one.
    return list(dict.fromkeys(stable))


def rs485_candidates(configured: str) -> list[str]:
    if configured and configured != "auto":
        return [configured]
    paths = sorted(glob.glob("/dev/serial/by-id/*"))
    rejected = ("canable", "openlight", "u-blox", "gnss")
    preferred = ("prolific", "rs485", "usb-serial", "ch340", "ftdi")
    return [path for path in paths if any(word in path.lower() for word in preferred) and not any(word in path.lower() for word in rejected)]


def battery_addresses(options: dict) -> list[int]:
    return parse_battery_addresses(str(options.get("battery_addresses", "1")))


def parse_battery_addresses(raw: str) -> list[int]:
    values = []
    for item in raw.split(","):
        item = item.strip()
        if not item:
            continue
        address = int(item)
        if not 1 <= address <= 247:
            raise ValueError(f"invalid Modbus battery address {address}")
        if address not in values:
            values.append(address)
    return values


def standby_battery_addresses(options: dict) -> list[int]:
    active = set(battery_addresses(options))
    return [
        address
        for address in parse_battery_addresses(str(options.get("standby_battery_addresses", "3")))
        if address not in active
    ]


def uses_listen_only(options: dict) -> bool:
    return str(options.get("bus_mode", "listen_only")) != "standalone_ack"


def growatt_heartbeat() -> can.Message:
    return can.Message(
        arbitration_id=GROWATT_HEARTBEAT_ID,
        is_extended_id=False,
        data=GROWATT_HEARTBEAT_DATA,
    )


def open_gs_usb(options: dict, bitrate: int):
    """Open candleLight passively or in acknowledgement-only receive mode."""
    import usb.core
    from gs_usb.constants import GS_CAN_MODE_HW_TIMESTAMP, GS_CAN_MODE_LISTEN_ONLY
    from gs_usb.gs_usb import GsUsb

    devices = list(
        usb.core.find(find_all=True, custom_match=GsUsb.is_gs_usb_device) or []
    )
    if not devices:
        raise RuntimeError("no gs_usb/candleLight CAN adapter found")
    device = GsUsb(devices[0])
    listen_only = uses_listen_only(options)
    if listen_only and not (device.device_capability.feature & GS_CAN_MODE_LISTEN_ONLY):
        raise RuntimeError("CAN adapter firmware does not advertise listen-only support")
    if not device.set_bitrate(bitrate):
        raise RuntimeError(f"adapter cannot configure {bitrate} bit/s")
    flags = GS_CAN_MODE_HW_TIMESTAMP | (GS_CAN_MODE_LISTEN_ONLY if listen_only else 0)
    device.start(flags=flags)
    mode_name = "listen-only" if listen_only else "standalone ACK-only receive"
    log(f"Opened raw USB CAN adapter at {bitrate} bit/s in {mode_name} mode")
    return RawGsUsbReceiver(device), f"gs_usb {mode_name}"


class RawGsUsbReceiver:
    def __init__(self, device) -> None:
        self.device = device

    def recv(self, timeout: float):
        from gs_usb.gs_usb_frame import GsUsbFrame

        frame = GsUsbFrame()
        if not self.device.read(frame, max(1, int(timeout * 1000))):
            return None
        return can.Message(
            timestamp=frame.timestamp,
            arbitration_id=frame.arbitration_id,
            is_extended_id=frame.is_extended_id,
            is_remote_frame=frame.is_remote_frame,
            is_error_frame=frame.is_error_frame,
            data=bytearray(frame.data)[: frame.can_dlc],
            is_rx=True,
        )

    def shutdown(self) -> None:
        self.device.stop()


def open_slcan(options: dict, bitrate: int):
    candidates = serial_candidates(str(options.get("serial_device", "auto")))
    if not candidates:
        raise RuntimeError("no serial CANable found (auto mode excludes the Growatt ttyUSB0)")
    failures = []
    listen_only = uses_listen_only(options)
    for path in candidates:
        try:
            bus = can.Bus(
                interface="slcan",
                channel=path,
                tty_baudrate=int(options.get("serial_baudrate", 115200)),
                bitrate=bitrate,
                listen_only=listen_only,
            )
            mode_name = "listen-only" if listen_only else "standalone ACK-only receive"
            log(f"Opened {path} at {bitrate} bit/s in {mode_name} mode")
            return bus, f"slcan {mode_name} ({path})"
        except Exception as exc:  # continue through explicitly bounded candidates
            failures.append(f"{path}: {exc}")
    raise RuntimeError("; ".join(failures))


def open_adapter(options: dict):
    mode = str(options.get("adapter", "auto"))
    bitrate = int(options.get("bitrate", 500000))
    errors = []
    if mode in {"auto", "gs_usb"}:
        try:
            return open_gs_usb(options, bitrate)
        except Exception as exc:
            errors.append(f"gs_usb: {exc}")
            if mode == "gs_usb":
                raise
    if mode in {"auto", "slcan"}:
        try:
            return open_slcan(options, bitrate)
        except Exception as exc:
            errors.append(f"slcan: {exc}")
            if mode == "slcan":
                raise
    if mode in {"auto", "felicity_rs485"}:
        candidates = rs485_candidates(str(options.get("serial_device", "auto")))
        if not candidates:
            errors.append("felicity_rs485: no USB RS485 adapter found")
        for path in candidates:
            try:
                baudrate = int(options.get("rs485_baudrate", 9600))
                receiver = FelicityRs485Receiver(
                    path,
                    baudrate,
                    battery_addresses(options),
                    standby_battery_addresses(options),
                )
                log(f"Opened {path} at {baudrate} baud for read-only Felicity Modbus RTU")
                return receiver, f"Felicity RS485 Modbus RTU ({path})"
            except Exception as exc:
                errors.append(f"felicity_rs485 {path}: {exc}")
    raise RuntimeError(" | ".join(errors))


def stop(_signum, _frame) -> None:
    global RUNNING
    RUNNING = False


def main() -> int:
    global PUBLISHER, RECOVERY_CONTROLLER
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    options = load_options()
    stale_after = max(5, int(options.get("stale_after_seconds", 30)))
    # Keep serial polling responsive, but do not flood Home Assistant with
    # hundreds of individual REST state writes. Ten seconds is still live for
    # an energy dashboard and gives the coalescing publisher room to drain.
    interval = max(10, int(options.get("publish_interval_seconds", 10)))
    bitrate = int(options.get("bitrate", 500000))
    bus_mode = str(options.get("bus_mode", "listen_only"))
    heartbeat_enabled = bus_mode == "standalone_ack" and bool(options.get("growatt_heartbeat", False))
    dashboard = start_dashboard(int(options.get("dashboard_port", 8098)))
    PUBLISHER = StatePublisher(
        API_BASE,
        TOKEN,
        log,
        error_callback=lambda error: update_status(last_error=error),
        # A changing report attribute keeps HA's REST timestamp current while
        # its state-of-charge, idle power and stored energy stay unchanged.
        timestamped_entities=frozenset(
            f"sensor.{ENTITY_PREFIX}_bank_{reading}" for reading in ("soc", "power", "remaining_energy")
        ),
    )
    PUBLISHER.start()
    RECOVERY_CONTROLLER = RecoveryController(options, TOKEN, log)
    update_status(
        service="running",
        bitrate=bitrate,
        bus_mode=bus_mode,
        heartbeat_enabled=heartbeat_enabled,
    )
    if str(options.get("adapter", "auto")) == "felicity_rs485":
        log("Starting read-only Felicity RS485 monitoring; only Modbus function 03 requests are enabled")
    elif bus_mode == "standalone_ack":
        log("Starting standalone battery receive mode; CAN acknowledgements enabled, data/control transmission disabled")
    else:
        log("Starting passive tap mode; transmit code is disabled")
    publish_connection(False, "searching", 0, None)

    receiver = None
    adapter_name = "not connected"
    frame_count = 0
    last_frame_at = 0.0
    last_publish_at = 0.0
    last_status_at = 0.0
    last_recovery_control_at = 0.0
    status_interval = max(10, interval)
    last_id = None
    heartbeats_sent = 0
    last_heartbeat_at = 0.0
    pending: dict[str, Reading] = {}
    all_readings: dict[str, Reading] = {}
    configured_addresses = battery_addresses(options) if str(options.get("adapter", "auto")) == "felicity_rs485" else []
    provisioned_addresses = (
        configured_addresses + standby_battery_addresses(options)
        if str(options.get("adapter", "auto")) == "felicity_rs485" else []
    )
    energy_meter = EnergyMeter(os.environ.get("BATTERY_ENERGY_FILE", "/data/bank_energy_totals.json"))
    all_readings.update(energy_meter.readings())
    pending.update(energy_meter.readings())
    battery_last_seen: dict[int, float] = {}
    battery_last_seen_iso: dict[int, str] = {}
    update_status(
        battery_addresses=provisioned_addresses,
        active_battery_addresses=configured_addresses,
    )

    while RUNNING:
        if receiver is None:
            try:
                receiver, adapter_name = open_adapter(options)
                log(f"Connected with {adapter_name}")
                transport = "RS485" if getattr(receiver, "monitor_transport", "can") == "felicity_rs485" else "CAN"
                if transport == "RS485":
                    configured_addresses = list(receiver.addresses)
                    provisioned_addresses = list(receiver.provisioned_addresses)
                link_rate = int(options.get("rs485_baudrate", 9600)) if transport == "RS485" else bitrate
                update_status(
                    adapter_connected=True,
                    adapter=adapter_name,
                    transport=transport,
                    bitrate=link_rate,
                    heartbeat_enabled=heartbeat_enabled and transport == "CAN",
                    battery_addresses=provisioned_addresses,
                    active_battery_addresses=configured_addresses,
                    last_error=None,
                )
            except Exception as exc:
                log(f"Battery adapter not ready: {exc}; retrying in 10 seconds")
                update_status(adapter_connected=False, bus_active=False, adapter="not ready", last_error=str(exc))
                publish_connection(False, "adapter not ready", frame_count, last_id)
                time.sleep(10)
                continue

        now = time.monotonic()
        if heartbeat_enabled and getattr(receiver, "monitor_transport", "can") != "felicity_rs485" and now - last_heartbeat_at >= 1.0:
            try:
                receiver.send(growatt_heartbeat())
                heartbeats_sent += 1
                last_heartbeat_at = now
                update_status(
                    heartbeats_sent=heartbeats_sent,
                    last_heartbeat_at=iso_now(),
                )
                if heartbeats_sent == 1:
                    log("TX 0x301 11 22 33 44 55 66 77 88 (documented Growatt heartbeat)")
            except Exception as exc:
                log(f"CAN heartbeat error: {exc}; reopening adapter")
                update_status(adapter_connected=False, bus_active=False, last_error=f"CAN heartbeat error: {exc}")
                try:
                    receiver.shutdown()
                except Exception:
                    pass
                receiver = None
                continue

        try:
            message = receiver.recv(timeout=1.0)
        except Exception as exc:
            log(f"Battery communication error: {exc}; reopening adapter")
            update_status(adapter_connected=False, bus_active=False, last_error=f"Battery communication error: {exc}")
            try:
                receiver.shutdown()
            except Exception:
                pass
            receiver = None
            continue

        now = time.monotonic()
        if message is not None and not message.is_error_frame and not message.is_remote_frame:
            frame_count += 1
            last_frame_at = now
            is_rs485 = getattr(receiver, "monitor_transport", "can") == "felicity_rs485"
            last_id = None if is_rs485 else message.arbitration_id
            decoded = message.decoded if is_rs485 else decode_frame(message.arbitration_id, bytes(message.data))
            received_at = iso_now()
            all_readings.update(decoded)
            if is_rs485:
                configured_addresses = list(receiver.addresses)
                provisioned_addresses = list(receiver.provisioned_addresses)
                battery_last_seen[message.address] = now
                battery_last_seen_iso[message.address] = received_at
                online_addresses = {
                    address for address, seen_at in battery_last_seen.items()
                    if now - seen_at <= stale_after
                }
                derived = derive_bank_readings(
                    all_readings,
                    configured_addresses,
                    online_addresses,
                    provisioned_addresses,
                )
                assessment = assess_recovery(all_readings, configured_addresses, online_addresses)
                derived.update(assessment.readings())
                if message.identifier == f"B{configured_addresses[-1]}:0x1302" and "bank_power" in derived:
                    derived.update(energy_meter.update(float(derived["bank_power"].value), now=now))
                    remaining = float(derived["bank_remaining_energy"].value)
                    nominal = float(derived["bank_nominal_energy"].value)
                    derived.update(
                        energy_meter.forecast_readings(
                            remaining,
                            nominal,
                            float(derived["bank_power"].value),
                        )
                    )
                all_readings.update(derived)
                decoded = {**decoded, **derived}
                # Supervisory control is intentionally low frequency. The pack's
                # own BMS remains the millisecond-level protection layer.
                if now - last_recovery_control_at >= 30:
                    bank_soc = float(derived["bank_soc"].value) if "bank_soc" in derived else None
                    RECOVERY_CONTROLLER.update(assessment, bank_soc)
                    last_recovery_control_at = now
            pending.update(decoded)
            frame_record = {
                "id": message.identifier if is_rs485 else f"0x{message.arbitration_id:03X}",
                "data": bytes(message.data).hex(" ").upper(),
                "at": received_at,
                "decoded": sorted(decoded),
            }
            with STATUS_LOCK:
                RECENT_FRAMES.appendleft(frame_record)
                FRAME_TIMES.append(time.time())
                ID_COUNTS[frame_record["id"]] += 1
                readings = dict(STATUS.get("readings", {}))
                for key, reading in decoded.items():
                    readings[key] = {"value": reading.value, "unit": reading.unit, "updated_at": frame_record["at"]}
                STATUS.update({
                    "bus_active": True,
                    "frames_received": frame_count,
                    "last_id": frame_record["id"],
                    "last_frame_at": frame_record["at"],
                    "readings": readings,
                    "battery_addresses": provisioned_addresses,
                    "active_battery_addresses": configured_addresses,
                    "battery_last_seen": {str(address): at for address, at in battery_last_seen_iso.items()},
                })
            if frame_count <= 20 or frame_count % 500 == 0:
                log(f"RX {frame_record['id']} {bytes(message.data).hex(' ')}")

        if message is None and getattr(receiver, "monitor_transport", "can") == "felicity_rs485":
            update_status(last_error=getattr(receiver, "last_error", None))

        communication = {}
        if getattr(receiver, "monitor_transport", "can") == "felicity_rs485":
            communication = receiver.communication_diagnostics()
            update_status(communication=communication)

        connected = bool(last_frame_at and now - last_frame_at <= stale_after)
        if getattr(receiver, "monitor_transport", "can") == "felicity_rs485":
            online_addresses = {
                address for address, seen_at in battery_last_seen.items()
                if now - seen_at <= stale_after
            }
            configured_addresses = list(receiver.addresses)
            provisioned_addresses = list(receiver.provisioned_addresses)
            derived = derive_bank_readings(
                all_readings,
                configured_addresses,
                online_addresses,
                provisioned_addresses,
            )
            derived.update(
                derive_parallel_link_readings(
                    configured_addresses,
                    online_addresses,
                    communication,
                )
            )
            derived.update(assess_recovery(all_readings, configured_addresses, online_addresses).readings())
            all_readings.update(derived)
            pending.update(derived)
            with STATUS_LOCK:
                readings = dict(STATUS.get("readings", {}))
                timestamp = iso_now()
                for key, reading in derived.items():
                    readings[key] = {"value": reading.value, "unit": reading.unit, "updated_at": timestamp}
                STATUS["readings"] = readings
        update_status(bus_active=connected, frames_received=frame_count)
        if pending and now - last_publish_at >= interval:
            for key, reading in pending.items():
                publish(key, reading, binary_reading(key))
            pending.clear()
            last_publish_at = now

        if now - last_status_at >= status_interval:
            publish_connection(connected, adapter_name, frame_count, last_id)
            last_status_at = now

    if receiver is not None:
        receiver.shutdown()
    energy_meter.save()
    publish_connection(False, "stopped", frame_count, last_id)
    update_status(service="stopped", adapter_connected=False, bus_active=False)
    if PUBLISHER is not None:
        PUBLISHER.stop()
    dashboard.shutdown()
    log("Stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
