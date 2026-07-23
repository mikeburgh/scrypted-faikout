import { ScryptedDeviceBase, sdk, type DeviceProvider, type Setting, type SettingValue, type Settings } from '@scrypted/sdk';
import { networkInterfaces as localNetworkInterfaces } from 'node:os';

import { probeFaikout, scanSubnet, upsertDevice, type DiscoveredFaikout, type StoredDeviceConfig } from './discovery';
import { FaikoutOutdoorSensor } from './outdoor-sensor';
import { childNativeId, createDeviceDescriptors, descriptorListsEqual, editStoredDevice, isCanonicalIpv4, parentNativeId, parseStoredDevices, removeStoredDevice } from './provider-model';
import { FaikoutUnit } from './unit';

interface UnitLike { stop(): void; updateConfig(config: { name: string; ip: string; mac: string; pollingIntervalMs: number; hasHumidity?: boolean; hasOutdoorTemperature?: boolean }): void; }
interface SensorLike { updateTemperature(value: number): void; }
export interface ProviderDependencies {
   probeFaikout: (ip: string) => Promise<DiscoveredFaikout | null>;
   scanSubnet: (prefix: string) => Promise<DiscoveredFaikout[]>;
   networkInterfaces: typeof localNetworkInterfaces;
   createUnit: (nativeId: string, config: { name: string; ip: string; mac: string; pollingIntervalMs: number }, provider: FaikoutProvider) => UnitLike;
   createOutdoorSensor: (nativeId: string) => SensorLike;
}

const defaults: ProviderDependencies = {
   probeFaikout, scanSubnet, networkInterfaces: localNetworkInterfaces,
   createUnit: (nativeId, config, provider) => new FaikoutUnit(nativeId, config, provider),
   createOutdoorSensor: nativeId => new FaikoutOutdoorSensor(nativeId),
};

export default class FaikoutProvider extends ScryptedDeviceBase implements DeviceProvider, Settings {
   private devices: StoredDeviceConfig[];
   private pollingInterval: number;
   private readonly units = new Map<string, UnitLike>();
   private readonly outdoorSensors = new Map<string, SensorLike>();
   private writes = Promise.resolve();
   private manifestVersion = 1;
   private announcedManifestVersion = 0;

   constructor(nativeId?: string, private readonly dependencies: ProviderDependencies = defaults) {
      super(nativeId);
      this.devices = parseStoredDevices(this.storage.getItem('devices') ?? undefined, error => this.console.error(`Invalid stored Faikout devices: ${error.message}`));
      this.pollingInterval = parsePolling(this.storage.getItem('pollingInterval') ?? undefined, error => this.console.error(`Invalid stored Faikout polling interval: ${error.message}`));
      const startup = this.flushManifest();
      this.writes = startup.then(() => undefined, () => undefined);
      void startup.catch(error => this.console.error(`Unable to announce Faikout devices: ${error instanceof Error ? error.message : String(error)}`));
   }

   async getDevice(nativeId: string): Promise<object | undefined> {
      const config = this.devices.find(device => parentNativeId(device.mac) === nativeId);
      if (config) {
         let unit = this.units.get(nativeId);
         if (!unit) {
            unit = this.dependencies.createUnit(nativeId, { ...config, pollingIntervalMs: this.pollingInterval * 1000 }, this);
            this.units.set(nativeId, unit);
         }
         return unit;
      }
      const parent = this.devices.find(device => childNativeId(device.mac) === nativeId && device.hasOutdoorTemperature);
      if (!parent) return undefined;
      let sensor = this.outdoorSensors.get(nativeId);
      if (!sensor) { sensor = this.dependencies.createOutdoorSensor(nativeId); this.outdoorSensors.set(nativeId, sensor); }
      return sensor;
   }

   getOutdoorSensor(nativeId: string): FaikoutOutdoorSensor | undefined {
      return this.outdoorSensors.get(nativeId) as FaikoutOutdoorSensor | undefined;
   }

   async releaseDevice(_id: string, nativeId?: string): Promise<void> {
      nativeId ??= _id;
      const config = this.devices.find(device => parentNativeId(device.mac) === nativeId || childNativeId(device.mac) === nativeId);
      if (!config) return;
      const parent = parentNativeId(config.mac);
      this.releaseCachedDevices(parent, childNativeId(config.mac));
   }

   async getSettings(): Promise<Setting[]> {
      return [
         { key: 'pollingInterval', title: 'Polling Interval (seconds)', type: 'number', value: this.pollingInterval, range: [5, 60] },
         { key: 'addByIp', title: 'Add by IP', type: 'string' },
         { key: 'scanSubnet', title: 'Scan Subnet', type: 'string', placeholder: 'AUTO or 192.168.1' },
         { key: 'lastDiscoveryResult', title: 'Last Discovery Result', type: 'string', value: this.storage.getItem('lastDiscovery') ?? '', readonly: true },
         { key: 'configuredDevices', title: 'Configured Devices', type: 'string', value: this.devices.map(device => `${device.name} (${device.ip}, ${device.mac})`).join('\n'), readonly: true },
         { key: 'removeDevice', title: 'Remove Device (MAC)', type: 'string' },
         ...this.devices.flatMap<Setting>(device => [
            { key: `device.${device.mac}.name`, title: `${device.name} Name`, type: 'string', value: device.name },
            { key: `device.${device.mac}.ip`, title: `${device.name} IP`, type: 'string', value: device.ip },
            { key: `device.${device.mac}.mac`, title: `${device.name} MAC`, type: 'string', value: device.mac, readonly: true },
         ]),
      ];
   }

   async putSetting(key: string, value: SettingValue): Promise<void> {
      return this.serial(async () => {
         if (key === 'pollingInterval') {
            const number = parseRuntimePolling(value);
            const next = Math.max(5, Math.min(60, number));
            await this.store('pollingInterval', String(next));
            this.pollingInterval = next;
            for (const [nativeId, unit] of this.units) {
               const config = this.devices.find(device => parentNativeId(device.mac) === nativeId)!;
               unit.updateConfig({ ...config, pollingIntervalMs: this.pollingInterval * 1000 });
            }
            return;
         }
         if (key === 'addByIp') return this.addByIp(typeof value === 'string' ? value : '');
         if (key === 'scanSubnet') return this.scan(typeof value === 'string' ? value : '');
         if (key === 'removeDevice') return this.remove(typeof value === 'string' ? value : '');
         const match = /^device\.([0-9a-f]{12})\.(name|ip)$/i.exec(key);
         if (!match) throw new Error(`Unknown setting: ${key}`);
         const next = editStoredDevice(this.devices, match[1], match[2] as 'name' | 'ip', value as string);
         const before = createDeviceDescriptors(this.devices);
         await this.persist(next);
         this.devices = next;
         const descriptorsChanged = !descriptorListsEqual(before, createDeviceDescriptors(next));
         if (descriptorsChanged) this.markManifestDirty();
         const config = this.devices.find(device => device.mac === match[1].toLowerCase())!;
         this.units.get(parentNativeId(config.mac))?.updateConfig({ ...config, pollingIntervalMs: this.pollingInterval * 1000 });
         if (match[2] === 'name') await this.flushManifest();
      });
   }

   async persistConfig(nativeId: string, patch: Partial<Pick<StoredDeviceConfig, 'name' | 'ip'>>): Promise<void> {
      await this.serial(async () => {
         const config = this.devices.find(device => parentNativeId(device.mac) === nativeId);
         if (!config) throw new Error(`Unknown device: ${nativeId}`);
         const field = patch.name !== undefined ? 'name' : 'ip';
         const next = editStoredDevice(this.devices, config.mac, field, patch[field]!);
         const before = createDeviceDescriptors(this.devices);
         await this.persist(next);
         this.devices = next;
         if (!descriptorListsEqual(before, createDeviceDescriptors(next))) this.markManifestDirty();
         if (field === 'name') await this.flushManifest();
      });
   }

   async observeCapabilities(nativeId: string, observed: { hasHumidity: boolean; hasOutdoorTemperature: boolean }): Promise<void> {
      await this.serial(async () => {
         const config = this.devices.find(device => parentNativeId(device.mac) === nativeId);
         if (!config) return;
         const nextCapabilities = {
            hasHumidity: config.hasHumidity || observed.hasHumidity,
            hasOutdoorTemperature: config.hasOutdoorTemperature || observed.hasOutdoorTemperature,
         };
         if (nextCapabilities.hasHumidity !== config.hasHumidity || nextCapabilities.hasOutdoorTemperature !== config.hasOutdoorTemperature) {
            const next = this.devices.map(device => device === config ? { ...device, ...nextCapabilities } : device);
            await this.persist(next);
            this.devices = next;
            this.markManifestDirty();
         }
         await this.flushManifest();
      });
   }

   private async addByIp(value: string): Promise<void> {
      const ip = value.trim();
      let found: DiscoveredFaikout | null;
      try {
         found = await this.dependencies.probeFaikout(ip);
      } catch (error) {
         await this.store('lastDiscovery', `Discovery error at ${ip}: ${error instanceof Error ? error.message : String(error)}`);
         throw error;
      }
      if (!found) {
         const message = `No Faikout found at ${ip}`;
         await this.store('lastDiscovery', message);
         throw new Error(message);
      }
      try {
         await this.applyDiscoveries([found]);
      } catch (error) {
         await this.store('lastDiscovery', `Discovery error at ${ip}: ${error instanceof Error ? error.message : String(error)}`);
         throw error;
      }
   }

   private async scan(value: string): Promise<void> {
      const input = value.trim();
      const automatic = input.toUpperCase() === 'AUTO';
      try {
         if (!automatic && !isPrefix(input)) throw new Error('Subnet must be a canonical IPv4 prefix');
         const prefixes = automatic ? autoPrefixes(this.dependencies.networkInterfaces()) : [input];
         if (!prefixes.length) throw new Error('No local IPv4 subnets available');
         this.console.info(`Faikout scan starting for: ${prefixes.join(', ')}`);
         const results: DiscoveredFaikout[] = [];
         for (const prefix of prefixes) results.push(...await this.dependencies.scanSubnet(prefix));
         const summary = await this.applyDiscoveries(results);
         this.console.info(`Faikout scan complete: ${summary}`);
      } catch (error) {
         const message = error instanceof Error ? error.message : String(error);
         this.console.error(`Faikout scan failed: ${message}`);
         await this.store('lastDiscovery', `Scan error: ${message}`);
         throw error;
      }
   }

   private async applyDiscoveries(found: DiscoveredFaikout[]): Promise<string> {
      const before = createDeviceDescriptors(this.devices);
      let next = this.devices;
      const counts = { created: 0, updated: 0, unchanged: 0 };
      for (const device of found) {
         const result = upsertDevice(next, device);
         next = result.devices;
         counts[result.kind]++;
      }
      const changed = JSON.stringify(next) !== JSON.stringify(this.devices);
      if (changed) await this.persist(next);
      this.devices = next;
      if (!descriptorListsEqual(before, createDeviceDescriptors(next))) this.markManifestDirty();
      for (const config of next) this.units.get(parentNativeId(config.mac))?.updateConfig({ ...config, pollingIntervalMs: this.pollingInterval * 1000 });
      await this.flushManifest();
      const summary = `Found ${found.length}: ${counts.created} created, ${counts.updated} updated, ${counts.unchanged} unchanged`;
      await this.store('lastDiscovery', summary);
      return summary;
   }

   private async remove(value: string): Promise<void> {
      const result = removeStoredDevice(this.devices, value.trim());
      await this.persist(result.devices);
      this.devices = result.devices;
      this.markManifestDirty();
      this.releaseCachedDevices(result.parentNativeId, result.childNativeId);
      await this.flushManifest();
   }

   private async store(key: string, value: string): Promise<void> { await Promise.resolve(this.storage.setItem(key, value)); }
   private async persist(devices: StoredDeviceConfig[]): Promise<void> { await this.store('devices', JSON.stringify(devices)); }
   private markManifestDirty(): void { this.manifestVersion++; }
   private async flushManifest(): Promise<void> {
      const version = this.manifestVersion;
      if (version <= this.announcedManifestVersion) return;
      await Promise.resolve(sdk.deviceManager.onDevicesChanged({ providerNativeId: this.nativeId, devices: createDeviceDescriptors(this.devices) }));
      this.announcedManifestVersion = Math.max(this.announcedManifestVersion, version);
   }
   private releaseCachedDevices(parentNativeId: string, childNativeId: string): void {
      try {
         this.units.get(parentNativeId)?.stop();
      } finally {
         this.units.delete(parentNativeId);
         this.outdoorSensors.delete(childNativeId);
      }
   }
   private serial<T>(operation: () => Promise<T> | T): Promise<T> { const result = this.writes.then(operation); this.writes = result.then(() => undefined, () => undefined); return result; }
}

function parsePolling(value: string | undefined, onError: (error: Error) => void): number {
   if (value === undefined) return 10;
   const trimmed = value.trim();
   if (!trimmed || !isNumericString(trimmed)) { onError(new Error('Polling interval must be a finite number')); return 10; }
   const parsed = Number(trimmed);
   if (!Number.isFinite(parsed)) { onError(new Error('Polling interval must be a finite number')); return 10; }
   return Math.max(5, Math.min(60, parsed));
}
function parseRuntimePolling(value: SettingValue): number {
   if (typeof value === 'number' && Number.isFinite(value)) return value;
   if (typeof value === 'string' && value.trim() && isNumericString(value.trim()) && Number.isFinite(Number(value.trim()))) return Number(value.trim());
   throw new Error('Polling interval must be numeric');
}
function isNumericString(value: string): boolean { return /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value); }
function isPrefix(value: string): boolean { const parts = value.split('.'); return parts.length === 3 && parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255); }
function autoPrefixes(networks: ReturnType<typeof localNetworkInterfaces>): string[] {
   const result = new Set<string>();
   for (const addresses of Object.values(networks)) for (const address of addresses ?? []) {
      if (!address || address.family !== 'IPv4' || address.internal || !isCanonicalIpv4(address.address)) continue;
      result.add(address.address.split('.').slice(0, 3).join('.'));
   }
   return [...result];
}
