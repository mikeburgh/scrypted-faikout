import { ScryptedDeviceBase, TemperatureUnit, type Thermometer } from '@scrypted/sdk';

export class FaikoutOutdoorSensor extends ScryptedDeviceBase implements Thermometer {
   constructor(nativeId: string) {
      super(nativeId);
      this.temperatureUnit = TemperatureUnit.C;
   }

   updateTemperature(value: number): void {
      if (Number.isFinite(value)) this.temperature = value;
   }

   setTemperatureUnit(temperatureUnit: TemperatureUnit): Promise<void> {
      this.temperatureUnit = temperatureUnit;
      return Promise.resolve();
   }
}
