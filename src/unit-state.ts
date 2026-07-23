import { fromFanState, normalizeTemperature, type FaikoutControl, type FaikoutStatus } from './protocol';

export type UnitThermostatMode = 'Off' | 'Cool' | 'Heat' | 'HeatCool' | 'Auto' | 'FanOnly' | 'Dry';
export type UnitFanMode = 'Auto' | 'Manual';

export interface UnitSnapshot {
   online: boolean;
   on: boolean;
   mode: Exclude<UnitThermostatMode, 'HeatCool'>;
   setpoint: number;
   temperature?: number;
   humidity?: number;
   outdoorTemperature?: number;
   fan: { mode: UnitFanMode; speed: number; active: boolean };
}

export interface TemperatureCommand {
   mode?: string;
   setpoint?: number | [number, number];
}

export interface FanCommand {
   mode?: string;
   speed?: number;
}

export function createUnitSnapshot(status: FaikoutStatus): UnitSnapshot {
   const fan = status.fan === 'A'
      ? { mode: 'Auto' as const, speed: 0 }
      : { mode: 'Manual' as const, speed: { Q: 10, '1': 20, '2': 40, '3': 60, '4': 80, '5': 100 }[status.fan] };
   return {
      online: status.online,
      on: status.power,
      mode: status.power ? ({ H: 'Heat', C: 'Cool', A: 'Auto', D: 'Dry', F: 'FanOnly' } as const)[status.mode] : 'Off',
      setpoint: normalizeTemperature(status.temp),
      ...(Number.isFinite(status.home) ? { temperature: status.home } : {}),
      ...(Number.isFinite(status.hum) ? { humidity: status.hum } : {}),
      ...(Number.isFinite(status.outside) ? { outdoorTemperature: status.outside } : {}),
      fan: { ...fan, active: status.power },
   };
}

export function createTemperatureCommand(command: TemperatureCommand): FaikoutControl {
   if (command.mode === 'Off') return { power: false };
   const patch: FaikoutControl = {};
   if (command.mode !== undefined) {
      const mode = ({ Heat: 'H', Cool: 'C', Auto: 'A', HeatCool: 'A', Dry: 'D', FanOnly: 'F' } as Record<string, FaikoutControl['mode']>)[command.mode];
      if (!mode) throw new Error(`Unsupported thermostat mode: ${command.mode}`);
      patch.power = true;
      patch.mode = mode;
   }
   if (command.setpoint !== undefined) {
      const value = Array.isArray(command.setpoint) ? command.setpoint[0] : command.setpoint;
      if (!Number.isFinite(value)) throw new Error('Temperature must be finite');
      patch.temp = normalizeTemperature(value);
   }
   if (Object.keys(patch).length === 0) throw new Error('Temperature command must include mode or setpoint');
   return patch;
}

export function createFanCommand(command: FanCommand): FaikoutControl {
   if (command.mode === undefined && command.speed === undefined) {
      throw new Error('Fan command must include mode or speed');
   }
   if (command.speed !== undefined && (!Number.isFinite(command.speed) || command.speed < 0)) {
      throw new Error('Fan speed must be finite and non-negative');
   }
   const speed = command.mode === 'Manual' && command.speed === undefined ? 20 : command.speed;
   const mode = command.mode ?? (speed === 0 ? 'Auto' : 'Manual');
   return { fan: fromFanState(mode, speed) };
}
