import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocketServer } from 'ws';

import liveStatus from './fixtures/live-status.json';
import { FaikoutClient } from './client';
import { parseStatus } from './protocol';

class FakeTimers {
   private nextId = 1;
   private now = 0;
   private callbacks = new Map<number, { at: number; callback: () => void }>();

   setTimeout = (callback: () => void, delay: number): number => {
      const id = this.nextId++;
      this.callbacks.set(id, { at: this.now + delay, callback });
      return id;
   };

   clearTimeout = (id: number): void => {
      this.callbacks.delete(id);
   };

   advance(delay: number): void {
      const deadline = this.now + delay;
      for (;;) {
         const next = [...this.callbacks.entries()]
            .filter(([, timer]) => timer.at <= deadline)
            .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
         if (!next) {
            break;
         }
         this.callbacks.delete(next[0]);
         this.now = next[1].at;
         next[1].callback();
      }
      this.now = deadline;
   }

   count(): number {
      return this.callbacks.size;
   }
}

class FakeSocket {
   readonly sent: unknown[] = [];
   closeCount = 0;
   private listeners = new Map<string, Array<(...args: any[]) => void>>();

   constructor(readonly url: string, private readonly sendFailure?: Error) {}

   on(event: string, listener: (...args: any[]) => void): this {
      const listeners = this.listeners.get(event) ?? [];
      listeners.push(listener);
      this.listeners.set(event, listeners);
      return this;
   }

   send(data: unknown): void {
      if (this.sendFailure) {
         throw this.sendFailure;
      }
      this.sent.push(data);
   }

   close(): void {
      this.closeCount++;
   }

   open(): void { this.emit('open'); }
   receive(value: unknown): void { this.emit('message', value); }
   fail(error: Error): void { this.emit('error', error); }
   remoteClose(): void { this.emit('close'); }

   private emit(event: string, ...args: any[]): void {
      for (const listener of this.listeners.get(event) ?? []) {
         listener(...args);
      }
   }
}

const tick = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); };

function setup(overrides: Partial<ConstructorParameters<typeof FaikoutClient>[0]> = {}) {
   const timers = new FakeTimers();
   const sockets: FakeSocket[] = [];
   const statuses: unknown[] = [];
   const connections: boolean[] = [];
   const client = new FaikoutClient({
      ip: '192.0.2.10',
      pollingIntervalMs: 100,
      requestTimeoutMs: 50,
      reconnectDelayMs: 25,
      timers,
      socketFactory: url => {
         const socket = new FakeSocket(url);
         sockets.push(socket);
         return socket;
      },
      onStatus: status => statuses.push(status),
      onConnectionChange: online => connections.push(online),
      ...overrides,
   });
   return { client, timers, sockets, statuses, connections };
}

test('requestStatus opens one status socket and sends an empty request', async () => {
   const { client, sockets } = setup();
   const request = client.requestStatus();
   assert.equal(sockets.length, 1);
   assert.equal(sockets[0].url, 'ws://192.0.2.10/status');
   assert.deepEqual(sockets[0].sent, []);
   sockets[0].open();
   assert.deepEqual(sockets[0].sent, ['']);
   sockets[0].receive(liveStatus);
   await request;
});

test('sendControl sends JSON control payload', async () => {
   const { client, sockets } = setup();
   const request = client.sendControl({ power: true });
   sockets[0].open();
   assert.deepEqual(sockets[0].sent, ['{"power":true}']);
   sockets[0].receive({ ...liveStatus, power: true });
   await request;
});

test('sendControl resolves only after a matching status confirmation', async () => {
   const { client, sockets } = setup();
   const request = client.sendControl({ power: true, mode: 'C', temp: 21.26, fan: '3' });
   sockets[0].open();
   sockets[0].receive({ ...liveStatus, power: true, mode: 'C', temp: 21.5, fan: '3' });
   await request;
});

test('sendControl rejects confirmations that contradict requested fields', async t => {
   const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['power', { power: true }, { power: false }],
      ['mode', { mode: 'C' }, { mode: 'H' }],
      ['temp', { temp: 21.26 }, { temp: 21 }],
      ['fan', { fan: '3' }, { fan: 'A' }],
   ];
   for (const [field, control, confirmation] of cases) {
      await t.test(field, async () => {
         const { client, sockets, statuses } = setup();
         const status = { ...liveStatus, ...confirmation };
         const request = client.sendControl(control as never);
         sockets[0].open();
         sockets[0].receive(status);
         await assert.rejects(request, new RegExp(`confirmation.*${field}`, 'i'));
         assert.deepEqual(statuses, [parseStatus(status)]);
      });
   }
});

test('offline command confirmation delivers status before rejecting the command', async () => {
   const events: string[] = [];
   const { client, sockets } = setup({ onStatus: () => events.push('status') });
   const request = client.sendControl({ power: false });
   void request.catch(() => events.push('reject'));
   sockets[0].open();
   sockets[0].receive({ ...liveStatus, online: false });
   await assert.rejects(request, /offline/i);
   assert.deepEqual(events, ['status', 'reject']);
});

test('confirmation rejection does not block queued work', async () => {
   const { client, sockets } = setup();
   const rejected = client.sendControl({ power: true });
   const queued = client.requestStatus();
   sockets[0].open();
   sockets[0].receive(liveStatus);
   await assert.rejects(rejected, /confirmation.*power/i);
   assert.deepEqual(sockets[0].sent, ['{"power":true}', '']);
   sockets[0].receive(liveStatus);
   await queued;
});

test('valid status resolves, delivers status, and reports logical online once', async () => {
   const { client, sockets, statuses, connections } = setup();
   const request = client.requestStatus();
   sockets[0].open();
   sockets[0].receive(liveStatus);
   assert.deepEqual(await request, parseStatus(liveStatus));
   assert.deepEqual(statuses, [parseStatus(liveStatus)]);
   assert.deepEqual(connections, [true]);
});

test('onStatus can stop the client without stale online state or scheduled work', async () => {
   let client: FaikoutClient;
   const { sockets, timers, connections } = setup({ onStatus: () => client.stop() });
   client = new FaikoutClient({
      ip: '192.0.2.10',
      pollingIntervalMs: 100,
      requestTimeoutMs: 50,
      reconnectDelayMs: 25,
      timers,
      socketFactory: url => {
         const socket = new FakeSocket(url);
         sockets.push(socket);
         return socket;
      },
      onStatus: () => client.stop(),
      onConnectionChange: online => connections.push(online),
   });
   const request = client.requestStatus();
   client.start();
   sockets[0].open();
   sockets[0].receive(liveStatus);
   await request;
   assert.equal(sockets[0].closeCount, 1);
   assert.equal(timers.count(), 0);
   assert.deepEqual(connections, [true, false]);
   timers.advance(1000);
   assert.equal(sockets.length, 1);
});

test('concurrent requests serialize on the same socket', async () => {
   const { client, sockets } = setup();
   const first = client.requestStatus();
   const second = client.sendControl({ power: true });
   sockets[0].open();
   assert.deepEqual(sockets[0].sent, ['']);
   sockets[0].receive(liveStatus);
   await first;
   assert.deepEqual(sockets[0].sent, ['', '{"power":true}']);
   sockets[0].receive({ ...liveStatus, power: true });
   await second;
});

test('malformed reply takes the transport-failure path and preserves queued work', async () => {
   const { client, timers, sockets, statuses, connections } = setup();
   client.start();
   sockets[0].open();
   sockets[0].receive(liveStatus);
   await tick();
   const first = client.requestStatus();
   const second = client.requestStatus();
   assert.deepEqual(sockets[0].sent, ['', '']);
   sockets[0].receive('{');
   await assert.rejects(first, /JSON/);
   assert.equal(sockets[0].closeCount, 1);
   assert.deepEqual(statuses, [parseStatus(liveStatus)]);
   assert.deepEqual(connections, [true, false]);
   assert.equal(sockets.length, 1);
   timers.advance(24);
   assert.equal(sockets.length, 1);
   timers.advance(1);
   assert.equal(sockets.length, 2);
   sockets[0].receive(liveStatus);
   sockets[1].open();
   assert.deepEqual(sockets[1].sent, ['']);
   sockets[1].receive(liveStatus);
   await second;
   assert.deepEqual(connections, [true, false, true]);
   sockets[0].fail(new Error('late error'));
   sockets[0].remoteClose();
   assert.deepEqual(connections, [true, false, true]);
   client.stop();
});

test('close rejects pending request and duplicate transport loss stays offline once', async () => {
   const { client, sockets, connections } = setup();
   const request = client.requestStatus();
   sockets[0].open();
   sockets[0].remoteClose();
   sockets[0].fail(new Error('late error'));
   sockets[0].remoteClose();
   await assert.rejects(request, /closed/);
   assert.deepEqual(connections, [false]);
});

test('timeout discards socket and later request cannot receive its late reply', async () => {
   const { client, timers, sockets } = setup();
   const first = client.requestStatus();
   sockets[0].open();
   timers.advance(50);
   await assert.rejects(first, /timed out/);
   assert.equal(sockets[0].closeCount, 1);
   const second = client.requestStatus();
   assert.equal(sockets.length, 2);
   sockets[0].receive(liveStatus);
   sockets[1].open();
   sockets[1].receive(liveStatus);
   await second;
});

test('timeout after online reports offline and reconnects after its delay', async () => {
   const { client, timers, sockets, connections } = setup();
   client.start();
   sockets[0].open();
   sockets[0].receive(liveStatus);
   await tick();
   const request = client.requestStatus();
   assert.deepEqual(sockets[0].sent, ['', '']);
   timers.advance(50);
   await assert.rejects(request, /timed out/);
   assert.equal(sockets[0].closeCount, 1);
   assert.deepEqual(connections, [true, false]);
   timers.advance(24);
   assert.equal(sockets.length, 1);
   timers.advance(1);
   assert.equal(sockets.length, 2);
   sockets[1].open();
   assert.deepEqual(sockets[1].sent, ['']);
   sockets[1].receive(liveStatus);
   client.stop();
});

test('default WebSocket limits oversized received frames and uses transport-failure cleanup', async t => {
   const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
   const listening = new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
   });
   let client: FaikoutClient | undefined;
   t.after(async () => {
      client?.stop();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
   });

   const oversizedStatus = JSON.stringify({ ...liveStatus, padding: 'x'.repeat(64 * 1024) });
   assert.ok(Buffer.byteLength(oversizedStatus) > 64 * 1024);
   let connectionCount = 0;
   const disconnected = new Promise<void>(resolve => {
      server.on('connection', socket => {
         connectionCount++;
         socket.once('close', resolve);
         socket.on('message', () => socket.send(oversizedStatus));
      });
   });
   await listening;
   const address = server.address();
   assert.ok(address && typeof address !== 'string');
   const timers = new FakeTimers();
   const connections: boolean[] = [];
   client = new FaikoutClient({
      ip: `127.0.0.1:${address.port}`,
      pollingIntervalMs: 100,
      requestTimeoutMs: 50,
      reconnectDelayMs: 25,
      timers,
      onConnectionChange: online => connections.push(online),
   });
   const request = client.requestStatus();
   client.start();
   await assert.rejects(request, /payload/i);
   await disconnected;
   assert.equal(connectionCount, 1);
   assert.deepEqual(connections, [false]);
   assert.equal(timers.count(), 1);
});

test('send failure after online reports offline and reconnects after its delay', async () => {
   let failSend = false;
   const created: FakeSocket[] = [];
   const { client, timers, connections } = setup({ socketFactory: url => {
      const socket = new FakeSocket(url);
      const send = socket.send.bind(socket);
      socket.send = data => {
         if (failSend) throw new Error('send failed');
         send(data);
      };
      created.push(socket);
      return socket;
   } });
   client.start();
   created[0].open();
   created[0].receive(liveStatus);
   await tick();
   failSend = true;
   const request = client.requestStatus();
   await assert.rejects(request, /send failed/);
   assert.equal(created[0].closeCount, 1);
   assert.deepEqual(connections, [true, false]);
   timers.advance(24);
   assert.equal(created.length, 1);
   failSend = false;
   timers.advance(1);
   assert.equal(created.length, 2);
   created[1].open();
   assert.deepEqual(created[1].sent, ['']);
   created[1].receive(liveStatus);
   client.stop();
});

test('start polls immediately without overlapping queued polls', async () => {
   const { client, timers, sockets } = setup();
   client.start();
   assert.equal(sockets.length, 1);
   sockets[0].open();
   timers.advance(49);
   assert.deepEqual(sockets[0].sent, ['']);
   sockets[0].receive(liveStatus);
   await tick();
   await tick();
   timers.advance(100);
   assert.deepEqual(sockets[0].sent, ['', '']);
   client.stop();
});

test('stop clears timers, closes socket, prevents work, and is idempotent', async () => {
   const { client, timers, sockets } = setup();
   client.start();
   sockets[0].open();
   assert.ok(timers.count() > 0);
   client.stop();
   client.stop();
   assert.equal(sockets[0].closeCount, 1);
   assert.equal(timers.count(), 0);
   timers.advance(1000);
   assert.equal(sockets.length, 1);
});

test('unexpected close reconnects only after delay and returns online after status', async () => {
   const { client, timers, sockets, connections } = setup();
   client.start();
   sockets[0].open();
   sockets[0].receive(liveStatus);
   await tick();
   sockets[0].remoteClose();
   assert.deepEqual(connections, [true, false]);
   timers.advance(24);
   assert.equal(sockets.length, 1);
   timers.advance(1);
   assert.equal(sockets.length, 2);
   sockets[1].open();
   sockets[1].receive(liveStatus);
   await tick();
   assert.deepEqual(connections, [true, false, true]);
   client.stop();
});

test('reconnect drains caller work that was queued when the socket closed', async () => {
   const { client, timers, sockets } = setup();
   const active = client.requestStatus();
   const queued = client.sendControl({ power: true });
   client.start();
   assert.equal(sockets.length, 1);
   sockets[0].open();
   assert.deepEqual(sockets[0].sent, ['']);
   sockets[0].remoteClose();
   await assert.rejects(active, /closed/);
   timers.advance(24);
   assert.equal(sockets.length, 1);
   timers.advance(1);
   assert.equal(sockets.length, 2);
   sockets[1].open();
   assert.deepEqual(sockets[1].sent, ['{"power":true}']);
   sockets[1].receive({ ...liveStatus, power: true });
   await queued;
   assert.equal(timers.count(), 1);
   timers.advance(100);
   assert.deepEqual(sockets[1].sent, ['{"power":true}', '']);
   sockets[1].receive(liveStatus);
   client.stop();
});

test('caller work queued before start resumes periodic polling after it drains', async () => {
   const { client, timers, sockets } = setup();
   const control = client.sendControl({ power: true });
   const status = client.requestStatus();
   client.start();
   sockets[0].open();
   assert.deepEqual(sockets[0].sent, ['{"power":true}']);
   sockets[0].receive({ ...liveStatus, power: true });
   await control;
   assert.deepEqual(sockets[0].sent, ['{"power":true}', '']);
   sockets[0].receive(liveStatus);
   await status;
   assert.equal(timers.count(), 1);
   timers.advance(100);
   assert.deepEqual(sockets[0].sent, ['{"power":true}', '', '']);
   sockets[0].receive(liveStatus);
   client.stop();
});

test('onStatus exceptions do not prevent request settlement or queued work', async () => {
   const { client, sockets } = setup({ onStatus: () => { throw new Error('status callback failed'); } });
   const first = client.requestStatus();
   const second = client.requestStatus();
   let firstSettled = false;
   let secondSettled = false;
   void first.then(() => { firstSettled = true; });
   void second.then(() => { secondSettled = true; });
   sockets[0].open();
   assert.doesNotThrow(() => sockets[0].receive(liveStatus));
   await tick();
   assert.equal(firstSettled, true);
   assert.deepEqual(sockets[0].sent, ['', '']);
   assert.doesNotThrow(() => sockets[0].receive(liveStatus));
   await tick();
   assert.equal(secondSettled, true);
   client.stop();
});

test('onConnectionChange exceptions do not prevent request settlement or queued work', async () => {
   const { client, sockets } = setup({ onConnectionChange: () => { throw new Error('connection callback failed'); } });
   const first = client.requestStatus();
   const second = client.requestStatus();
   client.start();
   let firstSettled = false;
   let secondSettled = false;
   void first.then(() => { firstSettled = true; });
   void second.then(() => { secondSettled = true; });
   sockets[0].open();
   assert.doesNotThrow(() => sockets[0].receive(liveStatus));
   await tick();
   assert.equal(firstSettled, true);
   assert.deepEqual(sockets[0].sent, ['', '']);
   assert.doesNotThrow(() => sockets[0].receive(liveStatus));
   await tick();
   assert.equal(secondSettled, true);
   client.stop();
});

test('sendControl rejects empty effective controls', async () => {
   const { client } = setup();
   await assert.rejects(client.sendControl({}), /empty/);
   await assert.rejects(client.sendControl({ power: undefined }), /empty/);
});

test('sendControl rejects invalid runtime controls without throwing synchronously', async () => {
   const { client } = setup();
   for (const value of [
      null,
      [],
      'power',
      { unknown: true },
      { power: () => true },
      { temp: Number.POSITIVE_INFINITY },
      { power: 'true' },
      { mode: 'X' },
      { fan: 'X' },
      { power: undefined, mode: undefined },
   ]) {
      let request!: Promise<unknown>;
      assert.doesNotThrow(() => {
         request = client.sendControl(value as never);
      });
      await assert.rejects(request, /control|power|mode|temp|fan|empty|plain|unknown/i);
   }
});

test('updateIp closes old socket and later connection uses new URL', async () => {
   const { client, sockets } = setup();
   const first = client.requestStatus();
   sockets[0].open();
   client.updateIp('198.51.100.7');
   await assert.rejects(first, /closed/);
   const second = client.requestStatus();
   assert.equal(sockets[0].closeCount, 1);
   assert.equal(sockets[1].url, 'ws://198.51.100.7/status');
   sockets[1].open();
   sockets[1].receive(liveStatus);
   await second;
});

test('updatePollingInterval uses new positive interval without overlap', async () => {
   const { client, timers, sockets } = setup();
   assert.throws(() => client.updatePollingInterval(0), /positive/);
   client.start();
   sockets[0].open();
   sockets[0].receive(liveStatus);
   await tick();
   client.updatePollingInterval(25);
   timers.advance(24);
   assert.equal(sockets[0].sent.length, 1);
   timers.advance(1);
   assert.equal(sockets[0].sent.length, 2);
   client.stop();
});

test('synchronous factory and send errors reject without poisoning later work', async () => {
   let calls = 0;
   const { client, sockets } = setup({ socketFactory: url => {
      calls++;
      if (calls === 1) throw new Error('factory failed');
      const socket = new FakeSocket(url, calls === 2 ? new Error('send failed') : undefined);
      sockets.push(socket);
      return socket;
   } });
   await assert.rejects(client.requestStatus(), /factory failed/);
   const sendFailure = client.requestStatus();
   sockets[0].open();
   await assert.rejects(sendFailure, /send failed/);
   const success = client.requestStatus();
   sockets[1].open();
   sockets[1].receive(liveStatus);
   await success;
});

test('native offline status is delivered and reported offline', async () => {
   const { client, sockets, statuses, connections } = setup();
   const request = client.requestStatus();
   sockets[0].open();
   const offline = { ...liveStatus, online: false };
   sockets[0].receive(offline);
   assert.deepEqual(await request, parseStatus(offline));
   assert.deepEqual(statuses, [parseStatus(offline)]);
   assert.deepEqual(connections, [false]);
});
