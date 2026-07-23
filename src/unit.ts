import {
   ScryptedDeviceBase,
   FanMode,
   TemperatureUnit,
   ThermostatMode,
   type Fan,
   type FanState,
   type HumiditySensor,
   type OnOff,
   type Setting,
   type SettingValue,
   type Settings,
   type TemperatureCommand,
   type TemperatureSetting,
   type Thermometer,
} from '@scrypted/sdk';

import { FaikoutClient } from './client';
import type { FaikoutControl, FaikoutStatus } from './protocol';
import { createFanCommand, createTemperatureCommand, createUnitSnapshot } from './unit-state';
import type { FaikoutOutdoorSensor } from './outdoor-sensor';

export interface FaikoutUnitConfig {
   name: string;
   ip: string;
   mac: string;
   pollingIntervalMs: number;
   hasHumidity?: boolean;
   hasOutdoorTemperature?: boolean;
}

export interface FaikoutUnitCapabilities {
   hasHumidity: boolean;
   hasOutdoorTemperature: boolean;
}

export interface FaikoutUnitProvider {
   getOutdoorSensor(nativeId: string): FaikoutOutdoorSensor | undefined;
   persistConfig(nativeId: string, config: Partial<Pick<FaikoutUnitConfig, 'name' | 'ip'>>): Promise<void>;
   observeCapabilities?(nativeId: string, capabilities: FaikoutUnitCapabilities): Promise<void>;
}

export interface FaikoutUnitClient {
   start(): void;
   stop(): void;
   sendControl(control: FaikoutControl): Promise<FaikoutStatus>;
   updateIp(ip: string): void;
   updatePollingInterval(intervalMs: number): void;
}

export interface FaikoutUnitClientOptions {
   ip: string;
   pollingIntervalMs: number;
   onStatus: (status: FaikoutStatus) => void;
   onConnectionChange: (online: boolean) => void;
}

export type FaikoutUnitClientFactory = (options: FaikoutUnitClientOptions) => FaikoutUnitClient;

const thermostatModes = [ThermostatMode.Off, ThermostatMode.Cool, ThermostatMode.Heat, ThermostatMode.Auto, ThermostatMode.FanOnly, ThermostatMode.Dry];
const fanModes = [FanMode.Auto, FanMode.Manual];

export class FaikoutUnit extends ScryptedDeviceBase implements TemperatureSetting, Thermometer, HumiditySensor, Fan, OnOff, Settings {
   private config: FaikoutUnitConfig;
   private readonly client: FaikoutUnitClient;
   private hasHumidity: boolean;
   private hasOutdoorTemperature: boolean;
   private pendingCapabilities?: FaikoutUnitCapabilities;
   private capabilityObservation?: Promise<void>;

   constructor(
      nativeId: string,
      config: FaikoutUnitConfig,
      private readonly provider: FaikoutUnitProvider,
      clientFactory: FaikoutUnitClientFactory = options => new FaikoutClient(options),
   ) {
      super(nativeId);
      this.config = { ...config };
      this.hasHumidity = Boolean(config.hasHumidity);
      this.hasOutdoorTemperature = Boolean(config.hasOutdoorTemperature);
      this.temperatureUnit = TemperatureUnit.C;
      this.temperatureSetting = { availableModes: [...thermostatModes] };
      this.fan = { maxSpeed: 100, availableModes: [...fanModes] } as NonNullable<Fan['fan']>;
      this.client = clientFactory({
         ip: config.ip,
         pollingIntervalMs: config.pollingIntervalMs,
         onStatus: status => this.applyStatus(status),
         onConnectionChange: online => this.updateOnline(online),
      });
      this.client.start();
   }

   private applyStatus(status: FaikoutStatus): void {
      const snapshot = createUnitSnapshot(status);
      this.updateOnline(snapshot.online);
      if (!snapshot.online) return;
      this.on = snapshot.on;
      if (snapshot.temperature !== undefined) this.temperature = snapshot.temperature;
      if (snapshot.humidity !== undefined) this.humidity = snapshot.humidity;
      this.temperatureSetting = {
         availableModes: [...thermostatModes],
         mode: snapshot.mode as ThermostatMode,
         activeMode: snapshot.mode as ThermostatMode,
         setpoint: snapshot.setpoint,
      };
      this.fan = { maxSpeed: 100, availableModes: [...fanModes], ...snapshot.fan, mode: snapshot.fan.mode as FanMode };
      if (snapshot.outdoorTemperature !== undefined) {
         this.provider.getOutdoorSensor(`${this.nativeId}-outdoor`)?.updateTemperature(snapshot.outdoorTemperature);
      }
      this.observeCapabilities({
         hasHumidity: snapshot.humidity !== undefined,
         hasOutdoorTemperature: snapshot.outdoorTemperature !== undefined,
      });
   }

   private updateOnline(online: boolean): void {
      if (this.online === online) return;
      this.online = online;
      this.console.info(`${this.logPrefix} unit ${online ? 'online' : 'offline'}`);
   }

   private get logPrefix(): string {
      return `Faikout [${this.config.name} @ ${this.config.ip}]`;
   }

   private observeCapabilities(observed: FaikoutUnitCapabilities): void {
      if (!this.provider.observeCapabilities) return;
      const pending = this.pendingCapabilities ?? {
         hasHumidity: this.hasHumidity,
         hasOutdoorTemperature: this.hasOutdoorTemperature,
      };
      pending.hasHumidity ||= observed.hasHumidity;
      pending.hasOutdoorTemperature ||= observed.hasOutdoorTemperature;
      if (pending.hasHumidity === this.hasHumidity && pending.hasOutdoorTemperature === this.hasOutdoorTemperature) return;
      this.pendingCapabilities = pending;
      if (this.capabilityObservation) return;
      this.flushCapabilityObservation();
   }

   private flushCapabilityObservation(): void {
      const capabilities = { ...this.pendingCapabilities! };
      let observation: Promise<void>;
      try {
         observation = this.provider.observeCapabilities!(this.nativeId!, capabilities);
      } catch (error) {
         this.console.error(`Unable to record Faikout capabilities: ${error instanceof Error ? error.message : String(error)}`);
         return;
      }
      this.capabilityObservation = Promise.resolve(observation).then(() => {
         this.hasHumidity = capabilities.hasHumidity;
         this.hasOutdoorTemperature = capabilities.hasOutdoorTemperature;
         this.capabilityObservation = undefined;
         if (this.pendingCapabilities?.hasHumidity === this.hasHumidity && this.pendingCapabilities.hasOutdoorTemperature === this.hasOutdoorTemperature) {
            this.pendingCapabilities = undefined;
         } else {
            this.flushCapabilityObservation();
         }
      }, error => {
         this.capabilityObservation = undefined;
         this.console.error(`Unable to record Faikout capabilities: ${error instanceof Error ? error.message : String(error)}`);
      });
   }

   async turnOn(): Promise<void> {
      await this.sendControl({ power: true });
   }

   async turnOff(): Promise<void> {
      await this.sendControl({ power: false });
   }

   async setTemperature(command: TemperatureCommand): Promise<void> {
      await this.sendControl(createTemperatureCommand(command));
   }

   async setFan(fan: FanState): Promise<void> {
      await this.sendControl(createFanCommand(fan));
   }

   private async sendControl(control: FaikoutControl): Promise<void> {
      const patch = JSON.stringify(control);
      this.console.info(`${this.logPrefix} control requested: ${patch}`);
      try {
         await this.client.sendControl(control);
         this.console.info(`${this.logPrefix} control confirmed: ${patch}`);
      } catch (error) {
         this.console.error(`${this.logPrefix} control failed: ${patch}: ${error instanceof Error ? error.message : String(error)}`);
         throw error;
      }
   }

   stop(): void {
      this.client.stop();
   }

   updateConfig(config: FaikoutUnitConfig): void {
      const previous = this.config;
      this.config = { ...config };
      this.hasHumidity ||= Boolean(config.hasHumidity);
      this.hasOutdoorTemperature ||= Boolean(config.hasOutdoorTemperature);
      if (config.name !== previous.name) this.name = config.name;
      if (config.ip !== previous.ip) this.client.updateIp(config.ip);
      if (config.pollingIntervalMs !== previous.pollingIntervalMs) this.client.updatePollingInterval(config.pollingIntervalMs);
   }

   setTemperatureUnit(temperatureUnit: TemperatureUnit): Promise<void> {
      this.temperatureUnit = temperatureUnit;
      return Promise.resolve();
   }

   async getSettings(): Promise<Setting[]> {
      return [
         { key: 'name', title: 'Name', value: this.config.name },
         { key: 'ip', title: 'IP Address', value: this.config.ip },
         { key: 'mac', title: 'MAC Address', value: this.config.mac.toLowerCase(), readonly: true },
      ];
   }

   async putSetting(key: string, value: SettingValue): Promise<void> {
      if (key !== 'name' && key !== 'ip') throw new Error(`Unknown setting: ${key}`);
      if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be a non-empty string`);
      const normalized = value.trim();
      if (key === 'ip' && !isCanonicalIpv4(normalized)) throw new Error('IP must be a canonical IPv4 address');
      const update = { [key]: normalized } as Partial<Pick<FaikoutUnitConfig, 'name' | 'ip'>>;
      // The provider owns the only mutation queue. Calling it before awaiting reserves
      // that queue synchronously, preserving ordering across provider and unit settings.
      await this.provider.persistConfig(this.nativeId!, update);
      this.updateConfig({ ...this.config, ...update });
   }
}

function isCanonicalIpv4(value: string): boolean {
   const parts = value.split('.');
   return parts.length === 4 && parts.every(part => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}
