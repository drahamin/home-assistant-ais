## 1.4.12

- Revise today's solar projection using recorded generation so far and a weather-adjusted forecast for the remaining daylight.
- Use the weather station's live irradiance with hour-specific production fits when the historical readings support them. Ignore stale readings and keep the day-ahead accuracy archive independent of the live adjustment.

## 1.4.11

- Restore forecast entities after a Home Assistant restart without waiting for the next ten-minute model update.

# Changelog

## 1.4.10

- Publish shared local forecast values for current-hour power, remaining energy, tomorrow and peak.

## 1.4.9

- Retain both day-ahead forecasts together for the Vineyard solar accuracy comparison.

## 1.4.8

- Learn a bounded local forecast correction from saved day-ahead forecasts and completed daylight power balances.

## 1.4.7

- Forecast today and tomorrow from local production, the configured Solcast arrays, and hourly cloud cover.

## 1.4.6

- Publish a separate local solar forecast from five complete estate power-balance days.

## 1.4.5

- Use the measured estate main meter for the default solar power balance. Hold its reading for up to 45 minutes across normal report gaps, while keeping battery and other input freshness limits.
- Exclude held load readings from calibration learning and retain the lifetime solar energy series used by the Energy dashboard.

## 1.4.4

- Resets incoming and reconstructed-solar daily counters atomically at the local date boundary.
- Prevents prior-day reconstructed solar energy from carrying forward after the incoming counter advances the shared state date.
- Preserves lifetime energy totals and gap-safe integration while the Growatt connection is unavailable.

## 1.4.3

- Stops treating either estate breaker meter as generator input; both track inverter/output load while the generator is stopped.
- Migrates either incorrect saved mapping to no generator contribution so estimated solar remains available and accurate.
- Keeps support for a future verified generator-only meter through the optional generator entity setting.

## 1.4.2

- Corrects the default generator source to the dedicated generator-main-breaker power meter.
- Prevents the unrelated Bluetti breaker load from being subtracted from estimated solar production.

## 1.4.1

- Publishes a dedicated continuous solar-input power sensor instead of treating generator input as solar while Growatt is offline.
- Calculates estimated solar as estate load minus signed battery power minus measured generator and optional grid input.
- Adds persistent solar-input lifetime and daily energy entities suitable for Home Assistant energy reporting.

## 1.4.0

- Keeps a stable incoming-power sensor available when direct Growatt communication is offline by balancing estate load against signed battery power.
- Publishes a persistent `total_increasing` incoming-energy entity for the Home Assistant Energy dashboard plus a daily energy counter.
- Marks every value as direct, estimated, or unavailable and exposes an estimation binary sensor for dashboards and automations.
- Learns a bounded conversion-loss correction while direct solar telemetry is healthy so offline values remain close to repaired Growatt readings.
- Rejects stale or unavailable source entities and stops energy integration across telemetry gaps.

## 1.3.8

- Uses the active baud rate discovered during raw-PI recovery for startup and manual firmware inquiries instead of retrying the configured rate that already failed.
- Retries a failed optional firmware inquiry after 15 minutes while retaining the six-hour refresh interval after a successful read.
- Uses the active Modbus baud rate and inverter address for manual firmware refreshes as well.

## 1.3.7

- Fixes the first direct-USB firmware inquiry after startup by using the connection discovered in the active poll instead of waiting for shared dashboard status to be updated.
- Keeps the six-hour firmware refresh cooldown without leaving firmware information empty after a successful initial connection.

## 1.3.6

- Adds exponential retry backoff up to five minutes when the inverter is unavailable, while Refresh and Rescan still retry immediately.
- Publishes changed Home Assistant sensor states at a configurable 30-second minimum and unchanged states only as a five-minute heartbeat.
- Buffers the daily-energy state and writes it once per minute instead of on every inverter poll.
- Reduces periodic settings reads to every 15 minutes and firmware-version reads to every six hours; both remain available immediately from the dashboard.
- Prevents unsupported optional warning, settings, and firmware inquiries from being retried and logged on every live poll.
- Caches unchanged app options and short-lived USB discovery results to reduce filesystem work.
- Refreshes the dashboard every five seconds while visible, every 30 seconds while hidden, and temporarily every second during an address scan.

## 1.3.5

- Makes the dashboard substantially more compact on phones with a two-column live-power layout, condensed connection details, and reduced spacing.
- Keeps Refresh, Rescan, live readings, connection health, and the RS485 address scan immediately visible.
- Collapses settings, firmware, troubleshooting, and event-history sections on small screens to reduce scrolling while keeping every tool one tap away.
- Adds automatic system dark mode plus a remembered light/dark toggle in the header.

## 1.3.4

- Adds a read-only RS485 sweep across documented Modbus addresses 1 through 247.
- Shows live scan progress and automatically prioritizes any responding address.

## 1.3.3

- Adds a native Growatt Modbus RTU function-04 reader that bypasses pymodbus when its serial-port open fails.
- Accepts locally echoed Modbus requests and validates the inverter response with a wire-order CRC before decoding telemetry.

## 1.3.2

- Keeps reading after USB-to-RS485 request echoes and leading serial noise instead of discarding the inverter reply at the first carriage return.
- Extracts the first complete Growatt PI response from a fragmented receive buffer and includes a short hexadecimal preview when non-Growatt bytes are received.

## 1.3.1

- Deduplicates stable and numbered paths that point to the same physical USB adapter.
- Adds a native read-only QPIGS serial fallback that does not depend on mpp-solar response parsing.
- Recovery discovery safely tests the common SPF direct-USB speeds and Modbus 9600/19200 baud at addresses 1 and 2.
- Retries the Growatt Modbus input map in smaller blocks for inverter revisions that reject a single long request.
- Reports the active recovered baud rate and preserves the useful Modbus failures in connection diagnostics.

## 1.3.0

- Adds native Growatt Off-Grid Modbus RTU v0.14 support for the SPF 5000 ES RJ45 RS485-to-USB cable.
- Automatically tries address 1 at Growatt's documented 9600-baud RS485 speed before direct-USB PI protocols.
- Decodes PV, grid, load, battery, temperature, mode, fault, warning, and inverter energy registers.
- Reads the Modbus inverter configuration, communication version/address, firmware versions, and serial number.
- Adds RS485-specific status, configuration choices, and troubleshooting while retaining direct USB compatibility.
- Keeps Modbus writes safety-locked until the installed inverter revision and read-back behavior are verified on hardware.

## 1.2.3

- Exclude u-blox GPS and CANable interfaces from Growatt automatic discovery, including their generic `ttyACM` aliases.
- Prefer stable CP210x, FTDI, Exar, and CH34x USB-serial paths when the Growatt interface is present.

## 1.2.2

- Discover SPF firmware that supports live `QPIGS` telemetry but does not answer the optional `QPI` protocol identity inquiry.

## 1.2.1

- Rejects mpp-solar empty-response and NAK diagnostics instead of reporting a false Online state.
- Decodes the list-style value/unit JSON emitted by mpp-solar so live measurements populate correctly.

## 1.2.0

- Adds installed CPU firmware version inquiries and periodic version refresh.
- Adds a downloadable pre-update backup of inverter identity, firmware versions, and current settings.
- Adds local validation and staging for official Growatt `.bin`, `.hex`, `.fw`, and `.zip` packages with an exact model confirmation, mandatory SHA-256 match, file-size limits, and persistent audit metadata.
- Adds guarded server-side fetching from an operator-supplied Growatt HTTPS URL; non-Growatt sources and off-domain redirects are refused, and the same model/checksum checks remain mandatory.
- Keeps direct firmware flashing unavailable until a documented Growatt SPF 5000 ES update driver, signed-package specification, and recovery procedure can be safely implemented.
- Adds a touch-friendly firmware preflight and handoff panel to the Baiamonte dashboard.

## 1.1.0

- Adds explicit serial and USB HID transport selection, including correct serial handling for ttyACM and by-id paths.
- Adds all PI protocol profiles supported by the bundled inverter library, with an SPF-focused automatic discovery order.
- Reads and displays the current inverter configuration.
- Adds a guarded settings editor for approved PI30-family priorities, voltage thresholds, charging limits, operating flags, and display/alarm preferences.
- Requires two configuration gates, per-change APPLY confirmation, command validation, event logging, and post-change read-back.
- Makes buttons, forms, status rows, and commissioning controls touch-friendly on phones, tablets, and wall panels.

## 1.0.0

- Replaces the manual Growatt SPF USB reader with a managed Home Assistant app.
- Adds automatic serial/HID device discovery and PI30-family protocol probing.
- Publishes local Growatt power, voltage, frequency, load, battery, temperature, mode, connectivity, and daily energy entities.
- Adds a Baiamonte-branded ingress dashboard with live power flow, connection status, event history, USB rescan, and guided troubleshooting.
- Enforces read-only operation and uses inquiry commands only.
- Adds multi-architecture GitHub image publishing for Home Assistant automatic updates.
