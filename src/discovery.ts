import http from 'node:http';

import { FaikoutClient } from './client';
import { parseBasicInfo, type FaikoutStatus } from './protocol';

export interface StoredDeviceConfig {
   name: string;
   ip: string;
   mac: string;
   hasHumidity: boolean;
   hasOutdoorTemperature: boolean;
}

export interface DiscoveredFaikout extends StoredDeviceConfig {}

export interface HttpRequestOptions {
   method: 'GET';
   hostname: string;
   port: 80;
   path: '/common/basic_info';
   timeoutMs: number;
}

export interface HttpResponse {
   statusCode: number;
   body: string;
}

export interface NativeClient {
   requestStatus(): Promise<FaikoutStatus>;
   stop(): void;
}

export interface ProbeDependencies {
   httpGet?: (options: HttpRequestOptions) => Promise<HttpResponse>;
   createClient?: (ip: string, timeoutMs: number) => NativeClient;
}

export interface ScanDependencies extends ProbeDependencies {
   probe?: (ip: string) => Promise<DiscoveredFaikout | null>;
}

export interface UpsertResult {
   devices: StoredDeviceConfig[];
   device: StoredDeviceConfig;
   kind: 'created' | 'updated' | 'unchanged';
}

const timeoutMs = 3_000;
const basicInfoLimit = 4_096;
const batchSize = 20;

export async function probeFaikout(ip: string, dependencies: ProbeDependencies = {}): Promise<DiscoveredFaikout | null> {
   assertCanonicalIpv4(ip);
   const httpGet = dependencies.httpGet ?? defaultHttpGet;
   const createClient = dependencies.createClient ?? defaultClient;

   let response: HttpResponse;
   try {
      response = await httpGet({ method: 'GET', hostname: ip, port: 80, path: '/common/basic_info', timeoutMs });
      if (response.statusCode !== 200 || response.body.length > basicInfoLimit) return null;
   } catch {
      return null;
   }

   let basic;
   try {
      basic = parseBasicInfo(response.body);
   } catch {
      return null;
   }

   let client: NativeClient | undefined;
   try {
      client = createClient(ip, timeoutMs);
      const nativeStatus = await client.requestStatus();
      if (!nativeStatus.online) return null;
      return {
         name: displayName(basic.name, basic.mac),
         ip,
         mac: basic.mac,
         hasHumidity: Number.isFinite(nativeStatus.hum),
         hasOutdoorTemperature: Number.isFinite(nativeStatus.outside),
      };
   } catch {
      return null;
   } finally {
      try {
         client?.stop();
      } catch {}
   }
}

export async function scanSubnet(subnet: string, dependencies: ScanDependencies = {}): Promise<DiscoveredFaikout[]> {
   assertCanonicalPrefix(subnet);
   const probe = dependencies.probe ?? (ip => probeFaikout(ip, dependencies));
   const results: DiscoveredFaikout[] = [];
   for (let start = 1; start <= 254; start += batchSize) {
      const ips = Array.from({ length: Math.min(batchSize, 255 - start) }, (_, index) => `${subnet}.${start + index}`);
      const batch = await Promise.all(ips.map(async ip => {
         try {
            return await probe(ip);
         } catch {
            return null;
         }
      }));
      for (const discovered of batch) {
         if (discovered) results.push(discovered);
      }
   }
   return results;
}

export function upsertDevice(devices: StoredDeviceConfig[], discovered: DiscoveredFaikout): UpsertResult {
   if (!Array.isArray(devices)) throw new Error('Device collection must be an array');
   const stored = Array.from(devices, device => validateConfig(device, 'Stored device'));
   const normalized = validateConfig(discovered, 'Discovered device');
   const matching = stored.map((device, index) => device.mac === normalized.mac ? index : -1).filter(index => index >= 0);
   if (!matching.length) return { devices: [...stored, normalized], device: normalized, kind: 'created' };

   const firstIndex = matching[0];
   const capabilitySource = matching.map(index => stored[index]);
   const updated: StoredDeviceConfig = {
      name: stored[firstIndex].name,
      ip: normalized.ip,
      mac: normalized.mac,
      hasHumidity: normalized.hasHumidity || capabilitySource.some(device => device.hasHumidity),
      hasOutdoorTemperature: normalized.hasOutdoorTemperature || capabilitySource.some(device => device.hasOutdoorTemperature),
   };
   const next: StoredDeviceConfig[] = [];
   let outputIndex = -1;
   for (let index = 0; index < stored.length; index++) {
      if (index === firstIndex) {
         outputIndex = next.length;
         next.push(updated);
      } else if (!matching.includes(index)) {
         next.push(stored[index]);
      }
   }
   const unchanged = devices.length === next.length && devices.every((device, index) => sameConfig(device, next[index]));
   return { devices: next, device: next[outputIndex], kind: unchanged ? 'unchanged' : 'updated' };
}

function defaultClient(ip: string, requestTimeoutMs: number): NativeClient {
   return new FaikoutClient({ ip, pollingIntervalMs: requestTimeoutMs, requestTimeoutMs, reconnectDelayMs: requestTimeoutMs });
}

function defaultHttpGet(options: HttpRequestOptions): Promise<HttpResponse> {
   return new Promise((resolve, reject) => {
      let response: http.IncomingMessage | undefined;
      let deadline: NodeJS.Timeout | undefined;
      let settled = false;
      const ignoreLateError = () => {};
      const cleanup = () => {
         if (deadline) {
            clearTimeout(deadline);
            deadline = undefined;
         }
         request.setTimeout(0);
         request.removeListener('error', onRequestError);
         response?.removeListener('data', onData);
         response?.removeListener('end', onEnd);
         response?.removeListener('error', onResponseError);
         request.on('error', ignoreLateError);
         response?.on('error', ignoreLateError);
      };
      const fail = (error: Error) => {
         if (settled) return;
         settled = true;
         cleanup();
         try {
            response?.destroy();
         } catch {}
         try {
            request.destroy();
         } catch {}
         reject(error);
      };
      const onRequestError = (error: Error) => fail(error);
      const onResponseError = (error: Error) => fail(error);
      const chunks: Buffer[] = [];
      let size = 0;
      const onData = (chunk: Buffer | string) => {
         if (settled) return;
         const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
         size += value.length;
         if (size > basicInfoLimit) {
            fail(new Error('Basic info response too large'));
            return;
         }
         chunks.push(value);
      };
      const onEnd = () => {
         if (settled) return;
         settled = true;
         cleanup();
         resolve({ statusCode: response?.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
      };
      const request = http.request({ method: options.method, hostname: options.hostname, port: options.port, path: options.path }, incomingResponse => {
         if (settled) {
            incomingResponse.on('error', ignoreLateError);
            incomingResponse.destroy();
            return;
         }
         response = incomingResponse;
         response.on('data', onData);
         response.on('end', onEnd);
         response.on('error', onResponseError);
      });
      request.setTimeout(options.timeoutMs, () => fail(new Error('Basic info request timed out')));
      request.on('error', onRequestError);
      deadline = setTimeout(() => fail(new Error('Basic info request timed out')), options.timeoutMs);
      request.end();
   });
}

function displayName(reportedName: string | undefined, mac: string): string {
   const name = reportedName?.trim();
   return name && !['faikin', 'faikout'].includes(name.toLowerCase()) ? name : `Faikout ${mac.slice(-6).toUpperCase()}`;
}

function validateConfig(value: unknown, label: string): StoredDeviceConfig {
   if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`);
   const config = value as Record<string, unknown>;
   if (typeof config.name !== 'string' || !config.name.trim()) throw new Error(`${label} name must be a non-empty string`);
   if (typeof config.ip !== 'string' || !isCanonicalIpv4(config.ip)) throw new Error(`${label} IP must be a canonical IPv4 address`);
   if (typeof config.mac !== 'string' || !/^[0-9a-f]{12}$/i.test(config.mac)) throw new Error(`${label} MAC must be 12 hexadecimal characters`);
   if (typeof config.hasHumidity !== 'boolean' || typeof config.hasOutdoorTemperature !== 'boolean') throw new Error(`${label} capabilities must be boolean`);
   return {
      name: config.name,
      ip: config.ip,
      mac: config.mac.toLowerCase(),
      hasHumidity: config.hasHumidity,
      hasOutdoorTemperature: config.hasOutdoorTemperature,
   };
}

function assertCanonicalIpv4(ip: string): void {
   if (!isCanonicalIpv4(ip)) {
      throw new Error('IP must be a canonical IPv4 address');
   }
}

function isCanonicalIpv4(ip: unknown): ip is string {
   return typeof ip === 'string' && /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(ip) && ip.split('.').every(part => Number(part) <= 255);
}

function assertCanonicalPrefix(subnet: string): void {
   if (typeof subnet !== 'string' || !/^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(subnet) || subnet.split('.').some(part => Number(part) > 255)) {
      throw new Error('Subnet must be a canonical IPv4 prefix');
   }
}

function sameConfig(left: StoredDeviceConfig, right: StoredDeviceConfig): boolean {
   return left.name === right.name && left.ip === right.ip && left.mac === right.mac && left.hasHumidity === right.hasHumidity && left.hasOutdoorTemperature === right.hasOutdoorTemperature;
}
