'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createDurableRuntimeTasks } = require('../services/durableRuntimeTasks');

test('short-lived reset/heartbeat streams back off on both clients and a stable stream recovers promptly', async () => {
  for (const platform of ['web/react-app', 'mobile']) {
    const timers = new Map(), changes = [];
    let clock = 100000, stable = false;
    const context = { AbortController, TextDecoder, Date: class extends Date { static now() { return clock; } },
      Math: { random: () => 0, min: Math.min, max: Math.max, floor: Math.floor },
      setTimeout(fn, delay) { const id = {}; timers.set(id, { fn, delay }); return id; },
      clearTimeout(id) { timers.delete(id); } };
    vm.createContext(context);
    const source = fs.readFileSync(path.resolve(__dirname, '../../', platform, 'src/services/changeStream.js'), 'utf8');
    vm.runInContext(source.replace('export function', 'function'), context);
    const stop = context.createChangeStream({
      connect: async () => {
        let read = false;
        return { ok: true, body: { getReader: () => ({ async read() {
          if (read) return { done: true };
          read = true;
          if (stable) clock += 45000;
          return { done: false, value: new TextEncoder().encode(`data: ${JSON.stringify({ reset: true, revision: 'a'.repeat(64) })}\n\ndata: {"heartbeat":true}\n\n`) };
        }, async cancel() {} }) } };
      }, onChange: event => changes.push(event)
    });
    try {
      for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(timers.size, 1, platform);
        const [id, timer] = [...timers][0];
        assert.equal(timer.delay, delay, `${platform}: opening frames must not reset retry backoff`);
        timers.delete(id); clock += delay; timer.fn();
      }
      await new Promise(resolve => setImmediate(resolve));
      const [id, timer] = [...timers][0];
      timers.delete(id); stable = true; timer.fn();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal([...timers.values()][0].delay, 1000, 'stable connections restore the normal reconnect delay');
      assert.equal(changes.length, 1, 'unchanged reset revisions remain suppressed');
    } finally { stop(); }
    assert.equal(timers.size, 0, 'disposing cancels retries');
  }
});

test('cold starts preserve durable notification/retention alarms without an extra queue query', async () => {
  let reads = 0, clock = 100000;
  const database = { collection() { reads++; throw new Error('Initialization must not query Firestore.'); } };
  const values = new Map([['cleanupAt', clock + 21600000]]);
  const storage = { alarm: clock + 900000, async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, value); }, async getAlarm() { return this.alarm; }, async setAlarm(value) { this.alarm = value; } };
  for (let restart = 0; restart < 20; restart++) {
    await createDurableRuntimeTasks(database, storage, { now: () => clock }).initialize();
    assert.equal(storage.alarm, 1000000);
    clock += 1000;
  }
  assert.equal(reads, 0);
  storage.alarm = null;
  await createDurableRuntimeTasks(database, storage, { now: () => clock }).initialize();
  assert.equal(storage.alarm, clock + 1000, 'missing alarms recover existing pending intents');
  const tasks = createDurableRuntimeTasks(database, storage, { now: () => clock });
  storage.alarm = clock + 900000;
  await tasks.wake();
  assert.equal(storage.alarm, clock + 1000, 'new canonical mutations still advance the alarm');
});
