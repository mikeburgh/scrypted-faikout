import WebSocket from 'ws';

import { normalizeTemperature, parseStatus, type FaikoutControl, type FaikoutStatus } from './protocol';

export interface SocketLike {
   on(event: string, listener: (...args: any[]) => void): unknown;
   send(data: string): void;
   close(): void;
}

export interface TimerApi {
   setTimeout(callback: () => void, delayMs: number): unknown;
   clearTimeout(handle: unknown): void;
}

export interface FaikoutClientOptions {
   ip: string;
   pollingIntervalMs: number;
   requestTimeoutMs?: number;
   reconnectDelayMs?: number;
   socketFactory?: (url: string) => SocketLike;
   timers?: TimerApi;
   onStatus?: (status: FaikoutStatus) => void;
   onConnectionChange?: (online: boolean) => void;
}

interface Request {
   payload: string;
   expected?: FaikoutControl;
   resolve: (status: FaikoutStatus) => void;
   reject: (error: Error) => void;
   timeout?: unknown;
}

interface SerializedControl {
   payload: string;
   expected: FaikoutControl;
}

const defaultTimers: TimerApi = {
   setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
   clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class FaikoutClient {
   private ip: string;
   private pollingIntervalMs: number;
   private readonly requestTimeoutMs: number;
   private readonly reconnectDelayMs: number;
   private readonly socketFactory: (url: string) => SocketLike;
   private readonly timers: TimerApi;
   private readonly onStatus?: (status: FaikoutStatus) => void;
   private readonly onConnectionChange?: (online: boolean) => void;
   private socket?: SocketLike;
   private socketOpen = false;
   private active?: Request;
   private readonly queued: Request[] = [];
   private started = false;
   private reconnecting = false;
   private pollTimer?: unknown;
   private reconnectTimer?: unknown;
   private online?: boolean;

   constructor(options: FaikoutClientOptions) {
      this.ip = options.ip;
      this.pollingIntervalMs = positive(options.pollingIntervalMs, 'Polling interval');
      this.requestTimeoutMs = positive(options.requestTimeoutMs ?? 10_000, 'Request timeout');
      this.reconnectDelayMs = positive(options.reconnectDelayMs ?? 1_000, 'Reconnect delay');
      this.socketFactory = options.socketFactory ?? (url => new WebSocket(url, { maxPayload: 64 * 1024 }));
      this.timers = options.timers ?? defaultTimers;
      this.onStatus = options.onStatus;
      this.onConnectionChange = options.onConnectionChange;
   }

   start(): void {
      if (this.started) return;
      this.started = true;
      this.poll();
   }

   stop(): void {
      if (!this.started && !this.socket && !this.active && this.queued.length === 0) return;
      this.started = false;
      this.reconnecting = false;
      this.clearTimer('pollTimer');
      this.clearTimer('reconnectTimer');
      this.rejectActive(new Error('Client stopped'));
      while (this.queued.length) this.queued.shift()!.reject(new Error('Client stopped'));
      this.discardSocket();
      this.reportConnection(false);
   }

   requestStatus(): Promise<FaikoutStatus> {
      return this.enqueue('');
   }

   sendControl(control: FaikoutControl): Promise<FaikoutStatus> {
      try {
         const request = serializeControl(control);
         return request instanceof Error ? Promise.reject(request) : this.enqueue(request.payload, request.expected);
      } catch (error) {
         return Promise.reject(asError(error));
      }
   }

   updateIp(ip: string): void {
      if (ip === this.ip) return;
      this.ip = ip;
      this.rejectActive(new Error('Socket closed after IP update'));
      this.discardSocket();
      if (this.started) this.poll();
      this.drain();
   }

   updatePollingInterval(intervalMs: number): void {
      this.pollingIntervalMs = positive(intervalMs, 'Polling interval');
      if (this.started) {
         this.clearTimer('pollTimer');
         this.schedulePoll();
      }
   }

   private enqueue(payload: string, expected?: FaikoutControl): Promise<FaikoutStatus> {
      return new Promise((resolve, reject) => {
         this.queued.push({ payload, expected, resolve, reject });
         this.drain();
      });
   }

   private drain(): void {
      if (this.active || this.reconnecting) return;
      const request = this.queued.shift();
      if (!request) {
         this.schedulePoll();
         return;
      }
      this.active = request;
      request.timeout = this.timers.setTimeout(() => {
         if (this.active !== request) return;
         this.transportFailure(this.socket, new Error('Request timed out'));
      }, this.requestTimeoutMs);
      if (!this.socket && !this.createSocket()) return;
      if (this.socketOpen) this.sendActive();
   }

   private createSocket(): boolean {
      let socket: SocketLike;
      try {
         socket = this.socketFactory(`ws://${this.ip}/status`);
      } catch (error) {
         this.rejectActive(asError(error));
         this.drain();
         return false;
      }
      this.socket = socket;
      this.socketOpen = false;
      socket.on('open', () => {
         if (this.socket !== socket) return;
         this.socketOpen = true;
         this.sendActive();
      });
      socket.on('message', value => this.receive(socket, value));
      socket.on('close', () => this.lostSocket(socket, new Error('Socket closed')));
      socket.on('error', error => this.lostSocket(socket, asError(error)));
      return true;
   }

   private sendActive(): void {
      if (!this.socket || !this.socketOpen || !this.active) return;
      try {
         this.socket.send(this.active.payload);
      } catch (error) {
         this.transportFailure(this.socket, asError(error));
      }
   }

   private receive(socket: SocketLike, value: unknown): void {
      if (this.socket !== socket || !this.active) return;
      let status: FaikoutStatus;
      try {
         status = parseStatus(Buffer.isBuffer(value) ? value.toString() : value);
      } catch (error) {
         this.transportFailure(socket, asError(error));
         return;
      }
      const request = this.active;
      this.clearRequestTimer(request);
      this.active = undefined;
      this.reportConnection(status.online);
      try {
         this.onStatus?.(status);
      } catch {}
      const confirmationError = commandConfirmationError(request.expected, status);
      if (confirmationError) {
         request.reject(confirmationError);
      } else {
         request.resolve(status);
      }
      this.drain();
   }

   private lostSocket(socket: SocketLike, error: Error): void {
      this.transportFailure(socket, error);
   }

   private transportFailure(socket: SocketLike | undefined, error: Error): void {
      if (socket && this.socket !== socket) return;
      const current = this.socket;
      this.socket = undefined;
      this.socketOpen = false;
      if (current) current.close();
      this.rejectActive(error);
      this.reportConnection(false);
      if (this.started) {
         this.scheduleReconnect();
      } else {
         this.drain();
      }
   }

   private rejectActive(error: Error): void {
      const request = this.active;
      if (!request) return;
      this.clearRequestTimer(request);
      this.active = undefined;
      request.reject(error);
   }

   private discardSocket(): void {
      const socket = this.socket;
      this.socket = undefined;
      this.socketOpen = false;
      if (socket) socket.close();
   }

   private poll(): void {
      if (!this.started || this.active || this.queued.length || this.reconnecting) return;
      void this.requestStatus().catch(() => {}).finally(() => this.schedulePoll());
   }

   private schedulePoll(): void {
      if (!this.started || this.reconnecting || this.pollTimer !== undefined) return;
      this.pollTimer = this.timers.setTimeout(() => {
         this.pollTimer = undefined;
         this.poll();
      }, this.pollingIntervalMs);
   }

   private scheduleReconnect(): void {
      if (this.reconnectTimer !== undefined) return;
      this.reconnecting = true;
      this.reconnectTimer = this.timers.setTimeout(() => {
         this.reconnectTimer = undefined;
         this.reconnecting = false;
         if (this.queued.length) {
            this.drain();
         } else {
            this.poll();
         }
      }, this.reconnectDelayMs);
   }

   private clearRequestTimer(request: Request): void {
      if (request.timeout !== undefined) this.timers.clearTimeout(request.timeout);
      request.timeout = undefined;
   }

   private clearTimer(name: 'pollTimer' | 'reconnectTimer'): void {
      const timer = this[name];
      if (timer !== undefined) this.timers.clearTimeout(timer);
      this[name] = undefined;
   }

   private reportConnection(online: boolean): void {
      if (this.online === online) return;
      this.online = online;
      try {
         this.onConnectionChange?.(online);
      } catch {}
   }
}

function positive(value: number, name: string): number {
   if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be positive`);
   return value;
}

function asError(value: unknown): Error {
   return value instanceof Error ? value : new Error(String(value));
}

function serializeControl(control: unknown): SerializedControl | Error {
   if (typeof control !== 'object' || control === null || Array.isArray(control)) {
      return new Error('Control request must be a plain object');
   }
   const prototype = Object.getPrototypeOf(control);
   if (prototype !== Object.prototype && prototype !== null) {
      return new Error('Control request must be a plain object');
   }
   const fields = control as Record<string, unknown>;
   const effective: FaikoutControl = {};
   for (const key of Object.keys(fields)) {
      if (!['power', 'mode', 'temp', 'fan'].includes(key)) {
         return new Error(`Control request has unknown field: ${key}`);
      }
      const value = fields[key];
      if (value === undefined) continue;
      if (key === 'power' && typeof value !== 'boolean') return new Error('Control power must be boolean');
      if (key === 'mode' && !['H', 'C', 'A', 'D', 'F'].includes(value as string)) return new Error('Control mode is invalid');
      if (key === 'temp' && (typeof value !== 'number' || !Number.isFinite(value))) return new Error('Control temp must be finite');
      if (key === 'fan' && !['A', 'Q', '1', '2', '3', '4', '5'].includes(value as string)) return new Error('Control fan is invalid');
      effective[key as keyof FaikoutControl] = value as never;
   }
   if (Object.keys(effective).length === 0) return new Error('Control request cannot be empty');
   return { payload: JSON.stringify(effective), expected: effective };
}

function commandConfirmationError(expected: FaikoutControl | undefined, status: FaikoutStatus): Error | undefined {
   if (!expected) return undefined;
   if (!status.online) return new Error('Command confirmation reported offline');
   if (expected.power !== undefined && status.power !== expected.power) {
      return new Error('Command confirmation did not match power');
   }
   if (expected.mode !== undefined && status.mode !== expected.mode) {
      return new Error('Command confirmation did not match mode');
   }
   if (expected.temp !== undefined && normalizeTemperature(status.temp) !== normalizeTemperature(expected.temp)) {
      return new Error('Command confirmation did not match temp');
   }
   if (expected.fan !== undefined && status.fan !== expected.fan) {
      return new Error('Command confirmation did not match fan');
   }
   return undefined;
}
