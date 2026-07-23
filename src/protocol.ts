export type FaikoutMode = 'H' | 'C' | 'A' | 'D' | 'F';
export type FaikoutFan = 'A' | 'Q' | '1' | '2' | '3' | '4' | '5';

export interface FaikoutStatus {
   protocol?: string;
   online: boolean;
   power: boolean;
   mode: FaikoutMode;
   temp: number;
   fan: FaikoutFan;
   home?: number;
   outside?: number;
   hum?: number;
}

export interface FaikoutControl {
   power?: boolean;
   mode?: FaikoutMode;
   temp?: number;
   fan?: FaikoutFan;
}

export interface BasicInfo {
   name?: string;
   mac: string;
}

const modes = new Set<FaikoutMode>(['H', 'C', 'A', 'D', 'F']);
const fans = new Set<FaikoutFan>(['A', 'Q', '1', '2', '3', '4', '5']);

export function parseBasicInfo(text: string): BasicInfo {
   if (typeof text !== 'string') {
      throw new Error('Basic info response must be text');
   }

   const seen = new Set<string>();
   const fields = Object.fromEntries(text.split(',').map(field => {
      const separator = field.indexOf('=');
      if (separator <= 0) {
         throw new Error('Basic info response has a malformed segment');
      }
      const key = field.slice(0, separator);
      if (seen.has(key)) {
         throw new Error('Basic info response has a duplicate key');
      }
      seen.add(key);
      return [key, field.slice(separator + 1)];
   }));

   if (fields.ret !== 'OK') {
      throw new Error('Basic info response must include ret=OK');
   }
   if (fields.type !== 'aircon') {
      throw new Error('Basic info response is not an aircon');
   }
   if (!/^[0-9a-f]{12}$/i.test(fields.mac ?? '')) {
      throw new Error('Basic info response has an invalid MAC address');
   }

   return {
      ...(fields.name === undefined ? {} : { name: fields.name }),
      mac: fields.mac.toLowerCase(),
   };
}

export function parseStatus(value: unknown): FaikoutStatus {
   let statusValue = value;
   if (typeof value === 'string') {
      try {
         statusValue = JSON.parse(value);
      } catch {
         throw new Error('Status response contains invalid JSON');
      }
   }
   if (typeof statusValue !== 'object' || statusValue === null || Array.isArray(statusValue)) {
      throw new Error('Status response must be an object');
   }

   const fields = statusValue as Record<string, unknown>;
   if (!Object.hasOwn(fields, 'online') || typeof fields.online !== 'boolean') {
      throw new Error('Status response requires boolean online');
   }
   if (!Object.hasOwn(fields, 'power') || typeof fields.power !== 'boolean') {
      throw new Error('Status response requires boolean power');
   }
   if (!Object.hasOwn(fields, 'mode') || !modes.has(fields.mode as FaikoutMode)) {
      throw new Error('Status response has an invalid mode');
   }
   if (!Object.hasOwn(fields, 'temp') || typeof fields.temp !== 'number' || !Number.isFinite(fields.temp)) {
      throw new Error('Status response requires a finite numeric temp');
   }
   if (!Object.hasOwn(fields, 'fan') || !fans.has(fields.fan as FaikoutFan)) {
      throw new Error('Status response has an invalid fan');
   }

   const result: FaikoutStatus = {
      online: fields.online,
      power: fields.power,
      mode: fields.mode as FaikoutMode,
      temp: fields.temp,
      fan: fields.fan as FaikoutFan,
   };
   if (Object.hasOwn(fields, 'protocol') && typeof fields.protocol === 'string') {
      result.protocol = fields.protocol;
   }
   for (const key of ['home', 'outside', 'hum'] as const) {
      if (Object.hasOwn(fields, key) && typeof fields[key] === 'number' && Number.isFinite(fields[key])) {
         result[key] = fields[key];
      }
   }
   return result;
}

export function toThermostatMode(status: Pick<FaikoutStatus, 'power' | 'mode'>): string {
   if (!status.power) {
      return 'Off';
   }
   return {
      H: 'Heat',
      C: 'Cool',
      A: 'Auto',
      D: 'Dry',
      F: 'Fan Only',
   }[status.mode];
}

export function fromThermostatMode(mode: string): Partial<FaikoutControl> {
   if (mode === 'Off') {
      return { power: false };
   }
   const nativeMode = {
      Heat: 'H',
      Cool: 'C',
      Auto: 'A',
      Dry: 'D',
      'Fan Only': 'F',
   }[mode] as FaikoutMode | undefined;
   if (!nativeMode) {
      throw new Error(`Unsupported thermostat mode: ${mode}`);
   }
   return { power: true, mode: nativeMode };
}

export function toFanState(fan: FaikoutFan): { mode: 'Auto' | 'Manual'; speed: number } {
   if (fan === 'A') {
      return { mode: 'Auto', speed: 0 };
   }
   return {
      mode: 'Manual',
      speed: { Q: 10, '1': 20, '2': 40, '3': 60, '4': 80, '5': 100 }[fan],
   };
}

export function fromFanState(mode?: string, speed?: number): FaikoutFan {
   if (mode === 'Auto') {
      return 'A';
   }
   if (mode !== 'Manual') {
      throw new Error(`Unsupported fan mode: ${mode ?? 'undefined'}`);
   }
   if (typeof speed !== 'number' || !Number.isFinite(speed)) {
      throw new Error('Manual fan speed must be finite');
   }
   if (speed <= 10) {
      return 'Q';
   }

   const levels: Array<[FaikoutFan, number]> = [['1', 20], ['2', 40], ['3', 60], ['4', 80], ['5', 100]];
   const clamped = Math.min(100, Math.max(20, speed));
   return levels.reduce((nearest, level) =>
      Math.abs(level[1] - clamped) < Math.abs(nearest[1] - clamped) ? level : nearest,
   )[0];
}

export function normalizeTemperature(value: number): number {
   if (!Number.isFinite(value)) {
      throw new Error('Temperature must be finite');
   }
   return Math.round(Math.min(32, Math.max(16, value)) * 2) / 2;
}
