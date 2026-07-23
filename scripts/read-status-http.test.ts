import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';

import { getBasicInfo, type BasicInfoHttpGet, type BasicInfoTimers } from './read-status-http';

class FakeRequest extends EventEmitter {
   destroyed = false;
   destroyedWith?: Error;

   destroy(error?: Error): void {
      this.destroyed = true;
      this.destroyedWith = error;
      if (error) this.emit('error', error);
   }
}

class FakeResponse extends EventEmitter {
   statusCode = 200;
   destroyed = false;
   destroyedWith?: Error;

   destroy(error?: Error): void {
      this.destroyed = true;
      this.destroyedWith = error;
      if (error) this.emit('error', error);
   }
}

function setup(deadlineMs: number) {
   const request = new FakeRequest();
   const response = new FakeResponse();
   let receiveResponse: ((response: FakeResponse) => void) | undefined;
   let deadline: (() => void) | undefined;
   let timerStarts = 0;
   let timerClears = 0;
   const httpGet: BasicInfoHttpGet = (options, listener) => {
      assert.deepEqual(options, { hostname: '192.0.2.10', path: '/common/basic_info' });
      receiveResponse = listener as (response: FakeResponse) => void;
      return request;
   };
   const timers: BasicInfoTimers = {
      setTimeout(callback, delayMs) {
         assert.equal(delayMs, deadlineMs);
         timerStarts++;
         deadline = callback;
         return 1;
      },
      clearTimeout(handle) {
         assert.equal(handle, 1);
         timerClears++;
      },
   };
   const pending = getBasicInfo('192.0.2.10', { deadlineMs, httpGet, timers });
   assert.ok(receiveResponse);
   receiveResponse(response);
   return {
      deadline: () => {
         assert.ok(deadline);
         deadline();
      },
      pending,
      request,
      response,
      timerClears: () => timerClears,
      timerStarts: () => timerStarts,
   };
}

test('rejects a basic info response larger than 4096 bytes and cleans up', async () => {
   const fake = setup(3_000);

   fake.response.emit('data', Buffer.alloc(4_097));

   await assert.rejects(fake.pending, /exceeded 4096 bytes/);
   assert.equal(fake.request.destroyed, true);
   assert.equal(fake.response.destroyed, true);
   assert.equal(fake.request.destroyedWith, undefined);
   assert.equal(fake.response.destroyedWith, undefined);
   assert.equal(fake.timerClears(), 1);
});

test('active response data cannot extend the wall-clock deadline', async () => {
   const fake = setup(25);

   for (let index = 0; index < 10; index++) fake.response.emit('data', Buffer.from('x'));
   assert.equal(fake.timerStarts(), 1);
   fake.deadline();

   await assert.rejects(fake.pending, /timed out after 25 ms/);
   assert.equal(fake.request.destroyed, true);
   assert.equal(fake.response.destroyed, true);
   assert.equal(fake.request.destroyedWith, undefined);
   assert.equal(fake.response.destroyedWith, undefined);
   assert.equal(fake.timerClears(), 1);
});
