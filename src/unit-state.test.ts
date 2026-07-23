import assert from 'node:assert/strict';
import test from 'node:test';

import { createFanCommand, createTemperatureCommand, createUnitSnapshot } from './unit-state';
import type { FaikoutControl, FaikoutStatus } from './protocol';

console.warn = () => {};

test('creates the live thermostat snapshot', () => {
   assert.deepEqual(createUnitSnapshot({
      online: true,
      power: false,
      mode: 'H',
      temp: 19,
      fan: 'A',
      home: 18.5,
      outside: 14.5,
      hum: 50,
   }), {
      online: true,
      on: false,
      mode: 'Off',
      setpoint: 19,
      temperature: 18.5,
      humidity: 50,
      outdoorTemperature: 14.5,
      fan: { mode: 'Auto', speed: 0, active: false },
   });
});

test('normalizes incoming setpoints to the supported half-degree range', () => {
   for (const [temp, setpoint] of [[15.9, 16], [32.1, 32], [21.26, 21.5]] as const) {
      const snapshot = createUnitSnapshot({ online: true, power: true, mode: 'H', temp, fan: 'A' });
      assert.equal(snapshot.setpoint, setpoint);
   }
});

test('maps every powered mode and fan form without inventing optional readings', () => {
   const modes = {
      H: 'Heat',
      C: 'Cool',
      A: 'Auto',
      D: 'Dry',
      F: 'FanOnly',
   } as const;
   for (const [native, thermostat] of Object.entries(modes)) {
      const snapshot = createUnitSnapshot({ online: false, power: true, mode: native as keyof typeof modes, temp: 21, fan: 'A' });
      assert.equal(snapshot.online, false);
      assert.equal(snapshot.on, true);
      assert.equal(snapshot.mode, thermostat);
      assert.equal(snapshot.setpoint, 21);
      assert.equal(snapshot.temperature, undefined);
      assert.equal(snapshot.humidity, undefined);
      assert.equal(snapshot.outdoorTemperature, undefined);
   }

   const fans = {
      A: { mode: 'Auto', speed: 0 },
      Q: { mode: 'Manual', speed: 10 },
      '1': { mode: 'Manual', speed: 20 },
      '2': { mode: 'Manual', speed: 40 },
      '3': { mode: 'Manual', speed: 60 },
      '4': { mode: 'Manual', speed: 80 },
      '5': { mode: 'Manual', speed: 100 },
   } as const;
   for (const [native, fan] of Object.entries(fans)) {
      assert.deepEqual(createUnitSnapshot({ online: true, power: true, mode: 'H', temp: 20, fan: native as keyof typeof fans }).fan, {
         ...fan,
         active: true,
      });
   }
});

test('creates thermostat command patches with Off-only and normalized setpoints', () => {
   assert.deepEqual(createTemperatureCommand({ mode: 'Off', setpoint: 23 }), { power: false });
   assert.deepEqual(createTemperatureCommand({ mode: 'Heat', setpoint: 21.26 }), { power: true, mode: 'H', temp: 21.5 });
   assert.deepEqual(createTemperatureCommand({ mode: 'Cool' }), { power: true, mode: 'C' });
   assert.deepEqual(createTemperatureCommand({ mode: 'Auto' }), { power: true, mode: 'A' });
   assert.deepEqual(createTemperatureCommand({ mode: 'HeatCool' }), { power: true, mode: 'A' });
   assert.deepEqual(createTemperatureCommand({ mode: 'Dry' }), { power: true, mode: 'D' });
   assert.deepEqual(createTemperatureCommand({ mode: 'FanOnly' }), { power: true, mode: 'F' });
   assert.deepEqual(createTemperatureCommand({ setpoint: [15, 26.8] }), { temp: 16 });
   assert.deepEqual(createTemperatureCommand({ setpoint: [21.2, 25] }), { temp: 21 });
   assert.throws(() => createTemperatureCommand({ setpoint: [Number.NaN, 20] }), /finite/i);
   assert.throws(() => createTemperatureCommand({}), /temperature command/i);
   assert.throws(() => createTemperatureCommand({ mode: 'On' }), /unsupported thermostat mode/i);
   assert.throws(() => createTemperatureCommand({ setpoint: [Number.NaN, Number.POSITIVE_INFINITY] }), /finite/i);
});

test('creates fan command patches from Auto, quiet, and manual speed input', () => {
   assert.deepEqual(createFanCommand({ mode: 'Auto' }), { fan: 'A' });
   assert.deepEqual(createFanCommand({ mode: 'Manual' }), { fan: '1' });
   assert.deepEqual(createFanCommand({ mode: 'Manual', speed: 10 }), { fan: 'Q' });
   assert.deepEqual(createFanCommand({ mode: 'Manual', speed: 62 }), { fan: '3' });
   assert.deepEqual(createFanCommand({ speed: 0 }), { fan: 'A' });
   assert.deepEqual(createFanCommand({ speed: 100 }), { fan: '5' });
   assert.throws(() => createFanCommand({ speed: -1 }), /finite positive|non-negative/i);
   assert.throws(() => createFanCommand({ speed: Number.NEGATIVE_INFINITY }), /finite positive|non-negative/i);
   assert.throws(() => createFanCommand({ mode: 'Manual', speed: -1 }), /finite positive|non-negative/i);
   assert.throws(() => createFanCommand({ mode: 'Manual', speed: Number.NEGATIVE_INFINITY }), /finite positive|non-negative/i);
   assert.throws(() => createFanCommand({}), /fan command/i);
   assert.throws(() => createFanCommand({ mode: 'Other' }), /unsupported fan mode/i);
});

const deviceStates = new Map<string | undefined, Record<string, unknown>>();
(globalThis as typeof globalThis & { deviceManager: unknown }).deviceManager = {
   getDeviceState(nativeId?: string) {
      let state = deviceStates.get(nativeId);
      if (!state) {
         state = {};
         deviceStates.set(nativeId, state);
      }
      return state;
   },
   getDeviceLogger() { return console; },
   getDeviceConsole() { return { info() {}, error() {} }; },
};
(globalThis as typeof globalThis & { endpointManager: unknown }).endpointManager = {};
(globalThis as typeof globalThis & { mediaManager: unknown }).mediaManager = {};
(globalThis as typeof globalThis & { systemManager: unknown }).systemManager = {};
(globalThis as typeof globalThis & { pluginHostAPI: unknown }).pluginHostAPI = {};

interface FakeClient {
   start(): void;
   stop(): void;
   sendControl(control: FaikoutControl): Promise<FaikoutStatus>;
   updateIp(ip: string): void;
   updatePollingInterval(intervalMs: number): void;
}

class TestClient implements FakeClient {
   starts = 0;
   stops = 0;
   controls: FaikoutControl[] = [];
   ips: string[] = [];
   intervals: number[] = [];
   commandError?: Error;
   commandResponse?: Promise<FaikoutStatus>;

   constructor(private readonly onStatus: (status: FaikoutStatus) => void, private readonly onConnectionChange: (online: boolean) => void) {}

   start() { this.starts++; }
   stop() { this.stops++; }
   async sendControl(control: FaikoutControl) {
      this.controls.push(control);
      if (this.commandError) throw this.commandError;
      if (this.commandResponse) {
         const response = this.commandResponse;
         this.commandResponse = undefined;
         return response;
      }
      return { online: true, power: false, mode: 'H', temp: 19, fan: 'A' } as FaikoutStatus;
   }
   updateIp(ip: string) { this.ips.push(ip); }
   updatePollingInterval(intervalMs: number) { this.intervals.push(intervalMs); }
   emitStatus(status: FaikoutStatus) { this.onStatus(status); }
   emitConnection(online: boolean) { this.onConnectionChange(online); }
}

function deferred() {
   let resolve!: () => void;
   let reject!: (error: Error) => void;
   const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
   });
   return { promise, resolve, reject };
}

function deferredStatus() {
   let resolve!: (status: FaikoutStatus) => void;
   let reject!: (error: Error) => void;
   const promise = new Promise<FaikoutStatus>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
   });
   return { promise, resolve, reject };
}

const runtimeModules = import('./unit').then(async unit => ({ unit, outdoor: await import('./outdoor-sensor') }));

async function createRuntimeUnit() {
   deviceStates.clear();
   const { unit, outdoor } = await runtimeModules;
   const child = new outdoor.FaikoutOutdoorSensor('ac-outdoor');
   let client: TestClient | undefined;
   const persisted: Array<{ nativeId: string; config: Partial<{ name: string; ip: string }> }> = [];
   const observedCapabilities: Array<{ nativeId: string; capabilities: { hasHumidity: boolean; hasOutdoorTemperature: boolean } }> = [];
   const provider = {
      getOutdoorSensor(nativeId: string) { return nativeId === 'ac-outdoor' ? child : undefined; },
      async persistConfig(nativeId: string, config: Partial<{ name: string; ip: string }>) { persisted.push({ nativeId, config }); },
      async observeCapabilities(nativeId: string, capabilities: { hasHumidity: boolean; hasOutdoorTemperature: boolean }) { observedCapabilities.push({ nativeId, capabilities }); },
   };
   const instance = new unit.FaikoutUnit('ac', { name: 'Living', ip: '192.168.1.20', mac: 'aabbccddeeff', pollingIntervalMs: 30_000 }, provider, options => {
      client = new TestClient(options.onStatus, options.onConnectionChange);
      return client;
   });
   return { instance, client: client!, child, persisted, observedCapabilities, state: deviceStates.get('ac')!, childState: deviceStates.get('ac-outdoor')! };
}

test('unit constructor sets metadata and starts one injected client', async () => {
   const { client, state } = await createRuntimeUnit();
   assert.equal(client.starts, 1);
   assert.deepEqual(state, {
      temperatureUnit: 'C',
      temperatureSetting: { availableModes: ['Off', 'Cool', 'Heat', 'Auto', 'FanOnly', 'Dry'] },
      fan: { maxSpeed: 100, availableModes: ['Auto', 'Manual'] },
   });
});

test('unit applies a full authoritative status and finite outdoor temperature', async () => {
   const { client, state, childState, observedCapabilities } = await createRuntimeUnit();
   client.emitStatus({ online: true, power: true, mode: 'C', temp: 22, fan: '3', home: 21.5, hum: 48, outside: 14 });
   await Promise.resolve();
   assert.deepEqual(state, {
      temperatureUnit: 'C', online: true, on: true, temperature: 21.5, humidity: 48,
      temperatureSetting: { availableModes: ['Off', 'Cool', 'Heat', 'Auto', 'FanOnly', 'Dry'], mode: 'Cool', activeMode: 'Cool', setpoint: 22 },
      fan: { maxSpeed: 100, availableModes: ['Auto', 'Manual'], mode: 'Manual', speed: 60, active: true },
   });
   assert.equal(childState.temperature, 14);
   assert.deepEqual(observedCapabilities, [{ nativeId: 'ac', capabilities: { hasHumidity: true, hasOutdoorTemperature: true } }]);

   client.emitStatus({ online: true, power: true, mode: 'C', temp: 22, fan: '3', hum: 49, outside: 15 });
   await Promise.resolve();
   assert.equal(observedCapabilities.length, 1);
});

test('unit ignores invalid optional readings and retries a rejected capability observation without an unhandled promise', async () => {
   const { instance, client } = await createRuntimeUnit();
   const provider = (instance as any).provider as { observeCapabilities: (nativeId: string, capabilities: unknown) => Promise<void> };
   const calls: unknown[] = [];
   let reject = true;
   provider.observeCapabilities = async (_nativeId, capabilities) => {
      calls.push(capabilities);
      if (reject) throw new Error('capability write failed');
   };
   const unhandled: unknown[] = [];
   const onUnhandled = (error: unknown) => unhandled.push(error);
   process.on('unhandledRejection', onUnhandled);
   try {
      client.emitStatus({ online: true, power: true, mode: 'H', temp: 20, fan: 'A', hum: Number.NaN as any, outside: Number.POSITIVE_INFINITY as any });
      client.emitStatus({ online: true, power: true, mode: 'H', temp: 20, fan: 'A', hum: 45 });
      await Promise.resolve();
      await Promise.resolve();
      reject = false;
      client.emitStatus({ online: true, power: true, mode: 'H', temp: 20, fan: 'A', hum: 45 });
      await Promise.resolve();
      await Promise.resolve();
      assert.deepEqual(calls, [{ hasHumidity: true, hasOutdoorTemperature: false }, { hasHumidity: true, hasOutdoorTemperature: false }]);
      assert.deepEqual(unhandled, []);
   } finally {
      process.off('unhandledRejection', onUnhandled);
   }
});

test('unit queues a capability observed during an in-flight observation', async () => {
   const { instance, client } = await createRuntimeUnit();
   const provider = (instance as any).provider as { observeCapabilities: (nativeId: string, capabilities: { hasHumidity: boolean; hasOutdoorTemperature: boolean }) => Promise<void> };
   const first = deferred();
   const calls: Array<{ hasHumidity: boolean; hasOutdoorTemperature: boolean }> = [];
   provider.observeCapabilities = async (_nativeId, capabilities) => {
      calls.push(structuredClone(capabilities));
      if (calls.length === 1) await first.promise;
   };

   client.emitStatus({ online: true, power: true, mode: 'H', temp: 20, fan: 'A', hum: 45 });
   client.emitStatus({ online: true, power: true, mode: 'H', temp: 20, fan: 'A', outside: 12 });
   assert.deepEqual(calls, [{ hasHumidity: true, hasOutdoorTemperature: false }]);

   first.resolve();
   await Promise.resolve();
   await Promise.resolve();
   assert.deepEqual(calls, [
      { hasHumidity: true, hasOutdoorTemperature: false },
      { hasHumidity: true, hasOutdoorTemperature: true },
   ]);
});

test('unit offline callback changes only online', async () => {
   const { client, state, childState } = await createRuntimeUnit();
   client.emitStatus({ online: true, power: true, mode: 'H', temp: 20, fan: 'Q', home: 19, hum: 50, outside: 15 });
   const before = { ...state, temperatureSetting: state.temperatureSetting, fan: state.fan };
   client.emitConnection(false);
   assert.deepEqual(state, { ...before, online: false });
   assert.equal(childState.temperature, 15);
});

test('unit logs only actual online transitions', async () => {
   const { sdk } = await import('@scrypted/sdk');
   const previousManager = sdk.deviceManager;
   const messages: string[] = [];
   Object.assign(sdk, { deviceManager: { ...previousManager, getDeviceConsole: () => ({ info: (...args: unknown[]) => messages.push(args.join(' ')) }) } });
   try {
      const { client } = await createRuntimeUnit();
      client.emitConnection(false);
      client.emitConnection(false);
      client.emitStatus({ online: false, power: false, mode: 'H', temp: 20, fan: 'A' });
      client.emitConnection(true);
      client.emitConnection(true);
      client.emitStatus({ online: true, power: true, mode: 'H', temp: 20, fan: 'A' });
      assert.deepEqual(messages, ['Faikout [Living @ 192.168.1.20] unit offline', 'Faikout [Living @ 192.168.1.20] unit online']);
   } finally {
      Object.assign(sdk, { deviceManager: previousManager });
   }
});

test('unit native offline status preserves readings until a later online status', async () => {
   const { client, state, childState } = await createRuntimeUnit();
   client.emitStatus({ online: true, power: true, mode: 'H', temp: 20, fan: 'Q', home: 19, hum: 50, outside: 15 });
   const beforeOffline = structuredClone(state);

   client.emitStatus({ online: false, power: false, mode: 'C', temp: 30, fan: '5', home: 28, hum: 80, outside: 35 });

   assert.deepEqual(state, { ...beforeOffline, online: false });
   assert.equal(childState.temperature, 15);

   client.emitStatus({ online: true, power: true, mode: 'C', temp: 23, fan: '4', home: 22, hum: 45, outside: 16 });
   const resumedState = state as Record<string, unknown>;
   assert.equal(resumedState.online, true);
   assert.equal(resumedState.on, true);
   assert.equal(resumedState.temperature, 22);
   assert.equal(resumedState.humidity, 45);
   assert.deepEqual(resumedState.temperatureSetting, {
      availableModes: ['Off', 'Cool', 'Heat', 'Auto', 'FanOnly', 'Dry'], mode: 'Cool', activeMode: 'Cool', setpoint: 23,
   });
   assert.deepEqual(resumedState.fan, { maxSpeed: 100, availableModes: ['Auto', 'Manual'], mode: 'Manual', speed: 80, active: true });
   assert.equal(childState.temperature, 16);
});

test('unit sends power commands without optimistic state and propagates errors', async () => {
   const { instance, client, state } = await createRuntimeUnit();
   await instance.turnOn();
   await instance.turnOff();
   assert.deepEqual(client.controls, [{ power: true }, { power: false }]);
   assert.equal(state.on, undefined);
   client.commandError = new Error('send failed');
   await assert.rejects(instance.turnOn(), /send failed/);
});

test('unit sends temperature and fan patches without optimistic state', async () => {
   const { instance, client, state } = await createRuntimeUnit();
   const { FanMode } = await import('@scrypted/sdk');
   await instance.setTemperature({ mode: 'Off', setpoint: 30 } as any);
   await instance.setTemperature({ mode: 'Heat', setpoint: [19.24, 24] } as any);
   await instance.setTemperature({ mode: 'Cool' } as any);
   await instance.setTemperature({ mode: 'Auto' } as any);
   await instance.setTemperature({ mode: 'HeatCool' } as any);
   await instance.setTemperature({ mode: 'Dry' } as any);
   await instance.setTemperature({ mode: 'FanOnly' } as any);
   await instance.setFan({ mode: 'Auto' } as any);
   await instance.setFan({ mode: FanMode.Manual });
   await instance.setFan({ mode: 'Manual', speed: 10 } as any);
   await instance.setFan({ speed: 80 });
   assert.deepEqual(client.controls, [
      { power: false }, { power: true, mode: 'H', temp: 19 }, { power: true, mode: 'C' }, { power: true, mode: 'A' },
      { power: true, mode: 'A' }, { power: true, mode: 'D' }, { power: true, mode: 'F' }, { fan: 'A' }, { fan: '1' }, { fan: 'Q' }, { fan: '4' },
   ]);
   assert.deepEqual(state.temperatureSetting, { availableModes: ['Off', 'Cool', 'Heat', 'Auto', 'FanOnly', 'Dry'] });
   assert.deepEqual(state.fan, { maxSpeed: 100, availableModes: ['Auto', 'Manual'] });
   client.commandError = new Error('control failed');
   await assert.rejects(instance.setTemperature({ setpoint: 21 } as any), /control failed/);
});

test('unit logs requested and confirmed native patches for every control path', async () => {
   const { sdk } = await import('@scrypted/sdk');
   const previousManager = sdk.deviceManager;
   const messages: Array<{ level: string; message: string }> = [];
   Object.assign(sdk, {
      deviceManager: {
         ...previousManager,
         getDeviceConsole: () => ({
            info: (...args: unknown[]) => messages.push({ level: 'info', message: args.join(' ') }),
            error: (...args: unknown[]) => messages.push({ level: 'error', message: args.join(' ') }),
         }),
      },
   });
   try {
      const { instance, client } = await createRuntimeUnit();
      const pending = deferredStatus();
      client.commandResponse = pending.promise;

      const turningOn = instance.turnOn();
      assert.deepEqual(messages, [
         { level: 'info', message: 'Faikout [Living @ 192.168.1.20] control requested: {"power":true}' },
      ]);
      pending.resolve({ online: true, power: true, mode: 'H', temp: 19, fan: 'A' });
      await turningOn;
      await instance.turnOff();
      await instance.setTemperature({ mode: 'Heat', setpoint: 21.26 } as any);
      await instance.setFan({ mode: 'Manual', speed: 62 } as any);

      assert.deepEqual(messages, [
         { level: 'info', message: 'Faikout [Living @ 192.168.1.20] control requested: {"power":true}' },
         { level: 'info', message: 'Faikout [Living @ 192.168.1.20] control confirmed: {"power":true}' },
         { level: 'info', message: 'Faikout [Living @ 192.168.1.20] control requested: {"power":false}' },
         { level: 'info', message: 'Faikout [Living @ 192.168.1.20] control confirmed: {"power":false}' },
         { level: 'info', message: 'Faikout [Living @ 192.168.1.20] control requested: {"power":true,"mode":"H","temp":21.5}' },
         { level: 'info', message: 'Faikout [Living @ 192.168.1.20] control confirmed: {"power":true,"mode":"H","temp":21.5}' },
         { level: 'info', message: 'Faikout [Living @ 192.168.1.20] control requested: {"fan":"3"}' },
         { level: 'info', message: 'Faikout [Living @ 192.168.1.20] control confirmed: {"fan":"3"}' },
      ]);
   } finally {
      Object.assign(sdk, { deviceManager: previousManager });
   }
});

test('unit logs failed native patches and rethrows the original error', async () => {
   const { sdk } = await import('@scrypted/sdk');
   const previousManager = sdk.deviceManager;
   const messages: Array<{ level: string; message: string }> = [];
   Object.assign(sdk, {
      deviceManager: {
         ...previousManager,
         getDeviceConsole: () => ({
            info: (...args: unknown[]) => messages.push({ level: 'info', message: args.join(' ') }),
            error: (...args: unknown[]) => messages.push({ level: 'error', message: args.join(' ') }),
         }),
      },
   });
   try {
      const { instance, client } = await createRuntimeUnit();
      const error = new Error('send failed');
      client.commandError = error;
      let caught: unknown;
      try {
         await instance.setTemperature({ mode: 'Cool', setpoint: 22 } as any);
      } catch (thrown) {
         caught = thrown;
      }

      assert.equal(caught, error);
      assert.deepEqual(messages, [
         { level: 'info', message: 'Faikout [Living @ 192.168.1.20] control requested: {"power":true,"mode":"C","temp":22}' },
         { level: 'error', message: 'Faikout [Living @ 192.168.1.20] control failed: {"power":true,"mode":"C","temp":22}: send failed' },
      ]);
   } finally {
      Object.assign(sdk, { deviceManager: previousManager });
   }
});

test('unit does not log control lifecycle messages for periodic status', async () => {
   const { sdk } = await import('@scrypted/sdk');
   const previousManager = sdk.deviceManager;
   const messages: string[] = [];
   Object.assign(sdk, {
      deviceManager: {
         ...previousManager,
         getDeviceConsole: () => ({
            info: (...args: unknown[]) => messages.push(args.join(' ')),
            error: (...args: unknown[]) => messages.push(args.join(' ')),
         }),
      },
   });
   try {
      const { client } = await createRuntimeUnit();
      client.emitStatus({ online: true, power: true, mode: 'H', temp: 20, fan: 'A' });
      client.emitStatus({ online: true, power: true, mode: 'H', temp: 20, fan: 'A' });
      assert.deepEqual(messages, ['Faikout [Living @ 192.168.1.20] unit online']);
   } finally {
      Object.assign(sdk, { deviceManager: previousManager });
   }
});

test('unit logs use the updated name and IP', async () => {
   const { sdk } = await import('@scrypted/sdk');
   const previousManager = sdk.deviceManager;
   const messages: string[] = [];
   Object.assign(sdk, {
      deviceManager: {
         ...previousManager,
         getDeviceConsole: () => ({
            info: (...args: unknown[]) => messages.push(args.join(' ')),
            error: (...args: unknown[]) => messages.push(args.join(' ')),
         }),
      },
   });
   try {
      const { instance, client } = await createRuntimeUnit();
      instance.updateConfig({ name: 'Office', ip: '192.168.1.21', mac: 'aabbccddeeff', pollingIntervalMs: 30_000 });
      client.emitConnection(true);
      await instance.turnOn();

      assert.deepEqual(messages, [
         'Faikout [Office @ 192.168.1.21] unit online',
         'Faikout [Office @ 192.168.1.21] control requested: {"power":true}',
         'Faikout [Office @ 192.168.1.21] control confirmed: {"power":true}',
      ]);
   } finally {
      Object.assign(sdk, { deviceManager: previousManager });
   }
});

test('unit keeps polling client-owned while stop and update config reuse the injected client', async () => {
   const { instance, client } = await createRuntimeUnit();
   assert.equal('refresh' in instance, false);
   assert.equal('getRefreshFrequency' in instance, false);
   instance.updateConfig({ name: 'Office', ip: '192.168.1.21', mac: 'aabbccddeeff', pollingIntervalMs: 45_000 });
   instance.stop();
   instance.stop();
   assert.deepEqual(client.ips, ['192.168.1.21']);
   assert.deepEqual(client.intervals, [45_000]);
   assert.equal(client.stops, 2);
});

test('unit settings persist before applying valid name and IP changes', async () => {
   const { instance, client, persisted, state } = await createRuntimeUnit();
   await instance.putSetting('name', ' Bedroom ');
   await instance.putSetting('ip', '192.168.1.33');
   assert.deepEqual(persisted, [{ nativeId: 'ac', config: { name: 'Bedroom' } }, { nativeId: 'ac', config: { ip: '192.168.1.33' } }]);
   assert.equal(state.name, 'Bedroom');
   assert.deepEqual(client.ips, ['192.168.1.33']);
   const settings = await instance.getSettings();
   assert.deepEqual(settings.map(setting => [setting.key, setting.value, setting.readonly]), [
      ['name', 'Bedroom', undefined], ['ip', '192.168.1.33', undefined], ['mac', 'aabbccddeeff', true],
   ]);
   await assert.rejects(instance.putSetting('ip', '999.1.1.1'), /IPv4/i);
   await assert.rejects(instance.putSetting('mac', 'other'), /Unknown setting/i);
});

test('unit serializes concurrent setting writes in request order', async () => {
   const { unit } = await runtimeModules;
   deviceStates.clear();
   const client = new TestClient(() => {}, () => {});
   const writes = [deferred(), deferred()];
   const started: Array<{ nativeId: string; config: Partial<{ name: string; ip: string }> }> = [];
   let writeIndex = 0;
   let providerWrites = Promise.resolve();
   const instance = new unit.FaikoutUnit('ordered', { name: 'Living', ip: '192.168.1.20', mac: 'aabbccddeeff', pollingIntervalMs: 30_000 }, {
      getOutdoorSensor() { return undefined; },
      persistConfig(nativeId: string, config: Partial<{ name: string; ip: string }>) {
         const write = providerWrites.then(() => {
            started.push({ nativeId, config });
            return writes[writeIndex++].promise;
         });
         providerWrites = write.catch(() => {});
         return write;
      },
   }, () => client);

   const first = instance.putSetting('ip', '192.168.1.30');
   const second = instance.putSetting('ip', '192.168.1.31');
   await Promise.resolve();
   assert.deepEqual(started, [{ nativeId: 'ordered', config: { ip: '192.168.1.30' } }]);

   writes[0].resolve();
   await first;
   await Promise.resolve();
   assert.deepEqual(started, [
      { nativeId: 'ordered', config: { ip: '192.168.1.30' } },
      { nativeId: 'ordered', config: { ip: '192.168.1.31' } },
   ]);

   writes[1].resolve();
   await second;
   assert.deepEqual(client.ips, ['192.168.1.30', '192.168.1.31']);
   assert.equal((await instance.getSettings()).find(setting => setting.key === 'ip')?.value, '192.168.1.31');
});

test('unit continues queued setting writes after a persistence rejection', async () => {
   const { unit } = await runtimeModules;
   deviceStates.clear();
   const client = new TestClient(() => {}, () => {});
   const writes = [deferred(), deferred()];
   const started: string[] = [];
   let writeIndex = 0;
   let providerWrites = Promise.resolve();
   const instance = new unit.FaikoutUnit('recovery', { name: 'Living', ip: '192.168.1.20', mac: 'aabbccddeeff', pollingIntervalMs: 30_000 }, {
      getOutdoorSensor() { return undefined; },
      persistConfig(_nativeId: string, config: Partial<{ name: string; ip: string }>) {
         const write = providerWrites.then(() => {
            started.push(config.ip!);
            return writes[writeIndex++].promise;
         });
         providerWrites = write.catch(() => {});
         return write;
      },
   }, () => client);

   const first = instance.putSetting('ip', '192.168.1.30');
   const second = instance.putSetting('ip', '192.168.1.31');
   void second.catch(() => {});
   await Promise.resolve();
   assert.deepEqual(started, ['192.168.1.30']);

   writes[0].reject(new Error('store failed'));
   await assert.rejects(first, /store failed/);
   await Promise.resolve();
   assert.deepEqual(started, ['192.168.1.30', '192.168.1.31']);

   writes[1].resolve();
   await second;
   assert.deepEqual(client.ips, ['192.168.1.31']);
   assert.equal((await instance.getSettings()).find(setting => setting.key === 'ip')?.value, '192.168.1.31');
});

test('unit does not update config when persistence fails', async () => {
   const { unit } = await runtimeModules;
   deviceStates.clear();
   const client = new TestClient(() => {}, () => {});
   const instance = new unit.FaikoutUnit('failure', { name: 'Living', ip: '192.168.1.20', mac: 'aabbccddeeff', pollingIntervalMs: 30_000 }, {
      getOutdoorSensor() { return undefined; },
      async persistConfig() { throw new Error('store failed'); },
   }, () => client);
   await assert.rejects(instance.putSetting('ip', '192.168.1.30'), /store failed/);
   assert.deepEqual(client.ips, []);
});

test('outdoor sensor retains only finite temperatures and updates display unit', async () => {
   const { outdoor } = await runtimeModules;
   deviceStates.clear();
   const sensor = new outdoor.FaikoutOutdoorSensor('outside');
   const state = deviceStates.get('outside')!;
   assert.deepEqual(state, { temperatureUnit: 'C' });
   sensor.updateTemperature(14.5);
   sensor.updateTemperature(Number.NaN);
   sensor.updateTemperature(Number.POSITIVE_INFINITY);
   sensor.setTemperatureUnit('F' as any);
   assert.deepEqual(state, { temperatureUnit: 'F', temperature: 14.5 });
});
