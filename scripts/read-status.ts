import { FaikoutClient } from '../src/client';
import { parseBasicInfo } from '../src/protocol';
import { parseReadStatusArguments } from './read-status-args';
import { getBasicInfo } from './read-status-http';

const timeoutMs = 3_000;

async function main(): Promise<void> {
   const ip = parseReadStatusArguments(process.argv.slice(2));
   const identity = parseBasicInfo(await getBasicInfo(ip));
   const client = new FaikoutClient({
      ip,
      pollingIntervalMs: timeoutMs,
      requestTimeoutMs: timeoutMs,
      reconnectDelayMs: timeoutMs,
   });

   try {
      const status = await client.requestStatus();
      console.log(JSON.stringify({ identity, status }, null, 2));
   } finally {
      client.stop();
   }
}

void main().catch(error => {
   console.error(error instanceof Error ? error.message : String(error));
   process.exitCode = 1;
});
