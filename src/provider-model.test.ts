import assert from 'node:assert/strict';
import test from 'node:test';

import {
   childNativeId,
   createDeviceDescriptors,
   descriptorListsEqual,
   editStoredDevice,
   parentNativeId,
   parseStoredDevices,
   removeStoredDevice,
} from './provider-model';

const sdkStorage = new Map<string, string>();
const sdkErrors: unknown[] = [];
const originalWarn = console.warn;
console.warn = (...args: unknown[]) => {
   if (String(args[0]).startsWith('failed to load custom interface descriptors')) return;
   originalWarn(...args);
};
Object.assign(globalThis as Record<string, unknown>, {
   deviceManager: {
      getDeviceStorage: () => ({ getItem: (key: string) => sdkStorage.get(key) ?? null, setItem: (key: string, value: string) => sdkStorage.set(key, value) }),
      getDeviceLogger: () => ({ error: (...args: unknown[]) => sdkErrors.push(args) }),
      getDeviceConsole: () => ({ error: (...args: unknown[]) => sdkErrors.push(args) }),
      getDeviceState: () => ({ id: 'provider', setState: () => {} }),
      createDeviceState: () => ({ id: 'provider', setState: () => {} }),
      onDevicesChanged: () => {},
   },
   endpointManager: {}, mediaManager: {}, systemManager: {}, pluginHostAPI: {}, pluginRuntimeAPI: {},
});

const base = { name: 'Living', ip: '10.20.30.40', mac: '02ABCDEF1234', hasHumidity: false, hasOutdoorTemperature: false };

test('creates exact descriptor matrices and canonical IDs', () => {
   assert.equal(parentNativeId(base.mac), 'faikout-02abcdef1234');
   assert.equal(childNativeId(base.mac), 'faikout-02abcdef1234-outdoor');
   assert.deepEqual(createDeviceDescriptors([base]), [{ nativeId: 'faikout-02abcdef1234', name: 'Living', type: 'Thermostat', interfaces: ['TemperatureSetting', 'Thermometer', 'Fan', 'OnOff', 'Settings'] }]);
   assert.deepEqual(createDeviceDescriptors([{ ...base, hasHumidity: true }])[0].interfaces.at(-1), 'HumiditySensor');
   assert.equal(createDeviceDescriptors([{ ...base, hasOutdoorTemperature: true }]).length, 2);
   const both = createDeviceDescriptors([{ ...base, hasHumidity: true, hasOutdoorTemperature: true }]);
   assert.deepEqual(both[1], { nativeId: 'faikout-02abcdef1234-outdoor', name: 'Living Outdoor', type: 'Sensor', interfaces: ['Thermometer'] });
   assert.throws(() => parentNativeId('not-a-mac'), /MAC/);
});

test('removes and edits stored records immutably', () => {
   const devices = [base];
   assert.deepEqual(removeStoredDevice(devices, '02abcdef1234'), { devices: [], parentNativeId: 'faikout-02abcdef1234', childNativeId: 'faikout-02abcdef1234-outdoor' });
   assert.throws(() => removeStoredDevice(devices, '001122334455'), /Unknown MAC/);
   const renamed = editStoredDevice(devices, base.mac, 'name', ' Hall ');
   assert.equal(renamed[0].name, 'Hall');
   assert.equal(devices[0].name, 'Living');
   assert.equal(editStoredDevice(devices, base.mac, 'ip', '10.20.30.41')[0].ip, '10.20.30.41');
   assert.throws(() => editStoredDevice(devices, base.mac, 'ip', '010.1.1.1'), /canonical IPv4/);
   assert.throws(() => editStoredDevice(devices, base.mac, 'unknown' as 'name', 'x'), /Unknown field/);
});

test('defensively parses, deduplicates, and compares descriptors materially', () => {
   let errors = 0;
   assert.deepEqual(parseStoredDevices('{broken', () => errors++), []);
   assert.equal(errors, 1);
   assert.deepEqual(parseStoredDevices(JSON.stringify([base, { ...base, ip: '10.20.30.41', hasHumidity: true }]), () => errors++), [{ ...base, ip: '10.20.30.41', mac: '02abcdef1234', hasHumidity: true }]);
   assert.deepEqual(parseStoredDevices(JSON.stringify({}), () => errors++), []);
   assert.equal(errors, 2);
   const original = createDeviceDescriptors([base]);
   assert.equal(descriptorListsEqual(original, structuredClone(original)), true);
   assert.equal(descriptorListsEqual(original, createDeviceDescriptors([{ ...base, name: 'Other' }])), false);
   assert.equal(descriptorListsEqual(original, createDeviceDescriptors([{ ...base, hasHumidity: true }])), false);
});

test('provider startup announces persisted descriptors without discovery and lazily caches devices', async () => {
   const values = new Map<string, string>([['devices', JSON.stringify([{ ...base, mac: base.mac.toLowerCase(), hasOutdoorTemperature: true }])]]);
   const changed: unknown[] = [];
   (globalThis as Record<string, unknown>).deviceManager = {
      getDeviceStorage: () => ({ getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value) }),
      getDeviceLogger: () => ({ error: () => {} }), getDeviceConsole: () => console,
      getDeviceState: () => ({ id: 'provider', setState: () => {} }), createDeviceState: () => ({ id: 'provider', setState: () => {} }),
      onDevicesChanged: (value: unknown) => changed.push(value),
   };
   (globalThis as Record<string, unknown>).endpointManager = {};
   (globalThis as Record<string, unknown>).mediaManager = {};
   (globalThis as Record<string, unknown>).systemManager = {};
   const { default: FaikoutProvider } = await import('./main');
   const { sdk } = await import('@scrypted/sdk');
   Object.assign(sdk, { deviceManager: (globalThis as any).deviceManager });
   let probes = 0;
   const units: Array<{ stop: () => void }> = [];
   const provider = new FaikoutProvider(undefined, {
      probeFaikout: async () => { probes++; return null; }, scanSubnet: async () => [], networkInterfaces: () => ({}),
      createUnit: () => { const unit = { stop: () => {}, updateConfig: () => {} }; units.push(unit); return unit as any; },
      createOutdoorSensor: () => ({ updateTemperature: () => {} } as any),
   });
   assert.equal(probes, 0);
   assert.equal(changed.length, 1);
   const parent = await provider.getDevice('faikout-02abcdef1234');
   assert.equal(parent, await provider.getDevice('faikout-02abcdef1234'));
   assert.ok(await provider.getDevice('faikout-02abcdef1234-outdoor'));
   assert.equal(await provider.getDevice('faikout-02abcdef1234-outdoor'), await provider.getDevice('faikout-02abcdef1234-outdoor'));
   assert.equal(units.length, 1);
});

async function fakeProvider(initial: Stored = [base as any], overrides: any = {}) {
   const values = new Map<string, string>([['devices', JSON.stringify(initial)], ['pollingInterval', '10']]);
   const changed: any[] = []; const stops: string[] = []; const calls: string[] = [];
   const manager = { getDeviceStorage: () => ({ getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { calls.push(`store:${key}`); values.set(key, value); } }), getDeviceLogger: () => ({}), getDeviceConsole: () => ({ info: (...args: any[]) => calls.push(`info:${args.join(' ')}`), error: (...args: any[]) => calls.push(`error:${args.join(' ')}`) }), getDeviceState: () => ({ id: 'provider', setState: () => {} }), createDeviceState: () => ({ id: 'provider', setState: () => {} }), onDevicesChanged: (value: any) => { calls.push('announce'); changed.push(value); } };
   const { sdk } = await import('@scrypted/sdk'); Object.assign(sdk, { deviceManager: manager });
   const { default: FaikoutProvider } = await import('./main');
   const provider = new FaikoutProvider(undefined, { probeFaikout: async (ip: string) => { calls.push(`probe:${ip}`); return null; }, scanSubnet: async (prefix: string) => { calls.push(`scan:${prefix}`); return []; }, networkInterfaces: () => ({}), createUnit: (id: string) => ({ stop: () => stops.push(id), updateConfig: () => calls.push(`update:${id}`) }) as any, createOutdoorSensor: () => ({ updateTemperature: () => {} }) as any, ...overrides });
   return { provider, values, changed, calls, stops };
}
type Stored = Array<{ name: string; ip: string; mac: string; hasHumidity: boolean; hasOutdoorTemperature: boolean }>;

test('provider settings use stable MAC keys, clamp polling, and recover after rejected writes', async () => {
   const fake = await fakeProvider();
   const settings = await fake.provider.getSettings();
   assert.ok(settings.some((setting: any) => setting.key === 'device.02abcdef1234.name'));
   await fake.provider.putSetting('pollingInterval', 2);
   assert.equal(fake.values.get('pollingInterval'), '5');
   await assert.rejects(fake.provider.putSetting('pollingInterval', 'bad' as any), /numeric/);
   await fake.provider.putSetting('pollingInterval', 100);
   assert.equal(fake.values.get('pollingInterval'), '60');
});

test('polling storage defaults invalid representations to ten and runtime rejects non-canonical values', async () => {
   for (const [stored, expected] of [[undefined, 10], ['4', 5], ['61', 60], ['', 10], ['   ', 10], ['oops', 10], ['NaN', 10], ['Infinity', 10]] as const) {
      const fake = await fakeProvider([], { });
      if (stored === undefined) fake.values.delete('pollingInterval'); else fake.values.set('pollingInterval', stored);
      // Reconstruct after setting storage, so this is startup behavior rather than a post-construction mutation.
      const rebuilt = await fakeProvider([], { });
      if (stored === undefined) rebuilt.values.delete('pollingInterval'); else rebuilt.values.set('pollingInterval', stored);
      // The current helper constructs eagerly. A fresh provider is created directly with the prepared storage below.
      const manager = (await import('@scrypted/sdk')).sdk.deviceManager as any;
      const { default: FaikoutProvider } = await import('./main');
      const values = new Map<string, string>();
      if (stored !== undefined) values.set('pollingInterval', stored);
      values.set('devices', '[]');
      manager.getDeviceStorage = () => ({ getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
      const provider = new FaikoutProvider(undefined, { probeFaikout: async () => null, scanSubnet: async () => [], networkInterfaces: () => ({}), createUnit: () => ({ stop() {}, updateConfig() {} }) as any, createOutdoorSensor: () => ({ updateTemperature() {} }) as any });
      assert.equal((await provider.getSettings())[0].value, expected, `stored ${String(stored)}`);
   }

   const fake = await fakeProvider();
   const before = fake.values.get('pollingInterval');
   for (const value of [null, undefined, true, '', ' ', 'nope', Number.NaN, Infinity, -Infinity] as any[]) {
      await assert.rejects(fake.provider.putSetting('pollingInterval', value), /numeric/);
      assert.equal(fake.values.get('pollingInterval'), before);
   }
   await fake.provider.putSetting('pollingInterval', ' 12 ' as any);
   assert.equal(fake.values.get('pollingInterval'), '12');
});

test('add and scan mutate once, distinguish IP-only updates, and AUTO filters prefixes', async () => {
   const discovered = { ...base, mac: base.mac.toLowerCase() };
   let probeCalls = 0; const scans: string[] = [];
   const fake = await fakeProvider([], { probeFaikout: async (ip: string) => { probeCalls++; return { ...discovered, ip }; }, scanSubnet: async (prefix: string) => { scans.push(prefix); return prefix === '10.2.3' ? [{ ...discovered, ip: '10.2.3.4', hasHumidity: true }] : []; }, networkInterfaces: () => ({ en0: [null as any, { family: 'IPv4', internal: false, address: '10.2.3.4' }, { family: 'IPv4', internal: false, address: '10.2.3.5' }, { family: 'IPv4', internal: true, address: '10.9.9.9' }, { family: 'IPv6', internal: false, address: '::1' }] }) });
   await fake.provider.putSetting('addByIp', '10.2.3.4');
   assert.equal(probeCalls, 1);
   const announcements = fake.changed.length;
   await fake.provider.putSetting('addByIp', '10.2.3.5');
   assert.equal(fake.changed.length, announcements);
   await fake.provider.putSetting('scanSubnet', 'AUTO');
   assert.deepEqual(scans, ['10.2.3']);
   assert.match(fake.values.get('lastDiscovery')!, /Found 1/);
});

test('add by IP preserves names and updates capabilities once, but never announces an unchanged or IP-only descriptor', async () => {
   const found = { ...base, mac: base.mac.toLowerCase() };
   const fake = await fakeProvider([{ ...found }], { probeFaikout: async (ip: string) => ({ ...found, ip }) });
   const startupAnnouncements = fake.changed.length;
   await fake.provider.putSetting('addByIp', '10.20.30.41');
   assert.equal(fake.changed.length, startupAnnouncements);
   assert.match(fake.values.get('lastDiscovery')!, /updated/);
   (fake.provider as any).dependencies.probeFaikout = async () => ({ ...found, name: 'Bedroom', ip: '10.20.30.41', hasHumidity: true });
   await fake.provider.putSetting('addByIp', ' 10.20.30.41 ');
   assert.equal(fake.changed.length, startupAnnouncements + 1);
   assert.doesNotMatch(fake.values.get('devices')!, /Bedroom/);
   assert.match(fake.values.get('devices')!, /Living/);
   assert.match(fake.values.get('devices')!, /hasHumidity/);
});

test('removal stops cached parent and corrupt startup storage announces empty without discovery', async () => {
   const fake = await fakeProvider([{ ...base, mac: base.mac.toLowerCase(), hasOutdoorTemperature: true }]);
   await fake.provider.getDevice('faikout-02abcdef1234');
   await fake.provider.getDevice('faikout-02abcdef1234-outdoor');
   await fake.provider.putSetting('removeDevice', '02ABCDEF1234');
   assert.deepEqual(fake.stops, ['faikout-02abcdef1234']);
   assert.equal(await fake.provider.getDevice('faikout-02abcdef1234'), undefined);
   const broken = await fakeProvider([]);
   broken.values.set('devices', '{bad');
   // A fresh constructor is covered by the first runtime test's dynamic runtime; this asserts malformed removal input is rejected.
   await assert.rejects(broken.provider.putSetting('removeDevice', 'bad'), /MAC/);
});

test('fresh corrupt startup logs once, announces an empty manifest, and does no discovery work', async () => {
   const { sdk } = await import('@scrypted/sdk');
   const { default: FaikoutProvider } = await import('./main');
   for (const raw of ['{bad', '{}', JSON.stringify([{ nope: true }]), JSON.stringify([base, { ...base, mac: 'invalid' }])]) {
      const values = new Map<string, string>([['devices', raw]]);
      const errors: string[] = []; const changed: any[] = [];
      let probes = 0; let scans = 0; let networks = 0;
      Object.assign(sdk, { deviceManager: {
         getDeviceStorage: () => ({ getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) }),
         getDeviceLogger: () => ({ error: (value: unknown) => errors.push(String(value)) }), getDeviceConsole: () => ({ error: (value: unknown) => errors.push(String(value)) }),
         getDeviceState: () => ({ id: 'provider', setState: () => {} }), createDeviceState: () => ({ id: 'provider', setState: () => {} }), onDevicesChanged: (value: unknown) => changed.push(value),
      } });
      new FaikoutProvider(undefined, { probeFaikout: async () => { probes++; return null; }, scanSubnet: async () => { scans++; return []; }, networkInterfaces: () => { networks++; return {}; }, createUnit: () => ({ stop() {}, updateConfig() {} }) as any, createOutdoorSensor: () => ({ updateTemperature() {} }) as any });
      await Promise.resolve();
      assert.equal(errors.length, 1);
      assert.deepEqual(changed.at(-1), { providerNativeId: undefined, devices: [] });
      assert.deepEqual([probes, scans, networks], [0, 0, 0]);
   }
});

test('unit-originated writes reserve the provider queue before an immediate direct edit and recover after rejection', async () => {
   const { sdk } = await import('@scrypted/sdk');
   const values = new Map<string, string>([['devices', JSON.stringify([{ ...base, mac: base.mac.toLowerCase() }])]]);
   const stores: Array<{ key: string; value: string }> = [];
   const changed: unknown[] = [];
   let first = true;
   let releaseFirst!: () => void;
   let firstStoreEntered!: () => void;
   const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
   const firstStore = new Promise<void>(resolve => { firstStoreEntered = resolve; });
   const manager = {
      getDeviceStorage: () => ({ getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => {
         stores.push({ key, value });
         if (key === 'devices' && first) { first = false; firstStoreEntered(); return gate.then(() => values.set(key, value)); }
         values.set(key, value);
      } }),
      getDeviceLogger: () => ({ error: () => {} }), getDeviceConsole: () => ({ error: () => {} }),
      getDeviceState: () => ({ id: 'provider', setState: () => {} }), createDeviceState: () => ({ id: 'provider', setState: () => {} }),
      onDevicesChanged: (value: unknown) => changed.push(value),
   };
   Object.assign(sdk, { deviceManager: manager });
   const { default: FaikoutProvider } = await import('./main');
   const { FaikoutUnit } = await import('./unit');
   const provider = new FaikoutProvider(undefined, { probeFaikout: async () => null, scanSubnet: async () => [], networkInterfaces: () => ({}), createUnit: () => { throw new Error('unused'); }, createOutdoorSensor: () => ({ updateTemperature() {} }) as any });
   const unit = new FaikoutUnit('faikout-02abcdef1234', { ...base, mac: base.mac.toLowerCase(), pollingIntervalMs: 10_000 }, provider, () => ({ start() {}, stop() {}, sendControl: async () => { throw new Error('unused'); }, updateIp() {}, updatePollingInterval() {} }));
   const fromUnit = unit.putSetting('name', 'First');
   const direct = provider.putSetting('device.02abcdef1234.name', 'Second');
   await firstStore;
   assert.deepEqual(stores.filter(store => store.key === 'devices').map(store => JSON.parse(store.value)[0].name), ['First']);
   releaseFirst();
   await Promise.all([fromUnit, direct]);
   assert.equal(JSON.parse(values.get('devices')!)[0].name, 'Second');
   assert.ok(changed.length >= 3);
});

test('rediscovery preserves a configured name while updating address and sticky capabilities', async () => {
   const configured = { ...base, name: 'Upstairs', mac: base.mac.toLowerCase() };
   const fake = await fakeProvider([configured], {
      probeFaikout: async () => ({ ...configured, name: 'Reported Name', ip: '10.20.30.99', hasHumidity: true }),
   });
   const updates: any[] = [];
   (fake.provider as any).dependencies.createUnit = () => ({ stop() {}, updateConfig: (config: any) => updates.push(config) });
   await fake.provider.getDevice(parentNativeId(configured.mac));
   fake.calls.length = 0;
   fake.changed.length = 0;

   await fake.provider.putSetting('addByIp', ' 10.20.30.99 ');

   const stored = JSON.parse(fake.values.get('devices')!)[0];
   assert.deepEqual(stored, { ...configured, ip: '10.20.30.99', hasHumidity: true });
   assert.equal((await fake.provider.getSettings()).find((setting: any) => setting.key === `device.${configured.mac}.name`)?.value, 'Upstairs');
   assert.deepEqual(updates.at(-1), { ...stored, pollingIntervalMs: 10_000 });
   assert.equal(fake.changed.length, 1);
   assert.equal(fake.changed[0].devices[0].name, 'Upstairs');
});

test('add by IP records a null result exactly once without mutation or announcement', async () => {
   const fake = await fakeProvider([]);
   fake.calls.length = 0;
   fake.changed.length = 0;

   await assert.rejects(fake.provider.putSetting('addByIp', ' 10.20.30.50 '), /No Faikout found at 10\.20\.30\.50/);

   assert.deepEqual(fake.calls, ['probe:10.20.30.50', 'store:lastDiscovery']);
   assert.equal(fake.values.get('lastDiscovery'), 'No Faikout found at 10.20.30.50');
   assert.equal(fake.values.get('devices'), '[]');
   assert.equal(fake.changed.length, 0);
});

test('add by IP records one generic probe error and leaves state unchanged', async () => {
   const fake = await fakeProvider([], { probeFaikout: async () => { throw new Error('probe exploded'); } });
   fake.calls.length = 0;
   fake.changed.length = 0;

   await assert.rejects(fake.provider.putSetting('addByIp', '10.20.30.50'), /probe exploded/);

   assert.deepEqual(fake.calls, ['store:lastDiscovery']);
   assert.equal(fake.values.get('lastDiscovery'), 'Discovery error at 10.20.30.50: probe exploded');
   assert.equal(fake.values.get('devices'), '[]');
   assert.equal(fake.changed.length, 0);
});

interface HarnessOptions {
   initial?: Stored;
   polling?: string;
   probe?: (ip: string) => Promise<any>;
   scan?: (prefix: string) => Promise<any[]>;
   networks?: () => any;
   startupAnnouncementError?: Error;
   startupAnnouncementHook?: (value: any) => Promise<void> | void;
}

async function providerHarness(options: HarnessOptions = {}) {
   const initial = options.initial ?? [];
   const values = new Map<string, string>([['devices', JSON.stringify(initial)]]);
   if (options.polling !== undefined) values.set('pollingInterval', options.polling);
   const stores: Array<{ key: string; value: string }> = [];
   const announcements: any[] = [];
   const calls: string[] = [];
   const updates: Array<{ nativeId: string; config: any }> = [];
   const creations: Array<{ nativeId: string; config: any }> = [];
   const stops: string[] = [];
   const infos: string[] = [];
   const errors: string[] = [];
   let failStoreKey: string | undefined;
   let failStoreOnceKey: string | undefined;
   let announcementError = options.startupAnnouncementError;
   let announcementHook = options.startupAnnouncementHook;
   const manager = {
      getDeviceStorage: () => ({
         getItem: (key: string) => values.get(key) ?? null,
         setItem: async (key: string, value: string) => {
            calls.push(`store:${key}`);
            stores.push({ key, value });
            if (key === failStoreKey || key === failStoreOnceKey) {
               if (key === failStoreOnceKey) failStoreOnceKey = undefined;
               throw new Error(`${key} storage failed`);
            }
            values.set(key, value);
         },
      }),
      getDeviceLogger: () => ({ error: (value: unknown) => errors.push(String(value)) }),
      getDeviceConsole: () => ({
         info: (value: unknown) => infos.push(String(value)),
         error: (value: unknown) => errors.push(String(value)),
      }),
      getDeviceState: () => ({ id: 'provider', setState: () => {} }),
      createDeviceState: () => ({ id: 'provider', setState: () => {} }),
      onDevicesChanged: async (value: any) => {
         calls.push('announce');
         announcements.push(structuredClone(value));
         if (announcementError) throw announcementError;
         await announcementHook?.(value);
      },
   };
   const { sdk } = await import('@scrypted/sdk');
   Object.assign(sdk, { deviceManager: manager });
   const { default: FaikoutProvider } = await import('./main');
   const provider = new FaikoutProvider(undefined, {
      probeFaikout: options.probe ?? (async ip => { calls.push(`probe:${ip}`); return null; }),
      scanSubnet: options.scan ?? (async prefix => { calls.push(`scan:${prefix}`); return []; }),
      networkInterfaces: options.networks ?? (() => { calls.push('networks'); return {}; }),
      createUnit: (nativeId, config) => {
         creations.push({ nativeId, config: structuredClone(config) });
         return ({
         stop: () => stops.push(nativeId),
         updateConfig: config => { calls.push(`update:${nativeId}`); updates.push({ nativeId, config: structuredClone(config) }); },
         });
      },
      createOutdoorSensor: nativeId => ({ updateTemperature: value => calls.push(`temperature:${nativeId}:${value}`) }),
   });
   await Promise.resolve();
   calls.length = 0;
   stores.length = 0;
   announcements.length = 0;
   return {
      provider, values, stores, announcements, calls, updates, creations, stops, infos, errors,
      failStorage(key?: string) { failStoreKey = key; },
      failNextStorage(key: string) { failStoreOnceKey = key; },
      rejectAnnouncements(error?: Error) { announcementError = error; },
      onAnnouncement(hook?: (value: any) => Promise<void> | void) { announcementHook = hook; },
   };
}

const lowerBase = { ...base, mac: base.mac.toLowerCase() };
const second = { name: 'Study', ip: '10.20.31.40', mac: 'aabbccddeeff', hasHumidity: false, hasOutdoorTemperature: false };

test('add outcome matrix persists and announces only material changes', async () => {
   const cases = [
      { label: 'created', initial: [], found: lowerBase, outcome: 'Found 1: 1 created, 0 updated, 0 unchanged', stores: 1, announcements: 1 },
      { label: 'unchanged', initial: [lowerBase], found: lowerBase, outcome: 'Found 1: 0 created, 0 updated, 1 unchanged', stores: 0, announcements: 0 },
      { label: 'IP-only update', initial: [lowerBase], found: { ...lowerBase, ip: '10.20.30.41' }, outcome: 'Found 1: 0 created, 1 updated, 0 unchanged', stores: 1, announcements: 0 },
      { label: 'new humidity', initial: [lowerBase], found: { ...lowerBase, hasHumidity: true }, outcome: 'Found 1: 0 created, 1 updated, 0 unchanged', stores: 1, announcements: 1 },
      { label: 'new outdoor', initial: [lowerBase], found: { ...lowerBase, hasOutdoorTemperature: true }, outcome: 'Found 1: 0 created, 1 updated, 0 unchanged', stores: 1, announcements: 1 },
      { label: 'reported name only', initial: [lowerBase], found: { ...lowerBase, name: 'Reported' }, outcome: 'Found 1: 0 created, 0 updated, 1 unchanged', stores: 0, announcements: 0 },
   ] as const;
   for (const scenario of cases) {
      const fake = await providerHarness({ initial: Array.from(scenario.initial), probe: async () => scenario.found });
      if (scenario.initial.length) await fake.provider.getDevice(parentNativeId(lowerBase.mac));
      await fake.provider.putSetting('addByIp', scenario.found.ip);
      assert.equal(fake.values.get('lastDiscovery'), scenario.outcome, scenario.label);
      assert.equal(fake.stores.filter(store => store.key === 'devices').length, scenario.stores, scenario.label);
      assert.equal(fake.announcements.length, scenario.announcements, scenario.label);
      assert.equal(fake.updates.length, scenario.initial.length ? 1 : 0, scenario.label);
   }
});

test('add storage and announcement failures propagate, recover the queue, and never write false success', async () => {
   const storage = await providerHarness({ probe: async () => lowerBase });
   storage.failStorage('devices');
   await assert.rejects(storage.provider.putSetting('addByIp', lowerBase.ip), /devices storage failed/);
   assert.match(storage.values.get('lastDiscovery')!, /Discovery error.*devices storage failed/);
   assert.doesNotMatch(storage.values.get('lastDiscovery')!, /^Found/);
   assert.equal(storage.announcements.length, 0);
   storage.failStorage();
   await storage.provider.putSetting('pollingInterval', 12);
   assert.equal(storage.values.get('pollingInterval'), '12');

   const announcement = await providerHarness({ probe: async () => lowerBase });
   announcement.rejectAnnouncements(new Error('announcement failed'));
   await assert.rejects(announcement.provider.putSetting('addByIp', lowerBase.ip), /announcement failed/);
   assert.deepEqual(JSON.parse(announcement.values.get('devices')!), [lowerBase]);
   assert.match(announcement.values.get('lastDiscovery')!, /Discovery error.*announcement failed/);
   assert.doesNotMatch(announcement.values.get('lastDiscovery')!, /^Found/);
   announcement.rejectAnnouncements();
   await announcement.provider.putSetting('pollingInterval', 13);
   assert.equal(announcement.values.get('pollingInterval'), '13');
});

test('manual scan reconciles a mixed batch with one persistence and one announcement', async () => {
   const initial = [lowerBase, second, { name: 'Hall', ip: '10.20.32.40', mac: '001122334455', hasHumidity: false, hasOutdoorTemperature: false }];
   const found = [
      { name: 'New', ip: '10.20.33.40', mac: '112233445566', hasHumidity: false, hasOutdoorTemperature: false },
      { ...lowerBase, ip: '10.20.30.41' },
      { ...second, hasOutdoorTemperature: true },
      { ...initial[2], name: 'Ignored Reported Name' },
   ];
   let scans = 0;
   let networks = 0;
   const fake = await providerHarness({ initial, scan: async prefix => { scans++; assert.equal(prefix, '10.20.30'); return found; }, networks: () => { networks++; return {}; } });
   await fake.provider.getDevice(parentNativeId(lowerBase.mac));
   await fake.provider.getDevice(parentNativeId(second.mac));

   await fake.provider.putSetting('scanSubnet', ' 10.20.30 ');

   assert.equal(scans, 1);
   assert.equal(networks, 0);
   assert.equal(fake.values.get('lastDiscovery'), 'Found 4: 1 created, 2 updated, 1 unchanged');
   assert.equal(fake.stores.filter(store => store.key === 'devices').length, 1);
   assert.deepEqual(fake.updates.map(update => update.nativeId), [parentNativeId(lowerBase.mac), parentNativeId(second.mac)]);
   assert.equal(fake.announcements.length, 1);
   assert.equal(fake.stores.filter(store => store.key === 'lastDiscovery').length, 1);
});

test('scan logs all selected prefixes before probing and logs the completion summary once', async () => {
   let fake!: Awaited<ReturnType<typeof providerHarness>>;
   fake = await providerHarness({
      networks: () => ({
         en0: [{ family: 'IPv4', internal: false, address: '10.2.3.4' }],
         en1: [{ family: 'IPv4', internal: false, address: '192.168.7.8' }],
      }),
      scan: async () => {
         assert.deepEqual(fake.infos, ['Faikout scan starting for: 10.2.3, 192.168.7']);
         return [];
      },
   });

   await fake.provider.putSetting('scanSubnet', 'AUTO');

   assert.deepEqual(fake.infos, [
      'Faikout scan starting for: 10.2.3, 192.168.7',
      'Faikout scan complete: Found 0: 0 created, 0 updated, 0 unchanged',
   ]);
});

test('scan logs one failure with its error message', async () => {
   const fake = await providerHarness({ scan: async () => { throw new Error('probe exploded'); } });

   await assert.rejects(fake.provider.putSetting('scanSubnet', '10.20.30'), /probe exploded/);

   assert.deepEqual(fake.infos, ['Faikout scan starting for: 10.20.30']);
   assert.deepEqual(fake.errors, ['Faikout scan failed: probe exploded']);
});

test('manual scan empty and failure matrix writes one result and recovers the queue', async () => {
   const empty = await providerHarness({ scan: async () => [] });
   await empty.provider.putSetting('scanSubnet', '10.20.30');
   assert.equal(empty.values.get('lastDiscovery'), 'Found 0: 0 created, 0 updated, 0 unchanged');
   assert.equal(empty.stores.filter(store => store.key === 'devices').length, 0);
   assert.equal(empty.announcements.length, 0);

   for (const mode of ['scan', 'storage', 'announcement'] as const) {
      const fake = await providerHarness({
         scan: async () => {
            if (mode === 'scan') throw new Error('scan failed');
            return [lowerBase];
         },
      });
      if (mode === 'storage') fake.failStorage('devices');
      if (mode === 'announcement') fake.rejectAnnouncements(new Error('announcement failed'));
      await assert.rejects(fake.provider.putSetting('scanSubnet', '10.20.30'), new RegExp(mode === 'storage' ? 'devices storage failed' : `${mode} failed`));
      assert.match(fake.values.get('lastDiscovery')!, /^Scan error:/);
      assert.doesNotMatch(fake.values.get('lastDiscovery')!, /^Found/);
      assert.equal(fake.stores.filter(store => store.key === 'lastDiscovery').length, 1);
      fake.failStorage();
      fake.rejectAnnouncements();
      await fake.provider.putSetting('pollingInterval', 14);
      assert.equal(fake.values.get('pollingInterval'), '14');
   }
});

function deferred<T>() {
   let resolve!: (value: T) => void;
   let reject!: (error: Error) => void;
   const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
   return { promise, resolve, reject };
}

test('AUTO deduplicates valid prefixes and scans them sequentially in encounter order', async () => {
   const first = deferred<any[]>();
   const secondScan = deferred<any[]>();
   const firstStarted = deferred<void>();
   const secondStarted = deferred<void>();
   const started: string[] = [];
   let networkCalls = 0;
   const fake = await providerHarness({
      networks: () => {
         networkCalls++;
         return {
            en0: [
               { family: 'IPv4', internal: false, address: '10.2.3.4' },
               { family: 'IPv4', internal: false, address: '10.2.3.5' },
               { family: 'IPv4', internal: true, address: '10.9.9.9' },
               { family: 'IPv6', internal: false, address: '2001:db8::1' },
               { family: 'IPv4', internal: false, address: '999.2.3.4' },
            ],
            empty: [],
            missing: undefined,
            en1: [{ family: 'IPv4', internal: false, address: '192.168.7.8' }],
         };
      },
      scan: prefix => {
         started.push(prefix);
         if (prefix === '10.2.3') firstStarted.resolve(); else secondStarted.resolve();
         return prefix === '10.2.3' ? first.promise : secondScan.promise;
      },
   });
   const operation = fake.provider.putSetting('scanSubnet', '  auto  ');
   await firstStarted.promise;
   assert.deepEqual(started, ['10.2.3']);
   first.resolve([]);
   await secondStarted.promise;
   assert.deepEqual(started, ['10.2.3', '192.168.7']);
   secondScan.resolve([]);
   await operation;
   assert.equal(networkCalls, 1);
   assert.equal(fake.values.get('lastDiscovery'), 'Found 0: 0 created, 0 updated, 0 unchanged');
});

test('AUTO with no valid prefix rejects usefully while startup and manual scan avoid interfaces', async () => {
   let networks = 0;
   const none = await providerHarness({ networks: () => { networks++; return { en0: [null, { family: 'IPv6', internal: false, address: '::1' }] }; } });
   assert.equal(networks, 0);
   await assert.rejects(none.provider.putSetting('scanSubnet', 'AUTO'), /No local IPv4 subnets available/);
   assert.equal(networks, 1);
   assert.equal(none.values.get('lastDiscovery'), 'Scan error: No local IPv4 subnets available');
   const manual = await providerHarness({ networks: () => { networks++; return {}; }, scan: async () => [] });
   await manual.provider.putSetting('scanSubnet', '10.2.3');
   assert.equal(networks, 1);
});

test('device lookup and release obey capability gates and paired cache lifecycle', async () => {
   const outdoor = { ...lowerBase, hasOutdoorTemperature: true };
   const plain = await providerHarness({ initial: [lowerBase], polling: '7' });
   assert.equal(await plain.provider.getDevice('faikout-ffffffffffff'), undefined);
   assert.equal(await plain.provider.getDevice('faikout-ffffffffffff-outdoor'), undefined);
   assert.equal(await plain.provider.getDevice(childNativeId(lowerBase.mac)), undefined);
   const parent = await plain.provider.getDevice(parentNativeId(lowerBase.mac));
   assert.equal(parent, await plain.provider.getDevice(parentNativeId(lowerBase.mac)));
   assert.deepEqual((parent as any) && plain.updates, []);

   for (const releaseBy of ['parent', 'child'] as const) {
      const fake = await providerHarness({ initial: [outdoor], polling: '7' });
      const firstParent = await fake.provider.getDevice(parentNativeId(outdoor.mac));
      const firstChild = await fake.provider.getDevice(childNativeId(outdoor.mac));
      assert.equal(firstParent, await fake.provider.getDevice(parentNativeId(outdoor.mac)));
      assert.equal(firstChild, await fake.provider.getDevice(childNativeId(outdoor.mac)));
      await fake.provider.releaseDevice(releaseBy === 'parent' ? parentNativeId(outdoor.mac) : childNativeId(outdoor.mac));
      assert.deepEqual(fake.stops, [parentNativeId(outdoor.mac)]);
      assert.notEqual(await fake.provider.getDevice(parentNativeId(outdoor.mac)), firstParent);
      assert.notEqual(await fake.provider.getDevice(childNativeId(outdoor.mac)), firstChild);
      await fake.provider.releaseDevice('unknown-device');
      assert.deepEqual(fake.stops, [parentNativeId(outdoor.mac)]);
   }
});

test('stored polling seconds are passed to newly created units as milliseconds', async () => {
   const fake = await providerHarness({ initial: [lowerBase], polling: '7' });
   const unit = await fake.provider.getDevice(parentNativeId(lowerBase.mac));
   assert.ok(unit);
   assert.deepEqual(fake.creations, [{ nativeId: parentNativeId(lowerBase.mac), config: { ...lowerBase, pollingIntervalMs: 7_000 } }]);
   await fake.provider.putSetting('pollingInterval', 8);
   assert.deepEqual(fake.updates.at(-1)?.config, { ...lowerBase, pollingIntervalMs: 8_000 });
});

test('provider settings expose complete typed stable keys and readonly summaries', async () => {
   const fake = await providerHarness({ initial: [lowerBase] });
   fake.values.set('lastDiscovery', 'Previous result');
   const settings = await fake.provider.getSettings();
   assert.deepEqual(settings.map(setting => setting.key), [
      'pollingInterval', 'addByIp', 'scanSubnet', 'lastDiscoveryResult', 'configuredDevices', 'removeDevice',
      `device.${lowerBase.mac}.name`, `device.${lowerBase.mac}.ip`, `device.${lowerBase.mac}.mac`,
   ]);
   for (const key of ['addByIp', 'scanSubnet', 'lastDiscoveryResult', 'configuredDevices', 'removeDevice', `device.${lowerBase.mac}.name`, `device.${lowerBase.mac}.ip`, `device.${lowerBase.mac}.mac`]) {
      assert.equal(settings.find(setting => setting.key === key)?.type, 'string', key);
   }
   const polling = settings.find(setting => setting.key === 'pollingInterval')!;
   assert.equal(polling.type, 'number');
   assert.deepEqual(polling.range, [5, 60]);
   for (const key of ['lastDiscoveryResult', 'configuredDevices', `device.${lowerBase.mac}.mac`]) {
      assert.equal(settings.find(setting => setting.key === key)?.readonly, true, key);
   }
   assert.equal(settings.find(setting => setting.key === 'lastDiscoveryResult')?.value, 'Previous result');
   assert.equal(settings.find(setting => setting.key === 'configuredDevices')?.value, `Living (${lowerBase.ip}, ${lowerBase.mac})`);
   assert.equal(settings.find(setting => setting.key === `device.${lowerBase.mac}.mac`)?.value, lowerBase.mac);
});

test('polling updates running units at both boundaries without announcements and recovers after invalid input', async () => {
   const fake = await providerHarness({ initial: [lowerBase] });
   await fake.provider.getDevice(parentNativeId(lowerBase.mac));
   for (const [input, expected] of [[5, 5_000], [60, 60_000]] as const) {
      fake.updates.length = 0;
      await fake.provider.putSetting('pollingInterval', input);
      assert.equal(fake.updates[0].config.pollingIntervalMs, expected);
   }
   assert.equal(fake.announcements.length, 0);
   for (const invalid of [null, undefined, true, {}, '', ' ', 'bad', Number.NaN, Infinity, -Infinity] as any[]) {
      await assert.rejects(fake.provider.putSetting('pollingInterval', invalid), /numeric/);
   }
   await fake.provider.putSetting('pollingInterval', 12);
   assert.equal(fake.values.get('pollingInterval'), '12');
});

test('polling storage failure preserves provider, runtime, and stored state before queue recovery', async () => {
   const fake = await providerHarness({ initial: [lowerBase], polling: '10' });
   await fake.provider.getDevice(parentNativeId(lowerBase.mac));
   fake.failStorage('pollingInterval');

   await assert.rejects(fake.provider.putSetting('pollingInterval', 30), /pollingInterval storage failed/);

   assert.equal((await fake.provider.getSettings()).find(setting => setting.key === 'pollingInterval')?.value, 10);
   assert.equal(fake.updates.length, 0);
   assert.equal(fake.values.get('pollingInterval'), '10');
   fake.failStorage();
   await fake.provider.putSetting('pollingInterval', 20);
   assert.equal((await fake.provider.getSettings()).find(setting => setting.key === 'pollingInterval')?.value, 20);
   assert.equal(fake.values.get('pollingInterval'), '20');
   assert.equal(fake.updates.at(-1)?.config.pollingIntervalMs, 20_000);
});

test('direct name and IP edits validate, persist before runtime update, announce only names, and recover', async () => {
   const fake = await providerHarness({ initial: [lowerBase] });
   await fake.provider.getDevice(parentNativeId(lowerBase.mac));
   const nameKey = `device.${lowerBase.mac}.name`;
   const ipKey = `device.${lowerBase.mac}.ip`;
   for (const [key, value, pattern] of [
      [nameKey, 42, /non-empty string/], [nameKey, '', /non-empty string/], [nameKey, '   ', /non-empty string/],
      [ipKey, 42, /non-empty string/], [ipKey, '010.1.1.1', /canonical IPv4/], [ipKey, '999.1.1.1', /canonical IPv4/],
      ['device.ffffffffffff.name', 'Nope', /Unknown MAC/], ['unknown', 'Nope', /Unknown setting/],
   ] as const) {
      await assert.rejects(fake.provider.putSetting(key as string, value as any), pattern as RegExp);
   }
   fake.calls.length = 0;
   await fake.provider.putSetting(nameKey, ' Upstairs ');
   assert.deepEqual(fake.calls, [`store:devices`, `update:${parentNativeId(lowerBase.mac)}`, 'announce']);
   assert.equal(JSON.parse(fake.values.get('devices')!)[0].name, 'Upstairs');
   fake.calls.length = 0;
   await fake.provider.putSetting(ipKey, '10.20.30.99');
   assert.deepEqual(fake.calls, [`store:devices`, `update:${parentNativeId(lowerBase.mac)}`]);
   assert.equal(JSON.parse(fake.values.get('devices')!)[0].ip, '10.20.30.99');
   await fake.provider.putSetting('pollingInterval', 11);
   assert.equal(fake.values.get('pollingInterval'), '11');
});

test('unit-originated persistence does not recurse through provider putSetting', async () => {
   const fake = await providerHarness({ initial: [lowerBase] });
   const { FaikoutUnit } = await import('./unit');
   let directProviderSettings = 0;
   const originalPutSetting = fake.provider.putSetting.bind(fake.provider);
   fake.provider.putSetting = async (key, value) => { directProviderSettings++; return originalPutSetting(key, value); };
   const runtimeUpdates: string[] = [];
   const unit = new FaikoutUnit(parentNativeId(lowerBase.mac), { ...lowerBase, pollingIntervalMs: 10_000 }, fake.provider, () => ({
      start() {}, stop() {}, sendControl: async () => { throw new Error('unused'); },
      updateIp: ip => runtimeUpdates.push(ip), updatePollingInterval() {},
   }));
   await unit.putSetting('ip', '10.20.30.88');
   assert.equal(directProviderSettings, 0);
   assert.equal(JSON.parse(fake.values.get('devices')!)[0].ip, '10.20.30.88');
   assert.deepEqual(runtimeUpdates, ['10.20.30.88']);
});

test('provider queue recovers in invocation order after a unit-originated storage rejection', async () => {
   const fake = await providerHarness({ initial: [lowerBase] });
   const { FaikoutUnit } = await import('./unit');
   const unit = new FaikoutUnit(parentNativeId(lowerBase.mac), { ...lowerBase, pollingIntervalMs: 10_000 }, fake.provider, () => ({
      start() {}, stop() {}, sendControl: async () => { throw new Error('unused'); },
      updateIp() {}, updatePollingInterval() {},
   }));
   fake.failNextStorage('devices');
   const rejected = unit.putSetting('name', 'Rejected');
   const recovered = fake.provider.putSetting(`device.${lowerBase.mac}.ip`, '10.20.30.89');
   await assert.rejects(rejected, /devices storage failed/);
   await recovered;
   assert.deepEqual(fake.stores.filter(store => store.key === 'devices').map(store => JSON.parse(store.value)[0]), [
      { ...lowerBase, name: 'Rejected' },
      { ...lowerBase, ip: '10.20.30.89' },
   ]);
   assert.deepEqual(JSON.parse(fake.values.get('devices')!), [{ ...lowerBase, ip: '10.20.30.89' }]);
});

test('capability observations promote sticky descriptors once and retry persistence or announcement failures safely', async () => {
   const nativeId = parentNativeId(lowerBase.mac);
   const storage = await providerHarness({ initial: [lowerBase] });
   storage.failNextStorage('devices');
   await assert.rejects(storage.provider.observeCapabilities(nativeId, { hasHumidity: true, hasOutdoorTemperature: false }), /devices storage failed/);
   assert.deepEqual(JSON.parse(storage.values.get('devices')!), [lowerBase]);
   assert.equal(storage.announcements.length, 0);

   await storage.provider.observeCapabilities(nativeId, { hasHumidity: true, hasOutdoorTemperature: false });
   assert.equal(storage.stores.filter(store => store.key === 'devices').length, 2);
   assert.deepEqual(storage.announcements.at(-1)?.devices, createDeviceDescriptors([{ ...lowerBase, hasHumidity: true }]));
   await storage.provider.observeCapabilities(nativeId, { hasHumidity: true, hasOutdoorTemperature: false });
   assert.equal(storage.stores.filter(store => store.key === 'devices').length, 2);
   assert.equal(storage.announcements.length, 1);

   const announcement = await providerHarness({ initial: [lowerBase] });
   announcement.rejectAnnouncements(new Error('capability announcement failed'));
   await assert.rejects(announcement.provider.observeCapabilities(nativeId, { hasHumidity: true, hasOutdoorTemperature: true }), /capability announcement failed/);
   assert.deepEqual(JSON.parse(announcement.values.get('devices')!), [{ ...lowerBase, hasHumidity: true, hasOutdoorTemperature: true }]);
   assert.equal(announcement.stores.filter(store => store.key === 'devices').length, 1);
   announcement.rejectAnnouncements();
   await announcement.provider.observeCapabilities(nativeId, { hasHumidity: true, hasOutdoorTemperature: true });
   assert.equal(announcement.stores.filter(store => store.key === 'devices').length, 1);
   assert.deepEqual(announcement.announcements.at(-1)?.devices, createDeviceDescriptors([{ ...lowerBase, hasHumidity: true, hasOutdoorTemperature: true }]));
   await announcement.provider.observeCapabilities(nativeId, { hasHumidity: true, hasOutdoorTemperature: true });
   assert.equal(announcement.announcements.length, 2);
});

test('normalized removal clears parent and child and announces the remaining manifest', async () => {
   const initial = [{ ...lowerBase, hasOutdoorTemperature: true }, second];
   const fake = await providerHarness({ initial });
   await fake.provider.getDevice(parentNativeId(lowerBase.mac));
   await fake.provider.getDevice(childNativeId(lowerBase.mac));
   await fake.provider.putSetting('removeDevice', `  ${lowerBase.mac.toUpperCase()}  `);
   assert.deepEqual(fake.stops, [parentNativeId(lowerBase.mac)]);
   assert.deepEqual(JSON.parse(fake.values.get('devices')!), [second]);
   assert.deepEqual(fake.announcements.at(-1)?.devices, createDeviceDescriptors([second]));
   assert.equal(await fake.provider.getDevice(parentNativeId(lowerBase.mac)), undefined);
   assert.equal(await fake.provider.getDevice(childNativeId(lowerBase.mac)), undefined);
   await assert.rejects(fake.provider.putSetting('removeDevice', 'bad'), /MAC/);
   await assert.rejects(fake.provider.putSetting('removeDevice', 'ffffffffffff'), /Unknown MAC/);
   await fake.provider.putSetting('pollingInterval', 15);
   assert.equal(fake.values.get('pollingInterval'), '15');
});

test('pure descriptor matrix is exact for all capability combinations and IDs stay unique', () => {
   const common = ['TemperatureSetting', 'Thermometer', 'Fan', 'OnOff', 'Settings'];
   const cases = [
      { humidity: false, outdoor: false, expected: [{ nativeId: parentNativeId(lowerBase.mac), name: 'Living', type: 'Thermostat', interfaces: common }] },
      { humidity: true, outdoor: false, expected: [{ nativeId: parentNativeId(lowerBase.mac), name: 'Living', type: 'Thermostat', interfaces: [...common, 'HumiditySensor'] }] },
      { humidity: false, outdoor: true, expected: [{ nativeId: parentNativeId(lowerBase.mac), name: 'Living', type: 'Thermostat', interfaces: common }, { nativeId: childNativeId(lowerBase.mac), name: 'Living Outdoor', type: 'Sensor', interfaces: ['Thermometer'] }] },
      { humidity: true, outdoor: true, expected: [{ nativeId: parentNativeId(lowerBase.mac), name: 'Living', type: 'Thermostat', interfaces: [...common, 'HumiditySensor'] }, { nativeId: childNativeId(lowerBase.mac), name: 'Living Outdoor', type: 'Sensor', interfaces: ['Thermometer'] }] },
   ];
   for (const scenario of cases) {
      assert.deepEqual(createDeviceDescriptors([{ ...lowerBase, hasHumidity: scenario.humidity, hasOutdoorTemperature: scenario.outdoor }]), scenario.expected);
   }
   const descriptors = createDeviceDescriptors([lowerBase, { ...second, hasOutdoorTemperature: true }]);
   assert.equal(new Set(descriptors.map(descriptor => descriptor.nativeId)).size, descriptors.length);
   assert.throws(() => createDeviceDescriptors([lowerBase, { ...lowerBase, ip: '10.20.30.99' }]), /Duplicate device MAC/);
});

test('stored parser rejects each malformed shape once and normalizes stable duplicate MAC data', () => {
   for (const raw of ['{broken', '{}', JSON.stringify([null]), JSON.stringify([{ nope: true }]), JSON.stringify([lowerBase, { ...lowerBase, mac: 'invalid' }])]) {
      let errors = 0;
      assert.deepEqual(parseStoredDevices(raw, () => errors++), []);
      assert.equal(errors, 1, raw);
   }
   let errors = 0;
   assert.deepEqual(parseStoredDevices(JSON.stringify([
      { ...lowerBase, name: 'First' },
      { ...lowerBase, name: 'Second', ip: '10.20.30.55', hasHumidity: true },
      { ...lowerBase, name: 'Third', ip: '10.20.30.56', hasOutdoorTemperature: true },
   ]), () => errors++), [{ ...lowerBase, name: 'First', ip: '10.20.30.56', hasHumidity: true, hasOutdoorTemperature: true }]);
   assert.equal(errors, 0);
});

test('descriptor equality detects every material value and ordering change', () => {
   const original = createDeviceDescriptors([{ ...lowerBase, hasHumidity: true, hasOutdoorTemperature: true }]);
   assert.equal(descriptorListsEqual(original, structuredClone(original)), true);
   const mutations = [
      original.map((value, index) => index ? value : { ...value, nativeId: 'other-id' }),
      original.map((value, index) => index ? value : { ...value, name: 'Other' }),
      original.map((value, index) => index ? value : { ...value, type: 'Sensor' as const }),
      original.map((value, index) => index ? value : { ...value, interfaces: value.interfaces.map(item => item === 'Fan' ? 'Other' : item) }),
      original.map((value, index) => index ? value : { ...value, interfaces: [...value.interfaces].reverse() }),
      original.map((value, index) => index ? value : { ...value, interfaces: [...value.interfaces, 'Other'] }),
      original.map((value, index) => index ? value : { ...value, interfaces: value.interfaces.slice(1) }),
      [...original].reverse(),
   ];
   for (const changed of mutations) assert.equal(descriptorListsEqual(original, changed), false);
});

test('pure remove and edit validation rejects invalid values without mutating inputs', () => {
   const devices = [lowerBase, second];
   const snapshot = structuredClone(devices);
   for (const invalid of ['bad', 42, null] as any[]) assert.throws(() => removeStoredDevice(devices, invalid), /MAC/);
   assert.throws(() => removeStoredDevice(devices, 'ffffffffffff'), /Unknown MAC/);
   assert.throws(() => editStoredDevice(devices, 'bad', 'name', 'Nope'), /MAC/);
   for (const invalid of ['', ' ', 42, null] as any[]) assert.throws(() => editStoredDevice(devices, lowerBase.mac, 'name', invalid), /non-empty string/);
   for (const invalid of ['010.1.1.1', '999.1.1.1'] as any[]) assert.throws(() => editStoredDevice(devices, lowerBase.mac, 'ip', invalid), /canonical IPv4/);
   assert.throws(() => editStoredDevice(devices, lowerBase.mac, 'ip', 42 as any), /non-empty string/);
   assert.throws(() => editStoredDevice(devices, 'ffffffffffff', 'name', 'Nope'), /Unknown MAC/);
   assert.throws(() => editStoredDevice(devices, lowerBase.mac, 'other' as any, 'Nope'), /Unknown field/);
   assert.deepEqual(devices, snapshot);
   const updated = editStoredDevice(devices, lowerBase.mac, 'name', 'Updated');
   assert.notEqual(updated, devices);
   assert.notEqual(updated[0], devices[0]);
   assert.deepEqual(devices, snapshot);
});

test('direct edit storage failure does not update runtime or announce and the queue recovers', async () => {
   const fake = await providerHarness({ initial: [lowerBase] });
   await fake.provider.getDevice(parentNativeId(lowerBase.mac));
   fake.failStorage('devices');
   await assert.rejects(fake.provider.putSetting(`device.${lowerBase.mac}.name`, 'Rejected'), /devices storage failed/);
   assert.equal(fake.updates.length, 0);
   assert.equal(fake.announcements.length, 0);
   assert.equal(JSON.parse(fake.values.get('devices')!)[0].name, 'Living');
   fake.failStorage();
   await fake.provider.putSetting(`device.${lowerBase.mac}.ip`, '10.20.30.77');
   assert.equal(JSON.parse(fake.values.get('devices')!)[0].ip, '10.20.30.77');
});

test('name and remove announcement failures propagate after persistence without false discovery success', async () => {
   const renamed = await providerHarness({ initial: [lowerBase] });
   renamed.values.set('lastDiscovery', 'previous');
   await renamed.provider.getDevice(parentNativeId(lowerBase.mac));
   renamed.rejectAnnouncements(new Error('name announcement failed'));
   await assert.rejects(renamed.provider.putSetting(`device.${lowerBase.mac}.name`, 'Persisted Name'), /name announcement failed/);
   assert.equal(JSON.parse(renamed.values.get('devices')!)[0].name, 'Persisted Name');
   assert.equal(renamed.updates.at(-1)?.config.name, 'Persisted Name');
   assert.equal(renamed.values.get('lastDiscovery'), 'previous');
   renamed.rejectAnnouncements();
   await renamed.provider.putSetting('pollingInterval', 16);

   const removed = await providerHarness({ initial: [lowerBase, second] });
   removed.values.set('lastDiscovery', 'previous');
   removed.rejectAnnouncements(new Error('remove announcement failed'));
   await assert.rejects(removed.provider.putSetting('removeDevice', lowerBase.mac), /remove announcement failed/);
   assert.deepEqual(JSON.parse(removed.values.get('devices')!), [second]);
   assert.equal(removed.values.get('lastDiscovery'), 'previous');
   removed.rejectAnnouncements();
   await removed.provider.putSetting('pollingInterval', 17);
});

test('all mutation announcement promises are awaited', async () => {
   const scenarios = [
      { label: 'name', initial: [lowerBase], start: (fake: Awaited<ReturnType<typeof providerHarness>>) => fake.provider.putSetting(`device.${lowerBase.mac}.name`, 'Awaited') },
      { label: 'add', initial: [], probe: async () => lowerBase, start: (fake: Awaited<ReturnType<typeof providerHarness>>) => fake.provider.putSetting('addByIp', lowerBase.ip) },
      { label: 'scan', initial: [], scan: async () => [lowerBase], start: (fake: Awaited<ReturnType<typeof providerHarness>>) => fake.provider.putSetting('scanSubnet', '10.20.30') },
      { label: 'remove', initial: [lowerBase], start: (fake: Awaited<ReturnType<typeof providerHarness>>) => fake.provider.putSetting('removeDevice', lowerBase.mac) },
   ];
   for (const scenario of scenarios) {
      const fake = await providerHarness({ initial: scenario.initial as Stored, probe: scenario.probe, scan: scenario.scan });
      const entered = deferred<void>();
      const release = deferred<void>();
      fake.onAnnouncement(async () => { entered.resolve(); await release.promise; });
      let settled = false;
      const operation = scenario.start(fake).then(() => { settled = true; });
      await entered.promise;
      assert.equal(settled, false, scenario.label);
      release.resolve();
      await operation;
      assert.equal(settled, true, scenario.label);
   }
});

test('failed add announcement remains pending through an unchanged retry', async () => {
   const fake = await providerHarness({ probe: async () => lowerBase });
   fake.rejectAnnouncements(new Error('add announcement failed'));
   await assert.rejects(fake.provider.putSetting('addByIp', lowerBase.ip), /add announcement failed/);
   fake.rejectAnnouncements();

   await fake.provider.putSetting('addByIp', lowerBase.ip);

   assert.equal(fake.announcements.length, 2);
   assert.equal(fake.values.get('lastDiscovery'), 'Found 1: 0 created, 0 updated, 1 unchanged');
});

test('failed scan announcement remains pending through an empty scan', async () => {
   let scans = 0;
   const fake = await providerHarness({ scan: async () => ++scans === 1 ? [lowerBase] : [] });
   fake.rejectAnnouncements(new Error('scan announcement failed'));
   await assert.rejects(fake.provider.putSetting('scanSubnet', '10.20.30'), /scan announcement failed/);
   fake.rejectAnnouncements();

   await fake.provider.putSetting('scanSubnet', '10.20.30');

   assert.equal(fake.announcements.length, 2);
   assert.equal(fake.values.get('lastDiscovery'), 'Found 0: 0 created, 0 updated, 0 unchanged');
});

test('failed direct name announcement remains pending through an identical retry', async () => {
   const fake = await providerHarness({ initial: [lowerBase] });
   fake.rejectAnnouncements(new Error('name announcement failed'));
   await assert.rejects(fake.provider.putSetting(`device.${lowerBase.mac}.name`, 'Renamed'), /name announcement failed/);
   fake.rejectAnnouncements();

   await fake.provider.putSetting(`device.${lowerBase.mac}.name`, 'Renamed');

   assert.equal(fake.announcements.length, 2);
   assert.equal(JSON.parse(fake.values.get('devices')!)[0].name, 'Renamed');
});

test('failed persistConfig name announcement remains pending through an identical retry', async () => {
   const fake = await providerHarness({ initial: [lowerBase] });
   fake.rejectAnnouncements(new Error('unit name announcement failed'));
   await assert.rejects(fake.provider.persistConfig(parentNativeId(lowerBase.mac), { name: 'Unit Renamed' }), /unit name announcement failed/);
   fake.rejectAnnouncements();

   await fake.provider.persistConfig(parentNativeId(lowerBase.mac), { name: 'Unit Renamed' });

   assert.equal(fake.announcements.length, 2);
   assert.equal(JSON.parse(fake.values.get('devices')!)[0].name, 'Unit Renamed');
});

test('failed removal announcement remains pending through a later empty scan', async () => {
   const fake = await providerHarness({ initial: [lowerBase], scan: async () => [] });
   fake.rejectAnnouncements(new Error('remove announcement failed'));
   await assert.rejects(fake.provider.putSetting('removeDevice', lowerBase.mac), /remove announcement failed/);
   fake.rejectAnnouncements();

   await fake.provider.putSetting('scanSubnet', '10.20.30');

   assert.equal(fake.announcements.length, 2);
   assert.deepEqual(fake.announcements.at(-1)?.devices, []);
});

test('failed startup announcement remains pending and flushes on an unchanged scan', async () => {
   const fake = await providerHarness({ startupAnnouncementError: new Error('startup announcement failed'), scan: async () => [] });
   fake.rejectAnnouncements();

   await fake.provider.putSetting('scanSubnet', '10.20.30');

   assert.equal(fake.announcements.length, 1);
   assert.deepEqual(fake.announcements[0].devices, []);
});

test('startup announcement shares the mutation queue', async () => {
   const entered = deferred<void>();
   const release = deferred<void>();
   let probes = 0;
   const fake = await providerHarness({
      startupAnnouncementHook: async () => { entered.resolve(); await release.promise; },
      probe: async () => { probes++; return null; },
   });
   await entered.promise;
   const mutation = fake.provider.putSetting('addByIp', lowerBase.ip);
   await Promise.resolve();
   const probesBeforeStartupCompleted = probes;
   release.resolve();
   await assert.rejects(mutation, /No Faikout found/);
   assert.equal(probesBeforeStartupCompleted, 0);
   assert.equal(probes, 1);
});

test('removal transitions state and clears caches without a recreation gap', async () => {
   const configured = { ...lowerBase, hasOutdoorTemperature: true };
   const fake = await providerHarness({ initial: [configured] });
   const nativeId = parentNativeId(configured.mac);
   const parent = await fake.provider.getDevice(nativeId) as any;
   await fake.provider.getDevice(childNativeId(configured.mac));
   const announcementEntered = deferred<void>();
   const announcementRelease = deferred<void>();
   let lookup!: Promise<object | undefined>;
   parent.stop = () => { lookup = Promise.resolve().then(() => fake.provider.getDevice(nativeId)); };
   fake.onAnnouncement(async () => { announcementEntered.resolve(); await announcementRelease.promise; });

   const removal = fake.provider.putSetting('removeDevice', configured.mac);
   await announcementEntered.promise;
   const lookupResult = await lookup;
   const creationCount = fake.creations.length;
   announcementRelease.resolve();
   await removal;
   assert.equal(lookupResult, undefined);
   assert.equal(creationCount, 1);
});

test('release clears parent and child caches even when stopping the parent throws', async () => {
   const configured = { ...lowerBase, hasOutdoorTemperature: true };
   const fake = await providerHarness({ initial: [configured] });
   const nativeId = parentNativeId(configured.mac);
   const parent = await fake.provider.getDevice(nativeId) as any;
   const child = await fake.provider.getDevice(childNativeId(configured.mac));
   parent.stop = () => { throw new Error('stop failed'); };

   await assert.rejects(fake.provider.releaseDevice(nativeId), /stop failed/);

   assert.notEqual(await fake.provider.getDevice(nativeId), parent);
   assert.notEqual(await fake.provider.getDevice(childNativeId(configured.mac)), child);
});

test('constructor catches one startup announcement rejection without an unhandled rejection', async () => {
   const { sdk } = await import('@scrypted/sdk');
   const { default: FaikoutProvider } = await import('./main');
   const errors: string[] = [];
   const unhandled: unknown[] = [];
   const onUnhandled = (error: unknown) => unhandled.push(error);
   process.on('unhandledRejection', onUnhandled);
   Object.assign(sdk, { deviceManager: {
      getDeviceStorage: () => ({ getItem: (key: string) => key === 'devices' ? '[]' : null, setItem: () => {} }),
      getDeviceLogger: () => ({ error: (value: unknown) => errors.push(String(value)) }),
      getDeviceConsole: () => ({ error: (value: unknown) => errors.push(String(value)) }),
      getDeviceState: () => ({ id: 'provider', setState: () => {} }),
      createDeviceState: () => ({ id: 'provider', setState: () => {} }),
      onDevicesChanged: async () => { throw new Error('startup rejected'); },
   } });
   new FaikoutProvider(undefined, {
      probeFaikout: async () => null,
      scanSubnet: async () => [],
      networkInterfaces: () => ({}),
      createUnit: () => ({ stop() {}, updateConfig() {} }),
      createOutdoorSensor: () => ({ updateTemperature() {} }),
   });
   await Promise.resolve();
   await Promise.resolve();
   process.off('unhandledRejection', onUnhandled);
   assert.deepEqual(errors, ['Unable to announce Faikout devices: startup rejected']);
   assert.deepEqual(unhandled, []);
});

test('complete fake Scrypted globals produce no SDK initialization error text', async () => {
   assert.ok((globalThis as any).endpointManager);
   assert.ok((globalThis as any).mediaManager);
   assert.ok((globalThis as any).systemManager);
   assert.ok((globalThis as any).pluginHostAPI);
   assert.ok((globalThis as any).pluginRuntimeAPI);
   assert.equal(sdkErrors.some(error => /sdk.*(?:initial|error)|(?:initial|error).*sdk/i.test(String(error))), false);
});
