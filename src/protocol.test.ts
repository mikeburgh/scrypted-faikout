import assert from 'node:assert/strict';
import test from 'node:test';

import liveStatus from './fixtures/live-status.json';
import {
   fromFanState,
   fromThermostatMode,
   normalizeTemperature,
   parseBasicInfo,
   parseStatus,
   toFanState,
   toThermostatMode,
} from './protocol';

test('parses aircon basic info', () => {
   assert.deepEqual(
      parseBasicInfo('ret=OK,type=aircon,name=faikin,mac=02ABCDEF1234'),
      { name: 'faikin', mac: '02abcdef1234' },
   );
});

test('rejects non-aircon basic info', () => {
   assert.throws(() => parseBasicInfo('ret=OK,type=other,mac=02ABCDEF1234'), /aircon/);
});

test('parses captured live status telemetry from an object', () => {
   const status = parseStatus(liveStatus);

   assert.equal(status.hum, 50);
   assert.equal(status.outside, 14.5);
});

test('parses status JSON strings', () => {
   assert.equal(parseStatus(JSON.stringify(liveStatus)).home, 18.5);
});

test('maps power false to Off regardless of native mode', () => {
   assert.equal(toThermostatMode({ power: false, mode: 'H' }), 'Off');
});

test('maps powered Heat mode', () => {
   assert.equal(toThermostatMode({ power: true, mode: 'H' }), 'Heat');
});

test('maps all powered native thermostat modes and their controls', () => {
   const mappings = [
      ['H', 'Heat'],
      ['C', 'Cool'],
      ['A', 'Auto'],
      ['D', 'Dry'],
      ['F', 'Fan Only'],
   ] as const;

   assert.deepEqual(fromThermostatMode('Off'), { power: false });
   for (const [native, thermostat] of mappings) {
      assert.equal(toThermostatMode({ power: true, mode: native }), thermostat);
      assert.deepEqual(fromThermostatMode(thermostat), { power: true, mode: native });
   }
});

test('maps fan states and controls', () => {
   const mappings = [
      ['A', { mode: 'Auto', speed: 0 }],
      ['Q', { mode: 'Manual', speed: 10 }],
      ['1', { mode: 'Manual', speed: 20 }],
      ['2', { mode: 'Manual', speed: 40 }],
      ['3', { mode: 'Manual', speed: 60 }],
      ['4', { mode: 'Manual', speed: 80 }],
      ['5', { mode: 'Manual', speed: 100 }],
   ] as const;

   for (const [native, state] of mappings) {
      assert.deepEqual(toFanState(native), state);
   }
   assert.equal(fromFanState('Auto'), 'A');
   assert.equal(fromFanState('Manual', 10), 'Q');
   assert.equal(fromFanState('Manual', -20), 'Q');
   assert.equal(fromFanState('Manual', 11), '1');
   assert.equal(fromFanState('Manual', 51), '3');
   assert.equal(fromFanState('Manual', 1000), '5');
});

test('rejects a missing Manual fan speed', () => {
   assert.throws(() => fromFanState('Manual'), /finite/);
});

test('rejects a NaN Manual fan speed', () => {
   assert.throws(() => fromFanState('Manual', Number.NaN), /finite/);
});

test('rejects a positive infinite Manual fan speed', () => {
   assert.throws(() => fromFanState('Manual', Number.POSITIVE_INFINITY), /finite/);
});

test('rejects a negative infinite Manual fan speed', () => {
   assert.throws(() => fromFanState('Manual', Number.NEGATIVE_INFINITY), /finite/);
});

test('normalizes target temperatures', () => {
   assert.equal(normalizeTemperature(15), 16);
   assert.equal(normalizeTemperature(21.26), 21.5);
   assert.equal(normalizeTemperature(40), 32);
   assert.throws(() => normalizeTemperature(Number.NaN), /finite/);
   assert.throws(() => normalizeTemperature(Number.POSITIVE_INFINITY), /finite/);
});

test('rejects malformed status and invalid required fields', () => {
   assert.throws(() => parseStatus('{'), /JSON/);
   for (const value of [
      {},
      { online: 'true', power: false, mode: 'H', temp: 19, fan: 'A' },
      { online: true, power: 'false', mode: 'H', temp: 19, fan: 'A' },
      { online: true, power: false, mode: 'X', temp: 19, fan: 'A' },
      { online: true, power: false, mode: 'H', temp: '19', fan: 'A' },
      { online: true, power: false, mode: 'H', temp: Number.NaN, fan: 'A' },
      { online: true, power: false, mode: 'H', temp: 19, fan: 'X' },
   ]) {
      assert.throws(() => parseStatus(value));
   }
});

test('rejects status objects with inherited required fields', () => {
   const status = Object.create({
      online: true,
      power: true,
      mode: 'H',
      temp: 20,
      fan: 'A',
   });

   assert.throws(() => parseStatus(status), /online/);
});

test('does not copy inherited optional status fields', () => {
   const status = Object.assign(Object.create({
      protocol: 'S21',
      home: 18.5,
      outside: 14.5,
      hum: 50,
   }), {
      online: true,
      power: false,
      mode: 'H',
      temp: 19,
      fan: 'A',
   });

   assert.deepEqual(parseStatus(status), {
      online: true,
      power: false,
      mode: 'H',
      temp: 19,
      fan: 'A',
   });
});

test('rejects malformed basic info', () => {
   assert.throws(() => parseBasicInfo('ret=NO,type=aircon,mac=02ABCDEF1234'), /ret=OK/);
   assert.throws(() => parseBasicInfo('ret=OK,type=aircon,mac=invalid'), /MAC/);
});

test('rejects a basic info segment without an equals sign', () => {
   assert.throws(
      () => parseBasicInfo('ret=OK,type=aircon,mac=02ABCDEF1234,malformed'),
      /malformed/,
   );
});

test('rejects a trailing empty basic info segment', () => {
   assert.throws(
      () => parseBasicInfo('ret=OK,type=aircon,mac=02ABCDEF1234,'),
      /malformed/,
   );
});

test('rejects a basic info segment with an empty key', () => {
   assert.throws(
      () => parseBasicInfo('ret=OK,type=aircon,mac=02ABCDEF1234,=value'),
      /malformed/,
   );
});

test('rejects duplicate ret discovery keys', () => {
   assert.throws(
      () => parseBasicInfo('ret=OK,ret=NO,type=aircon,mac=02ABCDEF1234'),
      /duplicate/,
   );
});

test('rejects duplicate type discovery keys', () => {
   assert.throws(
      () => parseBasicInfo('ret=OK,type=aircon,type=other,mac=02ABCDEF1234'),
      /duplicate/,
   );
});

test('rejects duplicate mac discovery keys', () => {
   assert.throws(
      () => parseBasicInfo('ret=OK,type=aircon,mac=02ABCDEF1234,mac=000000000000'),
      /duplicate/,
   );
});

test('leaves malformed optional telemetry undefined and ignores extra keys', () => {
   const status = parseStatus({
      online: true,
      power: true,
      mode: 'C',
      temp: 20,
      fan: '1',
      home: '20',
      outside: Number.NaN,
      hum: null,
      unknown: 'ignored',
   });

   assert.deepEqual(status, {
      online: true,
      power: true,
      mode: 'C',
      temp: 20,
      fan: '1',
   });
});
