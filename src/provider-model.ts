import { upsertDevice, type StoredDeviceConfig } from './discovery';

export interface DeviceDescriptor {
   nativeId: string;
   name: string;
   type: 'Thermostat' | 'Sensor';
   interfaces: string[];
}

const macPattern = /^[0-9a-f]{12}$/i;
const ipv4Pattern = /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/;

export function parentNativeId(mac: string): string {
   return `faikout-${canonicalMac(mac)}`;
}

export function childNativeId(mac: string): string {
   return `${parentNativeId(mac)}-outdoor`;
}

export function createDeviceDescriptors(configs: StoredDeviceConfig[]): DeviceDescriptor[] {
   const descriptors: DeviceDescriptor[] = [];
   const ids = new Set<string>();
   for (const config of configs) {
      const mac = canonicalMac(config.mac);
      const nativeId = parentNativeId(mac);
      if (ids.has(nativeId)) throw new Error(`Duplicate device MAC: ${mac}`);
      ids.add(nativeId);
      descriptors.push({ nativeId, name: config.name, type: 'Thermostat', interfaces: ['TemperatureSetting', 'Thermometer', 'Fan', 'OnOff', 'Settings', ...(config.hasHumidity ? ['HumiditySensor'] : [])] });
      if (config.hasOutdoorTemperature) {
         const childId = childNativeId(mac);
         ids.add(childId);
         descriptors.push({ nativeId: childId, name: `${config.name} Outdoor`, type: 'Sensor', interfaces: ['Thermometer'] });
      }
   }
   return descriptors;
}

export function parseStoredDevices(value: string | undefined, onError: (error: Error) => void): StoredDeviceConfig[] {
   if (!value) return [];
   try {
      const parsed: unknown = JSON.parse(value);
      if (!Array.isArray(parsed)) throw new Error('Stored devices must be an array');
      let devices: StoredDeviceConfig[] = [];
      for (const candidate of parsed) devices = upsertDevice(devices, candidate as StoredDeviceConfig).devices;
      return devices;
   } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)));
      return [];
   }
}

export function descriptorListsEqual(left: DeviceDescriptor[], right: DeviceDescriptor[]): boolean {
   return left.length === right.length && left.every((descriptor, index) => descriptor.nativeId === right[index]?.nativeId
      && descriptor.name === right[index]?.name && descriptor.type === right[index]?.type
      && descriptor.interfaces.length === right[index]?.interfaces.length
      && descriptor.interfaces.every((value, interfaceIndex) => value === right[index]?.interfaces[interfaceIndex]));
}

export function removeStoredDevice(devices: StoredDeviceConfig[], mac: string): { devices: StoredDeviceConfig[]; parentNativeId: string; childNativeId: string } {
   const normalized = canonicalMac(mac);
   if (!devices.some(device => canonicalMac(device.mac) === normalized)) throw new Error(`Unknown MAC: ${normalized}`);
   return { devices: devices.filter(device => canonicalMac(device.mac) !== normalized), parentNativeId: parentNativeId(normalized), childNativeId: childNativeId(normalized) };
}

export function editStoredDevice(devices: StoredDeviceConfig[], mac: string, field: 'name' | 'ip', value: string): StoredDeviceConfig[] {
   const normalized = canonicalMac(mac);
   if (field !== 'name' && field !== 'ip') throw new Error(`Unknown field: ${field}`);
   const trimmed = typeof value === 'string' ? value.trim() : '';
   if (!trimmed) throw new Error(`${field} must be a non-empty string`);
   if (field === 'ip' && !isCanonicalIpv4(trimmed)) throw new Error('IP must be a canonical IPv4 address');
   let found = false;
   const updated = devices.map(device => {
      if (canonicalMac(device.mac) !== normalized) return { ...device };
      found = true;
      return { ...device, [field]: trimmed };
   });
   if (!found) throw new Error(`Unknown MAC: ${normalized}`);
   return updated;
}

export function isCanonicalIpv4(value: string): boolean {
   return ipv4Pattern.test(value) && value.split('.').every(part => Number(part) <= 255);
}

function canonicalMac(value: string): string {
   if (typeof value !== 'string' || !macPattern.test(value)) throw new Error('MAC must be 12 hexadecimal characters');
   return value.toLowerCase();
}
