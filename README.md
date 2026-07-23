# Faikout Scrypted Plugin

Faikout, formerly Faikin, is a local-network Scrypted plugin for compatible Faikout air conditioner controllers. It connects directly to each controller and does not require MQTT, a cloud account, or an internet service.

## What it provides

Each configured controller appears in Scrypted as a thermostat with:

- Power, operating-mode, target-temperature, and fan controls.
- Current indoor temperature.
- Relative humidity on the thermostat when the controller reports a numeric humidity value.
- An optional child outdoor-temperature sensor when the controller reports a numeric outdoor temperature.

The thermostat uses Scrypted's `TemperatureSetting`, `Thermometer`, `HumiditySensor` when available, `Fan`, `OnOff`, and `Settings` interfaces. Through Scrypted's HomeKit integration, humidity is exposed on the thermostat service when available.

Apple Home supports Off, Heat, Cool, and Auto thermostat modes. Dry and Fan Only remain available in Scrypted, but Apple Home does not offer controls for them.

## Setup

Open the plugin settings in Scrypted and use either discovery option:

1. **Add Device by IP**: enter a controller's canonical IPv4 address.
2. **Scan Subnet**: enter `AUTO` to scan the `/24` prefix derived from each eligible local IPv4 address, or enter a specific three-octet prefix such as `192.168.1`.

Discovery reads `http://<ip>/common/basic_info` to identify a compatible controller, then makes one native status request. The controller's MAC address is its stable identity, so rediscovery can update its IP address after DHCP changes without creating a duplicate.

## Local transport and polling

Status and control use the controller's native local WebSocket endpoint: `ws://<ip>/status`. The plugin sends an empty WebSocket message to request status and sends only changed native fields for supported controls. MQTT is not required or configured.

The polling interval is editable from 5 to 60 seconds and defaults to 10 seconds. Each device also has editable name and IP-address settings. Its MAC address is shown as a read-only identifier.

Polling is owned by the plugin's WebSocket client, so the thermostat does not advertise Scrypted's `Refresh` interface.

## Modes and fan mappings

| Faikout mode | Scrypted mode |
| --- | --- |
| `H` | Heat |
| `C` | Cool |
| `A` | Auto |
| `D` | Dry |
| `F` | Fan Only |
| power off | Off |

| Native fan value | Scrypted fan setting |
| --- | --- |
| `A` | Auto, 0% |
| `Q` | Manual, 10% |
| `1` | Manual, 20% |
| `2` | Manual, 40% |
| `3` | Manual, 60% |
| `4` | Manual, 80% |
| `5` | Manual, 100% |

Selecting Manual without a speed uses normal manual level `1` at 20%, not quiet mode `Q`.

Target temperatures are limited to 16 through 32 C in 0.5 C increments. Missing humidity or outdoor-temperature values remain unavailable rather than being reported as zero.

## Troubleshooting

### Device is offline

- Confirm that the controller is powered, connected to the same local network as Scrypted, and reachable at its configured IP address.
- Use **Add Device by IP** to verify a known address. The plugin requires the controller's local HTTP and WebSocket services.
- Wait for the next poll after a controller restart. The plugin reconnects after transport interruptions.

### The controller changed IP address

- Run **Scan Subnet** with `AUTO` or the relevant three-octet prefix after a DHCP renewal.
- The discovered MAC address is used to update the existing device's address.

### Humidity or outdoor temperature is missing

- These values are optional telemetry. The thermostat shows humidity only when it receives a numeric reading.
- The outdoor child sensor is created only when the controller reports a numeric outdoor-temperature reading.

## Development

Use pnpm and Node.js 22:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm test
pnpm typecheck
pnpm build
```

To perform one read-only identity and status check against a controller:

```sh
pnpm read-status -- 192.0.2.10
```

The command accepts exactly one canonical IPv4 address, performs an HTTP `GET /common/basic_info`, sends one empty native WebSocket status request, prints formatted JSON, and closes the connection. It has no control arguments and does not send control fields.

## Credits

- [Faikout origins and naming](https://www.faikin.au/pages/faikin-origins)
- [Faikout upstream WebSocket handler](https://codeberg.org/RevK/ESP32-Faikout/src/commit/bc69af394a1244c19c16f08741d4f7659c1cf8f0/ESP/main/Faikout.c#L2185-L2248)
- [Faikout upstream native client](https://codeberg.org/RevK/ESP32-Faikout/src/commit/bc69af394a1244c19c16f08741d4f7659c1cf8f0/ESP/main/Faikout.c#L2072-L2152)
- [Scrypted HomeKit thermostat mapping](https://github.com/koush/scrypted/blob/main/plugins/homekit/src/types/thermostat.ts)

## License

Apache-2.0
