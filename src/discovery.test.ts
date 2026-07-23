import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import test from 'node:test';

import {
   probeFaikout,
   scanSubnet,
   upsertDevice,
   type HttpRequestOptions,
   type ProbeDependencies,
   type StoredDeviceConfig,
} from './discovery';
import type { FaikoutStatus } from './protocol';

const basicInfo = 'ret=OK,type=aircon,name=faikin,mac=02ABCDEF1234';

class FakeRequest extends EventEmitter {
   destroyed = false;
   inactivityTimeoutCalls = 0;
   private inactivityTimer: NodeJS.Timeout | undefined;
   private inactivityTimeoutMs = 0;
   private inactivityTimeoutListener: (() => void) | undefined;

   setTimeout(timeoutMs: number, listener: () => void): this {
      if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
      this.inactivityTimeoutMs = timeoutMs;
      this.inactivityTimeoutListener = listener;
      if (timeoutMs) {
         this.inactivityTimer = setTimeout(() => {
            this.inactivityTimeoutCalls++;
            listener();
         }, timeoutMs);
      }
      return this;
   }

   activity(): void {
      if (this.inactivityTimeoutListener) this.setTimeout(this.inactivityTimeoutMs, this.inactivityTimeoutListener);
   }

   destroy(error?: Error): this {
      this.destroyed = true;
      if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
      if (error) queueMicrotask(() => this.emit('error', error));
      return this;
   }

   end(): this {
      return this;
   }
}

function status(overrides: Partial<FaikoutStatus> = {}): FaikoutStatus {
   return { online: true, power: true, mode: 'C', temp: 22, fan: 'A', ...overrides };
}

function probeDependencies(overrides: Partial<ProbeDependencies> = {}): ProbeDependencies & { requests: HttpRequestOptions[]; stops: number[] } {
   const requests: HttpRequestOptions[] = [];
   const stops: number[] = [];
   return {
      httpGet: async options => {
         requests.push(options);
         return { statusCode: 200, body: basicInfo };
      },
      createClient: () => ({
         requestStatus: async () => status({ hum: 45, outside: 12 }),
         stop: () => stops.push(1),
      }),
      requests,
      stops,
      ...overrides,
   };
}

test('probe fetches basic info before one native status request', async () => {
   const events: string[] = [];
   const dependencies = probeDependencies({
      httpGet: async options => {
         events.push(`http:${options.hostname}`);
         return { statusCode: 200, body: basicInfo };
      },
      createClient: () => ({
         requestStatus: async () => { events.push('status'); return status(); },
         stop: () => events.push('stop'),
      }),
   });

   await probeFaikout('192.0.2.103', dependencies);
   assert.deepEqual(events, ['http:192.0.2.103', 'status', 'stop']);
});

test('probe uses the constrained HTTP request shape and normalizes successful discovery', async () => {
   const dependencies = probeDependencies();
   assert.deepEqual(await probeFaikout('192.0.2.103', dependencies), {
      name: 'Faikout EF1234', ip: '192.0.2.103', mac: '02abcdef1234', hasHumidity: true, hasOutdoorTemperature: true,
   });
   assert.deepEqual(dependencies.requests, [{ method: 'GET', hostname: '192.0.2.103', port: 80, path: '/common/basic_info', timeoutMs: 3_000 }]);
});

test('default basic info request has a fixed deadline despite active data and safely ignores late events', async () => {
   const originalRequest = http.request;
   const request = new FakeRequest();
   const response = new EventEmitter() as EventEmitter & { statusCode?: number; destroyed?: boolean; destroy: () => void };
   response.statusCode = 200;
   response.destroyed = false;
   response.destroy = () => { response.destroyed = true; };
   Object.defineProperty(http, 'request', {
      configurable: true,
      value: (_options: unknown, callback: (incoming: typeof response) => void) => {
         queueMicrotask(() => callback(response));
         return request;
      },
   });

   const started = Date.now();
   const chunks = setInterval(() => {
      response.emit('data', 'x');
      request.activity();
   }, 25);
   let deadline: NodeJS.Timeout | undefined;
   try {
      const result = await Promise.race([
         probeFaikout('192.0.2.103', { createClient: () => { throw new Error('native status must not start'); } }),
         new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error('basic info exceeded its fixed deadline')), 3_500); }),
      ]);
      assert.equal(result, null);
      assert.ok(Date.now() - started >= 2_900);
      assert.equal(request.inactivityTimeoutCalls, 0);
      assert.equal(request.destroyed, true);
      assert.equal(response.destroyed, true);
      assert.doesNotThrow(() => {
         response.emit('data', 'ignored');
         response.emit('end');
         request.emit('error', new Error('late request error'));
         request.emit('error', new Error('duplicate request error'));
         response.emit('error', new Error('late response error'));
         response.emit('error', new Error('duplicate response error'));
      });
   } finally {
      clearInterval(chunks);
      if (deadline) clearTimeout(deadline);
      Object.defineProperty(http, 'request', { configurable: true, value: originalRequest });
   }
});

test('probe uses a trimmed meaningful reported name but defaults generic or blank names', async () => {
   for (const [reported, expected] of [['  Living Room  ', 'Living Room'], ['faikout', 'Faikout EF1234'], ['', 'Faikout EF1234'], ['   ', 'Faikout EF1234']] as const) {
      const dependencies = probeDependencies({ httpGet: async () => ({ statusCode: 200, body: `ret=OK,type=aircon,name=${reported},mac=02ABCDEF1234` }) });
      assert.equal((await probeFaikout('192.0.2.103', dependencies))?.name, expected);
   }
});

test('probe displays generic-name MAC suffixes in uppercase while storing MAC lowercase', async () => {
   const dependencies = probeDependencies({ httpGet: async () => ({ statusCode: 200, body: 'ret=OK,type=aircon,name=faikin,mac=001122AABBCC' }) });
   assert.deepEqual(await probeFaikout('192.0.2.103', dependencies), {
      name: 'Faikout AABBCC', ip: '192.0.2.103', mac: '001122aabbcc', hasHumidity: true, hasOutdoorTemperature: true,
   });
});

test('probe rejects noncanonical IPv4 before calling dependencies', async () => {
   for (const ip of ['192.0.2', '192.00.2.3', '192.0.2.256', ' 192.0.2.3', '192.0.2.3 ', 'host', 'http://192.0.2.3', '192.0.2.3:80', '::1']) {
      let called = false;
      await assert.rejects(probeFaikout(ip, probeDependencies({ httpGet: async () => { called = true; throw new Error('called'); } })), /canonical IPv4/);
      assert.equal(called, false, ip);
   }
});

test('probe rejects non-string IP objects without coercion before calling dependencies', async () => {
   for (const ip of [{ toString: () => '192.0.2.103' }, { toString: () => '192.0.2.103', split: () => ['192', '0', '2', '103'] }]) {
      let httpCalls = 0;
      let clientCalls = 0;
      const dependencies = probeDependencies({
         httpGet: async () => { httpCalls++; return { statusCode: 200, body: basicInfo }; },
         createClient: () => { clientCalls++; return { requestStatus: async () => status(), stop: () => {} }; },
      });
      await assert.rejects(probeFaikout(ip as unknown as string, dependencies), /canonical IPv4/);
      assert.equal(httpCalls, 0);
      assert.equal(clientCalls, 0);
   }
});

test('probe returns null for HTTP failures, bad identity, offline status, and status failure while stopping the client', async () => {
   const cases: Array<Partial<ProbeDependencies>> = [
      { httpGet: async () => { throw new Error('timeout'); } },
      { httpGet: async () => ({ statusCode: 500, body: basicInfo }) },
      { httpGet: async () => ({ statusCode: 200, body: 'ret=NO,mac=02ABCDEF1234' }) },
      { httpGet: async () => ({ statusCode: 200, body: 'ret=OK,type=adapter,mac=02ABCDEF1234' }) },
      { httpGet: async () => ({ statusCode: 200, body: 'x'.repeat(4097) }) },
      { createClient: () => ({ requestStatus: async () => status({ online: false }), stop: () => {} }) },
      { createClient: () => ({ requestStatus: async () => { throw new Error('status failed'); }, stop: () => {} }) },
   ];
   for (const overrides of cases) {
      const dependencies = probeDependencies(overrides);
      assert.equal(await probeFaikout('192.0.2.103', dependencies), null);
      if (!overrides.httpGet && dependencies.createClient !== overrides.createClient) {
         assert.equal(dependencies.stops.length, 1);
      }
   }
});

test('probe does not invent capabilities from absent telemetry', async () => {
   const dependencies = probeDependencies({ createClient: () => ({ requestStatus: async () => status(), stop: () => {} }) });
   assert.deepEqual(await probeFaikout('192.0.2.103', dependencies), {
      name: 'Faikout EF1234', ip: '192.0.2.103', mac: '02abcdef1234', hasHumidity: false, hasOutdoorTemperature: false,
   });
});

test('scan validates prefixes before probing', async () => {
   for (const subnet of ['AUTO', '192.0.2.0', '10.2', '192.00.2', '192.0.256', ' 192.0.2', '192.0.2 ', '192.0.2/24', 'host', '::1']) {
      let called = false;
      await assert.rejects(scanSubnet(subnet, { probe: async () => { called = true; return null; } }), /canonical IPv4 prefix/);
      assert.equal(called, false, subnet);
   }
});

test('scan probes 254 hosts in ascending order, limits concurrency to 20, and orders out-of-order results', async () => {
   const requested: string[] = [];
   const pending: Array<{ ip: string; resolve: (value: any) => void }> = [];
   let active = 0;
   let maximum = 0;
   const result = scanSubnet('192.0.2', { probe: ip => new Promise(resolve => {
      requested.push(ip); active++; maximum = Math.max(maximum, active);
      pending.push({ ip, resolve: value => { active--; resolve(value); } });
   }) });
   await Promise.resolve();
   for (let resolved = 0; resolved < 254;) {
      if (!pending.length) {
         await Promise.resolve();
         continue;
      }
      const next = pending.pop()!;
      next.resolve(next.ip.endsWith('.2') || next.ip.endsWith('.23') ? { name: next.ip, ip: next.ip, mac: `0000000000${next.ip.endsWith('.2') ? '02' : '23'}`, hasHumidity: false, hasOutdoorTemperature: false } : null);
      resolved++;
      await Promise.resolve();
   }
   assert.deepEqual((await result).map(device => device.ip), ['192.0.2.2', '192.0.2.23']);
   assert.equal(requested.length, 254);
   assert.equal(requested[0], '192.0.2.1');
   assert.equal(requested.at(-1), '192.0.2.254');
   assert.equal(maximum, 20);
});

test('scan treats an individual rejected probe as absent', async () => {
   const found = await scanSubnet('192.0.2', { probe: async ip => {
      if (ip.endsWith('.1')) throw new Error('no route');
      return ip.endsWith('.2') ? { name: 'Found', ip, mac: '001122334455', hasHumidity: false, hasOutdoorTemperature: false } : null;
   } });
   assert.deepEqual(found.map(device => device.ip), ['192.0.2.2']);
});

test('upsert matches normalized MAC, preserves user name, makes capabilities sticky, and does not mutate inputs', () => {
   const devices: StoredDeviceConfig[] = [{ name: 'Bedroom', ip: '192.0.2.3', mac: '02ABCDEF1234', hasHumidity: true, hasOutdoorTemperature: false }];
   const result = upsertDevice(devices, { name: 'Faikout EF1234', ip: '192.0.2.4', mac: '02abcdef1234', hasHumidity: false, hasOutdoorTemperature: true });
   assert.equal(result.kind, 'updated');
   assert.deepEqual(result.device, { name: 'Bedroom', ip: '192.0.2.4', mac: '02abcdef1234', hasHumidity: true, hasOutdoorTemperature: true });
   assert.deepEqual(devices, [{ name: 'Bedroom', ip: '192.0.2.3', mac: '02ABCDEF1234', hasHumidity: true, hasOutdoorTemperature: false }]);
});

test('upsert creates, remains unchanged for an effective match, and rejects invalid discovered storage fields', () => {
   const discovered = { name: 'Office', ip: '192.0.2.3', mac: '02ABCDEF1234', hasHumidity: false, hasOutdoorTemperature: false };
   const created = upsertDevice([], discovered);
   assert.equal(created.kind, 'created');
   assert.equal(created.device.mac, '02abcdef1234');
   assert.equal(upsertDevice(created.devices, { ...created.device }).kind, 'unchanged');
   assert.throws(() => upsertDevice([], { ...discovered, ip: 'bad' }), /canonical IPv4/);
   assert.throws(() => upsertDevice([], { ...discovered, mac: 'bad' }), /MAC/);
});

test('upsert collapses duplicate MAC records at their first position and merges their stable capabilities', () => {
   const devices: StoredDeviceConfig[] = [
      { name: 'Unrelated first', ip: '192.0.2.1', mac: '001122334401', hasHumidity: false, hasOutdoorTemperature: false },
      { name: 'First user name', ip: '192.0.2.2', mac: '02ABCDEF1234', hasHumidity: true, hasOutdoorTemperature: false },
      { name: 'Later user name', ip: '192.0.2.3', mac: '02abcdef1234', hasHumidity: false, hasOutdoorTemperature: true },
      { name: 'Unrelated last', ip: '192.0.2.4', mac: '001122334404', hasHumidity: false, hasOutdoorTemperature: false },
   ];
   const result = upsertDevice(devices, { name: 'Discovered', ip: '192.0.2.99', mac: '02ABCDEF1234', hasHumidity: false, hasOutdoorTemperature: false });
   assert.equal(result.kind, 'updated');
   assert.deepEqual(result.devices, [
      { name: 'Unrelated first', ip: '192.0.2.1', mac: '001122334401', hasHumidity: false, hasOutdoorTemperature: false },
      { name: 'First user name', ip: '192.0.2.99', mac: '02abcdef1234', hasHumidity: true, hasOutdoorTemperature: true },
      { name: 'Unrelated last', ip: '192.0.2.4', mac: '001122334404', hasHumidity: false, hasOutdoorTemperature: false },
   ]);
   assert.notStrictEqual(result.devices[0], devices[0]);
   assert.deepEqual(devices[2], { name: 'Later user name', ip: '192.0.2.3', mac: '02abcdef1234', hasHumidity: false, hasOutdoorTemperature: true });
});

test('upsert rejects invalid device collections and malformed stored records without coercion', () => {
   const discovered = { name: 'Office', ip: '192.0.2.3', mac: '02abcdef1234', hasHumidity: false, hasOutdoorTemperature: false };
   for (const devices of [null, {}, 'devices'] as unknown[]) {
      assert.throws(() => upsertDevice(devices as StoredDeviceConfig[], discovered), /Device collection/);
   }
   assert.throws(() => upsertDevice(new Array<StoredDeviceConfig>(1), discovered), /Stored device/);
   const valid = { name: 'Existing', ip: '192.0.2.2', mac: '001122334455', hasHumidity: false, hasOutdoorTemperature: false };
   for (const malformed of [
      null,
      'record',
      { ...valid, name: '' },
      { ...valid, name: 1 },
      { ...valid, ip: 'bad' },
      { ...valid, ip: 1 },
      { ...valid, mac: 'bad' },
      { ...valid, mac: { toString: () => '001122334455' } },
      { ...valid, hasHumidity: 'false' },
      { ...valid, hasOutdoorTemperature: null },
   ]) {
      assert.throws(() => upsertDevice([malformed] as StoredDeviceConfig[], discovered), /Stored device/);
   }
});

test('upsert normalizes valid existing MACs and clones untouched entries', () => {
   const devices: StoredDeviceConfig[] = [{ name: 'Existing', ip: '192.0.2.2', mac: '001122AABBCC', hasHumidity: false, hasOutdoorTemperature: false }];
   const result = upsertDevice(devices, { name: 'Discovered', ip: '192.0.2.2', mac: '001122aabbcc', hasHumidity: false, hasOutdoorTemperature: false });
   assert.equal(result.kind, 'updated');
   assert.equal(result.devices[0].mac, '001122aabbcc');
   assert.notStrictEqual(result.devices[0], devices[0]);
});
