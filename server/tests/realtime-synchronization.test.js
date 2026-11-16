'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const express = require('express');
const { createChangeFeed, changedResources } = require('../services/changeFeed');
const { ROLES, canonicalRole, isRoleAllowedOnPlatform } = require('../schema/firestoreSchema');
const { allowedRolesForRequest } = require('../middleware/requestPermissions');
const read = file => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail('Timed out waiting for synchronization.');
}

// Test-only Firestore boundary; no credentials, production records or network DB.
function revisionDatabase() {
  const listeners = new Set();
  let revisions = {};
  let exists = false;
  const database = { failWrites: false, attaches: 0, listeners,
    collection: () => ({ doc: () => ({
      onSnapshot(next, error) {
        database.attaches++;
        const listener = { next, error };
        listeners.add(listener);
        queueMicrotask(() => { if (listeners.has(listener)) next({ exists, data: () => ({ revisions }) }); });
        return () => listeners.delete(listener);
      },
      async set(value) {
        if (database.failWrites) throw new Error('Injected database outage');
        exists = true;
        revisions = { ...revisions, ...value.revisions };
        for (const listener of listeners) listener.next({ exists, data: () => ({ revisions }) });
      }
    }) }),
    empty() { exists = false; revisions = {}; for (const listener of listeners) listener.next({ exists, data: () => ({}) }); },
    disconnect() { for (const listener of [...listeners]) listener.error(new Error('Injected listener failure')); }
  };
  return database;
}

function sink(feed) {
  const res = new EventEmitter();
  const events = [];
  Object.assign(res, { status() { return this; }, set() {}, flushHeaders() {},
    write(chunk) { events.push(JSON.parse(chunk.slice(6))); return true; },
    end() { this.emit('close'); } });
  feed.stream({ socket: { setTimeout() {} } }, res);
  return { events, close: () => res.emit('close') };
}

test('Worker stream reconnects preserve scoped read reuse while committed mutations still invalidate it', async t => {
  const { createScopedReadCache } = require('../services/scopedReadCache');
  const cache = createScopedReadCache();
  const feed = createChangeFeed({ database: require('./helpers/memoryFirestore').memoryFirestore(), singleWriter: true,
    invalidate: resources => cache.invalidate(resources) });
  t.after(feed.stop); await feed.hydrate();
  let queries = 0;
  function load(owner) {
    const request = { method: 'GET', originalUrl: '/api/fields', headers: {},
      authUser: { employeeId: owner, canonicalRole: 'FARM_MANAGER', authVersion: 1 } };
    const response = { statusCode: 200, set() {}, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
    cache.middleware(request, response, () => { queries++; response.json({ success: true, data: [{ owner }] }); });
    assert.equal(response.body.data[0].owner, owner);
  }
  for (const owner of ['FM-1', 'FM-2']) load(owner);
  for (let reconnect = 0; reconnect < 20; reconnect++) {
    const client = sink(feed);
    assert.equal(client.events[0].reset, true);
    load('FM-1'); load('FM-2'); client.close();
  }
  assert.equal(queries, 2, 'new authenticated streams do not discard other owners cached queries');
  await feed.publish(['fields']); load('FM-1'); load('FM-2');
  assert.equal(queries, 4, 'canonical changes still refresh both scoped representations');
});

test('Node stream opening retains conservative cross-instance cache invalidation', t => {
  const invalidations = [];
  const feed = createChangeFeed({ database: revisionDatabase(), invalidate: resources => invalidations.push(resources) });
  t.after(feed.stop); const client = sink(feed);
  assert.ok(invalidations.some(resources => resources.length === 0));
  client.close();
});

test('one Firestore listener per API instance fans out cross-instance revisions and empty snapshots', async t => {
  const database = revisionDatabase();
  const invalidations = [];
  const first = createChangeFeed({ database });
  const second = createChangeFeed({ database, invalidate: resources => invalidations.push(resources) });
  t.after(() => { first.stop(); second.stop(); });
  const a = sink(second), b = sink(second);
  await tick();
  assert.equal(database.attaches, 2, 'client count does not increase database listeners');
  await first.publish(['fields', 'session']);
  for (const client of [a, b]) assert.ok(client.events.some(event => event.resources?.includes('fields')));
  assert.ok(invalidations.some(resources => resources.includes('session')));
  database.empty();
  assert.ok(a.events.at(-1).resources.includes('fields'), 'empty/deleted snapshot invalidates existing replicas');
  a.close(); b.close();
});

test('a request carrying a revision unseen by its API instance invalidates stale data and authorization before routing', async t => {
  const database = revisionDatabase();
  const invalidations = [];
  const feed = createChangeFeed({ database, invalidate: resources => invalidations.push(resources) });
  t.after(() => feed.stop());
  const client = sink(feed);
  await tick();
  invalidations.length = 0;
  let routed = 0;
  feed.revalidateRequest({ headers: { 'x-hugpong-sync-revision': client.events[0].revision } }, null, () => routed++);
  assert.equal(invalidations.length, 0, 'matching revisions preserve shared caches');
  feed.revalidateRequest({ headers: { 'x-hugpong-sync-revision': 'a'.repeat(64) } }, null, () => routed++);
  assert.equal(invalidations.length, 1);
  assert.equal(invalidations[0].length, 0, 'unknown newer revision clears all scoped authorization/data replicas');
  assert.equal(routed, 2);
  client.close();
});

test('older observed revisions do not repeatedly flush fresh caches while Node clients catch up', async t => {
  const database = revisionDatabase(), invalidations = [];
  const feed = createChangeFeed({ database, invalidate: resources => invalidations.push(resources) });
  t.after(feed.stop); const client = sink(feed); await tick();
  const old = client.events[0].revision;
  await feed.publish(['prices']); invalidations.length = 0;
  for (let index = 0; index < 20; index++) feed.revalidateRequest({ headers: { 'x-hugpong-sync-revision': old } }, null, () => {});
  assert.equal(invalidations.length, 0);
  feed.revalidateRequest({ headers: { 'x-hugpong-sync-revision': 'f'.repeat(64) } }, null, () => {});
  assert.equal(invalidations.length, 1, 'an unknown potentially newer Node revision still forces reauthorization');
  client.close();
});

test('single-writer Worker never flushes shared caches in response to client revision headers', t => {
  let invalidations = 0;
  const feed = createChangeFeed({ singleWriter: true, invalidate: () => invalidations++ });
  t.after(feed.stop);
  for (let index = 0; index < 20; index++) feed.revalidateRequest({ headers: { 'x-hugpong-sync-revision': 'f'.repeat(64) } }, null, () => {});
  assert.equal(invalidations, 0);
});

test('listener errors close streams and reattach; failed revision writes retry without losing later resources', async t => {
  const database = revisionDatabase();
  const feed = createChangeFeed({ database, retryMs: 5, logger: { warn() {} } });
  t.after(() => feed.stop());
  const client = sink(feed);
  await tick();
  database.disconnect();
  await until(() => database.attaches === 2);
  const client2 = sink(feed);
  database.failWrites = true;
  await assert.rejects(feed.publish(['fields']));
  await assert.rejects(feed.publish(['users']));
  database.failWrites = false;
  await until(() => client2.events.some(event => event.resources?.includes('fields') && event.resources.includes('users')));
  client.close(); client2.close();
});

test('successful mutations publish after commit; failures and token refreshes do not create change loops', async t => {
  const feed = createChangeFeed({ database: revisionDatabase() });
  t.after(() => feed.stop());
  const client = sink(feed);
  for (const [method, url, expected] of [
    ['POST', '/api/fields', true], ['PATCH', '/api/fields/FIELD-1', true],
    ['POST', '/api/fields/FIELD-1/archive', true], ['DELETE', '/api/users/USER-1', true],
    ['POST', '/api/audit-reports/AUD-1/submit', true], ['POST', '/auth/register', true],
    ['POST', '/auth/mobile-session', false], ['POST', '/api/audit-reports/qr/verify', false],
    ['POST', '/api/notifications/state/query', false], ['GET', '/api/fields', false]
  ]) assert.equal(changedResources({ method, originalUrl: url }).length > 0, expected, `${method} ${url}`);
  const response = { statusCode: 200, json(body) { this.body = body; return this; } };
  feed.mutationMiddleware({ method: 'POST', originalUrl: '/api/fields' }, response, () => {});
  response.json({ success: true, data: { id: 'FIELD-1' } });
  await until(() => response.body);
  assert.ok(client.events.some(event => event.resources?.includes('fields')));
  const count = client.events.length;
  const rejected = { statusCode: 403, json(body) { this.body = body; } };
  feed.mutationMiddleware({ method: 'PATCH', originalUrl: '/api/fields/FIELD-1' }, rejected, () => {});
  rejected.json({ success: false });
  await tick();
  assert.equal(client.events.length, count);
  client.close();
});

test('committed writes wait for durable notification before success and acknowledge automatically when persistence recovers', async t => {
  const database = revisionDatabase();
  database.failWrites = true;
  const feed = createChangeFeed({ database, retryMs: 5, logger: { warn() {} } });
  t.after(() => feed.stop());
  const response = { statusCode: 200, json(body) { this.body = body; } };
  feed.mutationMiddleware({ method: 'POST', originalUrl: '/api/logs' }, response, () => {});
  response.json({ success: true, data: { id: 'OP-COMMITTED' } });
  await tick();
  assert.equal(response.body, undefined, 'no premature success or false rejection for a committed record');
  database.failWrites = false;
  await until(() => response.body);
  assert.equal(response.body.success, true);
});

function transport() {
  const context = { AbortController, TextDecoder, setTimeout, clearTimeout, Math };
  vm.createContext(context);
  vm.runInContext(read('web/react-app/src/services/changeStream.js').replace('export function', 'function'), context);
  return context.createChangeStream;
}

test('equivalent trailing-slash mutation paths publish the same resource invalidations', () => {
  for (const path of ['/api/prices', '/api/notifications/state', '/api/audit-reports/REPORT-1/qr/verify', '/auth/login']) {
    assert.deepEqual(changedResources({ method: 'POST', originalUrl: `${path}/?source=local` }), changedResources({ method: 'POST', originalUrl: path }));
  }
  assert.ok(changedResources({ method: 'POST', originalUrl: '/api/prices/' }).includes('prices'));
});

test('both clients honor stream Retry-After seconds and HTTP dates instead of reconnecting every second', async () => {
  for (const value of ['265', new Date(Date.now() + 265000).toUTCString()]) {
    const timers = new Map();
    const context = { AbortController, TextDecoder, Math, setTimeout: (fn, delay) => { const id = {}; timers.set(id, { fn, delay }); return id; }, clearTimeout: id => timers.delete(id) };
    vm.createContext(context); vm.runInContext(read('web/react-app/src/services/changeStream.js').replace('export function', 'function'), context);
    const stop = context.createChangeStream({ connect: async () => ({ ok: false, status: 429, headers: { get: () => value } }), onChange() {} });
    await tick();
    assert.equal(timers.size, 1); assert.ok([...timers.values()][0].delay >= 263000);
    stop(); assert.equal(timers.size, 0);
  }
});

test('actual HTTP streaming delivers Web/Web, Mobile/Mobile and both cross-platform directions, and resets on reconnect', async t => {
  const database = revisionDatabase();
  const feeds = [createChangeFeed({ database }), createChangeFeed({ database })];
  const app = express();
  app.get('/events/:instance', (req, res) => feeds[Number(req.params.instance)].stream(req, res));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const stops = [];
  t.after(async () => {
    stops.forEach(stop => stop()); feeds.forEach(feed => feed.stop());
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  });
  const clients = ['web', 'web', 'mobile', 'mobile'].map((platform, i) => {
    const events = [];
    stops.push(transport()({ connect: signal => fetch(`${origin}/events/${i % 2}`, { signal }), onChange: event => events.push(event), retryMs: 5 }));
    return { platform, events };
  });
  await until(() => clients.every(client => client.events.some(event => event.reset)));
  for (const resource of ['fields', 'users', 'logs', 'audit-reports', 'prices', 'tickets', 'crop-cycles', 'block-farms', 'crop-year-compilations']) {
    await feeds[0].publish([resource]);
    await until(() => clients.every(client => client.events.some(event => event.resources?.includes(resource))));
  }
  database.disconnect();
  await feeds[0].publish(['offline-change']);
  await until(() => clients.every(client => client.events.some(event => event.resources?.includes('offline-change'))
    || client.events.filter(event => event.reset).length >= 2));
  assert.equal(database.attaches, 4, 'two instances each restart one listener');
});

test('stream role policy preserves platform restrictions instead of expanding Member Web or Super Admin Mobile access', () => {
  const roles = allowedRolesForRequest('GET', '/api/sync/events');
  assert.deepEqual(new Set(roles), new Set(Object.values(ROLES)));
  assert.equal(isRoleAllowedOnPlatform(ROLES.MEMBER_FARMER, 'web'), false);
  assert.equal(isRoleAllowedOnPlatform(ROLES.SUPER_ADMIN, 'mobile'), false);
  for (const role of [ROLES.FARM_MANAGER, ROLES.SRA_ADMIN]) {
    assert.equal(isRoleAllowedOnPlatform(role, 'web'), true);
    assert.equal(isRoleAllowedOnPlatform(role, 'mobile'), true);
  }
});

function webRuntime(fetchImpl, overrides = {}) {
  const window = new EventTarget();
  class CustomEvent extends Event { constructor(type, options = {}) { super(type); this.detail = options.detail; } }
  const context = { window, CustomEvent, navigator: { onLine: true }, document: { visibilityState: 'visible' },
    fetch: fetchImpl, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
    crypto: require('node:crypto').webcrypto, assertWebOnline() {}, fetchOperationPages: null, ...overrides };
  vm.createContext(context);
  const source = read('web/react-app/src/services/apiClient.js')
    .replace(/^import .*;\r?\n/gm, '').replaceAll('import.meta.env.VITE_APP_VERSION', "'test'")
    .replace(/export default \{[\s\S]*?\};/, '').replace(/export /g, '');
  vm.runInContext(source, context);
  return context;
}

test('Web price invalidation keeps unrelated field requests shared and caches their completed result', async () => {
  const requests = [];
  const runtime = webRuntime((url) => new Promise(resolve => { requests.push({ url, resolve }); }));
  const field = runtime.authenticatedRead('/api/fields');
  const price = runtime.authenticatedRead('/api/prices?limit=2');
  runtime.invalidateAuthenticatedResources(['prices', 'notifications']);
  const joinedField = runtime.authenticatedRead('/api/fields');
  assert.equal(field, joinedField, 'a price change must not duplicate a pending field read');
  assert.equal(requests.length, 2);
  requests[0].resolve({ ok: true, json: async () => ({ success: true, data: [{ id: 'FIELD-CURRENT' }] }) });
  requests[1].resolve({ ok: true, json: async () => ({ success: true, data: [{ id: 'PRICE-OLD' }] }) });
  await Promise.all([field, price, joinedField]);
  assert.equal((await runtime.authenticatedRead('/api/fields')).data[0].id, 'FIELD-CURRENT');
  assert.equal(requests.length, 2, 'the unaffected response remains reusable for navigation');
  assert.equal(runtime.peekAuthenticatedRead('/api/prices?limit=2'), null, 'the pre-change price never enters the cache');
});

test('Web resource revisions prevent an older response from replacing a newer post-change cache', async () => {
  const requests = [];
  const runtime = webRuntime(url => new Promise(resolve => { requests.push({ url, resolve }); }));
  const old = runtime.authenticatedRead('/api/fields');
  runtime.invalidateAuthenticatedResources(['fields']);
  const fresh = runtime.authenticatedRead('/api/fields');
  assert.notEqual(old, fresh);
  requests[1].resolve({ ok: true, json: async () => ({ success: true, data: [{ id: 'NEW' }] }) }); await fresh;
  runtime.invalidateAuthenticatedResources(['prices']);
  requests[0].resolve({ ok: true, json: async () => ({ success: true, data: [{ id: 'OLD' }] }) }); await old;
  assert.equal((await runtime.authenticatedRead('/api/fields')).data[0].id, 'NEW');
  assert.equal(requests.length, 2);
});

test('Web global reset, session invalidation and account switching still invalidate pending scoped reads', async () => {
  for (const boundary of ['reset', 'session', 'account']) {
    const requests = [];
    const runtime = webRuntime(url => new Promise(resolve => { requests.push({ url, resolve }); }));
    const old = runtime.authenticatedRead('/api/fields');
    const rejection = boundary === 'account' ? assert.rejects(old, { code: 'AUTH_CONTEXT_CHANGED' }) : null;
    if (boundary === 'account') runtime.clearAuthenticatedReadState();
    else runtime.invalidateAuthenticatedResources(boundary === 'session' ? ['session'] : []);
    const fresh = runtime.authenticatedRead('/api/fields');
    assert.notEqual(old, fresh);
    requests[0].resolve({ ok: true, json: async () => ({ success: true, data: [{ id: 'OLD' }] }) });
    if (rejection) await rejection; else await old;
    assert.equal(runtime.peekAuthenticatedRead('/api/fields'), null);
    requests[1].resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
    await fresh;
    assert.equal(runtime.peekAuthenticatedRead('/api/fields').data.length, 0, 'empty authoritative results remain valid');
  }
});

test('Web assignment invalidation preserves only unrelated prices and account tickets, including pending reads', async () => {
  const requests = [];
  const runtime = webRuntime(url => new Promise(resolve => requests.push({ url, resolve })));
  const paths = ['/api/prices?limit=52', '/api/tickets', '/api/fields', '/api/backups'];
  const pending = paths.map(url => runtime.authenticatedRead(url));
  runtime.invalidateAuthenticatedResources(['fields', 'session']);
  assert.equal(runtime.authenticatedRead(paths[0]), pending[0]);
  assert.equal(runtime.authenticatedRead(paths[1]), pending[1]);
  requests.forEach(request => request.resolve({ ok: true, json: async () => ({ success: true, data: [] }) }));
  await Promise.all(pending);
  assert.ok(runtime.peekAuthenticatedRead(paths[0]));
  assert.ok(runtime.peekAuthenticatedRead(paths[1]));
  assert.equal(runtime.peekAuthenticatedRead(paths[2]), null);
  assert.equal(runtime.peekAuthenticatedRead(paths[3]), null, 'unlisted resources are conservatively invalidated');
  runtime.invalidateAuthenticatedResources(['prices', 'session']);
  assert.equal(runtime.peekAuthenticatedRead(paths[0]), null, 'explicit price changes still refresh prices');
  assert.ok(runtime.peekAuthenticatedRead(paths[1]));
  runtime.clearAuthenticatedReadState();
  assert.equal(runtime.peekAuthenticatedRead(paths[1]), null, 'tickets cannot cross account or role boundaries');
});

test('Web resumes only the revision already applied to its caches and clears it on account changes', () => {
  const document = new EventTarget(); document.visibilityState = 'visible';
  const runtime = webRuntime(async () => {}, { document });
  const streams = [], timers = new Map();
  runtime.createChangeStream = options => { streams.push(options); return () => {}; };
  runtime.setTimeout = callback => { timers.set(callback, callback); return callback; };
  runtime.clearTimeout = callback => timers.delete(callback);
  vm.runInContext(read('web/react-app/src/services/realtimeService.js').replace(/^import .*;\r?\n/gm, '').replace('export function', 'function'), runtime);
  const stop = runtime.startRealtimeSync();
  const visibility = state => { document.visibilityState = state; document.dispatchEvent(new Event('visibilitychange')); };
  const firstRevision = 'a'.repeat(64);
  assert.equal(streams[0].initialRevision, null);
  streams[0].onChange({ reset: true, revision: firstRevision });
  visibility('hidden'); visibility('visible');
  assert.equal(streams[1].initialRevision, null, 'unflushed events cannot suppress a necessary reset');
  for (const callback of [...timers.values()]) { timers.delete(callback); callback(); }
  visibility('hidden'); visibility('visible');
  assert.equal(streams[2].initialRevision, firstRevision);
  runtime.clearAuthenticatedReadState();
  visibility('hidden'); visibility('visible');
  assert.equal(streams[3].initialRevision, null);
  stop();
});

test('both stream transports skip only unchanged resets when seeded with an applied revision', async t => {
  for (const initialRevision of ['a'.repeat(64), 'invalid', null]) {
    let writer;
    const body = new ReadableStream({ start(controller) { writer = controller; } });
    const events = [];
    const stop = transport()({ initialRevision, connect: async () => ({ ok: true, body }), onChange: event => events.push(event) });
    t.after(stop);
    const revision = 'a'.repeat(64);
    writer.enqueue(new TextEncoder().encode([
      { reset: true, revision },
      { resources: ['fields'], revision },
      { reset: true, revision: 'b'.repeat(64) }
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')));
    await until(() => events.some(event => event.revision === 'b'.repeat(64)));
    assert.equal(events.length, initialRevision === revision ? 2 : 3);
    assert.ok(events.some(event => event.resources?.includes('fields')), 'resource events remain deliverable even with the same revision');
    stop();
  }
});

test('reading notification state does not recursively refresh the inbox; actual changes still refresh it', async t => {
  const calls = [];
  const runtime = webRuntime(async (url, options) => {
    calls.push({ url, options });
    if (calls.length > 8) throw new Error('notification refresh loop');
    return { ok: true, json: async () => ({ success: true, data: [{ id: 'NOTICE-1' }] }) };
  });
  const pending = [];
  const stop = runtime.subscribeToAuthenticatedResource('/api/notifications/inbox?limit=50', {
    onData: () => pending.push(runtime.authenticatedRequest('/api/notifications/state/query', {
      method: 'POST', body: { ids: ['NOTICE-1'], expectedUserId: '01000001' }
    }))
  });
  t.after(stop);
  await tick(); await tick();
  assert.equal(calls.length, 2, 'one inbox read and one state query, without feedback');
  assert.equal(JSON.parse(calls[1].options.body)._mutation, undefined);
  await runtime.authenticatedRequest('/api/notifications/state', { method: 'POST', body: { ids: ['NOTICE-1'], action: 'read' } });
  await tick(); await Promise.all(pending);
  assert.equal(calls.filter(call => call.url.includes('/inbox')).length, 2);
  assert.ok(JSON.parse(calls.find(call => call.url === '/api/notifications/state').options.body)._mutation);
});

test('notification and background bookkeeping throttling cannot pause business submissions', async () => {
  const runtime = webRuntime(async () => ({ ok: false, status: 429,
    headers: { get: () => '265' }, json: async () => ({ success: false, error: 'Too many requests.' }) }));
  let pauseEvents = 0;
  runtime.window.addEventListener('hugpong:mutation-rate-limited', () => pauseEvents++);
  await assert.rejects(runtime.authenticatedRequest('/api/notifications/state/query', { method: 'POST', body: { ids: ['N'] } }), { status: 429, retryAfterMs: 265000 });
  assert.equal(pauseEvents, 0);
  assert.equal(runtime.getMutationCooldownRemainingSeconds(), 0);
  await assert.rejects(runtime.authenticatedRequest('/api/notifications/state', { method: 'POST', body: { ids: ['N'], action: 'read' } }), { status: 429 });
  await assert.rejects(runtime.authenticatedRequest('/api/terminal-diagnostics/activity', { method: 'POST', body: { event: 'HEARTBEAT' } }), { status: 429 });
  await assert.rejects(runtime.authenticatedRequest('/api/terminal-diagnostics/sync', { method: 'POST', body: {} }), { status: 429 });
  assert.equal(pauseEvents, 0); assert.equal(runtime.getMutationCooldownRemainingSeconds(), 0);
  await assert.rejects(runtime.authenticatedRequest('/api/logs', { method: 'POST', body: { id: 'L' } }), { status: 429 });
  assert.equal(pauseEvents, 1);
  assert.ok(runtime.getMutationCooldownRemainingSeconds() > 0);
});

test('resource and loader subscriptions respect Retry-After even on focus, reconnect and invalidation', async () => {
  for (const useLoader of [false, true]) {
    const timers = new Map();
    let count = 0;
    const runtime = webRuntime(async () => {
      count++;
      return { ok: false, status: 429, headers: { get: () => '265' },
        json: async () => ({ success: false, error: 'Too many requests.' }) };
    }, { setTimeout: (callback, delay) => { const id = {}; timers.set(id, { callback, delay }); return id; }, clearTimeout: id => timers.delete(id) });
    const stop = useLoader
      ? runtime.subscribeToAuthenticatedLoader(({ force }) => runtime.authenticatedRead('/api/notifications/inbox', { force }), { resources: ['notifications'] })
      : runtime.subscribeToAuthenticatedResource('/api/notifications/inbox');
    try {
      await tick();
      assert.equal(count, 1);
      assert.ok([...timers.values()].some(timer => timer.delay >= 264000));
      runtime.window.dispatchEvent(new Event('focus'));
      runtime.announceConnectionRestored();
      runtime.invalidateAuthenticatedResources(['notifications']);
      await tick();
      assert.equal(count, 1, 'events cannot bypass the server retry deadline');
    } finally { stop(); }
    assert.equal(timers.size, 0);
  }
});

test('empty notification inboxes do not request account state', async () => {
  const context = { calls: 0, authenticatedRequest: () => { context.calls++; }, Promise };
  vm.createContext(context);
  vm.runInContext(read('web/react-app/src/services/notificationService.js').replace(/^import .*;\r?\n/gm, '').replace(/export /g, ''), context);
  const result = await context.fetchNotificationState('01000001', []);
  assert.equal(result.success, true);
  assert.equal(result.data.length, 0);
  assert.equal(context.calls, 0);
});

test('change events during failed Web reads cannot bypass backoff and fresh data renders after the delay', async t => {
  for (const loader of [false, true]) {
    let clock = 10000, calls = 0, release;
    const timers = new Map(), values = [];
    class Clock extends Date { static now() { return clock; } }
    const runtime = webRuntime(async () => {
      calls++;
      if (calls === 1) return new Promise(resolve => { release = resolve; });
      return { ok: true, json: async () => ({ success: true, data: [{ id: 'FRESH' }] }) };
    }, { Date: Clock, setTimeout: (callback, delay) => { const id = {}; timers.set(id, { callback, delay }); return id; }, clearTimeout: id => timers.delete(id) });
    const options = { resources: ['fields'], onData: response => values.push(response.data) };
    const stop = loader ? runtime.subscribeToAuthenticatedLoader(({ force }) => runtime.authenticatedRead('/api/fields', { force }), options)
      : runtime.subscribeToAuthenticatedResource('/api/fields', options);
    t.after(stop); await tick();
    runtime.invalidateAuthenticatedResources(['fields']);
    release({ ok: false, status: 503, json: async () => ({ success: false, error: 'Temporary outage' }) }); await tick();
    for (let index = 0; index < 25; index++) runtime.invalidateAuthenticatedResources(['fields']);
    await tick(); assert.equal(calls, 1);
    const [id, timer] = [...timers.entries()].find(([, item]) => item.delay === 1000);
    clock += 1000; timers.delete(id); timer.callback(); await tick();
    assert.equal(calls, 2); assert.equal(values.at(-1)[0].id, 'FRESH'); stop();
  }
});

test('returning to a Web tab resumes a failed refresh even when its saved data is recent', async t => {
  for (const loader of [false, true]) {
    let clock = 10000, calls = 0;
    const timers = new Map(), seen = [];
    class Clock extends Date { static now() { return clock; } }
    const runtime = webRuntime(async () => {
      calls++;
      return calls === 2 ? { ok: false, status: 503, json: async () => ({ success: false }) }
        : { ok: true, json: async () => ({ success: true, data: [{ id: calls === 1 ? 'SAVED' : 'FRESH' }] }) };
    }, { Date: Clock, setTimeout: (callback, delay) => { const id = {}; timers.set(id, { callback, delay }); return id; }, clearTimeout: id => timers.delete(id) });
    const options = { resources: ['fields'], onData: response => seen.push(response.data) };
    const stop = loader ? runtime.subscribeToAuthenticatedLoader(({ force }) => runtime.authenticatedRead('/api/fields', { force }), options)
      : runtime.subscribeToAuthenticatedResource('/api/fields', options);
    t.after(stop); await tick();
    runtime.invalidateAuthenticatedResources(['fields']); await tick(); assert.equal(calls, 2);
    runtime.document.visibilityState = 'hidden';
    const [id, timer] = [...timers.entries()].find(([, item]) => item.delay === 1000);
    clock += 1000; timers.delete(id); timer.callback(); await tick(); assert.equal(calls, 2);
    runtime.document.visibilityState = 'visible'; runtime.window.dispatchEvent(new Event('focus'));
    await tick(); assert.equal(calls, 3); assert.equal(seen.at(-1)[0].id, 'FRESH');
    runtime.window.dispatchEvent(new Event('focus')); await tick(); assert.equal(calls, 3, 'healthy recent data does not refetch on every focus');
    stop();
  }
});

test('an open Web price subscription receives a newly published price without navigation or manual refresh', async t => {
  let latest = { id: 'PRICE-OLD', sugarPricePerLkg: 2500 };
  const runtime = webRuntime(async () => ({ ok: true, json: async () => ({ success: true, data: [latest] }) }));
  runtime.fromPrice = (id, row) => ({ ...row, id });
  runtime.sortNewestFirst = value => value;
  vm.runInContext(read('web/react-app/src/services/pricesService.js').replace(/^import .*;\r?\n/gm, '').replace(/export /g, ''), runtime);
  const updates = [];
  const stop = runtime.subscribeToPrices({ onUpdate: value => updates.push(value) });
  t.after(stop);
  await until(() => updates.length === 1);
  latest = { id: 'PRICE-NEW', sugarPricePerLkg: 2600 };
  runtime.invalidateAuthenticatedResources(['prices']);
  await until(() => updates.at(-1)?.currentPrice.id === 'PRICE-NEW');
  assert.equal(updates.at(-1).currentPrice.sugarPricePerLkg, 2600);
});

test('Web shared reads deduplicate; remote changes during loads supersede stale responses and empty results remove rows', async t => {
  let resolveOld;
  let calls = 0;
  const runtime = webRuntime(async () => {
    calls++;
    if (calls === 1) return new Promise(resolve => { resolveOld = () => resolve({ ok: true, json: async () => ({ success: true, data: [{ id: 'STALE' }] }) }); });
    return { ok: true, json: async () => ({ success: true, data: [] }) };
  });
  const seenA = [], seenB = [];
  const a = runtime.subscribeToAuthenticatedResource('/api/fields', { onData: value => seenA.push(value) });
  const b = runtime.subscribeToAuthenticatedLoader(({ force }) => runtime.authenticatedRead('/api/fields', { force }), {
    resources: ['fields'], onData: value => seenB.push(value)
  });
  t.after(() => { a(); b(); });
  assert.equal(calls, 1);
  runtime.invalidateAuthenticatedResources(['fields']);
  resolveOld();
  await until(() => seenA.length && seenB.length);
  assert.equal(calls, 2, 'one follow-up read shared across both subscription types');
  assert.equal(seenA.at(-1).data.length, 0);
  assert.equal(seenB.at(-1).data.length, 0);
  assert.equal(runtime.peekAuthenticatedRead('/api/fields').data.length, 0);
});

test('Android field/session refreshes reuse unrelated data until the authorized assignment changes', async t => {
  let changed = false;
  const device = mobileRuntime(ROLES.FARM_MANAGER, url => changed && url === '/auth/session'
    ? Promise.resolve({ success: true, user: { employeeId: 'MANAGER-1', role: ROLES.FARM_MANAGER, fieldId: '', blockFarmId: 'FARM-2' } }) : null);
  t.after(device.stop); await device.stop.initialRefresh;
  let before = device.requests.length, notifications = device.context.notifications;
  device.change({ resources: ['fields', 'session'] });
  await until(() => device.context.notifications > notifications);
  assert.deepEqual(device.requests.slice(before).sort(), ['/api/fields', '/auth/session']);
  changed = true; before = device.requests.length; notifications = device.context.notifications;
  device.change({ resources: ['fields', 'session'] });
  await until(() => device.context.notifications > notifications);
  const refreshed = device.requests.slice(before);
  for (const url of ['/api/block-farms', '/api/fields', '/api/crop-cycles', '/api/logs', '/api/prices?limit=52', '/api/users?limit=50', '/api/tickets']) {
    assert.ok(refreshed.includes(url), `${url} must refresh after assignment changes`);
  }
});

test('Android local log mutations refresh the dependent field graph without reloading profiles or prices', async t => {
  const device = mobileRuntime(ROLES.FARM_MANAGER); t.after(device.stop);
  await device.stop.initialRefresh;
  const before = device.requests.length, notifications = device.context.notifications;
  device.mutation('/api/logs');
  await until(() => device.context.notifications > notifications);
  const requests = device.requests.slice(before);
  assert.deepEqual(requests.sort(), ['/api/fields', '/api/crop-cycles', '/api/logs', '/api/audit-reports?view=manager&limit=50', '/api/audit-events?limit=50'].sort());
});

test('Web dashboard telemetry changes fetch only the affected tile', async t => {
  const requests = [], updates = [];
  let clock = 100000;
  const runtime = webRuntime(async url => { requests.push(url); return { ok: true, json: async () => ({ success: true,
    data: url === '/api/terminal-diagnostics' ? { subjects: [] } : [] }) }; }, {
    Date: class extends Date { static now() { return clock; } },
    ROLE_KEYS: { SUPER_ADMIN: 'superadmin', SRA_ADMIN: 'admin', FARM_MANAGER: 'manager' },
    sortNewestFirst: rows => rows, sortOperationsNewestFirst: rows => rows, sortCropYearsNewestFirst: rows => rows, uniqueRecordsById: rows => rows
  });
  for (const entity of ['Price', 'Field', 'BlockFarm', 'Operation', 'Report', 'Ticket']) runtime[`from${entity}`] = (id, row) => ({ ...row, id });
  vm.runInContext(read('web/react-app/src/services/dashboardService.js').replace(/^import[\s\S]*?;\r?$/gm, '').replace(/export /g, ''), runtime);
  const stop = runtime.subscribeToDashboardData({ roleKey: 'manager', user: { employeeId: 'FM-1' }, onUpdate: value => updates.push(value) });
  t.after(stop); await until(() => updates.length === 1);
  const before = requests.length;
  clock += 11 * 60 * 1000;
  runtime.invalidateAuthenticatedResources(['terminal-diagnostics']);
  await until(() => updates.length === 2);
  assert.deepEqual(requests.slice(before), ['/api/terminal-diagnostics']);
});

test('all Web dashboards refresh only affected data after cache expiry and fully reload on scope/reset/focus', async t => {
  for (const roleKey of ['manager', 'admin', 'superadmin']) {
    const requests = [], updates = [];
    let clock = 100000, version = 1;
    const runtime = webRuntime(async url => {
      requests.push(url);
      const data = url === '/api/terminal-diagnostics' ? { subjects: [{ id: `DEVICE-${version}` }] }
        : url === '/api/system-diagnostics' ? { version }
        : url === '/api/fields' ? [{ id: `FIELD-${version}` }]
        : url === '/api/prices?limit=2' ? [{ id: `PRICE-${version}` }] : [];
      return { ok: true, json: async () => ({ success: true, data }) };
    }, { Date: class extends Date { static now() { return clock; } },
      ROLE_KEYS: { SUPER_ADMIN: 'superadmin', SRA_ADMIN: 'admin', FARM_MANAGER: 'manager' },
      sortNewestFirst: rows => rows, sortOperationsNewestFirst: rows => rows, sortCropYearsNewestFirst: rows => rows, uniqueRecordsById: rows => rows });
    for (const entity of ['Price', 'Field', 'BlockFarm', 'Operation', 'Report', 'Ticket']) runtime[`from${entity}`] = (id, row) => ({ ...row, id });
    vm.runInContext(read('web/react-app/src/services/dashboardService.js').replace(/^import[\s\S]*?;\r?$/gm, '').replace(/export /g, ''), runtime);
    const stop = runtime.subscribeToDashboardData({ roleKey, user: { employeeId: 'OWNER-1' }, onUpdate: value => updates.push(value) });
    t.after(stop); await until(() => updates.length === 1);
    const initialPaths = [...requests].sort();
    let before = requests.length, expectedUpdates = updates.length;
    clock += 11 * 60 * 1000; version++;
    const resource = roleKey === 'admin' ? 'prices' : 'terminal-diagnostics';
    runtime.invalidateAuthenticatedResources([resource]);
    await until(() => updates.length > expectedUpdates);
    assert.deepEqual(requests.slice(before), [roleKey === 'admin' ? '/api/prices?limit=2' : '/api/terminal-diagnostics'], roleKey);
    if (roleKey !== 'superadmin') assert.equal(updates.at(-1).fields[0].id, 'FIELD-1', 'unaffected loaded snapshot remains visible');
    for (const boundary of ['session', 'reset', 'account', 'focus', 'reconnect']) {
      before = requests.length; expectedUpdates = updates.length;
      clock += 11 * 60 * 1000; version++;
      if (boundary === 'session') runtime.invalidateAuthenticatedResources(['session']);
      if (boundary === 'reset') runtime.invalidateAuthenticatedResources([]);
      if (boundary === 'account') { runtime.clearAuthenticatedReadState(); runtime.invalidateAuthenticatedResources([resource]); }
      if (boundary === 'focus') runtime.window.dispatchEvent(new Event('focus'));
      if (boundary === 'reconnect') runtime.announceConnectionRestored();
      await until(() => updates.length > expectedUpdates);
      assert.deepEqual(requests.slice(before).sort(), initialPaths, `${roleKey}: ${boundary} must refresh every source`);
      if (roleKey !== 'superadmin') assert.equal(updates.at(-1).fields[0].id, `FIELD-${version}`);
    }
    if (roleKey === 'superadmin') {
      before = requests.length; expectedUpdates = updates.length; version++;
      clock += 11 * 60 * 1000;
      runtime.invalidateAuthenticatedResources(['system-diagnostics']);
      await until(() => updates.length > expectedUpdates);
      assert.deepEqual(requests.slice(before), ['/api/system-diagnostics']);
      assert.equal(updates.at(-1).systemDiagnostics.version, version);
    }
    stop();
  }
});

test('selective Web dashboard reads preserve coherent field groups and never hide failed sources', async () => {
  const runtime = webRuntime(async () => assert.fail('This fixture must not contact the network.'));
  const previous = new Map(), calls = [];
  const resources = ['prices', 'fields', 'block-farms', 'crop-cycles', 'logs', 'terminal-diagnostics'];
  const requests = resources.map(resource => async () => { calls.push(resource); return { data: [resource] }; });
  const options = { resourceNames: resources, groups: [[1, 2, 3, 4]] };
  await runtime.settleResourceReads(requests, previous, options);
  calls.length = 0;
  await runtime.settleResourceReads(requests, previous, { ...options, changedResources: ['fields'] });
  assert.deepEqual(calls.sort(), ['fields', 'block-farms', 'crop-cycles', 'logs'].sort());
  calls.length = 0;
  const failing = [...requests]; failing[1] = async () => { throw new Error('Temporary field outage'); };
  const partial = await runtime.settleResourceReads(failing, previous, { ...options, changedResources: ['fields'] });
  assert.ok(partial.refreshError);
  assert.equal(partial.values[1].data[0], 'fields', 'retain the last coherent snapshot');
  calls.length = 0;
  await runtime.settleResourceReads(requests, previous, { ...options, changedResources: ['terminal-diagnostics'] });
  assert.deepEqual(calls.sort(), ['fields', 'block-farms', 'crop-cycles', 'logs', 'terminal-diagnostics'].sort(), 'failed sources still retry during an unrelated event');
});

test('Android notification queries do not trigger refresh; business mutations still do', async () => {
  const calls = [], mutations = [];
  const context = {
    authenticationGeneration: 0,
    auth: { currentUser: { uid: '01000001' } }, STORAGE_KEYS: { AUTH_TOKEN: 'token' },
    getItem: async () => 'existing-token', getMobileClientInstanceId: async () => 'existing-device',
    mobileHeaders: () => ({}), parseResponse: async value => value,
    fetchFromApi: async (url, options) => { calls.push({ url, options }); return { success: true, data: [] }; },
    mutationListeners: new Set([url => mutations.push(url)])
  };
  vm.createContext(context);
  const source = read('mobile/src/services/authService.js');
  vm.runInContext(source.slice(source.indexOf('export async function authenticatedRequest('),
    source.indexOf('export async function loginWithServer(')).replace('export ', ''), context);
  await context.authenticatedRequest('/api/notifications/state/query', { method: 'POST', body: { ids: ['NOTICE-1'], expectedUserId: '01000001' } });
  assert.equal(calls.length, 1);
  assert.equal(mutations.length, 0);
  assert.equal(JSON.parse(calls[0].options.body).expectedUserId, '01000001');
  await context.authenticatedRequest('/api/prices', { method: 'POST', body: { price: 100 } });
  assert.deepEqual(mutations, ['/api/prices']);
});

test('Web logout blocks old authenticated reads and disposed subscriptions receive no further updates', async () => {
  let resolve;
  const runtime = webRuntime(() => new Promise(done => { resolve = () => done({ ok: true, json: async () => ({ success: true, data: ['PRIVATE'] }) }); }));
  let updates = 0;
  const stop = runtime.subscribeToAuthenticatedResource('/api/users', { onData: () => updates++ });
  runtime.clearAuthenticatedReadState();
  stop(); resolve(); await tick();
  assert.equal(updates, 0);
  assert.equal(runtime.peekAuthenticatedRead('/api/users'), null);
});

test('a delayed Web 401 cannot revoke the account signed in after that request started', async () => {
  let resolve;
  const runtime = webRuntime(() => new Promise(done => { resolve = () => done({ ok: false, status: 401,
    json: async () => ({ success: false, code: 'SESSION_REVOKED', error: 'Old session expired' }) }); }));
  let revoked = 0;
  runtime.window.addEventListener('hugpong:session-revoked', () => revoked++);
  const request = runtime.authenticatedRead('/api/users');
  runtime.clearAuthenticatedReadState();
  resolve();
  await assert.rejects(request, { code: 'AUTH_CONTEXT_CHANGED' });
  assert.equal(revoked, 0);
});

test('Web and Android stream parser implementations stay identical and ignore heartbeats / fragmented frames', async () => {
  assert.equal(read('mobile/src/services/changeStream.js'), read('web/react-app/src/services/changeStream.js'));
  let writer;
  const body = new ReadableStream({ start(controller) { writer = controller; } });
  const events = [];
  const stop = transport()({ connect: async () => ({ ok: true, body }), onChange: event => events.push(event) });
  const encoder = new TextEncoder();
  writer.enqueue(encoder.encode('data: {"heart'));
  writer.enqueue(encoder.encode('beat":true}\n\ndata: {"resources":["fields"]}\n\n'));
  await until(() => events.length);
  stop();
  assert.equal(events.length, 1);
  assert.equal(events[0].resources[0], 'fields');
});

function mobileRuntime(role = ROLES.MEMBER_FARMER, requestOverride, { immediateNetwork = false } = {}) {
  let onChange, appChange, networkChange, mutationChange;
  let online = true;
  const requests = [];
  const owner = role === ROLES.MEMBER_FARMER ? 'MEMBER-1' : 'MANAGER-1';
  const session = { employeeId: owner, role, phoneVerified: true, fieldId: '', blockFarmId: 'FARM-1' };
  const data = {
    '/api/block-farms': [{ id: 'FARM-1', managerUserId: owner }],
    '/api/fields': [{ id: 'FIELD-1', memberUserId: owner, blockFarmId: 'FARM-1', status: 'ACTIVE', currentCycleId: 'CYCLE-1', updatedAt: 'SERVER-V1' }],
    '/api/crop-cycles': [{ id: 'CYCLE-1', fieldId: 'FIELD-1' }],
    '/api/logs': [], '/api/prices?limit=52': [], '/api/tickets': [], '/api/tickets?view=history&limit=20': [],
    '/api/users?limit=50': [], '/api/audit-reports?view=manager&limit=50': [], '/api/audit-reports?view=inbox&limit=20': [],
    '/api/audit-reports?view=history&limit=50': [], '/api/audit-events?limit=50': []
  };
  const queue = [];
  const context = { console: { warn() {} }, Date, Map, Set, Promise, setTimeout, clearTimeout,
    CURRENT_SESSION: session, IS_SYNCED: true, ROLES, canonicalRole,
    activeCloudRefresh: null, auth: { currentUser: { uid: owner } },
    getCurrentSession: () => context.CURRENT_SESSION,
    STORAGE_KEYS: new Proxy({}, { get: (_obj, key) => key }), getCachedItem: () => ({}), getItem: async () => 'TOKEN',
    saveItem: async () => true, multiSave: async () => true, removeItems: async () => true,
    getNetworkStatus: () => online, getOutboxQueue: () => queue, getOutboxCount: () => queue.length,
    getPendingSyncCount: () => queue.length, notify: () => { context.notifications++; }, notifications: 0,
    AppState: { currentState: 'active', addEventListener: (_name, callback) => { appChange = callback; return { remove() {} }; } },
    subscribeToNetwork: callback => { networkChange = callback; if (immediateNetwork) callback(online); return () => {}; },
    subscribeToServerMutations: callback => { mutationChange = callback; return () => {}; }, setServerReadRevision() {},
    startRealtimeSync: callback => { onChange = callback; return () => {}; },
    normalizeSessionUser: value => value,
    cleanupDuplicateLogs: value => value, sortOperationsNewestFirst: value => value, sortNewestFirst: value => value,
    uniqueRecordsById: value => value, SUPPORT_TICKET_STATUS: { PENDING_SUBMISSION: 'PENDING_SUBMISSION' },
    sessionDistrictId: () => '', SRA_OFFLINE_SNAPSHOT_SCHEMA_VERSION: 1, sraOfflineSnapshotStorageKey: value => value,
    userDirectoryNextCursor: null, userDirectoryHasMore: false, auditEventsNextCursor: null, auditEventsHasMore: false,
    performMobileSync: async () => {},
    authenticatedRequest: async url => {
      requests.push(url);
      if (requestOverride) { const override = requestOverride(url); if (override) return override; }
      if (url === '/auth/session') return { success: true, user: { ...session } };
      return { success: true, data: structuredClone(data[url] || []), page: {} };
    },
    fetchOperationPages: request => request('/api/logs')
  };
  for (const name of ['blockFarms', 'fields', 'cropCycles', 'archivedFields', 'operationLogs', 'priceHistory', 'supportTickets', 'users', 'pendingUsers', 'auditReports', 'systemHistory', 'sraCertifiedAuditHistory']) context[name] = [];
  for (const entity of ['BlockFarm', 'Field', 'Cycle', 'OperationLog', 'Price', 'SupportTicket', 'User', 'AuditReport']) {
    context[`from${entity}Document`] = (id, value) => ({ ...value, id });
  }
  vm.createContext(context);
  vm.runInContext(read('mobile/src/domain/pendingFieldReplica.js').replace('export function', 'function'), context);
  const store = read('mobile/src/data/dataStore.js');
  const source = store.slice(store.indexOf('const responseRecords ='), store.indexOf('let activeCloudSyncStop ='))
    .replace(/export const /g, 'var ');
  vm.runInContext(source, context);
  const stop = context.listenToCloudSync();
  return { context, data, queue, requests, stop, change: event => onChange(event), mutation: path => mutationChange(path),
    network(value) { online = value; networkChange(value); }, app(value) { appChange(value); } };
}

test('Android initial online subscription and repeated online reports do not reload the full replica', async t => {
  const device = mobileRuntime(ROLES.FARM_MANAGER, undefined, { immediateNetwork: true });
  t.after(device.stop);
  await device.stop.initialRefresh;
  assert.equal(device.requests.filter(url => url === '/api/fields').length, 1);
  assert.equal(device.requests.filter(url => url === '/auth/session').length, 1);
  const before = device.requests.length;
  device.network(true); device.network(true);
  await tick();
  assert.equal(device.requests.length, before, 'unchanged connectivity is not a recovery event');
  device.network(false); device.network(true);
  await until(() => device.requests.filter(url => url === '/api/fields').length === 2);
  assert.ok(device.requests.slice(before).includes('/auth/session'), 'real recovery still revalidates the account');
});

test('Android deferred refresh preserves safe HTTP diagnostics without leaking server payloads or credentials', async t => {
  const failure = Object.assign(new Error('Bearer PRIVATE-TOKEN secret server payload'), {
    status: 429, code: 'MOBILE_SESSION_RATE_LIMITED', referenceId: 'AUTH-20261115-1234ABCD', retryAfterMs: 70000,
    data: { token: 'PRIVATE-TOKEN' }
  });
  const device = mobileRuntime(ROLES.FARM_MANAGER, url => url === '/auth/session' ? Promise.reject(failure) : null);
  t.after(device.stop);
  const warnings = [];
  device.context.console.warn = (...args) => warnings.push(args);
  await device.stop.initialRefresh;
  assert.equal(device.context.getCloudDataStatus().phase, 'ERROR');
  assert.equal(device.context.getCloudDataStatus().hasSnapshot, true, 'successful authorized resource reads remain usable');
  assert.equal(warnings.length, 1);
  const details = warnings[0][1];
  assert.equal(details.failures[0].status, 429);
  assert.equal(details.failures[0].code, 'MOBILE_SESSION_RATE_LIMITED');
  assert.equal(details.failures[0].referenceId, 'AUTH-20261115-1234ABCD');
  assert.equal(details.retryAfterMs, 70000);
  assert.ok(details.resources.includes('session'));
  assert.doesNotMatch(JSON.stringify(warnings), /PRIVATE-TOKEN|secret server payload|Bearer/);
});

test('Android secondary failures retain old lists while new fields and prices render and recover automatically', async t => {
  let failing = false;
  const failed = new Set(['/api/tickets', '/api/users?limit=50', '/api/audit-events?limit=50']);
  const device = mobileRuntime(ROLES.FARM_MANAGER, url => failing && failed.has(url) ? Promise.reject(Object.assign(new Error('Temporary secondary outage'), { status: 503 })) : null);
  t.after(device.stop); await device.stop.initialRefresh;
  device.context.supportTickets.push({ id: 'TICKET-CACHED', status: 'OPEN' });
  device.context.users.push({ id: 'USER-CACHED' }); device.context.systemHistory.push({ id: 'EVENT-CACHED' });
  failing = true;
  device.data['/api/fields'][0].updatedAt = 'SERVER-V2';
  device.data['/api/prices?limit=52'] = [{ id: 'PRICE-V2', sugarPricePerLkg: 2600 }];
  device.change({ reset: true });
  await until(() => device.context.fields[0]?.updatedAt === 'SERVER-V2' && device.context.priceHistory[0]?.id === 'PRICE-V2' && device.context.getCloudDataStatus().phase === 'ERROR');
  assert.equal(device.context.supportTickets[0].id, 'TICKET-CACHED');
  assert.equal(device.context.users[0].id, 'USER-CACHED'); assert.equal(device.context.systemHistory[0].id, 'EVENT-CACHED');
  device.data['/api/tickets'] = [{ id: 'TICKET-V2', status: 'OPEN' }]; failing = false;
  await until(() => device.context.supportTickets[0]?.id === 'TICKET-V2' && device.context.getCloudDataStatus().phase === 'READY');
});

test('Android a failed field graph retains its coherent snapshot without holding back prices or tickets', async t => {
  let failing = false;
  const device = mobileRuntime(ROLES.MEMBER_FARMER, url => failing && url === '/api/fields' ? Promise.reject(new Error('Fields unavailable')) : null);
  t.after(device.stop); await device.stop.initialRefresh;
  failing = true;
  device.data['/api/crop-cycles'] = [{ id: 'CYCLE-NEW', fieldId: 'FIELD-1' }];
  device.data['/api/prices?limit=52'] = [{ id: 'PRICE-NEW' }]; device.data['/api/tickets'] = [{ id: 'TICKET-NEW', status: 'OPEN' }];
  device.change({ reset: true });
  await until(() => device.context.priceHistory[0]?.id === 'PRICE-NEW' && device.context.supportTickets[0]?.id === 'TICKET-NEW');
  assert.equal(device.context.fields[0].updatedAt, 'SERVER-V1'); assert.equal(device.context.cropCycles[0].id, 'CYCLE-1');
});

test('a temporary Android profile refresh outage cannot block authorized fields or prices', async t => {
  let failing = false;
  const device = mobileRuntime(ROLES.MEMBER_FARMER, url => failing && url === '/auth/session'
    ? Promise.reject(Object.assign(new Error('Profile temporarily unavailable'), { status: 503 })) : null);
  t.after(device.stop); await device.stop.initialRefresh;
  failing = true;
  device.data['/api/fields'][0].updatedAt = 'SERVER-V2'; device.data['/api/prices?limit=52'] = [{ id: 'PRICE-V2' }];
  device.change({ reset: true });
  await until(() => device.context.fields[0]?.updatedAt === 'SERVER-V2' && device.context.priceHistory[0]?.id === 'PRICE-V2');
  assert.equal(device.context.CURRENT_SESSION.employeeId, 'MEMBER-1'); assert.equal(device.context.getCloudDataStatus().phase, 'ERROR');
});

test('Web fields keep successful updates during a directory outage and the same subscription retries the failed read', async t => {
  let failed = false, version = 'V1'; const updates = [], errors = [];
  const runtime = webRuntime(async url => ({ ok: !(failed && url === '/api/users'), status: failed && url === '/api/users' ? 503 : 200,
    json: async () => failed && url === '/api/users' ? { success: false, error: 'Directory unavailable' } : { success: true, data:
      url === '/api/fields' ? [{ id: 'FIELD-1', updatedAt: version }] : url === '/api/users' ? [{ id: 'MEMBER-1', canonicalRole: 'MEMBER_FARMER' }] : [] } }), {
    fromField: (id, row) => ({ ...row, id }), fromBlockFarm: (id, row) => ({ ...row, id }), fromUser: (id, row) => ({ ...row, id }),
    sortCropYearsNewestFirst: rows => rows, uniqueRecordsById: rows => rows
  });
  const service = read('web/react-app/src/services/fieldsService.js').replace(/^import[\s\S]*?;\r?$/gm, '').replace(/export /g, '');
  vm.runInContext(service, runtime);
  const stop = runtime.subscribeToFieldsData({ user: { employeeId: 'FM-1', canonicalRole: 'FARM_MANAGER' }, onUpdate: value => updates.push(value), onError: error => errors.push(error) });
  t.after(stop); await until(() => updates.length === 1);
  failed = true; version = 'V2';
  runtime.window.dispatchEvent(new runtime.CustomEvent('hugpong:server-mutation', { detail: { resources: ['fields', 'users'] } }));
  await until(() => updates.some(update => update.fields[0]?.updatedAt === 'V2'));
  assert.equal(updates.at(-1).memberUsers[0].id, 'MEMBER-1'); assert.ok(updates.at(-1).error); assert.ok(errors.length);
  failed = false;
  await until(() => updates.at(-1).error === null);
});

test('Web retries failed resources only, and retains invalidations received during a retry cooldown', async () => {
  for (const newInvalidation of [false, true]) {
    let clock = 1000, failing = true, price = 'V1'; const timers = new Map(), requests = [], updates = [];
    class Clock extends Date { static now() { return clock; } }
    const runtime = webRuntime(async () => { throw new Error('No direct HTTP required'); }, {
      Date: Clock, setTimeout: (callback, delay) => { const id = {}; timers.set(id, { callback, delay }); return id; }, clearTimeout: id => timers.delete(id)
    });
    const previous = new Map();
    const stop = runtime.subscribeToAuthenticatedLoader(async ({ retryOnly }) => {
      const batch = await runtime.settleResourceReads([
        () => { requests.push('prices'); return { data: price }; },
        () => { requests.push('users'); if (failing) throw Object.assign(new Error('Cooldown'), { retryAfterMs: 265000 }); return { data: 'USERS-V2' }; }
      ], previous, { retryOnly });
      return { price: batch.values[0].data, users: batch.values[1].data, refreshError: batch.refreshError };
    }, { resources: ['users', 'prices'], onData: value => updates.push(value) });
    try {
      await tick(); assert.equal(updates[0].price, 'V1');
      failing = false; price = 'V2';
      if (newInvalidation) runtime.window.dispatchEvent(new runtime.CustomEvent('hugpong:server-mutation', { detail: { resources: ['prices'] } }));
      await tick(); assert.deepEqual(requests, ['prices', 'users']);
      clock += 265000;
      const timer = [...timers.values()][0]; timers.clear(); timer.callback(); await tick();
      assert.equal(updates.at(-1).users, 'USERS-V2');
      assert.equal(updates.at(-1).price, newInvalidation ? 'V2' : 'V1');
      assert.equal(requests.filter(path => path === 'prices').length, newInvalidation ? 2 : 1);
    } finally { stop(); }
  }
});

test('Web role dashboards render independent updates while keeping a failed field graph or ticket list intact', async t => {
  for (const roleKey of ['manager', 'admin', 'superadmin']) {
    let failing = false, version = 'V1'; const updates = [];
    const runtime = webRuntime(async url => {
      const failure = failing && url === (roleKey === 'superadmin' ? '/api/tickets' : '/api/fields');
      const data = url === '/api/prices?limit=2' ? [{ id: `PRICE-${version}` }]
        : url === '/api/fields' ? [{ id: `FIELD-${version}` }]
        : url === '/api/crop-cycles' ? [{ id: `CYCLE-${version}` }]
        : url === '/api/tickets' ? [{ id: `TICKET-${version}` }]
        : url === '/api/terminal-diagnostics' ? { subjects: [{ id: `DEVICE-${version}` }] }
        : url === '/api/users?reviewQueue=true' ? [{ id: `PENDING-${version}`, reviewQueueEligible: true }]
        : url === '/api/system-diagnostics' ? { version } : [];
      return { ok: !failure, status: failure ? 503 : 200, json: async () => failure ? { success: false, error: 'Temporary endpoint outage' } : { success: true, data } };
    }, { ROLE_KEYS: { SUPER_ADMIN: 'superadmin', SRA_ADMIN: 'admin', FARM_MANAGER: 'manager' },
      sortNewestFirst: rows => rows, sortOperationsNewestFirst: rows => rows, sortCropYearsNewestFirst: rows => rows, uniqueRecordsById: rows => rows });
    for (const entity of ['Price', 'Field', 'BlockFarm', 'Operation', 'Report', 'Ticket']) runtime[`from${entity}`] = (id, row) => ({ ...row, id });
    vm.runInContext(read('web/react-app/src/services/dashboardService.js').replace(/^import[\s\S]*?;\r?$/gm, '').replace(/export /g, ''), runtime);
    const stop = runtime.subscribeToDashboardData({ roleKey, user: { employeeId: 'LOCAL-USER' }, onUpdate: value => updates.push(value) });
    t.after(stop); await until(() => updates.length === 1);
    assert.equal(updates[0].pendingUsers[0].id, 'PENDING-V1');
    failing = true; version = 'V2';
    runtime.invalidateAuthenticatedResources(['prices', 'terminal-diagnostics', 'users', roleKey === 'superadmin' ? 'tickets' : 'fields', 'crop-cycles']);
    await until(() => updates.length === 2);
    if (roleKey === 'superadmin') {
      assert.equal(updates[1].terminalDiagnostics[0].id, 'DEVICE-V2'); assert.equal(updates[1].supportTickets[0].id, 'TICKET-V1');
    } else {
      assert.equal(updates[1].currentPrice.id, 'PRICE-V2'); assert.equal(updates[1].fields[0].id, 'FIELD-V1');
      assert.equal(updates[1].cropCycles[0].id, 'CYCLE-V1', 'a partial field graph cannot mix revisions');
    }
    assert.ok(updates[1].error);
    assert.equal(updates[1].pendingUsers[0].id, 'PENDING-V2');
    version = 'V3';
    runtime.invalidateAuthenticatedResources(['users']);
    await until(() => updates.length === 3);
    assert.equal(updates[2].pendingUsers[0].id, 'PENDING-V3');
    stop();
  }
});

test('Android retains price changes received while a failed ticket read is in Retry-After cooldown', async t => {
  let failing = false, clock = 1000; const timers = new Map();
  class Clock extends Date { static now() { return clock; } }
  const device = mobileRuntime(ROLES.MEMBER_FARMER, url => failing && url === '/api/tickets'
    ? Promise.reject(Object.assign(new Error('Cooldown'), { retryAfterMs: 265000 })) : null);
  t.after(device.stop); await device.stop.initialRefresh;
  Object.assign(device.context, { Date: Clock, setTimeout: (callback, delay) => { const id = {}; timers.set(id, { callback, at: clock + delay }); return id; }, clearTimeout: id => timers.delete(id) });
  const next = async () => { const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0]; timers.delete(id); clock = timer.at; timer.callback(); await tick(); };
  failing = true; device.change({ resources: ['tickets'] }); await next();
  assert.equal(device.context.getCloudDataStatus().phase, 'ERROR');
  const before = device.requests.length;
  device.data['/api/prices?limit=52'] = [{ id: 'PRICE-DURING-COOLDOWN' }]; device.change({ resources: ['prices'] }); await next();
  assert.equal(device.requests.length, before, 'no request bypasses the server cooldown');
  failing = false; await next();
  assert.equal(device.context.priceHistory[0]?.id, 'PRICE-DURING-COOLDOWN');
  assert.equal(device.context.getCloudDataStatus().phase, 'READY');
});

for (const role of [ROLES.MEMBER_FARMER, ROLES.FARM_MANAGER, ROLES.SRA_ADMIN]) {
  test(`Android canonical store refreshes assignments, secondary lists and deletions for ${role}`, async t => {
    const device = mobileRuntime(role);
    t.after(() => device.stop());
    await device.stop.initialRefresh;
    assert.equal(device.context.fields.length, 1);
    device.data['/api/fields'] = [];
    device.data['/api/tickets'] = [{ id: 'TICKET-NEW', status: 'OPEN' }];
    device.change({ resources: ['fields', 'tickets', 'session'] });
    await until(() => device.context.fields.length === 0 && device.context.supportTickets.length === 1);
    assert.equal(device.context.CURRENT_SESSION.fieldId, '');
    assert.equal(device.queue.length, 0);
  });
  test(`an online Android ${role} receives new prices and notifies existing screens without restart`, async t => {
    const device = mobileRuntime(role);
    t.after(() => device.stop());
    await device.stop.initialRefresh;
    const notifications = device.context.notifications;
    device.data['/api/prices?limit=52'] = [{ id: 'PRICE-NEW', sugarPricePerLkg: 2600 }];
    device.change({ resources: ['prices'] });
    await until(() => device.context.priceHistory[0]?.id === 'PRICE-NEW');
    assert.equal(device.context.priceHistory[0].sugarPricePerLkg, 2600);
    assert.ok(device.context.notifications > notifications);
  });
}

test('Android retains offline plans and outbox conflicts while replacing cloud replicas and reads only affected resources', async t => {
  const device = mobileRuntime();
  t.after(() => device.stop());
  await device.stop.initialRefresh;
  device.queue.push({ ownerUserId: 'MEMBER-1', type: 'operation_schedule', status: 'queued',
    baseVersion: 'SERVER-V1', payload: { fieldId: 'FIELD-1', operationSchedule: [{ id: 'LOCAL-PLAN' }] } });
  device.data['/api/fields'][0].updatedAt = 'SERVER-V2';
  device.change({ resources: ['fields'] });
  await until(() => device.context.fields[0]?.operationSchedule?.length === 1);
  assert.equal(device.context.fields[0].operationSchedule[0].id, 'LOCAL-PLAN');
  assert.equal(device.context.fields[0].updatedAt, 'SERVER-V2');
  assert.equal(device.queue[0].baseVersion, 'SERVER-V1', 'version conflict remains for server review');
  const before = device.requests.length;
  device.change({ resources: ['prices'] });
  await until(() => device.requests.length > before);
  assert.deepEqual(device.requests.slice(before), ['/api/prices?limit=52']);
  device.network(false);
  assert.equal(device.context.fields[0].operationSchedule[0].id, 'LOCAL-PLAN');
  assert.equal(device.queue.length, 1);
  device.network(true);
  device.change({ reset: true });
  await until(() => device.requests.length > before + 2);
  assert.equal(device.queue.length, 1);
});

test('Android queues a change received during an in-flight read and prevents old-account responses from committing', async t => {
  let resolveFields;
  let first = true;
  const device = mobileRuntime(ROLES.MEMBER_FARMER, url => {
    if (url === '/api/fields' && first) {
      first = false;
      return new Promise(resolve => { resolveFields = resolve; });
    }
  });
  t.after(() => device.stop());
  await until(() => resolveFields);
  device.change({ resources: ['fields'] });
  resolveFields({ success: true, data: [{ id: 'OBSOLETE', status: 'ACTIVE' }] });
  await device.stop.initialRefresh;
  await until(() => device.context.fields[0]?.id === 'FIELD-1');
  assert.ok(device.requests.filter(url => url === '/api/fields').length >= 2);
  const count = device.context.notifications;
  device.context.CURRENT_SESSION = { employeeId: 'OTHER-ACCOUNT', role: ROLES.MEMBER_FARMER, phoneVerified: true };
  await device.context.activeCloudRefresh({ force: true });
  assert.equal(device.context.notifications, count);
});

test('Android discards a delayed response after account switching or listener disposal', async t => {
  let resolveFields;
  const device = mobileRuntime(ROLES.MEMBER_FARMER, url => url === '/api/fields'
    ? new Promise(resolve => { resolveFields = resolve; }) : null);
  t.after(() => device.stop());
  await until(() => resolveFields);
  const notificationsBeforeSwitch = device.context.notifications;
  device.context.CURRENT_SESSION = { employeeId: 'OTHER-ACCOUNT', role: ROLES.MEMBER_FARMER, phoneVerified: true };
  resolveFields({ success: true, data: [{ id: 'PRIVATE-OLD-ACCOUNT' }] });
  await device.stop.initialRefresh;
  assert.equal(device.context.fields.length, 0);
  assert.equal(device.context.notifications, notificationsBeforeSwitch);
});

test('Android initial loading ends only after a confirmed snapshot, including a legitimate empty result', async t => {
  let finish;
  const device = mobileRuntime(ROLES.MEMBER_FARMER, url => url === '/api/fields' ? new Promise(resolve => { finish = resolve; }) : null);
  t.after(device.stop);
  await until(() => finish);
  assert.equal(device.context.getCloudDataStatus().phase, 'LOADING');
  assert.equal(device.context.getCloudDataStatus().hasSnapshot, false);
  finish({ success: true, data: [] });
  await device.stop.initialRefresh;
  assert.equal(device.context.getCloudDataStatus().phase, 'READY');
  assert.equal(device.context.getCloudDataStatus().hasSnapshot, true);
  assert.equal(device.context.fields.length, 0);
});

test('Android initial errors offer recovery while background errors keep the existing snapshot usable', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  let fail = true;
  const device = mobileRuntime(ROLES.FARM_MANAGER, url => url === '/api/fields' && fail
    ? Promise.reject(Object.assign(new Error('Temporary outage'), { status: 503 })) : null);
  t.after(device.stop);
  await device.stop.initialRefresh;
  assert.equal(device.context.getCloudDataStatus().phase, 'ERROR');
  assert.equal(device.context.getCloudDataStatus().hasSnapshot, false);
  fail = false;
  const readsBefore = device.requests.length;
  for (let index = 0; index < 25; index++) await device.context.activeCloudRefresh({ force: true });
  assert.equal(device.requests.length, readsBefore);
  assert.equal(device.context.getCloudDataStatus().phase, 'ERROR', 'automatic invalidation cannot bypass backoff');
  t.mock.timers.tick(1000);
  await device.context.activeCloudRefresh({ force: true });
  assert.equal(device.context.getCloudDataStatus().phase, 'READY');
  fail = true;
  await device.context.activeCloudRefresh({ force: true });
  assert.equal(device.context.getCloudDataStatus().phase, 'ERROR');
  assert.equal(device.context.getCloudDataStatus().hasSnapshot, true);
  assert.equal(device.context.fields[0].id, 'FIELD-1');
  device.context.CURRENT_SESSION = { employeeId: 'OTHER-ACCOUNT' };
  assert.equal(device.context.getCloudDataStatus().hasSnapshot, false, 'loading metadata never belongs to the next account');
});

test('Android preserves pending intent privately when assignment removal revokes its canonical field and audit scope', async t => {
  const device = mobileRuntime(ROLES.FARM_MANAGER);
  t.after(() => device.stop());
  await device.stop.initialRefresh;
  device.queue.push({ type: 'operation_log', status: 'queued', payload: { id: 'LOCAL-OP', fieldId: 'FIELD-1', cycleId: 'CYCLE-1' } },
    { type: 'audit_report', status: 'queued', payload: { id: 'LOCAL-AUDIT' } });
  device.context.auditReports.push({ id: 'LOCAL-AUDIT', blockFarmId: 'FARM-1' });
  device.data['/api/fields'] = [];
  device.data['/api/block-farms'] = [];
  device.change({ reset: true });
  await until(() => device.context.fields.length === 0);
  assert.equal(device.context.operationLogs.length, 0);
  assert.equal(device.context.auditReports.length, 0);
  assert.equal(device.queue.length, 2, 'revocation never deletes saved pending work');
});

test('stream authorization rejection stops retries and preserves existing replicas', async () => {
  let calls = 0;
  let rejected = 0;
  const stop = transport()({
    connect: async () => { calls++; return { status: 401 }; },
    onChange: () => assert.fail('Unauthorized stream cannot publish'),
    onUnauthorized: () => { rejected++; }, retryMs: 1
  });
  await until(() => rejected);
  await tick(); stop();
  assert.equal(calls, 1);
});
