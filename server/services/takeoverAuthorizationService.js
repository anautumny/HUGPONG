'use strict';

const { COLLECTIONS } = require('../schema/firestoreSchema');
const { createHash, randomUUID } = require('node:crypto');
const { queueAuditEvent } = require('./auditWriter');
const { queueFieldNotification } = require('./systemNotificationService');

function authorizationError(message, status) {
  return Object.assign(new Error(message), { status });
}

async function assertManagerFieldAssignment(database, actorId, fieldId, { issuedAt, attemptId } = {}) {
  const normalizedFieldId = String(fieldId || '').trim().toUpperCase();
  if (!normalizedFieldId) throw authorizationError('Field ID is required for takeover authorization.', 400);
  if (attemptId != null && !/^[A-Za-z0-9_-]{8,100}$/.test(String(attemptId))) throw authorizationError('Takeover request ID is invalid.', 400);
  const fieldRef = database.collection(COLLECTIONS.FIELDS).doc(normalizedFieldId);
  const readAssignment = async read => {
    const field = await read(fieldRef);
    if (!field.exists) throw authorizationError('Field not found.', 404);
    const { blockFarmId, memberUserId, status } = field.data();
    const farm = await read(database.collection(COLLECTIONS.BLOCK_FARMS).doc(blockFarmId));
    if (!farm.exists || farm.data().managerUserId !== String(actorId || '').trim()) {
      throw authorizationError('The field is outside your assigned block farm.', 403);
    }
    if (status === 'ARCHIVED') throw authorizationError('This field is archived.', 409);
    return { fieldId: normalizedFieldId, blockFarmId, memberUserId };
  };
  if (issuedAt == null) return readAssignment(ref => ref.get());

  const key = createHash('sha256').update(JSON.stringify([actorId, normalizedFieldId, attemptId || randomUUID()])).digest('hex');
  const auditId = `TAKEOVER-${key}`;
  return database.runTransaction(async transaction => {
    const assignment = await readAssignment(ref => transaction.get(ref));
    const previous = await transaction.get(database.collection(COLLECTIONS.AUDIT_LOGS).doc(auditId));
    if (previous.exists) return { ...assignment, issuedAt: Date.parse(previous.data().createdAt) };
    const createdAt = new Date(issuedAt).toISOString();
    queueAuditEvent(transaction, database, { id: auditId, eventType: 'MANAGER_TAKEOVER_STARTED', actorUserId: actorId,
      entityType: 'FIELD', entityId: normalizedFieldId, blockFarmId: assignment.blockFarmId, createdAt });
    queueFieldNotification(transaction, database, { fieldId: normalizedFieldId, recipientUserId: assignment.memberUserId,
      actorUserId: actorId, sourceEventId: auditId, change: 'takeover', createdAt });
    return { ...assignment, issuedAt };
  });
}

module.exports = { assertManagerFieldAssignment };
