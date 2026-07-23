import assert from 'node:assert/strict';
import test from 'node:test';

import { parseReadStatusArguments } from './read-status-args';

test('accepts one canonical IPv4 address with an optional leading separator', () => {
   assert.equal(parseReadStatusArguments(['--', '192.0.2.103']), '192.0.2.103');
   assert.equal(parseReadStatusArguments(['192.0.2.103']), '192.0.2.103');
});

test('rejects missing, noncanonical, extra, and control-like arguments', () => {
   for (const args of [
      [],
      ['--'],
      ['192.00.2.103'],
      ['192.0.2.103', 'extra'],
      ['--', '192.0.2.103', 'extra'],
      ['--help'],
      ['--', '--help'],
   ]) {
      assert.throws(() => parseReadStatusArguments(args), /Usage: pnpm read-status -- <canonical IPv4 address>/);
   }
});
