'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { memoryFirestore } = require('./helpers/memoryFirestore');
const { createOperationRecord, updateCycleStage } = require('../services/cropCycleOperations');
const { assertManagerFieldAssignment } = require('../services/takeoverAuthorizationService');
const { notificationInbox } = require('../services/systemNotificationService');

const manager = { employeeId: 'MGR-1', role: 'FARM_MANAGER' };
const member = { employeeId: 'MEM-1', role: 'MEMBER_FARMER' };
const initialTime = '2026-11-08T00:00:00.000Z';

function setup() {
  const db = memoryFirestore({
    'fields/FLD-1': { status: 'ACTIVE', currentCycleId: 'CYC-1', blockFarmId: 'BF-1', memberUserId: 'MEM-1', areaHa: 2, updatedAt: initialTime },
    'crop_cycles/CYC-1': { status: 'ACTIVE', fieldId: 'FLD-1', blockFarmId: 'BF-1', currentStageNumber: 1, fieldEditLock: null,
      cropYear: '2026-2027', elapsedMonths: 0, updatedAt: initialTime },
    'block_farms/BF-1': { status: 'ACTIVE', managerUserId: 'MGR-1', declaredAreaHa: 8 },
    'users/MEM-1': { status: 'ACTIVE', role: 'MEMBER_FARMER', affiliatedBlockFarmId: 'BF-1' },
    'users/MEM-2': { status: 'ACTIVE', role: 'MEMBER_FARMER', affiliatedBlockFarmId: 'BF-1' }
  });
  const firebase = require.resolve('../firebase-admin');
  const scope = require.resolve('../services/resourceScope');
  const router = require.resolve('../routes/fields');
  const previous = new Map([firebase, router, scope].map(key => [key, require.cache[key]]));
  require.cache[firebase] = { id: firebase, filename: firebase, loaded: true, exports: { db } };
  delete require.cache[router];
  delete require.cache[scope];
  let fieldsRouter;
  try { fieldsRouter = require(router); }
  finally {
    for (const [key, cached] of previous) {
      if (cached) require.cache[key] = cached;
      else delete require.cache[key];
    }
  }
  const invoke = async (method, path, body) => {
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    const handler = fieldsRouter.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route.stack.at(-1).handle;
    await handler({ params: { id: 'FLD-1' }, body, headers: {}, session: { user: manager }, get: () => '' }, response);
    return response;
  };
  const patch = (data, baseVersion = initialTime) => invoke('patch', '/:id', { ...data,
    _mutation: { mutationId: 'MUT-EDIT-FIELD', idempotencyKey: 'MUT-EDIT-FIELD', entityKey: 'fields/FLD-1', baseVersion } });
  const notices = () => [...db.records].filter(([key]) => key.startsWith('notification_events/')).map(([, value]) => value);
  return { db, patch, list: () => invoke('get', '/'), notices };
}

test('plot edits notify the correct members once, including assignment changes', async () => {
  const { db, patch, list, notices } = setup();
  assert.equal((await list()).body.data[0].editStatus.editable, true);
  const edited = await patch({ areaHa: 3 });
  assert.equal(edited.statusCode, 200, edited.body.error);
  const replay = await patch({ areaHa: 3 });
  assert.equal(replay.body.replayed, true);
  assert.deepEqual(notices().map(event => [event.change, event.recipientUserId]), [['details', 'MEM-1']]);
  const assigned = await patch({ memberUserId: 'MEM-2' }, edited.body.data.updatedAt);
  assert.equal(assigned.statusCode, 200, assigned.body.error);
  assert.equal(db.records.get('crop_cycles/CYC-1').farmMemberId, 'MEM-2');
  assert.deepEqual(notices().slice(1).map(event => [event.change, event.recipientUserId]), [['unassigned', 'MEM-1'], ['assigned', 'MEM-2']]);
});

test('a recorded Stage 1 operation rejects a stale plot edit, including after the log is archived', async () => {
  const { db, patch, list, notices } = setup();
  await createOperationRecord(db, { id: 'LOG-1', fieldId: 'FLD-1', cycleId: 'CYC-1', stageNumber: 1,
    operationDefinitionId: 'CUSTOM', operationName: 'Drainage clearing', category: 'General Care', performedOn: '2026-11-10',
    areaHa: 1, peopleCount: 0, quantity: { value: 1, unit: 'ha', inputName: 'Drainage clearing' }, baseCost: 100, totalCost: 100 }, member);
  db.records.get('operation_logs/LOG-1').status = 'ARCHIVED';
  const denied = await patch({ areaHa: 3 });
  assert.equal(denied.statusCode, 409);
  assert.equal(denied.body.data.code, 'FIELD_EDIT_LOCKED');
  assert.equal((await list()).body.data[0].editStatus.editable, false);
  assert.equal(db.records.get('fields/FLD-1').areaHa, 2);
  assert.equal(notices().length, 0);
});

test('advancing to Stage 2 locks the plot for that cycle even after moving back to Stage 1', async () => {
  const { db, patch } = setup();
  const stage2 = await updateCycleStage(db, 'CYC-1', { currentStageNumber: 2 }, member, '2026-11-09T00:00:00Z', { baseVersion: initialTime });
  await updateCycleStage(db, 'CYC-1', { currentStageNumber: 1 }, member, '2026-11-10T00:00:00Z', { baseVersion: stage2.updatedAt });
  assert.equal((await patch({ areaHa: 3 })).body.data.code, 'FIELD_EDIT_LOCKED');
  delete db.records.get('crop_cycles/CYC-1').fieldEditLock;
  assert.equal((await patch({ areaHa: 3 })).body.data.code, 'FIELD_EDIT_LOCKED', 'older cycles use recorded stage history');
  db.records.set('crop_cycles/CYC-2', { fieldId: 'FLD-1', status: 'ACTIVE', currentStageNumber: 1, fieldEditLock: null });
  db.records.get('fields/FLD-1').currentCycleId = 'CYC-2';
  assert.equal((await patch({ areaHa: 3 })).statusCode, 200);
});

test('confirmed Manager Takeover is idempotent and visible only to the intended member', async () => {
  const { db, notices } = setup();
  const issuedAt = Date.parse(initialTime);
  const attemptId = 'request-123';
  await assert.rejects(assertManagerFieldAssignment(db, 'OTHER-MANAGER', 'FLD-1', { issuedAt, attemptId }), { status: 403 });
  await Promise.all([assertManagerFieldAssignment(db, 'MGR-1', 'FLD-1', { issuedAt, attemptId }),
    assertManagerFieldAssignment(db, 'MGR-1', 'FLD-1', { issuedAt: issuedAt + 500, attemptId })]);
  assert.equal(notices().length, 1);
  const actor = { status: 'ACTIVE', role: 'MEMBER_FARMER', notificationStartedAt: new Date(issuedAt + 600).toISOString() };
  for (let index = 0; index < 60; index++) {
    const copy = { ...notices()[0], id: `OTHER-${index}`, recipientUserId: 'MEM-3', createdAt: new Date(issuedAt + 700).toISOString() };
    db.records.set(`notification_events/${copy.id}`, copy);
  }
  const readInbox = employeeId => notificationInbox(db, { ...actor, employeeId }, { now: issuedAt + 1000, limit: 1 });
  assert.equal((await readInbox('MEM-1')).data[0].fieldId, 'FLD-1');
  assert.deepEqual((await readInbox('MEM-2')).data, []);
});
