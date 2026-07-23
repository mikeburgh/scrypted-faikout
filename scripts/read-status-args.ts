const usage = 'Usage: pnpm read-status -- <canonical IPv4 address>';

export function parseReadStatusArguments(args: readonly string[]): string {
   const values = args[0] === '--' ? args.slice(1) : args;
   if (values.length !== 1 || !isCanonicalIpv4(values[0])) throw new Error(usage);
   return values[0];
}

function isCanonicalIpv4(value: unknown): value is string {
   return typeof value === 'string'
      && /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(value)
      && value.split('.').every(part => Number(part) <= 255);
}
