'use strict';

const { COLLECTIONS } = require('../schema/firestoreSchema');
const { CROP_STAGE_MIN } = require('../domain/cropStages');

async function fieldEditStatus(database, field, cycleSnapshot, read = reference => reference.get()) {
  const locked = reason => ({ editable: false, reason });
  if (field.status === 'ARCHIVED') return locked('This field is archived.');
  if (!field.currentCycleId) {
    const logs = await read(database.collection(COLLECTIONS.OPERATION_LOGS).where('fieldId', '==', field.id).limit(1));
    return logs.docs.length || Number(field.stageNumber) > CROP_STAGE_MIN
      ? locked('Field details are locked because this field already has recorded crop activity.') : { editable: true };
  }
  const cycle = cycleSnapshot?.data();
  if (!cycle || cycle.status !== 'ACTIVE') return locked('The current Crop Year Cycle is unavailable for editing.');
  if (cycle.fieldEditLock === 'OPERATION_RECORDED' || Number(cycle.operationWriteRevision) > 0) {
    return locked('Field details are locked because an operation has already been recorded.');
  }
  if (cycle.fieldEditLock === 'STAGE_ADVANCED' || Number(cycle.currentStageNumber) !== CROP_STAGE_MIN || cycle.completedAt) {
    return locked('Field details are locked because the crop cycle has reached Stage 2 or later.');
  }
  if (!Object.hasOwn(cycle, 'fieldEditLock')) {
    const [logs, history] = await Promise.all([
      read(database.collection(COLLECTIONS.OPERATION_LOGS).where('cycleId', '==', field.currentCycleId).limit(1)),
      read(database.collection(COLLECTIONS.AUDIT_LOGS).where('entityId', '==', field.currentCycleId))
    ]);
    if (logs.docs.length) return locked('Field details are locked because an operation has already been recorded.');
    if (history.docs.some(document => {
      const event = document.data();
      return event.eventType === 'CROP_STAGE_UPDATED' && Number(/ to stage (\d+)\.$/.exec(event.details)?.[1]) > CROP_STAGE_MIN;
    })) return locked('Field details are locked because the crop cycle has reached Stage 2 or later.');
  }
  return { editable: true };
}

module.exports = { fieldEditStatus };
