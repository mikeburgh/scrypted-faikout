import http from 'node:http';

interface BasicInfoEventSource {
   on(event: string, listener: (...args: any[]) => void): unknown;
   off(event: string, listener: (...args: any[]) => void): unknown;
}

export interface BasicInfoRequest extends BasicInfoEventSource {
   destroy(error?: Error): void;
}

export interface BasicInfoResponse extends BasicInfoEventSource {
   statusCode?: number;
   destroy(error?: Error): void;
}

export type BasicInfoHttpGet = (
   options: { hostname: string; path: '/common/basic_info' },
   listener: (response: BasicInfoResponse) => void,
) => BasicInfoRequest;

export interface BasicInfoTimers {
   setTimeout(callback: () => void, delayMs: number): unknown;
   clearTimeout(handle: unknown): void;
}

export interface BasicInfoOptions {
   deadlineMs?: number;
   httpGet?: BasicInfoHttpGet;
   timers?: BasicInfoTimers;
}

const responseLimit = 4_096;
const defaultDeadlineMs = 3_000;
const defaultHttpGet: BasicInfoHttpGet = (options, listener) => http.get(options, listener) as BasicInfoRequest;
const defaultTimers: BasicInfoTimers = {
   setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
   clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function getBasicInfo(ip: string, options: BasicInfoOptions = {}): Promise<string> {
   const deadlineMs = options.deadlineMs ?? defaultDeadlineMs;
   const httpGet = options.httpGet ?? defaultHttpGet;
   const timers = options.timers ?? defaultTimers;

   return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let request: BasicInfoRequest | undefined;
      let response: BasicInfoResponse | undefined;
      let settled = false;
      let deadline: unknown;

      const onRequestError = (error: unknown) => fail(asError(error));
      const onResponseError = (error: unknown) => fail(asError(error));
      const onData = (chunk: Buffer | string) => {
         const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
         size += value.length;
         if (size > responseLimit) {
            fail(new Error(`Basic info response exceeded ${responseLimit} bytes`));
            return;
         }
         chunks.push(value);
      };
      const onEnd = () => succeed(Buffer.concat(chunks).toString('utf8'));

      function cleanup(): void {
         if (deadline !== undefined) timers.clearTimeout(deadline);
         deadline = undefined;
         request?.off('error', onRequestError);
         response?.off('data', onData);
         response?.off('end', onEnd);
         response?.off('error', onResponseError);
      }

      function fail(error: Error): void {
         if (settled) return;
         settled = true;
         cleanup();
         response?.destroy();
         request?.destroy();
         reject(error);
      }

      function succeed(value: string): void {
         if (settled) return;
         settled = true;
         cleanup();
         resolve(value);
      }

      deadline = timers.setTimeout(
         () => fail(new Error(`Basic info request timed out after ${deadlineMs} ms`)),
         deadlineMs,
      );
      try {
         request = httpGet({ hostname: ip, path: '/common/basic_info' }, incoming => {
            response = incoming;
            response.on('data', onData);
            response.on('end', onEnd);
            response.on('error', onResponseError);
            if (response.statusCode !== 200) fail(new Error(`Basic info request failed with HTTP ${response.statusCode ?? 0}`));
         });
         request.on('error', onRequestError);
      } catch (error) {
         fail(asError(error));
      }
   });
}

function asError(value: unknown): Error {
   return value instanceof Error ? value : new Error(String(value));
}
