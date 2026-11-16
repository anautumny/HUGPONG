import { STORAGE_KEYS, saveItem, getItem, getCachedItem, removeItems, clearHugpongStorage, hydrateAllStorage, multiSave, ensureCurrentCacheSchema, localDraftStorageKey, lastScannedAuditStorageKey, sraOfflineSnapshotStorageKey } from '../services/storageService';
import { initSyncEngine, enqueueOutboxItem, getOutboxCount, getOutboxQueue, getOutboxStorageState, clearOutbox, flushOutboxToApi, retryCorrectableOutboxItems, executeMutationViaApi, generateTicketId } from '../services/syncEngine';
import { createClientRecordId } from '../services/secureId';
import { fieldEnrollmentIntent, creationIntent } from '../services/enrollmentIntentService';
import { fetchOperationPages } from '../services/operationPages';
import { startRealtimeSync } from '../services/realtimeService';
import { overlayPendingFieldChanges } from '../domain/pendingFieldReplica';
import { recoverAbandonedDraftClaims } from '../domain/draftRecovery';
import { publishTerminalTelemetry, reportMobileActivity, reportMobileSync, resetMobileTelemetryState } from '../services/telemetryService';
import { auth } from '../firebase/config';
import { onAuthStateChanged } from 'firebase/auth';
import { AppState } from 'react-native';
import { getNetworkStatus, subscribeToNetwork, setOnReconnectCallback, checkConnectivity } from '../services/networkService';
import {
  loginWithServer,
  refreshMobileSessionFromFirebase,
  refreshMobileSessionForSync,
  refreshServerSession,
  verifyPasswordWithServer,
  changePasswordWithServer,
  changePhoneWithServer,
  verifyPhoneChangeWithServer,
  registerWithServer,
  requestPhoneVerificationWithServer,
  requestPhoneVerificationReviewWithServer,
  verifyPhoneWithServer,
  logoutFromServer,
  authenticatedRequest,
  subscribeToServerMutations,
  setServerReadRevision
} from '../services/authService';
import {
  ROLES,
  canonicalRole,
  roleLabel,
  createCycleId,
  fromAuditReportDocument,
  fromBlockFarmDocument,
  fromCycleDocument,
  fromFieldDocument,
  fromOperationLogDocument,
  fromPriceDocument,
  fromSupportTicketDocument,
  fromUserDocument,
  toFieldDocument,
  toOperationLogDocument,
  toSupportTicketDocument,
  formatCropYear
} from './firestoreSchema';
import { SRA_OPERATIONS_CATALOGUE, getDefaultStageOperations, getOperationDefinition } from '../domain/operationCatalogue';
import { SUGARCANE_STAGES } from '../constants/cropStages';
import { passwordPolicyError } from '../domain/passwordPolicy';
import { canCreateSupportTicket, canonicalSupportRole, SUPPORT_TICKET_STATUS } from '../domain/supportTickets';
import { getOperationCapabilities } from '../domain/operationAuthorization';
import {
  cleanDataForFirestore,
  cleanupDuplicateLogs,
  formatDisplayDate,
  toISODateString,
  sortNewestFirst,
  sortOperationsNewestFirst,
  cropYearCycleForDate,
  uniqueRecordsById
} from '../utils/dataHelpers';

export {
  cleanDataForFirestore,
  cleanupDuplicateLogs,
  formatDisplayDate,
  toISODateString
} from '../utils/dataHelpers';

export const commitExplicitMutation = async (type, payload, options = {}) => {
  const activeRole = canonicalRole(CURRENT_SESSION?.canonicalRole || CURRENT_SESSION?.role || CURRENT_SESSION?.roleKey);
  const sraOnlineOnlyMutations = new Set(['audit_qr_import', 'audit_certification', 'audit_return', 'price', 'user_approve']);
  const bypassOfflineOutbox = activeRole === ROLES.SRA_ADMIN || sraOnlineOnlyMutations.has(type);
  if (bypassOfflineOutbox) {
    if (!getNetworkStatus()) {
      throw new Error('SRA Admin actions require a live HUGPONG connection. You remain signed in; reconnect to continue.');
    }
    const response = await executeMutationViaApi({ type, payload, ...options.mutation, baseVersion: options.baseVersion, takeoverGrant: options.takeoverGrant }, { includeMutation: Boolean(options.mutation) });
    return {
      item: null,
      result: { success: true, attemptedCount: 1, processedCount: 1, failedCount: 0, remainingCount: getOutboxCount(), responses: {} },
      queued: false,
      response
    };
  }
  if (options.takeoverGrant && !getNetworkStatus()) {
    throw new Error('Farm Manager Takeover changes require a live server connection and cannot be stored for later replay.');
  }
  const item = await enqueueOutboxItem(type, payload, options);
  console.info(`[OPERATION] Enqueued: ${item.mutationId}`);
  const result = getNetworkStatus()
    ? await performMobileSync('POST_MUTATION')
    : { success: false, attemptedCount: 0, processedCount: 0, failedCount: 0, remainingCount: getOutboxCount(), responses: {} };
  const retained = getOutboxQueue().find(queued => queued.mutationId === item.mutationId);
  const outcome = { item: retained || item, result, queued: Boolean(retained), response: result.responses?.[item.mutationId] };
  const retainedStatus = outcome.queued ? outcome.item?.status : null;
  const nonOfflineFailureStatuses = new Set(['authentication', 'authorization', 'conflict', 'validation', 'rejected']);
  if (nonOfflineFailureStatuses.has(retainedStatus) || result.reason === 'AUTHORIZATION_FAILURE' || result.reason === 'AUTHENTICATION_RECOVERY') {
    const error = new Error(outcome.item?.lastError || 'The server rejected this mutation.');
    error.status = retainedStatus === 'conflict' ? 409 : 400;
    error.data = outcome.item?.conflict || null;
    throw error;
  }
  return outcome;
};

export { publishTerminalTelemetry, getNetworkStatus, subscribeToNetwork, checkConnectivity };

const stripCredentialFields = (value = {}) => {
  const safe = {};
  Object.entries(value || {}).forEach(([key, fieldValue]) => {
    if (/password|credential|salt|reset.*token/i.test(key)) return;
    safe[key] = fieldValue;
  });
  return safe;
};

const normalizeSessionUser = (value = {}) => {
  const safe = stripCredentialFields(value);
  const normalizedRole = canonicalRole(safe.canonicalRole || safe.role || safe.roleKey);
  return normalizedRole
    ? { ...safe, canonicalRole: normalizedRole, role: roleLabel(normalizedRole) }
    : safe;
};

// ══════════════════════════════════════════════════════════════
// HUGPONG — Canonical Database Entities & Offline Working Store
// Single Canonical Source of Truth: Cloud Firestore / Server DB
// ══════════════════════════════════════════════════════════════

export const priceHistory = [];

export const blockFarms = [];

export const cropCycles = [];

export const users = [];
let userDirectoryNextCursor = null;
let userDirectoryHasMore = false;

export const archivedFields = [];

export const mergeActiveFields = (incomingFields = [], customArchivedIds = []) => {
  const archivedSet = new Set([
    ...archivedFields.map(f => (typeof f === 'string' ? f : f.id).toUpperCase()),
    ...(Array.isArray(customArchivedIds) ? customArchivedIds.map(id => (typeof id === 'string' ? id : id.id).toUpperCase()) : [])
  ]);

  const merged = [];
  (incomingFields || []).forEach(f => {
    if (!f || !f.id) return;
    const fIdUpper = f.id.toUpperCase();
    if (archivedSet.has(fIdUpper) || f.status === 'ARCHIVED') {
      archivedSet.add(fIdUpper);
      if (!archivedFields.some(af => (typeof af === 'string' ? af : af.id).toUpperCase() === fIdUpper)) {
        archivedFields.push({ ...f, status: 'ARCHIVED' });
      }
      return;
    }
    if (!merged.some(m => m.id.toUpperCase() === fIdUpper)) {
      merged.push({
        ...f,
        ha: Number(f.ha ?? f.areaHa ?? 0),
        lastSync: f.lastSync || 'Just now',
        synced: f.synced !== undefined ? f.synced : true
      });
    }
  });

  return merged;
};

export const fields = [];

export const operationLogs = [];

export const draftLogs = [];

export const auditReports = [];
export const auditLogs = auditReports; // Backward compatibility alias
const sraCertifiedAuditHistory = [];
const SRA_OFFLINE_SNAPSHOT_SCHEMA_VERSION = 1;
let sraOfflineSnapshotStatus = {
  available: false,
  source: 'none',
  syncedAt: null,
  ownerUserId: null,
  districtId: null
};

export const getSraCertifiedAuditHistory = () => [...sraCertifiedAuditHistory];
export const getSraOfflineSnapshotStatus = () => ({ ...sraOfflineSnapshotStatus });

export const supportTickets = [];

export const systemHistory = [];
let auditEventsNextCursor = null;
let auditEventsHasMore = false;

// ── Pending Member Registrations ──
export const pendingUsers = [];

const clearCanonicalRuntimeData = () => {
  resetCloudDataStatus();
  [
    priceHistory,
    blockFarms,
    cropCycles,
    users,
    archivedFields,
    fields,
    operationLogs,
    auditReports,
    supportTickets,
    systemHistory,
    pendingUsers
  ].forEach(collection => {
    collection.length = 0;
  });
  userDirectoryNextCursor = null;
  userDirectoryHasMore = false;
  auditEventsNextCursor = null;
  auditEventsHasMore = false;
  sraCertifiedAuditHistory.length = 0;
  sraOfflineSnapshotStatus = {
    available: false,
    source: 'none',
    syncedAt: null,
    ownerUserId: null,
    districtId: null
  };
};

const sessionDistrictId = session => String(
  session?.districtId || session?.districtCode || session?.district || ''
).trim();

const applySraOfflineSnapshot = (snapshot, session) => {
  const ownerUserId = String(session?.employeeId || session?.id || '').trim();
  const snapshotOwnerId = String(snapshot?.ownerUserId || '').trim();
  const currentDistrictId = sessionDistrictId(session);
  const snapshotDistrictId = String(snapshot?.districtId || '').trim();
  if (!ownerUserId
    || Number(snapshot?.schemaVersion) !== SRA_OFFLINE_SNAPSHOT_SCHEMA_VERSION
    || snapshotOwnerId !== ownerUserId
    || (currentDistrictId && snapshotDistrictId && currentDistrictId !== snapshotDistrictId)) {
    return false;
  }

  const restoredCycles = (Array.isArray(snapshot.cropCycles) ? snapshot.cropCycles : [])
    .filter(Boolean)
    .map(record => fromCycleDocument(record.id, record));
  const cycleById = new Map(restoredCycles.map(cycle => [cycle.id, cycle]));
  const restoredFields = (Array.isArray(snapshot.fields) ? snapshot.fields : [])
    .filter(Boolean)
    .map(record => fromFieldDocument(record.id, record, cycleById.get(record.currentCycleId)));
  const restoredArchivedFields = (Array.isArray(snapshot.archivedFields) ? snapshot.archivedFields : [])
    .filter(Boolean)
    .map(record => fromFieldDocument(record.id, record, cycleById.get(record.currentCycleId)));
  const restoredPrices = [];
  (Array.isArray(snapshot.prices) ? snapshot.prices : []).forEach(record => {
    try {
      restoredPrices.push(fromPriceDocument(record.id, record));
    } catch (error) {
      console.warn('[Mobile] An invalid cached SRA price record was ignored.');
    }
  });
  const restoredCertifiedHistory = (Array.isArray(snapshot.certifiedAuditReports) ? snapshot.certifiedAuditReports : [])
    .filter(Boolean)
    .map(record => fromAuditReportDocument(record.id || record.reportId, record))
    .filter(report => String(report.status || '').toUpperCase() === 'CERTIFIED');

  blockFarms.push(...uniqueRecordsById((Array.isArray(snapshot.blockFarms) ? snapshot.blockFarms : [])
    .filter(Boolean)
    .map(record => fromBlockFarmDocument(record.id, record))));
  cropCycles.push(...restoredCycles);
  fields.push(...restoredFields.filter(field => field.status !== 'ARCHIVED'));
  archivedFields.push(...restoredArchivedFields.map(field => ({ ...field, status: 'ARCHIVED' })));
  operationLogs.push(...sortOperationsNewestFirst((Array.isArray(snapshot.operationLogs) ? snapshot.operationLogs : [])
    .filter(Boolean)
    .map(record => fromOperationLogDocument(record.id, record))));
  priceHistory.push(...sortNewestFirst(restoredPrices, ['effectiveDate'], ['publishedAt']));
  sraCertifiedAuditHistory.push(...sortNewestFirst(restoredCertifiedHistory, ['certifiedAt', 'compiledAt', 'createdAt']));
  sraOfflineSnapshotStatus = {
    available: true,
    source: 'cache',
    syncedAt: snapshot.syncedAt || null,
    ownerUserId,
    districtId: snapshotDistrictId || currentDistrictId || null
  };
  setCloudDataStatus(ownerUserId, { phase: 'READY', hasSnapshot: true });
  return true;
};

export const activateSraOfflineSnapshot = async () => {
  if (canonicalRole(CURRENT_SESSION?.role || CURRENT_SESSION?.roleKey) !== ROLES.SRA_ADMIN) return false;
  const userId = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '').trim();
  clearCanonicalRuntimeData();
  if (!userId) {
    notify();
    return false;
  }
  const snapshot = await getItem(sraOfflineSnapshotStorageKey(userId), null);
  const restored = applySraOfflineSnapshot(snapshot, CURRENT_SESSION);
  notify();
  return restored;
};

export const approvePendingRegistration = async (contact, options = {}) => {
  const cleanContact = String(contact || '').replace(/\D/g, '');
  const idx = pendingUsers.findIndex(u => (u.contact || '').replace(/\D/g, '') === cleanContact);
  if (idx === -1) return { success: false, message: 'Applicant not found in pending list.' };

  const applicant = pendingUsers[idx];
  const targetRole = canonicalRole(applicant.canonicalRole || applicant.role) || ROLES.MEMBER_FARMER;
  const isPendingRegistration = String(applicant.status || '').toUpperCase() === 'PENDING';
  const acceptUserNow = options.acceptUserNow !== false;
  const requiresPhoneVerification = applicant.phoneVerified !== true;
  const verificationReasonCode = String(options.verificationReasonCode || '').trim().toUpperCase();
  const verificationReasonDetails = String(options.verificationReasonDetails || '').trim();
  if (requiresPhoneVerification && !verificationReasonCode) {
    return { success: false, message: 'Select how the identity and SIM ownership were verified.' };
  }
  if (verificationReasonCode === 'OTHER_DOCUMENTED_CHECK' && verificationReasonDetails.length < 10) {
    return { success: false, message: 'Describe the other documented verification check using at least 10 characters.' };
  }
  const empId = applicant.employeeId || applicant.id || ('04' + cleanContact.slice(-6).padStart(6, '0'));
  const verificationPayload = requiresPhoneVerification ? {
    verificationReasonCode,
    ...(verificationReasonDetails ? { verificationReasonDetails } : {})
  } : {};

  if (!isPendingRegistration || !acceptUserNow) {
    try {
      const verificationMutationId = createClientRecordId('MUT');
      const verified = await authenticatedRequest(`/api/users/${encodeURIComponent(empId)}/verify-phone`, {
        method: 'POST',
        body: {
          ...verificationPayload,
          _mutation: {
            mutationId: verificationMutationId, idempotencyKey: verificationMutationId,
            entityKey: `users/${empId}`, baseVersion: applicant.updatedAt || 'UNVERSIONED'
          }
        }
      });
      const publicAccount = fromUserDocument(empId, verified?.data || applicant);
      const existingIndex = users.findIndex(user => user.employeeId === empId || user.id === empId);
      if (existingIndex >= 0) users[existingIndex] = publicAccount;
      else users.push(publicAccount);
      if (isPendingRegistration) pendingUsers[idx] = publicAccount;
      else pendingUsers.splice(idx, 1);
      await saveItem(STORAGE_KEYS.PENDING_USERS, pendingUsers);
      await saveItem(STORAGE_KEYS.USERS, users);
      notifyDataUpdate();
      return {
        success: true,
        accepted: !isPendingRegistration,
        pendingApproval: isPendingRegistration,
        applicant,
        accountId: verified?.data?.id || empId,
        blockFarmId: publicAccount.affiliatedBlockFarmId || publicAccount.assignment?.blockFarmId || null,
        fieldId: null
      };
    } catch (error) {
      return { success: false, message: error.message || 'Phone verification failed.' };
    }
  }

  const assignedFarm = blockFarms.find(farm => farm.id === options.blockFarmId || farm.name === applicant.blockFarm);
  if (!assignedFarm) return { success: false, message: 'Select an existing Block Farm before approving this registration.' };

  const fieldAssignmentMode = options.fieldAssignmentMode || 'LATER';
  try {
    const approvalOutcome = await commitExplicitMutation('user_approve', {
      id: empId,
      role: targetRole,
      blockFarmId: assignedFarm.id,
      fieldAssignmentMode,
      ...(fieldAssignmentMode === 'NOW' ? { fieldAreaHa: options.fieldAreaHa } : {}),
      ...verificationPayload
    }, { baseVersion: applicant.updatedAt || 'UNVERSIONED' });
    const approved = approvalOutcome.response;
    const publicAccount = fromUserDocument(empId, approved?.data || applicant);
    const existingIndex = users.findIndex(user => user.employeeId === empId || user.id === empId);
    if (existingIndex >= 0) users[existingIndex] = publicAccount;
    else users.push(publicAccount);
    if (approved?.field) {
      const serverField = approved.field;
      const serverCycle = approved.cycle;
      const localField = {
        ...fromFieldDocument(serverField.id, serverField, serverCycle),
        blockFarm: assignedFarm.name || '', memberName: publicAccount.name,
        member: publicAccount.name, memberContact: publicAccount.contact || '', synced: true
      };
      const fieldIndex = fields.findIndex(field => field.id === localField.id);
      if (fieldIndex >= 0) fields[fieldIndex] = localField;
      else fields.push(localField);
      if (serverCycle) {
        const cycle = fromCycleDocument(serverCycle.id, serverCycle);
        const cycleIndex = cropCycles.findIndex(item => item.id === cycle.id);
        if (cycleIndex >= 0) cropCycles[cycleIndex] = cycle;
        else cropCycles.push(cycle);
        await saveItem(STORAGE_KEYS.CROP_CYCLES, cropCycles);
      }
      await saveItem(STORAGE_KEYS.FIELDS, fields);
    }
    pendingUsers.splice(idx, 1);
    await saveItem(STORAGE_KEYS.PENDING_USERS, pendingUsers);
    await saveItem(STORAGE_KEYS.USERS, users);
    notifyDataUpdate();
    return {
      success: true, applicant, accountId: approved?.accountId || approved?.data?.id || empId,
      blockFarmId: assignedFarm.id, fieldId: approved?.fieldId || null
    };
  } catch (error) {
    return { success: false, message: error.message || 'Server approval failed.' };
  }
};

export const provisionUserAccount = async payload => {
  if (!getNetworkStatus()) throw new Error('Adding a user requires a live HUGPONG connection.');
  const response = await authenticatedRequest('/api/users/approve', {
    method: 'POST',
    body: payload
  });
  const accountId = response?.accountId || response?.data?.id;
  if (response?.data && accountId) {
    const account = fromUserDocument(accountId, response.data);
    const existingIndex = users.findIndex(user => String(user.id || user.employeeId) === String(accountId));
    if (existingIndex >= 0) users[existingIndex] = account;
    else users.push(account);
    if (account.reviewQueueEligible === true) {
      const pendingIndex = pendingUsers.findIndex(user => String(user.id || user.employeeId) === String(accountId));
      if (pendingIndex >= 0) pendingUsers[pendingIndex] = account;
      else pendingUsers.push(account);
    } else {
      const pendingIndex = pendingUsers.findIndex(user => String(user.id || user.employeeId) === String(accountId));
      if (pendingIndex >= 0) pendingUsers.splice(pendingIndex, 1);
    }
    await saveItem(STORAGE_KEYS.USERS, users);
    await saveItem(STORAGE_KEYS.PENDING_USERS, pendingUsers);
    notifyDataUpdate();
  }
  return response;
};

export const rejectPendingRegistration = async (contact) => {
  const cleanContact = String(contact || '').replace(/\D/g, '');
  const idx = pendingUsers.findIndex(u => (u.contact || '').replace(/\D/g, '') === cleanContact);
  if (idx === -1) return { success: false, message: 'Applicant not found.' };

  pendingUsers.splice(idx, 1);
  await saveItem(STORAGE_KEYS.PENDING_USERS, pendingUsers);
  notifyDataUpdate();
  return { success: true };
};

/**
 * Comprehensive Validation for Field Plots (Add & Edit)
 */
export const validateFieldPlotData = (fieldData, isNew = false) => {
  if (!fieldData || typeof fieldData !== 'object') {
    return { valid: false, error: 'INVALID_DATA', message: 'Field data is required.' };
  }

  // Existing identities are required for edits. New identities come only from the API.
  const fieldId = String(fieldData.id || '').trim().toUpperCase();
  if (!isNew && !fieldId) {
    return { valid: false, error: 'REQUIRED_FIELD_ID', message: 'Field ID is required.' };
  }
  if (!isNew && !/^[A-Za-z0-9_-]{3,80}$/.test(fieldId)) {
    return { valid: false, error: 'INVALID_FIELD_ID_FORMAT', message: 'The existing Field ID is invalid.' };
  }

  const existingIdx = fields.findIndex(f => f.id.toUpperCase() === fieldId);
  if (!isNew && existingIdx === -1) {
    return { valid: false, error: 'FIELD_NOT_FOUND', message: `Field plot "${fieldId}" does not exist in the database.` };
  }

  // 2. Land Area (Hectares) Validation
  const ha = Number(fieldData.ha);
  if (isNaN(ha) || ha <= 0 || ha > 500) {
    return { valid: false, error: 'INVALID_HECTARES', message: 'Hectares (HA) must be a positive number between 0.01 and 500.' };
  }

  // 3. Member / User Validation (Must exist in database)
  const rawMemberId = fieldData.memberUserId || fieldData.memberId || fieldData.userId || fieldData.memberContact || fieldData.member || fieldData.memberName;
  const isUnassigned = !rawMemberId || String(rawMemberId).trim().toLowerCase() === 'unassigned';
  
  if (!isUnassigned) {
    const matchedUser = findUserByIdOrContact(rawMemberId);
    if (!matchedUser) {
      return { 
        valid: false, 
        error: 'MEMBER_NOT_FOUND', 
        message: 'The selected Farm Member is no longer available. Refresh the authorized member list and select again.'
      };
    }
    const ownerRole = canonicalRole(matchedUser.role);
    const matchedUserId = matchedUser.employeeId || matchedUser.id;
    const currentUserId = CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id;
    if (ownerRole !== 'MEMBER_FARMER' && !(ownerRole === 'FARM_MANAGER' && matchedUserId === currentUserId)) {
      return { valid: false, error: 'INVALID_MEMBER_ROLE', message: 'The field owner must be a Farm Member or the current Farm Manager.' };
    }
  }

  return { valid: true, sanitizedId: fieldId, parsedHa: ha };
};

/**
 * Unified Field Plot Persistence & Cloud Synchronization
 * Supports Adding new field plots or Editing existing allocations with strict validation.
 */
export const saveFieldPlot = async (fieldData, isNew = false) => {
  const validation = validateFieldPlotData(fieldData, isNew);
  if (!validation.valid) {
    return { success: false, message: validation.message, error: validation.error };
  }

  const targetId = validation.sanitizedId;
  const existingIdx = isNew ? -1 : fields.findIndex(f => f.id.toUpperCase() === targetId);
  const nowIso = new Date().toISOString();
  
  const currentF = existingIdx >= 0 ? fields[existingIdx] : {};
  const resolvedBlockFarmId = String(fieldData.blockFarmId || currentF.blockFarmId || '').trim().toUpperCase();
  const resolvedBlockFarm = blockFarms.find(farm => farm.id === resolvedBlockFarmId);
  if (!resolvedBlockFarmId || !resolvedBlockFarm) {
    return { success: false, error: 'BLOCK_FARM_NOT_FOUND', message: 'Select an existing block farm before saving the field.' };
  }
  const declaredAreaHa = Number(resolvedBlockFarm.declaredAreaHa ?? resolvedBlockFarm.declaredHa);
  if (!isNew && Number.isFinite(declaredAreaHa)) {
    const allocatedAreaHa = fields
      .filter(field => field.id !== targetId && field.blockFarmId === resolvedBlockFarmId && String(field.status || 'ACTIVE').toUpperCase() === 'ACTIVE')
      .reduce((sum, field) => {
        const area = Number(field.areaHa ?? field.ha ?? 0);
        return sum + (Number.isFinite(area) && area > 0 ? area : 0);
      }, 0);
    const remainingAreaHa = Math.max(0, Number((declaredAreaHa - allocatedAreaHa).toFixed(4)));
    if (validation.parsedHa > remainingAreaHa + 0.0001) {
      return {
        success: false,
        error: 'BLOCK_FARM_AREA_EXCEEDED',
        message: `Field area exceeds the Block Farm's remaining declared area (${remainingAreaHa.toFixed(2)} ha available).`
      };
    }
  }

  if (isNew && !getNetworkStatus()) {
    return {
      success: false,
      error: 'ONLINE_ENROLLMENT_REQUIRED',
      message: 'New Field enrollment requires a live connection so the server can issue its permanent ID.'
    };
  }

  const rawMemberId = fieldData.memberUserId || fieldData.memberId || fieldData.userId || fieldData.memberContact || fieldData.member || fieldData.memberName;
  const isUnassigned = !rawMemberId || String(rawMemberId).trim().toLowerCase() === 'unassigned';
  const matchedUser = !isUnassigned ? findUserByIdOrContact(rawMemberId) : null;

  if (isNew) {
    try {
      const enrollmentPayload = {
        blockFarmId: resolvedBlockFarmId,
        memberUserId: matchedUser ? (matchedUser.employeeId || matchedUser.id) : null,
        areaHa: validation.parsedHa,
        cropType: fieldData.cycleType || 'Plant Cane (New Plant)',
        elapsedMonths: 0,
        batchNumber: 1
      };
      const ownerId = CURRENT_SESSION.employeeId || CURRENT_SESSION.id;
      const intent = await fieldEnrollmentIntent(ownerId, enrollmentPayload);
      const response = await authenticatedRequest('/api/fields', {
        method: 'POST',
        body: { ...enrollmentPayload, _mutation: intent.mutation }
      });
      const serverField = response?.data?.field;
      const serverCycle = response?.data?.cycle;
      if (!serverField?.id || !serverCycle?.id) throw new Error('The server did not return the enrolled Field identity.');
      const authoritativeCycle = fromCycleDocument(serverCycle.id, serverCycle);
      const authoritativeField = fromFieldDocument(serverField.id, serverField, serverCycle);
      const farm = blockFarms.find(item => item.id === authoritativeField.blockFarmId);
      const localField = {
        ...authoritativeField,
        blockFarm: farm?.name || '',
        memberName: matchedUser?.name || 'Unassigned',
        member: matchedUser?.name || 'Unassigned',
        memberContact: matchedUser?.contact || matchedUser?.mobile || '',
        synced: true,
        lastSync: 'Just now'
      };
      const existingFieldIndex = fields.findIndex(field => field.id === localField.id);
      if (existingFieldIndex >= 0) fields[existingFieldIndex] = localField;
      else fields.push(localField);
      const existingCycleIndex = cropCycles.findIndex(cycle => cycle.id === authoritativeCycle.id);
      if (existingCycleIndex >= 0) cropCycles[existingCycleIndex] = authoritativeCycle;
      else cropCycles.push(authoritativeCycle);
      await saveItem(STORAGE_KEYS.FIELDS, fields);
      await removeItems([intent.storageKey]);
      notifyDataUpdate();
      return { success: true, field: localField, cycle: authoritativeCycle };
    } catch (error) {
      return { success: false, error: 'SERVER_ENROLLMENT_REJECTED', message: error.message || 'The server rejected Field enrollment.' };
    }
  }

  const resolvedCurrentCycleId = String(fieldData.currentCycleId || currentF.currentCycleId || (isNew ? createCycleId(targetId, 1) : '')).trim().toUpperCase();
  if (!resolvedCurrentCycleId) {
    return { success: false, error: 'CURRENT_CYCLE_REQUIRED', message: 'The field must reference an existing current Crop Year Cycle.' };
  }

  // Resolve verified user if assigned
  const resolvedMemberName = matchedUser ? matchedUser.name : 'Unassigned';
  const resolvedMemberId = matchedUser ? (matchedUser.employeeId || matchedUser.id) : '';
  const resolvedMemberContact = matchedUser ? (matchedUser.contact || matchedUser.mobile || '') : '';

  const formattedField = {
    id: targetId,
    blockFarmId: resolvedBlockFarmId,
    blockFarm: blockFarms.find(farm => farm.id === resolvedBlockFarmId)?.name || 'Unassigned',
    memberUserId: resolvedMemberId || null,
    memberId: resolvedMemberId,
    userId: resolvedMemberId,
    memberName: resolvedMemberName,
    member: resolvedMemberName,
    memberContact: resolvedMemberContact,
    ha: validation.parsedHa,
    stage: fieldData.stage || currentF.stage || 'Pre-Planting & Land Preparation',
    stageNumber: fieldData.stageNumber || currentF.stageNumber || 1,
    isCompleted: fieldData.isCompleted !== undefined ? fieldData.isCompleted : (currentF.isCompleted !== undefined ? currentF.isCompleted : false),
    customStages: fieldData.customStages || currentF.customStages || [],
    customOperations: fieldData.customOperations || currentF.customOperations || {},
    cycleType: fieldData.cycleType || currentF.cycleType || 'Plant Cane (New Plant)',
    cropYear: fieldData.cropYear || currentF.cropYear || (isNew ? cropYearCycleForDate() : ''),
    month: fieldData.month !== undefined ? fieldData.month : (currentF.month !== undefined ? currentF.month : 0),
    batchMonth: fieldData.batchMonth || currentF.batchMonth || 1,
    synced: fieldData.synced !== undefined ? fieldData.synced : true,
    lastSync: fieldData.lastSync || currentF.lastSync || 'Just now',
    ...(currentF.variety ? { variety: currentF.variety } : {}),
    createdAt: fieldData.createdAt || currentF.createdAt || nowIso,
    updatedAt: nowIso,
    currentCycleId: resolvedCurrentCycleId,
    status: String(fieldData.status || currentF.status || 'ACTIVE').toUpperCase()
  };

  if (existingIdx >= 0) {
    fields[existingIdx] = { ...fields[existingIdx], ...formattedField };
  } else {
    fields.push(formattedField);
  }

  // Persist to offline AsyncStorage
  await saveItem(STORAGE_KEYS.FIELDS, fields);

  const canonicalField = toFieldDocument(formattedField);
  const fieldMutationPayload = {
    id: formattedField.id,
    ...canonicalField,
    isNew: false
  };
  try {
    const outcome = await commitExplicitMutation('field_upsert', fieldMutationPayload, {
      baseVersion: currentF.updatedAt || 'UNVERSIONED'
    });
    if (outcome.response?.data?.cycle) {
      const authoritativeCycle = fromCycleDocument(outcome.response.data.cycle.id, outcome.response.data.cycle);
      const authoritativeCycleIndex = cropCycles.findIndex(cycle => cycle.id === authoritativeCycle.id);
      if (authoritativeCycleIndex >= 0) cropCycles[authoritativeCycleIndex] = authoritativeCycle;
      else cropCycles.push(authoritativeCycle);
      formattedField.cropYear = authoritativeCycle.cropYear;
      formattedField.currentCycleId = authoritativeCycle.id;
      const authoritativeIndex = fields.findIndex(field => field.id === formattedField.id);
      if (authoritativeIndex >= 0) fields[authoritativeIndex] = { ...fields[authoritativeIndex], ...formattedField };
      await saveItem(STORAGE_KEYS.FIELDS, fields);
    }
  } catch (e) {
    console.warn('[dataStore] A field mutation was rejected.');
    return { success: false, message: e.message || 'The field change was rejected by the server.' };
  }

  notifyDataUpdate();
  return { success: true, field: formattedField };
};

export const fieldsStore = fields;
export const DRAFT_LOGS = draftLogs;
export const SRA_PRICE_HISTORY = priceHistory;

export {
  fields as canonicalFields,
  blockFarms as canonicalBlockFarms,
  operationLogs as canonicalLogs
};

// ── Relational Derivation Resolvers ──────────────────────────
export const findUserByIdOrContact = (inputStr) => {
  if (!inputStr) return null;
  const raw = String(inputStr).trim();
  const clean = raw.replace(/\D/g, '');

  return users.find(u => {
    const uEmp = String(u.employeeId || '').trim();
    const uEmpClean = uEmp.replace(/\D/g, '');
    const uContact = String(u.contact || '').replace(/\D/g, '');
    const uMobile = String(u.mobile || '').replace(/\D/g, '');
    const uId = String(u.id || '').trim();
    const uName = String(u.name || '').trim().toLowerCase();

    if (uEmp && (uEmp === raw || (clean && uEmpClean === clean))) return true;
    if (clean && uContact && uContact === clean) return true;
    if (clean && uMobile && uMobile === clean) return true;
    if (clean.length >= 7) {
      if (uContact.length >= 7 && (uContact.endsWith(clean) || clean.endsWith(uContact))) return true;
      if (uMobile.length >= 7 && (uMobile.endsWith(clean) || clean.endsWith(uMobile))) return true;
    }
    if (uId && (uId === raw || (clean && uId.replace(/\D/g, '') === clean))) return true;
    if (uName && uName === raw.toLowerCase()) return true;
    return false;
  }) || null;
};

export const isValidUserIdentifier = (inputStr, requireExisting = true) => {
  if (!inputStr) return false;
  const user = findUserByIdOrContact(inputStr);
  if (user) return true;
  if (requireExisting) return false;
  const raw = String(inputStr).trim();
  const clean = raw.replace(/\D/g, '');
  if (/^0[1-4]\d{6}$/.test(raw) || /^0[1-4]\d{6}$/.test(clean)) return true;
  if (/^09\d{9}$/.test(clean) || (clean.startsWith('639') && clean.length === 12)) return true;
  return false;
};

export const resolveFieldMember = (field) => {
  if (!field) return 'Unassigned';
  const u = users.find(user => (user.id || user.employeeId) === field.memberUserId);
  return u?.displayName || u?.name || field.memberName || field.member || field.memberUserId || 'Unassigned';
};

export const resolveFieldMemberId = (field) => {
  if (!field) return '';
  return String(field.memberUserId || '').trim();
};

export const resolveFieldBlockFarm = (field) => {
  if (!field) return 'Unassigned';
  const bf = blockFarms.find(b => b.id === field.blockFarmId);
  // A missing name replica does not mean the canonical assignment is absent.
  return bf?.name || field.blockFarmId || 'Unassigned';
};

export const resolveBlockFarmManager = (blockFarm) => {
  if (!blockFarm) return 'Unassigned';
  const u = users.find(user => (user.id || user.employeeId) === blockFarm.managerUserId);
  if (u) return u.displayName || u.name || u.id || u.employeeId;
  return blockFarm.managerUserId || 'Unassigned';
};

export const getSortedPrices = () => {
  return sortNewestFirst(priceHistory, ['effectiveDate'], ['publishedAt']);
};

// ── Dynamic Current Price & Market Observation ──────────────
export const currentPrice = {
  get value() {
    const sorted = getSortedPrices();
    return sorted.length > 0 ? sorted[0].sugarPricePerLkg : null;
  },
  get change() {
    const sorted = getSortedPrices();
    return sorted.length > 0 ? sorted[0].sugarPriceChange : null;
  },
  get unit() { return 'Lkg'; },
  get source() {
    const sorted = getSortedPrices();
    return sorted.length > 0 ? sorted[0].source : 'Published price reference';
  },
  get lastUpdated() {
    const sorted = getSortedPrices();
    return sorted.length > 0 ? sorted[0].effectiveDate : 'No records';
  },
  get weekLabel() {
    const sorted = getSortedPrices();
    return sorted.length > 0 ? sorted[0].weekLabel : 'No records';
  }
};

export const currentMarketObservation = {
  get value() {
    const sorted = getSortedPrices();
    return sorted.length > 0 ? sorted[0].molassesPricePerMetricTon : null;
  },
  get change() {
    const sorted = getSortedPrices();
    return sorted.length > 0 ? sorted[0].molassesPriceChange : null;
  },
  get unit() { return 'MT'; },
  get lastUpdated() {
    const sorted = getSortedPrices();
    return sorted.length > 0 ? sorted[0].effectiveDate : 'No records';
  },
  get weekLabel() {
    const sorted = getSortedPrices();
    return sorted.length > 0 ? sorted[0].weekLabel : 'No records';
  }
};

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const extractPriceMonth = (p) => {
  if (!p || !/^\d{4}-\d{2}-\d{2}$/.test(p.effectiveDate || '')) return null;
  const monthIndex = Number(p.effectiveDate.slice(5, 7)) - 1;
  return MONTH_NAMES[monthIndex] || null;
};

// All statistics come from the API projection cached with the latest bulletin.
export const priceAnalytics = {
  get snapshot() { return getSortedPrices()[0]?.priceAnalytics || null; },
  get hasData() { return Boolean(this.snapshot?.weekly?.trendPoints?.length); },
  get monthPoints() { return this.snapshot?.monthly?.trendPoints?.slice(-6) || []; },
  get months() { return this.monthPoints.map(point => point.periodLabel); },
  get weeks() {
    const points = this.snapshot?.weekly?.trendPoints || [];
    return [0, 1, 2, 3, 4].map(index => this.monthPoints.map(month => {
      const point = points.filter(row => row.date.slice(0,7) === month.date.slice(0,7))[index];
      return point?.sugarPrice ?? null;
    }));
  },
  get monthlyValues() { return this.monthPoints.map(point => point.sugarPrice); },
  get monthlyAvg() { return this.snapshot?.summary?.latestMonthSugarAverage ?? null; },
  get cropYearPeak() { return this.snapshot?.summary?.sugarPeriodHigh ?? null; }
};

// Server and Firebase issue all authentication credentials. The mobile client
// stores opaque tokens only and never creates or validates authentication tokens.

export const clearAuthSessionStorage = async () => {
  resetMobileTelemetryState();
  try {
    await removeItems([STORAGE_KEYS.AUTH_TOKEN, STORAGE_KEYS.SESSION]);
  } catch (e) {
    console.warn('[dataStore] The local authentication session could not be cleared completely.');
  }
};

const clearSharedAccountCache = () => removeItems([
  STORAGE_KEYS.USERS,
  STORAGE_KEYS.BLOCK_FARMS,
  STORAGE_KEYS.CROP_CYCLES,
  STORAGE_KEYS.LOGS,
  STORAGE_KEYS.FIELDS,
  STORAGE_KEYS.ARCHIVED_FIELDS,
  STORAGE_KEYS.PRICES,
  STORAGE_KEYS.TICKETS,
  STORAGE_KEYS.PENDING_ASSIGNMENTS,
  STORAGE_KEYS.PENDING_USERS,
  STORAGE_KEYS.CUSTOM_STAGES,
  STORAGE_KEYS.LAST_SYNC,
  STORAGE_KEYS.CLOUD_REFRESH_META,
  STORAGE_KEYS.AUDIT_REPORTS,
  STORAGE_KEYS.SYSTEM_HISTORY,
  STORAGE_KEYS.READ_NOTIF_IDS,
  STORAGE_KEYS.DISMISSED_NOTIF_IDS,
  STORAGE_KEYS.ARCHIVE_VIEW_PREFERENCES
]);

export const verifyCurrentPassword = async (password, fieldId = null, { throwOnError = false } = {}) => {
  try {
    return await verifyPasswordWithServer(password, fieldId ? {
      purpose: 'MANAGER_TAKEOVER',
      fieldId: String(fieldId).trim().toUpperCase()
    } : {});
  } catch (error) {
    if (throwOnError) throw error;
    return false;
  }
};

let sessionRestorePromise = null;
export const restoreSessionFromToken = () => {
  if (!sessionRestorePromise) {
    const request = restoreStoredSession().finally(() => {
      if (sessionRestorePromise === request) sessionRestorePromise = null;
    });
    sessionRestorePromise = request;
  }
  return sessionRestorePromise;
};

const restoreStoredSession = async () => {
  try {
    await initializeOfflineStorage();
    let token = await getItem(STORAGE_KEYS.AUTH_TOKEN, null, { strict: true });
    let session = await getItem(STORAGE_KEYS.SESSION, null, { strict: true });
    if (auth?.authStateReady) await auth.authStateReady();
    let recoveredFromServer = false;
    const cachedOwnerId = String(session?.employeeId || session?.id || '').trim();
    // A package update can leave the encrypted API session intact while the
    // Firebase client replica is unavailable. Re-establish it through the
    // existing live API authority before treating this as a signed-out user.
    if (token && cachedOwnerId && !auth?.currentUser) {
      if (!getNetworkStatus()) {
        return { success: false, reason: 'SESSION_RESTORE_DEFERRED', error: 'Connect once to verify your saved account. Your saved work is still on this device.' };
      }
      const recovered = await refreshServerSession(token, { expectedUserId: cachedOwnerId });
      session = recovered.user;
      token = recovered.token || await getItem(STORAGE_KEYS.AUTH_TOKEN, null, { strict: true });
      if (!await saveItem(STORAGE_KEYS.SESSION, session)) throw Object.assign(new Error('Your account could not be saved on this device. Please retry.'), { code: 'LOCAL_SESSION_WRITE_FAILED' });
      recoveredFromServer = true;
    }
    // Older affected installs may already contain the empty guest profile.
    // Repair only through the existing server-verified Firebase session, and
    // never reuse another account's cached identity or bypass offline auth.
    if (auth?.currentUser && getNetworkStatus() && (!token || !cachedOwnerId)
      && (!cachedOwnerId || cachedOwnerId === auth.currentUser.uid)) {
      const recovered = await refreshMobileSessionFromFirebase();
      if (String(recovered?.user?.employeeId || recovered?.user?.id || '') !== auth.currentUser.uid) {
        throw new Error('The saved account could not be verified.');
      }
      session = recovered.user;
      token = recovered.token || await getItem(STORAGE_KEYS.AUTH_TOKEN, null, { strict: true });
      clearCanonicalRuntimeData();
      if (!await saveItem(STORAGE_KEYS.SESSION, session)) throw Object.assign(new Error('Your account could not be saved on this device. Please retry.'), { code: 'LOCAL_SESSION_WRITE_FAILED' });
      recoveredFromServer = true;
    }
    if (!token || !session) {
      stopActiveCloudSync();
      await initSyncEngine('');
      if (auth?.currentUser) await logoutFromServer();
      await clearAuthSessionStorage();
      await clearSharedAccountCache();
      return { success: false, reason: 'no_stored_session' };
    }
    if (!auth?.currentUser || auth.currentUser.uid !== String(session.employeeId || session.id || '')) {
      stopActiveCloudSync();
      await initSyncEngine('');
      if (auth?.currentUser) await logoutFromServer();
      await clearAuthSessionStorage();
      await clearSharedAccountCache();
      return { success: false, reason: 'firebase_session_missing' };
    }
    const restoredSession = normalizeSessionUser(session);
    const restoredRole = canonicalRole(restoredSession.canonicalRole || restoredSession.role || restoredSession.roleKey);
    // Offline restoration trusts only a session previously issued after a
    // successful server login. Online validation refreshes both server and
    // Firebase credentials without exposing password material to the client.
    CURRENT_SESSION = { ...restoredSession, lastActiveAt: Date.now() };
    if (restoredRole === ROLES.SRA_ADMIN) {
      clearCanonicalRuntimeData();
      const restoredUserId = String(CURRENT_SESSION.employeeId || CURRENT_SESSION.id || '').trim();
      if (restoredUserId) {
        const snapshot = await getItem(sraOfflineSnapshotStorageKey(restoredUserId), null);
        applySraOfflineSnapshot(snapshot, CURRENT_SESSION);
      }
    }
    await saveItem(STORAGE_KEYS.SESSION, CURRENT_SESSION);
    await initSyncEngine(CURRENT_SESSION.employeeId || CURRENT_SESSION.id);
    const restoredDrafts = await getItem(localDraftStorageKey(CURRENT_SESSION.employeeId || CURRENT_SESSION.id), [], { strict: true });
    draftLogs.length = 0;
    draftLogs.push(...recoverAbandonedDraftClaims(restoredDrafts));
    if (draftLogs.length || getOutboxCount()) setCloudDataStatus(CURRENT_SESSION.employeeId || CURRENT_SESSION.id, { hasSavedData: true });
    if (restoredRole === ROLES.SRA_ADMIN && getOutboxCount() > 0) await clearOutbox();
    notify();
    if (getNetworkStatus() && !recoveredFromServer) {
      try {
        const refreshed = await refreshMobileSessionForSync();
        if (!(refreshed?.user?.employeeId || refreshed?.user?.id)) throw new Error('The saved account could not be verified.');
        CURRENT_SESSION = { ...normalizeSessionUser(refreshed.user), lastActiveAt: Date.now() };
        await saveItem(STORAGE_KEYS.SESSION, CURRENT_SESSION);
      } catch (error) {
        if (error.status === 401 || error.status === 403) {
          stopActiveCloudSync();
          if (restoredRole === ROLES.SRA_ADMIN) {
            const restoredUserId = String(restoredSession.employeeId || restoredSession.id || '').trim();
            if (restoredUserId) await removeItems([
              sraOfflineSnapshotStorageKey(restoredUserId),
              lastScannedAuditStorageKey(restoredUserId)
            ]);
          }
          CURRENT_SESSION = { ...DEFAULT_GUEST_SESSION };
          await initSyncEngine('');
          await clearAuthSessionStorage();
          await clearSharedAccountCache();
          if (auth?.currentUser) await logoutFromServer();
          return { success: false, reason: 'server_session_rejected' };
        }
      }
    }
    if (CURRENT_SESSION.pendingFirstLoginVerification === true
      || CURRENT_SESSION.phoneVerified === false
      || CURRENT_SESSION.requiresPasswordChange === true) {
      stopActiveCloudSync();
      return { success: false, reason: 'account_setup_required' };
    }
    await restartCloudSyncIfReady();
    reportMobileActivity('HEARTBEAT').catch(() => {});
    notify();
    if (getNetworkStatus() && getOutboxCount() > 0) performMobileSync('APP_START').catch(() => {});
    return { success: true, user: CURRENT_SESSION, token: await getItem(STORAGE_KEYS.AUTH_TOKEN) };
  } catch (err) {
    console.warn('[dataStore] The local authentication session could not be restored.');
    if ([401, 403].includes(err.status)) {
      stopActiveCloudSync();
      CURRENT_SESSION = { ...DEFAULT_GUEST_SESSION };
      await initSyncEngine('');
      await clearAuthSessionStorage();
      await clearSharedAccountCache();
      if (auth?.currentUser) await logoutFromServer();
      return { success: false, reason: 'server_session_rejected' };
    }
    return { success: false, error: err.message, reason: err.code || 'SESSION_RESTORE_FAILED' };
  }
};

export const logoutUser = async (options = {}) => {
  await initializeOfflineStorage();
  const signingOutSession = CURRENT_SESSION;
  cancelMobileSyncContinuation();
  stopActiveCloudSync();
  await logoutFromServer(options);
  draftLogs.length = 0;
  clearCanonicalRuntimeData();
  CURRENT_SESSION = { ...DEFAULT_GUEST_SESSION };
  await initSyncEngine('');
  await clearAuthSessionStorage();
  await clearSharedAccountCache();
  if (canonicalRole(signingOutSession?.role || signingOutSession?.roleKey) === ROLES.SRA_ADMIN) {
    const signingOutUserId = String(signingOutSession?.employeeId || signingOutSession?.id || '').trim();
    if (signingOutUserId) await removeItems([
      sraOfflineSnapshotStorageKey(signingOutUserId),
      lastScannedAuditStorageKey(signingOutUserId)
    ]);
  }
  notify();
  return { success: true };
};

// ── User Directory & Authentication ──────────────────────────
export const authenticateUser = async (contactOrId, password, sessionAcknowledged = false) => {
  try {
    await initializeOfflineStorage();
    const result = await loginWithServer(contactOrId, password, sessionAcknowledged);
    const roleUpper = String(result.user?.canonicalRole || result.user?.role || '').toUpperCase().replace(/ /g, '_');
    if (roleUpper === 'SUPER_ADMIN' || result.user?.role === 'Super Admin') {
      await logoutFromServer();
      return { success: false, error: 'Super Admin access is restricted to the Web Management Console.' };
    }
    cancelMobileSyncContinuation();
    resetMobileTelemetryState();
    clearCanonicalRuntimeData();
    CURRENT_SESSION = { ...normalizeSessionUser(result.user), lastActiveAt: Date.now() };
    if (!await saveItem(STORAGE_KEYS.SESSION, CURRENT_SESSION)) throw Object.assign(new Error('Your account could not be saved on this device. Please retry.'), { code: 'LOCAL_SESSION_WRITE_FAILED' });
    await initSyncEngine(CURRENT_SESSION.employeeId || CURRENT_SESSION.id);
    if (roleUpper === ROLES.SRA_ADMIN && getOutboxCount() > 0) await clearOutbox();
    draftLogs.length = 0;
    const scopedDrafts = await getItem(localDraftStorageKey(CURRENT_SESSION.employeeId || CURRENT_SESSION.id), []);
    draftLogs.push(...recoverAbandonedDraftClaims(scopedDrafts));
    await persistCurrentUserDrafts();
    if (draftLogs.length || getOutboxCount()) setCloudDataStatus(CURRENT_SESSION.employeeId || CURRENT_SESSION.id, { hasSavedData: true });
    await restartCloudSyncIfReady();
    reportMobileActivity('LOGIN').catch(() => {});
    notify();
    if (getNetworkStatus() && getOutboxCount() > 0) {
      performMobileSync('AUTH_RESTORED').catch(() => {});
    }
    return { ...result, requiresPasswordChange: result.user?.requiresPasswordChange === true };
  } catch (error) {
    return {
      success: false,
      error: error.message || 'Authentication service is unavailable.',
      code: error.code || null,
      status: error.status || null,
      data: error.data || null,
      isNetworkError: error.isNetworkError === true || [
        'API_CONFIGURATION_ERROR',
        'API_REQUEST_TIMEOUT',
        'API_UNREACHABLE'
      ].includes(error.code) || Number(error.status) >= 500
    };
  }
};

const normalizePhilippineMobile = value => {
  const clean = String(value || '').replace(/\D/g, '');
  return clean.startsWith('639') && clean.length === 12 ? `0${clean.slice(2)}` : clean;
};

export const requestUserMobileNumberChange = async (newMobile, passwordVerification) => {
  if (!CURRENT_SESSION) {
    return { success: false, error: 'No active user session found.' };
  }
  const formatted = normalizePhilippineMobile(newMobile);
  if (!/^09\d{9}$/.test(formatted)) {
    return { success: false, error: 'Please enter a valid 11-digit Philippine mobile number (09XXXXXXXXX).' };
  }

  const currentContact = normalizePhilippineMobile(CURRENT_SESSION.contact || CURRENT_SESSION.mobile);
  if (formatted === currentContact) {
    return { success: false, error: 'New mobile number cannot be the same as your current registered number.' };
  }

  try {
    return await changePhoneWithServer(formatted, passwordVerification);
  } catch (error) {
    return { success: false, error: error.message, code: error.code || '', ...(error.data || {}) };
  }
};

export const confirmUserMobileNumberChange = async (newMobile, code) => {
  if (!CURRENT_SESSION) {
    return { success: false, error: 'No active user session found.' };
  }
  const formatted = normalizePhilippineMobile(newMobile);
  if (!/^09\d{9}$/.test(formatted) || !/^\d{6}$/.test(String(code || '').trim())) {
    return { success: false, error: 'Enter the 6-digit code sent to the new mobile number.' };
  }

  try {
    const result = await verifyPhoneChangeWithServer(formatted, String(code).trim());
    CURRENT_SESSION = { ...CURRENT_SESSION, ...result.user };
    const existing = users.find(user => user.employeeId === CURRENT_SESSION.employeeId);
    if (existing) Object.assign(existing, result.user);
    await saveItem(STORAGE_KEYS.SESSION, CURRENT_SESSION);
    await restartCloudSyncIfReady();
    notify();
    return { success: true, message: 'Your registered mobile number has been updated successfully.' };
  } catch (error) {
    return { success: false, error: error.message, code: error.code || '', ...(error.data || {}) };
  }
};

export const updateUserPassword = async (currentPassword, newPassword, sessionAction = 'KEEP_CURRENT') => {
  if (!CURRENT_SESSION) {
    return { success: false, error: 'No active user session found.' };
  }
  const policyError = passwordPolicyError(newPassword);
  if (policyError) {
    return { success: false, error: policyError };
  }
  if (newPassword === currentPassword) {
    return { success: false, error: 'New password must be different from the current password.' };
  }

  try {
    const result = await changePasswordWithServer(currentPassword, newPassword, sessionAction);
    if (result.signOutRequired) {
      await logoutUser({ skipRemote: true });
      return {
        success: true,
        signOutRequired: true,
        message: result.message || 'Your password has been changed and all devices were signed out.'
      };
    }
    CURRENT_SESSION = { ...CURRENT_SESSION, ...result.user };
    const existing = users.find(user => user.employeeId === CURRENT_SESSION.employeeId);
    if (existing) Object.assign(existing, result.user);
    SECURITY_PREFERENCES.lastPasswordChange = new Date().toISOString().split('T')[0];
    await saveItem(STORAGE_KEYS.SESSION, CURRENT_SESSION);
    await restartCloudSyncIfReady();
    notify();
    return {
      success: true,
      signOutRequired: false,
      message: result.message || 'Your password has been changed successfully.'
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

export const requestCurrentPhoneVerification = async () => {
  try {
    return await requestPhoneVerificationWithServer();
  } catch (error) {
    return {
      success: false,
      error: error.message,
      code: error.code || '',
      ...(error.data || {})
    };
  }
};

export const verifyCurrentPhone = async (code) => {
  try {
    const result = await verifyPhoneWithServer(code);
    CURRENT_SESSION = { ...CURRENT_SESSION, ...result.user };
    await saveItem(STORAGE_KEYS.SESSION, CURRENT_SESSION);
    await restartCloudSyncIfReady();
    notify();
    return result;
  } catch (error) {
    return { success: false, error: error.message };
  }
};

export const formatFullName = (first = '', middle = '', last = '', suffix = '') => {
  const f = (first || '').trim();
  const m = (middle || '').trim();
  const l = (last || '').trim();
  if (!f && !l) return '';
  if (m) {
    const mFormatted = m.length === 1 ? `${m}.` : m;
    return `${f} ${mFormatted} ${l} ${String(suffix || '').trim()}`.trim();
  }
  return `${f} ${l} ${String(suffix || '').trim()}`.trim();
};

export const splitFullName = (fullName = '') => {
  const parts = (fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: '', middleName: '', lastName: '' };
  if (parts.length === 1) return { firstName: parts[0], middleName: '', lastName: '' };
  if (parts.length === 2) return { firstName: parts[0], middleName: '', lastName: parts[1] };
  if (parts.length === 3) {
    if (parts[1].length <= 2) {
      return { firstName: parts[0], middleName: parts[1].replace('.', ''), lastName: parts[2] };
    }
    return { firstName: parts[0], middleName: parts[1], lastName: parts[2] };
  }
  return { firstName: parts.slice(0, -2).join(' '), middleName: parts[parts.length - 2], lastName: parts[parts.length - 1] };
};

export const registerUser = async (userData) => {
  const cleaned = (userData.contactNumber || '').replace(/\D/g, '');
  if (typeof userData.password !== 'string' || userData.password.length < 8) {
    return { success: false, error: 'A password of at least 8 characters is required.' };
  }
  const middleName = userData.middleInitial || userData.middleName || '';
  const formattedName = formatFullName(userData.firstName, middleName, userData.lastName, userData.suffix);
  const selectedBlockFarmId = String(userData.blockFarmId || '').trim().toUpperCase();
  try {
    const result = await registerWithServer({
      displayName: formattedName || `${userData.firstName || ''} ${userData.lastName || ''}`.trim(),
      firstName: String(userData.firstName || '').trim(),
      middleName: String(middleName).trim(),
      lastName: String(userData.lastName || '').trim(),
      suffix: String(userData.suffix || '').trim(),
      phone: cleaned,
      password: userData.password,
      role: 'MEMBER_FARMER',
      blockFarmId: selectedBlockFarmId,
      phoneVerificationRequestToken: String(userData.phoneVerificationRequestToken || '')
    });
    if (result.user) {
      const publicAccount = fromUserDocument(result.user.id, result.user);
      publicAccount.accountId = result.accountId || result.user.id;
      const existing = pendingUsers.find(user => user.employeeId === publicAccount.employeeId);
      if (!existing) pendingUsers.push(publicAccount);
      notify();
      return { ...result, user: publicAccount };
    }
    return result;
  } catch (error) {
    return { success: false, error: error.message };
  }
};

export const DEFAULT_GUEST_SESSION = {
  name: '',
  role: 'Farm Member',
  roleKey: 'member',
  employeeId: '',
  fieldId: '',
  blockFarmId: '',
  blockFarm: '',
  contact: '',
  pendingLogs: 0,
  syncedLogs: 0,
};

let CURRENT_SESSION = { ...DEFAULT_GUEST_SESSION };
let IS_SYNCED = true;

export const getCurrentSession = () => CURRENT_SESSION || DEFAULT_GUEST_SESSION;
export const getIsSynced = () => IS_SYNCED && getOutboxStorageState().ready;

const canReportAgriculturalSyncTelemetry = (session = CURRENT_SESSION) => {
  if (!session?.employeeId && !session?.id) return false;
  const role = canonicalRole(session?.canonicalRole || session?.role || session?.roleKey);
  return role === ROLES.MEMBER_FARMER || role === ROLES.FARM_MANAGER;
};

const normalizeSyncEntityId = value => String(value || '').trim().toUpperCase();
const FIELD_SYNC_MUTATION_TYPES = new Set([
  'operation_log',
  'takeover_log',
  'operation_amendment',
  'operation_archive',
  'field_upsert',
  'field_archive',
  'stage_update',
  'cycle_rollover',
  'custom_stages',
  'custom_operations',
  'operation_schedule'
]);

export const getOperationSyncState = logId => {
  const normalizedLogId = normalizeSyncEntityId(logId);
  const items = getOutboxQueue().filter(item => {
    if (!['operation_log', 'takeover_log', 'operation_amendment', 'operation_archive'].includes(item?.type)) return false;
    if (normalizeSyncEntityId(item.payload?.id) === normalizedLogId) return true;
    return Array.isArray(item.payload?.operationLogIds)
      && item.payload.operationLogIds.some(id => normalizeSyncEntityId(id) === normalizedLogId);
  });
  const statuses = items.map(item => String(item.status || 'queued').toLowerCase());
  const failureStatuses = new Set(['authentication', 'authorization', 'conflict', 'validation', 'rejected', 'failed', 'server_failure']);
  const status = items.length === 0
    ? 'SYNCED'
    : statuses.some(value => value === 'syncing')
      ? 'SYNCING'
      : statuses.some(value => failureStatuses.has(value)) ? 'FAILED' : 'PENDING';
  return { status, isSynced: status === 'SYNCED', pendingCount: items.length };
};

/**
 * Derive a field's status from retained mutations and local operation markers.
 * Canonical server field documents do not carry the retired client-only
 * `synced` property, so a missing document property must not mean "not synced".
 */
export const getFieldSyncState = fieldId => {
  const normalizedFieldId = normalizeSyncEntityId(fieldId);
  if (!normalizedFieldId || normalizedFieldId === 'UNASSIGNED') {
    return { isSynced: false, pendingCount: 0 };
  }

  const matchingCycles = new Set(
    cropCycles
      .filter(cycle => normalizeSyncEntityId(cycle?.fieldId) === normalizedFieldId)
      .map(cycle => normalizeSyncEntityId(cycle?.id))
  );
  const matchingOperationIds = new Set(
    operationLogs
      .filter(log => normalizeSyncEntityId(log?.fieldId) === normalizedFieldId)
      .map(log => normalizeSyncEntityId(log?.id))
  );
  const pendingMutationIds = new Set();
  const matchingStatuses = [];

  getOutboxQueue().forEach(item => {
    if (!FIELD_SYNC_MUTATION_TYPES.has(item?.type)) return;
    const payload = item?.payload || {};
    const payloadFieldId = normalizeSyncEntityId(payload.fieldId || payload.changes?.fieldId);
    const payloadId = normalizeSyncEntityId(payload.id);
    const entityKey = String(item?.entityKey || '');
    const entityId = normalizeSyncEntityId(entityKey.slice(entityKey.indexOf('/') + 1));
    const archivedOperationIds = Array.isArray(payload.operationLogIds)
      ? payload.operationLogIds.map(normalizeSyncEntityId)
      : [];

    const targetsField = payloadFieldId === normalizedFieldId
      || ((item.type === 'field_upsert' || item.type === 'field_archive') && payloadId === normalizedFieldId)
      || (entityKey.startsWith('fields/') && entityId === normalizedFieldId)
      || matchingCycles.has(normalizeSyncEntityId(payload.cycleId))
      || (entityKey.startsWith('crop_cycles/') && matchingCycles.has(entityId))
      || matchingOperationIds.has(payloadId)
      || (entityKey.startsWith('operation_logs/') && matchingOperationIds.has(entityId))
      || archivedOperationIds.some(id => matchingOperationIds.has(id));

    if (targetsField) {
      pendingMutationIds.add(item.mutationId || item.outboxId);
      matchingStatuses.push(String(item.status || 'queued').toLowerCase());
    }
  });

  operationLogs.forEach(log => {
    if (normalizeSyncEntityId(log?.fieldId) !== normalizedFieldId) return;
    if (log.status !== 'ACTIVE' || log.isDraft === true) return;
    if (log.isOffline === true || log.synced === false || log.cloudQueueStatus === 'offline_queued') {
      const representedByMutation = getOutboxQueue().some(item =>
        ['operation_log', 'takeover_log'].includes(item.type)
        && normalizeSyncEntityId(item.payload?.id) === normalizeSyncEntityId(log.id)
      );
      if (!representedByMutation) pendingMutationIds.add(`local-operation:${log.id}`);
    }
  });

  const failureStatuses = new Set(['authentication', 'authorization', 'conflict', 'validation', 'rejected', 'failed', 'server_failure']);
  const status = pendingMutationIds.size === 0
    ? 'SYNCED'
    : matchingStatuses.some(itemStatus => itemStatus === 'syncing')
      ? 'SYNCING'
      : matchingStatuses.some(itemStatus => failureStatuses.has(itemStatus))
        ? 'FAILED'
        : 'PENDING';
  return { isSynced: status === 'SYNCED', status, pendingCount: pendingMutationIds.size };
};

/**
 * Returns accurate count of pending unsynced logs & outbox entries
 * Counts only submitted ACTIVE records that have not reached Firestore.
 */
export const getPendingSyncCount = (userSession = CURRENT_SESSION) => {
  const userRole = userSession?.role || 'Farm Member';

  const queue = getOutboxQueue();
  const pendingKeys = new Set(queue.map(item => item.mutationId || item.outboxId));
  const activeUnsyncedLogs = operationLogs.filter(l => {
    if (!l) return false;
    if (l.status !== 'ACTIVE' || l.isDraft === true) return false;

    // Check if log is flagged offline or unsynced or queued
    return l.isOffline === true || l.synced === false || l.cloudQueueStatus === 'offline_queued';
  });

  activeUnsyncedLogs.forEach(log => {
    const representedByMutation = queue.some(item =>
      ['operation_log', 'takeover_log'].includes(item.type)
      && normalizeSyncEntityId(item.payload?.id) === normalizeSyncEntityId(log.id)
    );
    if (!representedByMutation) pendingKeys.add(`local-operation:${log.id}`);
  });
  return pendingKeys.size;
};

export const getRelevantAuditSyncState = (blockFarmId, periodKey) => {
  const normalizedFarmId = normalizeSyncEntityId(blockFarmId);
  const relevantFieldIds = new Set(fields
    .filter(field => normalizeSyncEntityId(field.blockFarmId) === normalizedFarmId)
    .map(field => normalizeSyncEntityId(field.id)));
  const relevantOperationIds = new Set(operationLogs
    .filter(log => relevantFieldIds.has(normalizeSyncEntityId(log.fieldId)) && String(log.performedOn || log.isoDate || '').startsWith(`${periodKey}-`))
    .map(log => normalizeSyncEntityId(log.id)));
  const relevantTypes = new Set(['operation_log', 'takeover_log', 'operation_amendment', 'operation_archive', 'field_upsert', 'field_archive']);
  const pending = getOutboxQueue().filter(item => {
    if (!relevantTypes.has(item?.type)) return false;
    const payload = item.payload || {};
    const payloadId = normalizeSyncEntityId(payload.id);
    const payloadFieldId = normalizeSyncEntityId(payload.fieldId || payload.changes?.fieldId);
    const operationIds = Array.isArray(payload.operationLogIds) ? payload.operationLogIds.map(normalizeSyncEntityId) : [];
    const performedOn = String(payload.performedOn || payload.isoDate || payload.changes?.performedOn || '');
    if (['field_upsert', 'field_archive'].includes(item.type)) return relevantFieldIds.has(payloadId) || normalizeSyncEntityId(payload.blockFarmId) === normalizedFarmId;
    return relevantOperationIds.has(payloadId)
      || operationIds.some(id => relevantOperationIds.has(id))
      || (relevantFieldIds.has(payloadFieldId) && (!performedOn || performedOn.startsWith(`${periodKey}-`)));
  });
  return { isSynced: pending.length === 0, pendingCount: pending.length, pending };
};

let listeners = [];

export const subscribe = (listener) => {
  listeners.push(listener);
  return () => {
    listeners = listeners.filter(l => l !== listener);
  };
};

let persistTimeout = null;
const persistAllToStorage = () => {
  // Native network/push events may notify before secure storage hydration.
  // Never persist the default guest or empty arrays over a saved account.
  if (!offlineStorageHydrated || !(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id)) return;
  if (persistTimeout) clearTimeout(persistTimeout);
  persistTimeout = setTimeout(async () => {
    if (!offlineStorageHydrated || !(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id)) return;
    try {
      await multiSave([
        [STORAGE_KEYS.SESSION, CURRENT_SESSION],
        [STORAGE_KEYS.BLOCK_FARMS, blockFarms],
        [STORAGE_KEYS.CROP_CYCLES, cropCycles],
        [STORAGE_KEYS.LOGS, operationLogs],
        [STORAGE_KEYS.FIELDS, fields],
        [STORAGE_KEYS.TICKETS, supportTickets],
        [STORAGE_KEYS.PREFS, SECURITY_PREFERENCES],
        [STORAGE_KEYS.PENDING_USERS, pendingUsers],
        [STORAGE_KEYS.AUDIT_REPORTS, auditReports],
        [STORAGE_KEYS.SYSTEM_HISTORY, systemHistory],
      ]);
    } catch (e) {
      console.warn('[dataStore] Background persistence was deferred.');
    }
  }, 350);
};

const notify = () => {
  persistAllToStorage();
  listeners.forEach(l => {
    try {
      l();
    } catch (e) {
      console.warn('[dataStore] A local subscriber update failed.');
    }
  });
};

export const notifyDataUpdate = notify;

export const setSession = (role) => {
  const account = users.find(u => u.role === role);
  if (account) {
    const pendingCount = getPendingSyncCount(account);
    CURRENT_SESSION = {
      ...account,
      pendingLogs: pendingCount,
      syncedLogs: operationLogs.filter(l => l.status === 'ACTIVE' && l.synced !== false).length,
    };
    notify();
  }
};

export const updateSessionFieldId = (fieldId) => {
  if (CURRENT_SESSION && CURRENT_SESSION.role === 'Farm Member') {
    CURRENT_SESSION.fieldId = fieldId;
    notify();
  }
};

export const updateFieldStageAndCycle = async (fieldId, updates, takeoverGrant = null) => {
  if (!fieldId) return { success: false, message: 'Field ID is required.' };
  const targetField = fields.find(f => f.id === fieldId);
  if (!targetField?.currentCycleId) return { success: false, message: 'Field has no explicit currentCycleId.' };
  const previousField = { ...targetField };
  const localCycle = cropCycles.find(c => c.id === targetField.currentCycleId);
  const previousCycle = localCycle ? { ...localCycle } : null;
  const baseVersion = localCycle?.updatedAt || 'UNVERSIONED';
  Object.assign(targetField, updates);
  if (Number(targetField.stageNumber) < 6) targetField.isCompleted = false;
  if (localCycle) {
    localCycle.currentStageNumber = Number(updates.stageNumber || targetField.stageNumber || 1);
    localCycle.elapsedMonths = Number(updates.month ?? targetField.month ?? 0);
    if (Object.prototype.hasOwnProperty.call(updates, 'isCompleted')) {
      localCycle.completedAt = updates.isCompleted ? (localCycle.completedAt || new Date().toISOString()) : null;
    } else if (localCycle.currentStageNumber < 6) {
      localCycle.completedAt = null;
    }
  }
  const locallyPersisted = await multiSave([
    [STORAGE_KEYS.FIELDS, fields],
    [STORAGE_KEYS.CROP_CYCLES, cropCycles]
  ]);
  if (!locallyPersisted) {
    Object.keys(targetField).forEach(key => delete targetField[key]);
    Object.assign(targetField, previousField);
    if (localCycle && previousCycle) Object.assign(localCycle, previousCycle);
    return { success: false, message: 'The stage change could not be saved on this device.' };
  }
  notify();

  try {
    const cycleUpdate = {
      currentStageNumber: Number(updates.stageNumber || targetField.stageNumber || 1),
      elapsedMonths: Number(updates.month ?? targetField.month ?? 0),
      ...(previousCycle ? { expectedStage: {
        currentStageNumber: Number(previousCycle.currentStageNumber),
        elapsedMonths: Number(previousCycle.elapsedMonths || 0),
        completedAt: previousCycle.completedAt || null
      } } : {}),
      ...(Object.prototype.hasOwnProperty.call(updates, 'isCompleted') ? { isCompleted: updates.isCompleted === true } : {})
    };
    const outcome = await commitExplicitMutation('stage_update', {
      cycleId: targetField.currentCycleId,
      ...cycleUpdate
    }, { baseVersion, takeoverGrant });
    if (outcome.response?.data) {
      if (localCycle) Object.assign(localCycle, outcome.response.data);
      targetField.stageNumber = Number(outcome.response.data.currentStageNumber);
      targetField.stage = canonicalStageName(outcome.response.data.currentStageNumber);
      targetField.month = Number(outcome.response.data.elapsedMonths || 0);
      targetField.isCompleted = Boolean(outcome.response.data.completedAt);
      targetField.synced = true;
      targetField.lastSync = 'Just now';
      await saveItem(STORAGE_KEYS.FIELDS, fields);
      console.info(`[FIELD] Stage refreshed: ${targetField.id}`);
      notify();
    }
    if (outcome.queued) {
      targetField.synced = false;
      targetField.lastSync = 'Pending synchronization';
      await saveItem(STORAGE_KEYS.FIELDS, fields);
      notify();
    }
    return { success: true, data: outcome.response?.data, queuedOffline: outcome.queued };
  } catch (e) {
    Object.keys(targetField).forEach(key => delete targetField[key]);
    Object.assign(targetField, previousField);
    if (localCycle && previousCycle) Object.assign(localCycle, previousCycle);
    await saveItem(STORAGE_KEYS.FIELDS, fields);
    if (localCycle) await saveItem(STORAGE_KEYS.CROP_CYCLES, cropCycles);
    notify();
    return { success: false, message: e.message || 'The stage update was rejected by the server.' };
  }
};

export const requestFieldCropCycleRollover = async (fieldId, options = {}) => {
  if (!fieldId) return { success: false, message: 'Field ID is required' };
  const cleanId = String(fieldId).trim().toUpperCase();
  if (!getNetworkStatus()) {
    return { success: false, message: 'Requesting the next Crop Year Cycle requires an active server connection.' };
  }
  if (!getFieldSyncState(cleanId).isSynced) {
    return { success: false, message: 'Please synchronize pending records for this field before requesting the next Crop Year Cycle.' };
  }

  const targetField = fields.find(f => String(f.id || '').trim().toUpperCase() === cleanId);
  if (!targetField?.currentCycleId) return { success: false, message: 'Field has no explicit current Crop Year Cycle' };
  const oldCycleId = targetField.currentCycleId;
  const oldCycle = cropCycles.find(c => c.id === oldCycleId);
  const finalCycleType = options.cycleType || targetField.cycleType || 'Plant Cane (New Plant)';
  try {
    const mutationId = `ROLLOVER-REQUEST-${cleanId}-${oldCycleId}`;
    const response = await authenticatedRequest(`/api/crop-cycles/${encodeURIComponent(cleanId)}/rollover-request`, {
      method: 'POST',
      body: {
        cropType: finalCycleType,
        _mutation: {
          mutationId,
          idempotencyKey: mutationId,
          entityKey: `fields/${cleanId}`,
          baseVersion: targetField.updatedAt || 'UNVERSIONED'
        }
      }
    });
    const result = response?.data;
    if (!result?.closureRequest) throw new Error('Crop Year Cycle request returned no server response.');
    if (oldCycle) {
      oldCycle.closureRequest = result.closureRequest;
      oldCycle.updatedAt = result.closureRequest.requestedAt || oldCycle.updatedAt;
      await saveItem(STORAGE_KEYS.CROP_CYCLES, cropCycles);
    }
    notify();
    return { success: true, pending: true, cycleId: oldCycleId, closureRequest: result.closureRequest };
  } catch (err) {
    return { success: false, message: err.message || 'The new cycle request was rejected by the server.' };
  }
};

export const requestCurrentPhoneVerificationReview = async () => {
  try {
    const result = await requestPhoneVerificationReviewWithServer();
    if (result.user) {
      CURRENT_SESSION = { ...CURRENT_SESSION, ...result.user };
      await saveItem(STORAGE_KEYS.SESSION, CURRENT_SESSION);
      notify();
    }
    return result;
  } catch (error) {
    return {
      success: false,
      error: error.message,
      code: error.code || '',
      ...(error.data || {})
    };
  }
};

export const refreshCurrentAccountSession = async () => {
  const owner = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '');
  if (!owner || !getNetworkStatus()) return null;
  const wasVerified = CURRENT_SESSION.phoneVerified === true;
  const result = await refreshServerSession(await getItem(STORAGE_KEYS.AUTH_TOKEN), {
    isCurrent: () => owner === String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '')
  });
  if (owner !== String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '')) return null;
  CURRENT_SESSION = { ...CURRENT_SESSION, ...normalizeSessionUser(result.user) };
  await saveItem(STORAGE_KEYS.SESSION, CURRENT_SESSION);
  notify();
  if (!wasVerified && CURRENT_SESSION.phoneVerified === true) await restartCloudSyncIfReady();
  return result;
};

const persistCurrentPrices = async owner => {
  if (owner !== String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '')) return;
  if (canonicalRole(CURRENT_SESSION.role) === ROLES.SRA_ADMIN) {
    const key = sraOfflineSnapshotStorageKey(owner);
    const snapshot = await getItem(key, null);
    if (owner === String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '') && snapshot?.ownerUserId === owner) {
      await saveItem(key, { ...snapshot, prices: JSON.parse(JSON.stringify(priceHistory)) });
    }
  } else await saveItem(STORAGE_KEYS.PRICES, priceHistory);
};

export const refreshFromSystemNotification = async (resources = []) => {
  if (!CURRENT_SESSION || !getNetworkStatus()) return;
  if (resources.includes('session') && CURRENT_SESSION.phoneVerified !== true) await refreshCurrentAccountSession();
  if (resources.includes('prices') && CURRENT_SESSION.phoneVerified === true && CURRENT_SESSION.requiresPasswordChange !== true) {
    const owner = String(CURRENT_SESSION.employeeId || CURRENT_SESSION.id);
    const result = await authenticatedRequest('/api/prices?limit=52', { headers: { 'Cache-Control': 'no-cache' } });
    if (owner !== String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id)) return;
    const records = responseRecords(result).map(record => fromPriceDocument(record.id, record));
    priceHistory.splice(0, priceHistory.length, ...sortNewestFirst(records, ['effectiveDate'], ['publishedAt']));
    notify();
    await persistCurrentPrices(owner);
  }
  if (activeCloudRefresh) return activeCloudRefresh({ force: true, extended: resources.includes('users'), resources });
};

export const notifySystemInboxChanged = () => notify();

export const approveFieldCropCycleRollover = async (fieldId, options = {}) => {
  const cleanId = String(fieldId || '').trim().toUpperCase();
  const targetField = fields.find(field => String(field.id || '').trim().toUpperCase() === cleanId);
  if (!getNetworkStatus()) return { success: false, message: 'Cycle approval requires an active server connection.' };
  if (!targetField?.currentCycleId) return { success: false, message: 'Field has no current Crop Year Cycle.' };
  try {
    const mutationId = createClientRecordId('MUT');
    const response = await authenticatedRequest(`/api/crop-cycles/${encodeURIComponent(cleanId)}/rollover/approve`, {
      method: 'POST',
      body: {
        previousCycleId: targetField.currentCycleId,
        _mutation: {
          mutationId, idempotencyKey: mutationId, entityKey: `fields/${cleanId}`,
          baseVersion: targetField.updatedAt || 'UNVERSIONED'
        }
      }
    });
    if (!response?.data?.newCycleId) throw new Error('Cycle approval returned an incomplete response.');
    if (options.sync !== false) await performMobileSync('CYCLE_APPROVED');
    return { success: true, ...response.data };
  } catch (error) {
    return { success: false, message: error.message || 'The cycle closure could not be approved.', data: error.data };
  }
};

export const rejectFieldCropCycleRollover = async (fieldId, reason) => {
  const cleanId = String(fieldId || '').trim().toUpperCase();
  if (!getNetworkStatus()) return { success: false, message: 'Cycle rejection requires an active server connection.' };
  try {
    const response = await authenticatedRequest(`/api/crop-cycles/${encodeURIComponent(cleanId)}/rollover/reject`, {
      method: 'POST',
      body: { reason }
    });
    await performMobileSync('CYCLE_REJECTED');
    return { success: true, ...response.data };
  } catch (error) {
    return { success: false, message: error.message || 'The cycle closure request could not be rejected.', data: error.data };
  }
};

export const archiveFieldPlot = async (fieldId) => {
  if (!fieldId) return { success: false, message: 'Field ID is required' };
  const cleanId = String(fieldId).trim().toUpperCase();
  const nowIso = new Date().toISOString();

  const targetIdx = fields.findIndex(f => f.id.toUpperCase() === cleanId);
  if (targetIdx === -1) return { success: false, message: 'Field plot not found' };

  const targetField = fields[targetIdx];
  let authoritativeField = null;
  let queuedOffline = false;
  try {
    const outcome = await commitExplicitMutation('field_archive', { id: cleanId }, {
      baseVersion: targetField.updatedAt || 'UNVERSIONED'
    });
    queuedOffline = outcome.queued;
    authoritativeField = outcome.response?.data;
  } catch (error) {
    return { success: false, message: error.message || 'The field archive was rejected by the server.' };
  }
  Object.assign(targetField, authoritativeField || {
    status: 'ARCHIVED',
    archivedAt: nowIso,
    updatedAt: nowIso
  });
  targetField.updatedAt = nowIso;

  // Remove from active fields array
  fields.splice(targetIdx, 1);

  // Add to archivedFields array if not already present
  if (!archivedFields.some(af => (typeof af === 'string' ? af : af.id).toUpperCase() === cleanId)) {
    archivedFields.push(targetField);
  }

  // Archive all logs belonging to this field
  const actorUserId = getCurrentSession()?.employeeId || getCurrentSession()?.id || '';
  operationLogs.forEach(l => {
    if (String(l.fieldId || '').trim().toUpperCase() === cleanId && l.status === 'ACTIVE') {
      l.status = 'ARCHIVED';
      l.archivedAt = l.archivedAt || targetField.archivedAt || nowIso;
      l.archivedByUserId = actorUserId;
      l.updatedAt = targetField.updatedAt || nowIso;
    }
  });

  await saveItem(STORAGE_KEYS.FIELDS, fields);
  await saveItem(STORAGE_KEYS.ARCHIVED_FIELDS, archivedFields);
  await saveItem(STORAGE_KEYS.LOGS, operationLogs);
  notify();

  await logSystemEvent(
    'plot',
    'Field Plot Archived',
    cleanId,
    `Archived field plot ${cleanId} from active registry.`,
    getCurrentSession()?.name || 'Farm Manager',
    'Archived'
  );

  return { success: true, fieldId: cleanId, queuedOffline };
};

export const logSystemEvent = async (category, eventType, entity, details, actor, status = 'Recorded') => {
  const session = getCurrentSession();
  const defaultActor = session?.name ? `${session.name} (${session.role || 'Farm Manager'})` : 'Farm Manager';
  
  let catLabel = 'System';
  if (category === 'operation') catLabel = 'Field Operation';
  else if (category === 'plot') catLabel = 'Plot Registry';
  else if (category === 'block') catLabel = 'Block Farm';
  else if (category === 'user') catLabel = 'User Management';
  else if (category === 'sra' || category === 'price' || category === 'audit') catLabel = 'SRA Price / Audit';

  const auditId = createClientRecordId('AUD');
  const now = new Date();
  const newEvent = {
    id: auditId,
    timestamp: now.toLocaleString('en-PH', { month: 'short', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
    createdAt: now.toISOString(),
    rawTimestamp: now.toISOString(),
    isNew: true,
    category: category || 'operation',
    categoryLabel: catLabel,
    eventType: eventType || 'System Event',
    entity: entity || 'System',
    details: details || '',
    actor: actor || defaultActor,
    status: status || 'Recorded'
  };
  const existingIdx = systemHistory.findIndex(a => a.id === auditId);
  if (existingIdx >= 0) {
    systemHistory[existingIdx] = newEvent;
  } else {
    systemHistory.unshift(newEvent);
  }

  await saveItem(STORAGE_KEYS.SYSTEM_HISTORY, systemHistory);
  notify();

  return newEvent;
};

export const deleteDraftLogs = async (draftIds = []) => {
  if (!Array.isArray(draftIds) || draftIds.length === 0) return;
  const idSet = new Set(draftIds);
  const remaining = draftLogs.filter(d => !idSet.has(d.id));
  draftLogs.length = 0;
  remaining.forEach(d => draftLogs.push(d));
  await persistCurrentUserDrafts();
  notify();
};

export const clearAllDraftsForField = async (fieldId) => {
  if (!fieldId) return;
  const remaining = draftLogs.filter(d => d.fieldId !== fieldId);
  draftLogs.length = 0;
  remaining.forEach(d => draftLogs.push(d));
  await persistCurrentUserDrafts();
  notify();
};

export const saveDraftLogs = async () => {
  await persistCurrentUserDrafts();
  notify();
};

const currentActorId = () => String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '').trim();
const currentDraftKey = () => currentActorId() ? localDraftStorageKey(currentActorId()) : null;

async function persistCurrentUserDrafts() {
  const actorId = currentActorId();
  const key = currentDraftKey();
  if (!key) return false;
  return saveItem(key, draftLogs.filter(draft => draft?.createdByUserId === actorId && draft?.status === 'DRAFT'));
}

export const validateLocalDraftForSubmission = (draft, currentFields = fields) => {
  const actorId = currentActorId();
  if (!draft || draft.status !== 'DRAFT' || draft.createdByUserId !== actorId) {
    return { valid: false, error: 'This draft does not belong to the signed-in account.' };
  }
  const field = currentFields.find(item => String(item.id || '').trim().toUpperCase() === String(draft.fieldId || '').trim().toUpperCase());
  if (!field || String(field.memberUserId || '').trim() !== actorId) {
    return { valid: false, error: 'Your field assignment changed. This local draft was preserved but cannot be submitted.' };
  }
  return { valid: true, field };
};

export const validateLocalDraftContentForSubmission = draft => {
  const source = draft?.form && typeof draft.form === 'object' ? draft.form : draft;
  const quantityValue = source?.quantity?.value ?? source?.inputQty ?? source?.directQty;
  const hasQuantity = String(quantityValue ?? '').trim() !== ''
    && Number.isFinite(Number(quantityValue))
    && Number(quantityValue) > 0;
  const hasLineItems = (Array.isArray(source?.lineItems) && source.lineItems.length > 0)
    || (Array.isArray(source?.subItems) && source.subItems.length > 0);
  const hasLabor = (Array.isArray(source?.laborEntries) && source.laborEntries.length > 0)
    || (Array.isArray(source?.workers) && source.workers.length > 0);
  const hasRecordedCost = Number.isFinite(Number(source?.totalCost ?? source?.cost ?? source?.baseCost))
    && Number(source?.totalCost ?? source?.cost ?? source?.baseCost) > 0;

  if (!hasQuantity && !hasLineItems && !hasLabor && !hasRecordedCost) {
    return {
      valid: false,
      error: 'This draft has no operation details. Open Edit and add a quantity and rate, an expense or material item, or labor details before submitting.'
    };
  }
  const selectedUnit = source?.quantity?.unit ?? source?.inputUnit ?? source?.directUnit ?? source?.unit;
  if (!hasLineItems && (!hasQuantity || !String(selectedUnit || '').trim())) {
    return { valid: false, error: 'This draft needs an operation quantity and unit. Open Edit and choose Direct Input; use direct rate 0 when all costs are recorded in labor. Your draft is preserved.' };
  }
  return { valid: true };
};

export const inspectLocalDraftIntegrity = (candidateDrafts = draftLogs, currentFields = fields) => {
  const valid = [];
  const invalid = [];
  (candidateDrafts || []).forEach(draft => {
    const result = validateLocalDraftForSubmission(draft, currentFields);
    (result.valid ? valid : invalid).push(result.valid ? draft : { draft, reason: result.error });
  });
  return { valid, invalid };
};

export const saveLocalOperationDraft = async (input, existingId = null) => {
  const actorId = currentActorId();
  const fieldId = String(input?.fieldId || '').trim().toUpperCase();
  const field = fields.find(item => String(item.id || '').trim().toUpperCase() === fieldId);
  if (!actorId || !field || String(field.memberUserId || '').trim() !== actorId) {
    throw new Error('Drafts can only be saved for your own currently assigned field.');
  }
  const priorIndex = existingId ? draftLogs.findIndex(draft => draft.id === existingId) : -1;
  const prior = priorIndex >= 0 ? draftLogs[priorIndex] : null;
  const priorSnapshot = prior ? { ...prior } : null;
  const now = new Date().toISOString();
  const draft = {
    ...input,
    id: prior?.id || createClientRecordId('DFT', fieldId),
    fieldId,
    status: 'DRAFT',
    localOnly: true,
    isDraft: true,
    createdByUserId: actorId,
    createdAt: prior?.createdAt || now,
    updatedAt: now,
    submittedOperationId: prior?.submittedOperationId || createClientRecordId('OP', fieldId)
  };
  delete draft.synced;
  delete draft.isOffline;
  delete draft.cloudQueueStatus;
  delete draft.submissionSource;
  delete draft.submittedByUserId;
  const index = draftLogs.findIndex(item => item.id === draft.id);
  if (index >= 0) draftLogs[index] = draft;
  else draftLogs.unshift(draft);
  notify();
  const persisted = await persistCurrentUserDrafts();
  if (!persisted) {
    const currentIndex = draftLogs.findIndex(item => item.id === draft.id);
    if (priorSnapshot && priorIndex >= 0) draftLogs[priorIndex] = priorSnapshot;
    else if (currentIndex >= 0) draftLogs.splice(currentIndex, 1);
    notify();
    throw new Error('The draft could not be saved on this device.');
  }
  return draft;
};

export const claimLocalDraftSubmission = async draftId => {
  const draft = draftLogs.find(item => item.id === draftId);
  const validation = validateLocalDraftForSubmission(draft);
  if (!validation.valid) throw new Error(validation.error);
  const contentValidation = validateLocalDraftContentForSubmission(draft);
  if (!contentValidation.valid) throw new Error(contentValidation.error);
  if (draft.submitting) throw new Error('This draft submission is already in progress.');
  draft.submitting = true;
  draft.submissionClaimedAt = new Date().toISOString();
  await persistCurrentUserDrafts();
  return { draft, field: validation.field };
};

export const releaseLocalDraftSubmission = async draftId => {
  const draft = draftLogs.find(item => item.id === draftId);
  if (draft) {
    draft.submitting = false;
    draft.submissionClaimedAt = null;
    await persistCurrentUserDrafts();
  }
};

export const isLogLocked = (log) => {
  return Boolean(log && (log.status === 'ARCHIVED' || log.auditLockReportId || auditReports.some(report =>
    String(report.status || '').toUpperCase() !== 'RETURNED' && (report.sourceLogIds || report.operationSnapshots || []).some(source =>
      String(source?.operationLogId || source?.id || source) === String(log.id)))));
};

export const getLogAuditTrail = (logId) => {
  const target = operationLogs.find(l => l.id === logId);
  return target && Array.isArray(target.amendments) ? target.amendments : [];
};

export const updateOperationLogWithSecurity = async (logId, updates, editReason, authorization = {}) => {
  if (!CURRENT_SESSION) {
    return { success: false, error: 'No active session. Please log in.' };
  }

  const targetLog = operationLogs.find(l => l.id === logId);
  if (!targetLog) {
    return { success: false, error: 'Operation log not found in local or cloud records.' };
  }

  if (isLogLocked(targetLog)) {
    return { 
      success: false, 
      error: 'This operation is archived or locked by an audit report and cannot be modified. Return an uncertified report before correcting its sources.'
    };
  }

  const reasonTrimmed = String(editReason || '').trim();
  if (!reasonTrimmed || reasonTrimmed.length < 3) {
    return { success: false, error: 'A valid reason for amendment or correction is required for the official audit trail.' };
  }

  // Record audit history snapshot
  const previousValues = {
    activity: targetLog.activity || targetLog.task || targetLog.operationName || '',
    cost: targetLog.totalCost != null ? targetLog.totalCost : (targetLog.cost != null ? targetLog.cost : 0),
    hectares: targetLog.hectares || '0.0',
    people: targetLog.people || '0',
    inputQty: targetLog.inputQty || '',
    inputUnit: targetLog.inputUnit || '',
    inputName: targetLog.inputName || '',
    variety: targetLog.variety || '',
    date: targetLog.date || targetLog.period || '',
    subItems: Array.isArray(targetLog.subItems) ? JSON.parse(JSON.stringify(targetLog.subItems)) : [],
  };

  const newValues = {
    activity: updates.activity || updates.operationName || previousValues.activity,
    cost: updates.totalCost != null ? updates.totalCost : (updates.cost != null ? updates.cost : previousValues.cost),
    hectares: updates.hectares != null ? updates.hectares : previousValues.hectares,
    people: updates.people != null ? updates.people : previousValues.people,
    inputQty: updates.inputQty != null ? updates.inputQty : previousValues.inputQty,
    inputUnit: updates.inputUnit != null ? updates.inputUnit : previousValues.inputUnit,
    inputName: updates.inputName != null ? updates.inputName : previousValues.inputName,
    variety: updates.variety != null ? updates.variety : previousValues.variety,
    date: updates.date || updates.period || previousValues.date,
    subItems: Array.isArray(updates.subItems) ? JSON.parse(JSON.stringify(updates.subItems)) : previousValues.subItems,
  };

  // Check if any actual change exists between previous and new values
  const prevSI = previousValues.subItems || [];
  const newSI = newValues.subItems || [];
  let subItemsChanged = prevSI.length !== newSI.length;
  if (!subItemsChanged) {
    for (let i = 0; i < prevSI.length; i++) {
      if (
        (prevSI[i].description || '').trim() !== (newSI[i].description || '').trim() ||
        Number(prevSI[i].qty || 0) !== Number(newSI[i].qty || 0) ||
        Number(prevSI[i].unitCost || 0) !== Number(newSI[i].unitCost || 0) ||
        (prevSI[i].unit || '') !== (newSI[i].unit || '')
      ) {
        subItemsChanged = true;
        break;
      }
    }
  }

  const hasActivityChanged = (previousValues.activity || '').trim() !== (newValues.activity || '').trim();
  const hasCostChanged = Math.abs(Number(previousValues.cost || 0) - Number(newValues.cost || 0)) > 0.009;
  const hasHaChanged = Math.abs(parseFloat(previousValues.hectares || 0) - parseFloat(newValues.hectares || 0)) > 0.001;
  const hasPeopleChanged = Number(previousValues.people || 0) !== Number(newValues.people || 0);
  const hasDateChanged = formatDisplayDate(previousValues.date) !== formatDisplayDate(newValues.date);
  const hasInputQtyChanged = String(previousValues.inputQty || '').trim() !== String(newValues.inputQty || '').trim();
  const hasInputUnitChanged = String(previousValues.inputUnit || '').trim() !== String(newValues.inputUnit || '').trim();
  const hasInputNameChanged = String(previousValues.inputName || '').trim() !== String(newValues.inputName || '').trim();
  const hasVarietyChanged = String(previousValues.variety || '').trim() !== String(newValues.variety || '').trim();

  const hasChanges = hasActivityChanged || hasCostChanged || hasHaChanged || hasPeopleChanged || hasDateChanged || hasInputQtyChanged || hasInputUnitChanged || hasInputNameChanged || hasVarietyChanged || subItemsChanged;

  if (!hasChanges) {
    return {
      success: false,
      noChanges: true,
      error: 'No changes detected. The operation details are identical to the current record. Nothing was submitted.'
    };
  }

  const changes = {};
  const includeChange = (changed, key) => {
    if (changed) changes[key] = { before: previousValues[key], after: newValues[key] };
  };
  includeChange(hasActivityChanged, 'activity');
  includeChange(hasCostChanged, 'cost');
  includeChange(hasHaChanged, 'hectares');
  includeChange(hasPeopleChanged, 'people');
  includeChange(hasDateChanged, 'date');
  includeChange(hasInputQtyChanged, 'inputQty');
  includeChange(hasInputUnitChanged, 'inputUnit');
  includeChange(hasInputNameChanged, 'inputName');
  includeChange(hasVarietyChanged, 'variety');
  includeChange(subItemsChanged, 'subItems');
  const editRecord = {
    amendmentId: createClientRecordId('AMD'),
    amendedByUserId: CURRENT_SESSION.employeeId || CURRENT_SESSION.id || '',
    amendedByName: CURRENT_SESSION.name || '',
    amendedByRole: canonicalRole(CURRENT_SESSION.role || CURRENT_SESSION.roleKey) || CURRENT_SESSION.role || '',
    reason: reasonTrimmed,
    amendedAt: new Date().toISOString(),
    changes
  };

  const existingHistory = Array.isArray(targetLog.amendments) ? targetLog.amendments : [];
  const originalLog = JSON.parse(JSON.stringify(targetLog));
  const replaceLocalOperation = replacement => {
    const targetIndex = operationLogs.findIndex(log => log.id === logId);
    if (targetIndex < 0) return replacement;
    const nextLog = { ...replacement };
    operationLogs[targetIndex] = nextLog;
    return nextLog;
  };
  
  const displayDate = formatDisplayDate(updates.date || updates.period || targetLog.date || targetLog.period);
  const costNum = Number(updates.totalCost != null ? updates.totalCost : (updates.cost != null ? updates.cost : (targetLog.totalCost != null ? targetLog.totalCost : targetLog.cost || 0)));

  const candidateLog = { ...targetLog, ...updates,
    date: displayDate,
    period: displayDate,
    isoDate: toISODateString(displayDate),
    cost: costNum,
    totalCost: costNum,
    amendments: [...existingHistory, editRecord],
    status: 'ACTIVE',
    updatedAt: new Date().toISOString()
  };

  const canonicalChanges = toOperationLogDocument(candidateLog, {
    cycleId: candidateLog.cycleId,
    submittedByUserId: candidateLog.submittedByUserId || candidateLog.loggedById,
    status: 'ACTIVE'
  });
  delete canonicalChanges.amendments;
  // Operation amendments must preserve the original identity and provenance.
  // The server owns these immutable fields and keeps the same operation ID.
  ['fieldId', 'cycleId', 'submittedByUserId', 'submissionSource', 'createdAt', 'status', 'archivedAt', 'archivedByUserId']
    .forEach(key => delete canonicalChanges[key]);
  try {
    let committedLog;
    const outcome = await commitExplicitMutation('operation_amendment', {
      id: logId,
      changes: canonicalChanges,
      amendment: editRecord
    }, {
      baseVersion: originalLog.updatedAt || 'UNVERSIONED',
      takeoverGrant: authorization?.takeoverGrant || null
    });
    if (outcome.response?.data) {
      const authoritative = fromOperationLogDocument(outcome.response.data.id || logId, outcome.response.data);
      committedLog = replaceLocalOperation(authoritative);
      await saveItem(STORAGE_KEYS.LOGS, operationLogs);
    } else if (outcome.queued) {
      committedLog = replaceLocalOperation(candidateLog);
      await saveItem(STORAGE_KEYS.LOGS, operationLogs);
    }
    notify();
    return { success: true, log: committedLog || operationLogs.find(log => log.id === logId), editRecord };
  } catch (e) {
    const authoritative = e.data?.status === 'ARCHIVED'
      ? fromOperationLogDocument(e.data.id || logId, e.data)
      : originalLog;
    replaceLocalOperation(authoritative);
    await saveItem(STORAGE_KEYS.LOGS, operationLogs);
    notify();
    return { success: false, error: e.message || 'The operation amendment was rejected by the server.' };
  }
};

export const archivePastLogsForField = async (fieldId, takeoverGrant = null) => {
  if (!fieldId) return { success: false, message: 'Field ID is required' };
  const fId = fieldId.trim().toUpperCase();
  const nowIso = new Date().toISOString();
  
  const field = fields.find(item => String(item.id || '').trim().toUpperCase() === fId);
  if (!field?.currentCycleId) return { success: false, message: 'Field has no explicit current Crop Year Cycle' };
  const actorUserId = getCurrentSession()?.employeeId || getCurrentSession()?.id || '';
  const toArchive = operationLogs.filter(l => l.cycleId === field.currentCycleId && l.status === 'ACTIVE');
  if (!toArchive.length) return { success: true, archivedCount: 0 };

  let archivedAt = nowIso;
  try {
    const outcome = await commitExplicitMutation('operation_archive', {
      operationLogIds: toArchive.map(log => log.id)
    }, {
      baseVersion: Object.fromEntries(toArchive.map(log => [log.id, log.updatedAt || 'UNVERSIONED'])),
      takeoverGrant
    });
    archivedAt = outcome.response?.data?.archivedAt || outcome.response?.archivedAt || archivedAt;
  } catch (err) {
    return { success: false, message: err.message || 'The archive request was rejected by the server.' };
  }

  toArchive.forEach(log => {
    log.status = 'ARCHIVED';
    log.archivedAt = archivedAt;
    log.archivedByUserId = actorUserId;
    log.updatedAt = archivedAt;
  });
  await saveItem(STORAGE_KEYS.LOGS, operationLogs);
  notify();

  return { success: true, archivedCount: toArchive.length };
};

export const calculateSRAWeekLabel = (dateInput = new Date()) => {
  let d = dateInput;
  if (!(d instanceof Date)) {
    if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
      const [y, m, dNum] = dateInput.trim().split('-').map(Number);
      d = new Date(y, m - 1, dNum);
    } else {
      d = new Date(dateInput);
    }
  }
  if (isNaN(d.getTime())) d = new Date();
  const day = d.getDate();
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthName = monthNames[d.getMonth()];
  const firstDayOfMonth = new Date(d.getFullYear(), d.getMonth(), 1).getDay(); // 0=Sun, 1=Mon...
  const weekNum = Math.ceil((day + firstDayOfMonth) / 7);
  const boundedWeek = Math.min(Math.max(weekNum, 1), 5);
  return `Week ${boundedWeek} ${monthName}`;
};

export const publishSraPrice = async ({ sugarPricePerLkg, molassesPricePerMetricTon, sugarPriceStatus = 'REPORTED', molassesPriceStatus = 'REPORTED', weekLabel, circularNumber, source, effectiveDate }) => {
  const publicationOwner = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '');
  const sugar = sugarPriceStatus === 'REPORTED' ? Number(sugarPricePerLkg) : null;
  const molasses = molassesPriceStatus === 'REPORTED' ? Number(molassesPricePerMetricTon) : null;
  if ((sugarPriceStatus === 'REPORTED' && (!Number.isFinite(sugar) || sugar <= 0)) || (molassesPriceStatus === 'REPORTED' && (!Number.isFinite(molasses) || molasses <= 0))) {
    throw new Error('Both published price values must be greater than zero.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(effectiveDate || '')) || !String(weekLabel || '').trim()
    || !String(circularNumber || '').trim() || !String(source || '').trim()) {
    throw new Error('Effective date, reporting period, circular number, and source are required.');
  }
  const publicationRequest = {
    effectiveDate,
    weekLabel: String(weekLabel).trim(),
    sugarPricePerLkg: sugar,
    molassesPricePerMetricTon: molasses,
    sugarPriceStatus,
    molassesPriceStatus,
    circularNumber: String(circularNumber).trim(),
    source: String(source).trim()
  };
  const intent = await creationIntent(publicationOwner, publicationRequest, 'prices');
  if (publicationOwner !== String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '')) throw new Error('The sign-in account changed.');
  const outcome = await commitExplicitMutation('price', { ...publicationRequest, id: `PRC-${intent.mutation.mutationId}` }, { mutation: intent.mutation });
  if (!outcome.response?.data) {
    throw new Error('The server did not confirm the published price record.');
  }
  const confirmed = fromPriceDocument(outcome.response.data.id, outcome.response.data);
  await removeItems([intent.storageKey]);
  if (publicationOwner !== String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '')) throw new Error('The sign-in account changed.');
  const existingIndex = priceHistory.findIndex(priceRecord => priceRecord.id === confirmed.id);
  if (existingIndex >= 0) priceHistory[existingIndex] = confirmed;
  else priceHistory.unshift(confirmed);
  await persistCurrentPrices(publicationOwner);
  notify();
  return confirmed;
};

export const setSynced = (synced) => {
  IS_SYNCED = synced;
  if (!synced) {
    CURRENT_SESSION.pendingLogs = (CURRENT_SESSION.pendingLogs || 0) + 1;
  }
  notify();
};

export const currentProfile = {
  get name() { return CURRENT_SESSION?.name || ''; },
  get role() { return CURRENT_SESSION?.role || ''; },
  get employeeId() { return CURRENT_SESSION?.employeeId || ''; },
  get fieldId() { return CURRENT_SESSION?.fieldId || ''; },
  get farm() { return CURRENT_SESSION?.farm || CURRENT_SESSION?.blockFarm || ''; },
  get mobile() { return CURRENT_SESSION?.mobile || CURRENT_SESSION?.contact || ''; },
  get pendingLogs() { return CURRENT_SESSION?.pendingLogs || 0; },
  get syncedLogs() { return CURRENT_SESSION?.syncedLogs || 0; },
};

export const profile = currentProfile;


export { SRA_OPERATIONS_CATALOGUE, getDefaultStageOperations };

export const updateFieldCustomStages = async (fieldId, stages) => {
  const cleanId = String(fieldId || '').trim().toUpperCase();
  const field = fields.find(f => f.id.toUpperCase() === cleanId);
  if (field) {
    const baseVersion = field.updatedAt || 'UNVERSIONED';
    field.customStages = Array.isArray(stages) ? stages : [];
    field.updatedAt = new Date().toISOString();
    await saveItem(STORAGE_KEYS.FIELDS, fields);
    await commitExplicitMutation('custom_stages', {
      fieldId: field.id,
      customStages: field.customStages
    }, { baseVersion });
    notifyDataUpdate();
  }
};

export const getFieldCustomOperations = (fieldId, stageNumber) => {
  const cleanId = String(fieldId || '').trim().toUpperCase();
  const field = fields.find(f => f.id.toUpperCase() === cleanId);
  const sNum = Number(stageNumber) || 1;
  const configuredOps = field?.customOperations?.[sNum] || [];
  const normalizedConfiguredOps = configuredOps
    .filter(op => !getOperationDefinition(op.id) || getOperationDefinition(op.id).stageNumber === sNum)
    .map(op => {
      const selectedDefinition = getOperationDefinition(op.id);
      const definition = selectedDefinition?.parentOperationDefinitionId
        ? getOperationDefinition(selectedDefinition.parentOperationDefinitionId)
        : selectedDefinition;
      if (definition?.id === 'SRA-08') {
        const template = getDefaultStageOperations(sNum).find(operation => operation.id === definition.id);
        return {
          ...template,
          stageNumber: definition.stageNumber,
          stageName: template?.stageName || op.stageName,
          category: definition.category,
          parentOperationDefinitionId: null,
          inputType: 'group',
          isGroup: true,
          childOperations: [],
          subItems: (op.subItems?.length ? op.subItems : (template?.subItems || [])).map(item => ({ ...item }))
        };
      }
      if (definition?.childOperations?.length) {
        const configuredChildren = Array.isArray(op.childOperations) ? op.childOperations : [];
        const childOperations = [
          ...definition.childOperations.map(child => ({ ...child })),
          ...configuredChildren
            .filter(child => !definition.childOperations.some(canonicalChild => canonicalChild.id === child.id))
            .map(child => ({ ...child }))
        ];
        return {
          ...op,
          id: definition.id,
          name: definition.name,
          stageNumber: definition.stageNumber,
          stageName: definition.stageName,
          category: definition.category,
          parentOperationDefinitionId: null,
          inputType: 'children',
          isGroup: false,
          perHa: 0,
          rate: 0,
          costPerHa: childOperations.reduce((sum, child) => sum + Number(child.costPerHa || 0), 0),
          childOperations,
          subItems: []
        };
      }
      return {
        ...op,
        isGroup: op.isGroup !== undefined ? op.isGroup : (op.inputType === 'group' || (op.subItems && op.subItems.length > 0)),
        inputType: op.inputType || (op.isGroup ? 'group' : 'direct'),
        childOperations: (op.childOperations || []).map(child => ({ ...child })),
        subItems: (op.subItems || []).map(si => ({ ...si }))
      };
    });
  const configuredById = new Map(normalizedConfiguredOps.map(operation => [operation.id, operation]));
  const baseOps = getDefaultStageOperations(sNum).map(operation => configuredById.get(operation.id) || operation);
  normalizedConfiguredOps.forEach(operation => {
    if (!baseOps.some(existing => existing.id === operation.id)) baseOps.push(operation);
  });

  // Dynamically include any recorded operations for this field & stage that are not yet in baseOps
  if (Array.isArray(operationLogs)) {
    const relevantLogs = operationLogs.filter(l => {
      const lFieldId = String(l.fieldId || '').trim().toUpperCase();
      const lStage = Number(l.stageNumber || (l.taskId ? String(l.taskId).replace(/\D/g, '') : 0));
      return lFieldId === cleanId && lStage === sNum && l.status === 'ACTIVE';
    });

    relevantLogs.forEach((log, idx) => {
      const logName = (log.operationName || log.activity || '').trim();
      const rawLogSraId = String(log.sraOperationId || log.operationDefinitionId || log.operationId || '').trim();
      const logDefinition = getOperationDefinition(rawLogSraId);
      const logSraId = String(logDefinition?.parentOperationDefinitionId || rawLogSraId).trim();

      const alreadyInBase = baseOps.some(op => {
        const opId = String(op.id || '').trim();
        const opName = String(op.name || '').trim();
        if (logSraId && logSraId !== 'CUSTOM' && opId.toUpperCase() === logSraId.toUpperCase()) return true;
        if (logName && opName.toLowerCase() === logName.toLowerCase()) return true;
        return false;
      });

      if (!alreadyInBase && logName) {
        const fieldArea = parseFloat(field?.ha || '1.5') || 1.0;
        const totalCost = Number(log.totalCost != null ? log.totalCost : (log.cost != null ? log.cost : 0));
        const costPerHa = Number(log.costPerHa || (totalCost ? Math.round(totalCost / fieldArea) : 0));
        const customId = logSraId && logSraId !== 'CUSTOM' ? logSraId : `CUSTOM-S${sNum}-${idx + 1}`;

        baseOps.push({
          id: customId,
          name: logName,
          stageNumber: sNum,
          stageName: log.stageName || `Stage ${sNum}`,
          category: log.category || 'prep',
          isCustom: true,
          perHa: log.perHa || 1,
          rate: costPerHa,
          costPerHa: costPerHa,
          inputType: (log.subItems && log.subItems.length > 0) || log.isGroup ? 'group' : 'direct',
          isGroup: !!((log.subItems && log.subItems.length > 0) || log.isGroup),
          subItems: (log.subItems || []).map(si => ({ ...si }))
        });
      }
    });
  }

  return baseOps;
};

export const saveFieldCustomOperations = async (fieldId, stageNumber, operations) => {
  const cleanId = String(fieldId || '').trim().toUpperCase();
  const field = fields.find(f => f.id.toUpperCase() === cleanId);
  if (!field) throw new Error('Field not found. Refresh your assigned plot and try again.');
  if (!getOperationCapabilities(CURRENT_SESSION, field).canPlan) {
    throw new Error('Farm plans can only be changed for your own assigned field.');
  }
  const baseVersion = field.updatedAt || 'UNVERSIONED';
  if (!field.customOperations) field.customOperations = {};
  field.customOperations[stageNumber] = (operations || []).map(op => ({
    ...op,
    isGroup: op.isGroup !== undefined ? op.isGroup : (op.inputType === 'group'),
    inputType: op.inputType || (op.isGroup ? 'group' : 'direct'),
    childOperations: (op.childOperations || []).map(child => ({ ...child })),
    subItems: (op.subItems || []).map(si => ({ ...si }))
  }));
  field.updatedAt = new Date().toISOString();
  await saveItem(STORAGE_KEYS.FIELDS, fields);
  await commitExplicitMutation('custom_operations', {
    fieldId: field.id,
    customOperations: field.customOperations
  }, { baseVersion });
  notifyDataUpdate();
};

export const saveFieldFullPlan = async (fieldId, fullPlanByStage) => {
  const cleanId = String(fieldId || '').trim().toUpperCase();
  const field = fields.find(f => f.id.toUpperCase() === cleanId);
  if (!field) throw new Error('Field not found. Refresh your assigned plot and try again.');
  if (!getOperationCapabilities(CURRENT_SESSION, field).canPlan) {
    throw new Error('Farm plans can only be changed for your own assigned field.');
  }
  const baseVersion = field.updatedAt || 'UNVERSIONED';
  field.customOperations = { ...(fullPlanByStage || {}) };
  field.updatedAt = new Date().toISOString();
  await saveItem(STORAGE_KEYS.FIELDS, fields);
  await commitExplicitMutation('custom_operations', {
    fieldId: field.id,
    customOperations: field.customOperations
  }, { baseVersion });
  notifyDataUpdate();
};

export const getFieldOperationSchedule = fieldId => {
  const cleanId = String(fieldId || '').trim().toUpperCase();
  const field = fields.find(item => String(item.id || '').trim().toUpperCase() === cleanId);
  return Array.isArray(field?.operationSchedule)
    ? field.operationSchedule.map(entry => ({ ...entry }))
    : [];
};

export const saveFieldOperationSchedule = async (fieldId, operationSchedule) => {
  const cleanId = String(fieldId || '').trim().toUpperCase();
  const field = fields.find(item => String(item.id || '').trim().toUpperCase() === cleanId);
  if (!field) throw new Error('Field not found. Refresh your assigned plot and try again.');
  if (!getOperationCapabilities(CURRENT_SESSION, field).canPlan) {
    throw new Error('Farm schedules can only be changed for your own assigned field.');
  }
  const baseVersion = field.updatedAt || 'UNVERSIONED';
  const previousSchedule = Array.isArray(field.operationSchedule)
    ? field.operationSchedule.map(entry => ({ ...entry }))
    : [];
  const historicalSchedule = (field.operationSchedule || []).filter(entry => (
    entry.cycleId && entry.cycleId !== field.currentCycleId
  ));
  field.operationSchedule = [
    ...historicalSchedule,
    ...(operationSchedule || []).map(entry => ({ ...entry }))
  ];
  // Keep updatedAt as the last server-confirmed version. Replacing it with a
  // local optimistic timestamp makes a later offline edit conflict when the
  // queued schedule is eventually sent to the API.
  const savedLocally = await saveItem(STORAGE_KEYS.FIELDS, fields);
  if (!savedLocally) {
    field.operationSchedule = previousSchedule;
    throw new Error('The farm schedule could not be saved on this device.');
  }
  notifyDataUpdate();
  try {
    const queuedItem = await enqueueOutboxItem('operation_schedule', {
      fieldId: field.id,
      operationSchedule: field.operationSchedule
    }, { baseVersion });
    console.info(`[PLANNER] Saved locally and queued: ${queuedItem.mutationId}`);
  } catch (error) {
    field.operationSchedule = previousSchedule;
    await saveItem(STORAGE_KEYS.FIELDS, fields);
    notifyDataUpdate();
    throw error;
  }

  // Saving a plan is offline-first. Let the UI return as soon as both local
  // records are durable, then synchronize without holding the form open.
  setTimeout(() => {
    performMobileSync('POST_MUTATION').catch(error => {
      console.warn('[PLANNER] Background schedule synchronization was deferred.');
    });
  }, 0);
  return field.operationSchedule;
};

export const submitSupportTicket = async (ticket) => {
  const requesterRole = canonicalSupportRole(CURRENT_SESSION?.canonicalRole || CURRENT_SESSION?.role || CURRENT_SESSION?.roleKey);
  if (!canCreateSupportTicket(requesterRole)) {
    throw new Error('Super Admin handles support requests and cannot create a normal support ticket.');
  }
  const newId = generateTicketId();
  const sessionUserId = CURRENT_SESSION.employeeId || CURRENT_SESSION.id || '';
  const selectedField = ticket.fieldId ? fields.find(field => field.id === ticket.fieldId) : null;
  const createdAt = new Date().toISOString();
  const details = String(ticket.details || ticket.message || '').trim();
  if (!String(ticket.title || ticket.subject || '').trim()) throw new Error('Subject is required.');
  if (!details) throw new Error('Description is required.');
  const newTicket = {
    id: newId,
    subject: ticket.title || ticket.subject || 'Support Request',
    title: ticket.title || ticket.subject || 'Support Request',
    requesterName: CURRENT_SESSION.name,
    requesterRole,
    memberName: CURRENT_SESSION.name,
    memberId: CURRENT_SESSION.employeeId || '',
    createdByUserId: sessionUserId,
    contact: CURRENT_SESSION.contact || '',
    fieldId: selectedField?.id || null,
    blockFarmId: selectedField?.blockFarmId || ticket.blockFarmId || null,
    operationId: ticket.operationId || null,
    auditReportId: ticket.auditReportId || null,
    category: ticket.category || 'Other',
    priority: 'NORMAL',
    status: SUPPORT_TICKET_STATUS.PENDING_SUBMISSION,
    details,
    messages: [
      {
        messageId: `${newId}-LOCAL`,
        authorUserId: sessionUserId,
        authorName: CURRENT_SESSION.name,
        authorRole: requesterRole,
        visibility: 'PUBLIC',
        content: details,
        createdAt
      }
    ],
    createdAt,
    updatedAt: createdAt
  };
  supportTickets.unshift(newTicket);
  await saveItem(STORAGE_KEYS.TICKETS, supportTickets);

  const ticketPayload = { id: newId, ...toSupportTicketDocument(newTicket, sessionUserId) };
  // PENDING_SUBMISSION is a local state. Canonical tickets always begin OPEN.
  ticketPayload.status = 'OPEN';
  try {
    const outcome = await commitExplicitMutation('ticket', ticketPayload);
    if (!outcome.queued && outcome.response?.data) {
      const canonical = fromSupportTicketDocument(outcome.response.data.id || newId, outcome.response.data);
      const index = supportTickets.findIndex(item => item.id === newId);
      if (index >= 0) supportTickets[index] = canonical;
      await saveItem(STORAGE_KEYS.TICKETS, supportTickets);
      notify();
      return { ...canonical, queued: false };
    }
    notify();
    return { ...newTicket, queued: true };
  } catch (error) {
    const index = supportTickets.findIndex(item => item.id === newId);
    if (index >= 0) supportTickets.splice(index, 1);
    await saveItem(STORAGE_KEYS.TICKETS, supportTickets);
    notify();
    throw error;
  }
};

export const addSupportTicketMessage = async (ticketId, content) => {
  const ticket = supportTickets.find(item => item.id === ticketId);
  if (!ticket) throw new Error('Support ticket not found.');
  const status = String(ticket.status || '').replace(/[\s-]+/g, '_').toUpperCase();
  if (!['PENDING_SUBMISSION', 'OPEN', 'IN_PROGRESS'].includes(status)) {
    throw new Error('Follow-up messages are allowed only while a ticket is active.');
  }
  const cleanContent = String(content || '').trim();
  if (!cleanContent) throw new Error('Message is required.');
  const actorId = CURRENT_SESSION.employeeId || CURRENT_SESSION.id || '';
  const actorRole = canonicalSupportRole(CURRENT_SESSION?.canonicalRole || CURRENT_SESSION?.role || CURRENT_SESSION?.roleKey);
  const message = {
    messageId: createClientRecordId('MSG', ticketId),
    authorUserId: actorId,
    authorName: CURRENT_SESSION.name,
    authorRole: actorRole,
    visibility: 'PUBLIC',
    content: cleanContent,
    createdAt: new Date().toISOString()
  };
  ticket.messages = [...(ticket.messages || []), message];
  ticket.updatedAt = message.createdAt;
  await saveItem(STORAGE_KEYS.TICKETS, supportTickets);
  notify();
  try {
    const outcome = await commitExplicitMutation('ticket_message', { id: ticketId, messageId: message.messageId, content: cleanContent });
    if (!outcome.queued && outcome.response?.data) {
      Object.assign(ticket, fromSupportTicketDocument(ticketId, outcome.response.data));
      await saveItem(STORAGE_KEYS.TICKETS, supportTickets);
      notify();
    }
    return { ticket, queued: outcome.queued };
  } catch (error) {
    ticket.messages = (ticket.messages || []).filter(item => item.messageId !== message.messageId);
    await saveItem(STORAGE_KEYS.TICKETS, supportTickets);
    notify();
    throw error;
  }
};

// Refresh only the signed-in user's support inbox and history. This keeps
// ticket status authoritative without waiting for the broader cloud refresh,
// which intentionally runs less often because it loads every major resource.
export const refreshSupportTicketsFromServer = async () => {
  if (!getNetworkStatus()) {
    throw new Error('Connect to the internet to refresh support tickets.');
  }

  const [activeResponse, historyResponse] = await Promise.all([
    authenticatedRequest('/api/tickets?view=active&limit=50'),
    authenticatedRequest('/api/tickets?view=history&limit=50')
  ]);
  const pendingTicketOverlays = supportTickets.filter(
    ticket => ticket.status === SUPPORT_TICKET_STATUS.PENDING_SUBMISSION
  );
  const canonicalTickets = [...responseRecords(activeResponse), ...responseRecords(historyResponse)]
    .map(record => fromSupportTicketDocument(record.id, record));
  const canonicalTicketIds = new Set(canonicalTickets.map(ticket => ticket.id));
  const refreshedTickets = sortNewestFirst([
    ...pendingTicketOverlays.filter(ticket => !canonicalTicketIds.has(ticket.id)),
    ...canonicalTickets
  ], ['updatedAt', 'createdAt']);

  supportTickets.length = 0;
  supportTickets.push(...refreshedTickets);
  await saveItem(STORAGE_KEYS.TICKETS, supportTickets);
  notify();
  return [...supportTickets];
};

// ── Security Preferences State ──────────────────────────────
export let SECURITY_PREFERENCES = {
  biometrics: false,
  pinEnabled: false,
  twoFactor: false,
  sessionAlert: true,
  lastPasswordChange: '2026-05-01'
};

export const getSecurityPreferences = () => ({ ...SECURITY_PREFERENCES });

export const updateSecurityPreferences = (updates) => {
  // Automatic synchronization is system behavior, including on older installs.
  const { autoSyncEnabled: _retiredAutoSyncPreference, ...preferences } = { ...SECURITY_PREFERENCES, ...updates };
  SECURITY_PREFERENCES = preferences;
  notify();
  return SECURITY_PREFERENCES;
};

export const resetLocalCache = async () => {
  if (!await clearHugpongStorage()) throw new Error('The cache could not be cleared. Your saved work has been kept.');
  IS_SYNCED = getPendingSyncCount(CURRENT_SESSION) === 0;
  notify();
  return true;
};

// ── Real-Time Cloud Firestore Sync ──────────────────────────
// Mobile reads use the same server-enforced authorization boundary as writes.
// The durable outbox remains responsible for offline mutations; this refresh
// only replaces canonical read replicas after a successful API response.
const responseRecords = response => Array.isArray(response?.data) ? response.data : [];
const INITIAL_CLOUD_DATA_STATUS = Object.freeze({ ownerUserId: '', phase: 'IDLE', hasSnapshot: false, hasSavedData: false });
let cloudDataStatus = { ...INITIAL_CLOUD_DATA_STATUS };
const resetCloudDataStatus = () => { cloudDataStatus = { ...INITIAL_CLOUD_DATA_STATUS }; };
export const getCloudDataStatus = () => {
  const ownerUserId = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '');
  return cloudDataStatus.ownerUserId === ownerUserId
    ? { ...cloudDataStatus } : { ...INITIAL_CLOUD_DATA_STATUS, ownerUserId };
};
const setCloudDataStatus = (ownerUserId, patch) => {
  if (!ownerUserId || ownerUserId !== String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '')) return;
  const next = { ...getCloudDataStatus(), ...patch, ownerUserId };
  next.hasSavedData ||= next.hasSnapshot;
  if (next.phase === cloudDataStatus.phase && next.hasSnapshot === cloudDataStatus.hasSnapshot
    && next.hasSavedData === cloudDataStatus.hasSavedData && next.ownerUserId === cloudDataStatus.ownerUserId) return;
  cloudDataStatus = next;
  notify();
};
const cloudChangeListeners = new Set();
export const subscribeToCloudChanges = listener => {
  cloudChangeListeners.add(listener);
  return () => cloudChangeListeners.delete(listener);
};
const CLOUD_REFRESH_FRESHNESS_MS = 5 * 60 * 1000;
const CLOUD_EXTENDED_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;

export const listenToCloudSync = () => {
  let active = true;
  let requestInFlight = false;
  let refreshTimer = null;
  let stopStream = null;
  let unsubscribeNetwork = null;
  let unsubscribeMutations = null;
  let forcedRefreshQueued = false;
  let extendedRefreshQueued = false;
  let sessionRefreshQueued = false;
  let refreshRetryTimer = null;
  let refreshRetryAttempt = 0;
  let refreshNotBefore = 0;
  const replicaResponses = new Map();
  const pendingResources = new Set();
  let fullRefreshQueued = false;
  let refreshGeneration = 0;
  let appState = AppState.currentState;
  let networkOnline = getNetworkStatus();
  let appStateSubscription = null;
  let lastSuccessfulRefreshAt = 0;
  const startingUserId = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '').trim();
  const cachedRefreshMeta = getCachedItem(STORAGE_KEYS.CLOUD_REFRESH_META, {});
  let lastExtendedRefreshAt = String(cachedRefreshMeta?.ownerUserId || '').trim() === startingUserId
    ? Number(cachedRefreshMeta?.refreshedAt) || 0
    : 0;

  const stop = () => {
    active = false;
    setServerReadRevision();
    if (refreshTimer) clearTimeout(refreshTimer);
    clearTimeout(refreshRetryTimer);
    stopStream?.();
    stopStream = null;
    unsubscribeNetwork?.();
    unsubscribeMutations?.();
    refreshTimer = null;
    appStateSubscription?.remove?.();
    appStateSubscription = null;
    if (activeCloudRefresh === refresh) activeCloudRefresh = null;
  };

  const refresh = async ({ force = false, extended = false, session = false, resources = null } = {}) => {
    if (!active || (appState && appState !== 'active') || !getNetworkStatus()) return;
    if (Date.now() < refreshNotBefore) {
      extendedRefreshQueued ||= extended;
      sessionRefreshQueued ||= session;
      if (!resources) fullRefreshQueued = true;
      else resources.forEach(resource => pendingResources.add(resource));
      return;
    }
    if (requestInFlight) {
      if (force) forcedRefreshQueued = true;
      extendedRefreshQueued ||= extended;
      sessionRefreshQueued ||= session;
      if (!resources) fullRefreshQueued = true;
      else resources.forEach(resource => pendingResources.add(resource));
      return;
    }
    if (!force && Date.now() - lastSuccessfulRefreshAt < CLOUD_REFRESH_FRESHNESS_MS) return true;

    const activeRole = canonicalRole(CURRENT_SESSION?.role || CURRENT_SESSION?.roleKey);
    const sessionUserId = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '').trim();
    const accountReady = CURRENT_SESSION?.phoneVerified === true
      && CURRENT_SESSION?.requiresPasswordChange !== true
      && CURRENT_SESSION?.pendingFirstLoginVerification !== true;
    const token = await getItem(STORAGE_KEYS.AUTH_TOKEN);

    if (!active || startingUserId !== String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '')) return false;
    if (requestInFlight) {
      forcedRefreshQueued ||= force;
      extendedRefreshQueued ||= extended;
      sessionRefreshQueued ||= session;
      if (!resources) fullRefreshQueued = true;
      else resources.forEach(resource => pendingResources.add(resource));
      return;
    }

    if (!token || !activeRole || !sessionUserId || !accountReady
      || !auth?.currentUser || auth.currentUser.uid !== sessionUserId) {
      stop();
      return;
    }

    requestInFlight = true;
    const requestGeneration = ++refreshGeneration;
    setCloudDataStatus(startingUserId, { phase: 'LOADING' });
    clearTimeout(refreshRetryTimer);
    try {
      const sessionScope = user => JSON.stringify([
        user?.employeeId || user?.id, canonicalRole(user?.canonicalRole || user?.roleKey || user?.role),
        user?.blockFarmId || null, user?.fieldId || null, user?.authVersion || 1
      ]);
      let scopeChanged = false;
      const needsResource = path => !resources || scopeChanged || resources.includes(path.split('/')[2]?.split('?')[0]);
      const readReplica = async path => {
        if (!needsResource(path) && replicaResponses.has(path)) return replicaResponses.get(path);
        const response = await authenticatedRequest(path);
        if (active && requestGeneration === refreshGeneration) replicaResponses.set(path, response);
        return response;
      };
      let sessionFailure = null;
      if (session) {
        try {
          const result = await authenticatedRequest('/auth/session');
          if (!active || startingUserId !== String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '')) return false;
          const updatedSession = { ...CURRENT_SESSION, ...normalizeSessionUser(result.user) };
          scopeChanged = sessionScope(CURRENT_SESSION) !== sessionScope(updatedSession);
          CURRENT_SESSION = updatedSession;
        } catch (error) {
          if ([401, 403].includes(error?.status) || error?.code === 'AUTH_CONTEXT_CHANGED') throw error;
          // Each following endpoint still checks the live account on the API.
          // A temporary profile-refresh failure must not block those reads.
          sessionFailure = error;
        }
      }
      const includeExtended = scopeChanged || extended
        || Date.now() - lastExtendedRefreshAt >= CLOUD_EXTENDED_REFRESH_INTERVAL_MS;
      const canReadUserDirectory = [ROLES.FARM_MANAGER, ROLES.SRA_ADMIN, ROLES.SUPER_ADMIN].includes(activeRole);
      const canReadAuditReports = [ROLES.FARM_MANAGER, ROLES.SRA_ADMIN].includes(activeRole);
      const canReadAuditEvents = [ROLES.FARM_MANAGER, ROLES.SRA_ADMIN, ROLES.SUPER_ADMIN].includes(activeRole);
      const settled = await Promise.allSettled([
        readReplica('/api/block-farms'),
        readReplica('/api/fields'),
        readReplica('/api/crop-cycles'),
        !needsResource('/api/logs') && replicaResponses.has('/api/logs') ? replicaResponses.get('/api/logs')
          : fetchOperationPages(authenticatedRequest, () => active && (getCurrentSession()?.employeeId || getCurrentSession()?.id) === sessionUserId && auth?.currentUser?.uid === sessionUserId)
            .then(response => {
              if (active && requestGeneration === refreshGeneration) replicaResponses.set('/api/logs', response);
              return response;
            }),
        readReplica('/api/prices?limit=52'),
        includeExtended ? readReplica('/api/tickets') : Promise.resolve(null),
        includeExtended ? readReplica('/api/tickets?view=history&limit=20') : Promise.resolve(null),
        includeExtended && canReadUserDirectory ? readReplica('/api/users?limit=50') : Promise.resolve(null),
        canReadAuditReports ? readReplica('/api/audit-reports' + (activeRole === ROLES.SRA_ADMIN ? '?view=inbox&limit=20' : '?view=manager&limit=50')) : Promise.resolve({ data: [] }),
        includeExtended && activeRole === ROLES.SRA_ADMIN ? readReplica('/api/audit-reports?view=history&limit=50') : Promise.resolve(null),
        includeExtended && canReadAuditEvents ? readReplica('/api/audit-events?limit=50') : Promise.resolve(null)
      ]);
      const failures = [...(sessionFailure ? [sessionFailure] : []), ...settled.filter(result => result.status === 'rejected').map(result => result.reason)];
      const authorityFailure = failures.find(error => [401, 403].includes(error?.status) || error?.code === 'AUTH_CONTEXT_CHANGED');
      if (authorityFailure) throw authorityFailure;
      const coreReady = settled.slice(0, 4).every(result => result.status === 'fulfilled');
      const pricesReady = settled[4].status === 'fulfilled';
      const ticketsReady = includeExtended && settled[5].status === 'fulfilled' && settled[6].status === 'fulfilled';
      const usersReady = includeExtended && canReadUserDirectory && settled[7].status === 'fulfilled';
      const reportsReady = canReadAuditReports && settled[8].status === 'fulfilled';
      const certifiedReady = includeExtended && activeRole === ROLES.SRA_ADMIN && settled[9].status === 'fulfilled';
      const historyReady = includeExtended && canReadAuditEvents && settled[10].status === 'fulfilled';
      const [
        blockFarmResponse,
        fieldsResponse,
        cyclesResponse,
        logsResponse,
        pricesResponse,
        ticketsResponse,
        ticketHistoryResponse,
        usersResponse,
        reportsResponse,
        certifiedHistoryResponse,
        auditEventsResponse
      ] = settled.map(result => result.status === 'fulfilled' ? result.value : null);

      // Independent endpoint groups commit only after successful reads. The
      // field/cycle/farm/log graph remains a coherent snapshot.

      if (!active || startingUserId !== String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '')
        || auth?.currentUser?.uid !== startingUserId) return false;
      if (forcedRefreshQueued) return false;

      const remoteBlockFarms = coreReady ? uniqueRecordsById(responseRecords(blockFarmResponse)
        .map(record => fromBlockFarmDocument(record.id, record))) : [...blockFarms];
      const remoteCycles = coreReady ? responseRecords(cyclesResponse)
        .map(record => fromCycleDocument(record.id, record)) : [...cropCycles];
      const cycleById = new Map(remoteCycles.map(cycle => [cycle.id, cycle]));
      const mappedFields = coreReady ? responseRecords(fieldsResponse)
        .map(record => fromFieldDocument(record.id, record, cycleById.get(record.currentCycleId))) : [...fields, ...archivedFields];
      const remoteFields = overlayPendingFieldChanges(mappedFields.filter(field => field.status !== 'ARCHIVED'), getOutboxQueue(), sessionUserId);
      const remoteArchivedFields = mappedFields.filter(field => field.status === 'ARCHIVED');
      const authorizedFieldIds = new Set(mappedFields.map(field => String(field.id)));

      const canonicalRemoteLogs = coreReady ? responseRecords(logsResponse)
        .filter(record => record.cycleId && (record.status === 'ACTIVE' || record.status === 'ARCHIVED'))
        .map(record => fromOperationLogDocument(record.id, record)) : [...operationLogs];
      const remoteLogIds = new Set(canonicalRemoteLogs.map(record => record.id));
      const pendingCreateOverlays = getOutboxQueue()
        .filter(item =>
          (item.type === 'operation_log' || item.type === 'takeover_log')
          && ['queued', 'retryable', 'failed', 'syncing'].includes(item.status)
          && item.payload?.id
          && authorizedFieldIds.has(String(item.payload.fieldId))
          && !remoteLogIds.has(item.payload.id)
        )
        .map(item => ({
          ...fromOperationLogDocument(item.payload.id, item.payload),
          synced: false,
          isOffline: true,
          cloudQueueStatus: 'offline_queued'
        }));
      const reconciledLogs = sortOperationsNewestFirst(cleanupDuplicateLogs([...canonicalRemoteLogs, ...pendingCreateOverlays]));

      const remotePrices = [];
      responseRecords(pricesResponse).forEach(record => {
        try {
          remotePrices.push(fromPriceDocument(record.id, record));
        } catch (error) {
          console.warn('[Mobile] An invalid server price record was ignored.');
        }
      });
      const orderedRemotePrices = sortNewestFirst(remotePrices, ['effectiveDate'], ['publishedAt']);

      const pendingTicketOverlays = includeExtended
        ? supportTickets.filter(ticket => ticket.status === SUPPORT_TICKET_STATUS.PENDING_SUBMISSION)
        : [];
      const canonicalTickets = includeExtended
        ? [...responseRecords(ticketsResponse), ...responseRecords(ticketHistoryResponse)]
          .map(record => fromSupportTicketDocument(record.id, record))
        : [];
      const canonicalTicketIds = new Set(canonicalTickets.map(ticket => ticket.id));
      const remoteTickets = includeExtended
        ? sortNewestFirst([
          ...pendingTicketOverlays.filter(ticket => !canonicalTicketIds.has(ticket.id)),
          ...canonicalTickets
        ], ['updatedAt', 'createdAt'])
        : [];
      const remoteUsers = includeExtended && canReadUserDirectory
        ? responseRecords(usersResponse).map(record => fromUserDocument(record.id || record.employeeId, record))
        : [];
      if (usersReady) {
        userDirectoryNextCursor = usersResponse.page?.nextCursor || null;
        userDirectoryHasMore = Boolean(usersResponse.page?.hasMore && userDirectoryNextCursor);
      }
      const directoryUsers = usersReady ? remoteUsers : users;
      const remoteUserById = new Map(directoryUsers.flatMap(user => {
        const ids = [user.id, user.employeeId, user.userId].filter(Boolean).map(String);
        return ids.map(id => [id, user]);
      }));
      [...remoteFields, ...remoteArchivedFields].forEach(field => {
        const memberId = String(field.memberUserId || '').trim();
        const member = remoteUserById.get(memberId);
        const memberName = member?.displayName || member?.name || field.memberName || field.member || memberId || '';
        field.memberName = memberName;
        field.member = memberName;
      });
      const remoteReports = canReadAuditReports
        ? sortNewestFirst(responseRecords(reportsResponse).map(record => fromAuditReportDocument(record.id, record)), ['compiledAt', 'createdAt'])
        : [];
      const remoteCertifiedHistory = includeExtended && activeRole === ROLES.SRA_ADMIN
        ? sortNewestFirst(
          responseRecords(certifiedHistoryResponse)
            .map(record => fromAuditReportDocument(record.id, record))
            .filter(report => String(report.status || '').toUpperCase() === 'CERTIFIED'),
          ['certifiedAt', 'compiledAt', 'createdAt']
        )
        : [];
      const pendingAuditIds = new Set(getOutboxQueue()
        .filter(item => ['audit_report', 'audit_submission', 'audit_return', 'audit_certification', 'audit_qr_import'].includes(item.type))
        .map(item => String(item.payload?.id || item.payload?.reportId || '').trim())
        .filter(Boolean));
      const authorizedAuditFarmIds = new Set(remoteBlockFarms
        .filter(farm => String(farm.managerUserId || '') === sessionUserId)
        .map(farm => String(farm.id)));
      const pendingAuditOverlays = auditReports.filter(report => activeRole === ROLES.FARM_MANAGER
        && authorizedAuditFarmIds.has(String(report.blockFarmId))
        && pendingAuditIds.has(String(report.reportId || report.id || '').trim()));
      const reconciledReportsById = new Map(remoteReports.map(report => [String(report.reportId || report.id), report]));
      pendingAuditOverlays.forEach(report => {
        const reportId = String(report.reportId || report.id);
        reconciledReportsById.set(reportId, { ...(reconciledReportsById.get(reportId) || {}), ...report });
      });
      // Confirmed server snapshots replace replicas, including omissions. Only
      // durable pending intent is overlaid above; removed records stay removed.
      const reconciledReports = sortNewestFirst(Array.from(reconciledReportsById.values()), ['compiledAt', 'createdAt']);
      const remoteHistory = includeExtended && canReadAuditEvents
        ? sortNewestFirst(responseRecords(auditEventsResponse), ['createdAt'])
        : [];
      if (historyReady) {
        auditEventsNextCursor = auditEventsResponse.page?.nextCursor || null;
        auditEventsHasMore = Boolean(auditEventsResponse.page?.hasMore && auditEventsNextCursor);
      }

      blockFarms.length = 0;
      blockFarms.push(...remoteBlockFarms);
      cropCycles.length = 0;
      cropCycles.push(...remoteCycles);
      fields.length = 0;
      fields.push(...remoteFields);
      archivedFields.length = 0;
      archivedFields.push(...remoteArchivedFields);
      operationLogs.length = 0;
      operationLogs.push(...reconciledLogs);
      if (pricesReady) {
        priceHistory.length = 0;
        priceHistory.push(...orderedRemotePrices);
      }
      if (ticketsReady) {
        supportTickets.length = 0;
        supportTickets.push(...remoteTickets);
      }
      if (usersReady) {
        users.length = 0;
        users.push(...remoteUsers);
        pendingUsers.length = 0;
        pendingUsers.push(...remoteUsers.filter(user => user.reviewQueueEligible === true));
      }
      if (reportsReady) {
        auditReports.length = 0;
        auditReports.push(...reconciledReports);
      }
      if (historyReady) {
        systemHistory.length = 0;
        systemHistory.push(...remoteHistory);
      }

      const refreshCompletedAt = Date.now();
      const snapshotSyncedAt = new Date(refreshCompletedAt).toISOString();
      if (certifiedReady) {
        sraCertifiedAuditHistory.length = 0;
        sraCertifiedAuditHistory.push(...remoteCertifiedHistory);
        sraOfflineSnapshotStatus = {
          available: true,
          source: 'live',
          syncedAt: snapshotSyncedAt,
          ownerUserId: sessionUserId,
          districtId: sessionDistrictId(CURRENT_SESSION) || null
        };
      }

      const pendingCount = getPendingSyncCount(CURRENT_SESSION);
      IS_SYNCED = pendingCount === 0;
      CURRENT_SESSION.pendingLogs = pendingCount;
      let replicaCacheSaved = false;

      if (activeRole === ROLES.SRA_ADMIN && coreReady && pricesReady) {
        const sraSnapshot = JSON.parse(JSON.stringify({
          schemaVersion: SRA_OFFLINE_SNAPSHOT_SCHEMA_VERSION,
          ownerUserId: sessionUserId,
          districtId: sessionDistrictId(CURRENT_SESSION) || null,
          syncedAt: snapshotSyncedAt,
          blockFarms,
          cropCycles,
          fields,
          archivedFields,
          operationLogs,
          prices: priceHistory,
          certifiedAuditReports: sraCertifiedAuditHistory
        }));
        const snapshotSaved = await saveItem(sraOfflineSnapshotStorageKey(sessionUserId), sraSnapshot);
        replicaCacheSaved = snapshotSaved;
        await saveItem(STORAGE_KEYS.SESSION, CURRENT_SESSION);
        if (snapshotSaved) {
          await removeItems([
            STORAGE_KEYS.USERS,
            STORAGE_KEYS.BLOCK_FARMS,
            STORAGE_KEYS.CROP_CYCLES,
            STORAGE_KEYS.FIELDS,
            STORAGE_KEYS.ARCHIVED_FIELDS,
            STORAGE_KEYS.LOGS,
            STORAGE_KEYS.PRICES,
            STORAGE_KEYS.TICKETS,
            STORAGE_KEYS.PENDING_ASSIGNMENTS,
            STORAGE_KEYS.PENDING_USERS,
            STORAGE_KEYS.AUDIT_REPORTS,
            STORAGE_KEYS.SYSTEM_HISTORY
          ]);
        }
      } else if (activeRole !== ROLES.SRA_ADMIN) {
        const cacheEntries = [
          [STORAGE_KEYS.BLOCK_FARMS, blockFarms],
          [STORAGE_KEYS.CROP_CYCLES, cropCycles],
          [STORAGE_KEYS.FIELDS, fields],
          [STORAGE_KEYS.ARCHIVED_FIELDS, archivedFields],
          [STORAGE_KEYS.LOGS, operationLogs],
          [STORAGE_KEYS.PRICES, priceHistory],
          [STORAGE_KEYS.TICKETS, supportTickets],
          [STORAGE_KEYS.SESSION, CURRENT_SESSION]
        ];
        if (includeExtended && canReadUserDirectory) {
          cacheEntries.push([STORAGE_KEYS.USERS, users]);
          cacheEntries.push([STORAGE_KEYS.PENDING_USERS, pendingUsers]);
        }
        if (canReadAuditReports) cacheEntries.push([STORAGE_KEYS.AUDIT_REPORTS, auditReports]);
        if (includeExtended && canReadAuditEvents) cacheEntries.push([STORAGE_KEYS.SYSTEM_HISTORY, systemHistory]);
        replicaCacheSaved = await multiSave(cacheEntries);
      }
      if (includeExtended && replicaCacheSaved && !failures.length) {
        await saveItem(STORAGE_KEYS.CLOUD_REFRESH_META, {
          ownerUserId: sessionUserId,
          refreshedAt: refreshCompletedAt
        });
      }
      if (active) notify();
      if (failures.length) {
        if (coreReady && pricesReady && active) setCloudDataStatus(startingUserId, { hasSnapshot: true });
        throw Object.assign(new Error('Some server data could not be updated.'), {
          causes: failures,
          retryAfterMs: Math.max(...failures.map(error => Number(error?.retryAfterMs) || 0)),
          refreshResources: [...new Set([...(sessionFailure ? ['session'] : []), ...settled.flatMap((result, index) => result.status === 'rejected'
            ? [['block-farms', 'fields', 'crop-cycles', 'logs', 'prices', 'tickets', 'tickets', 'users', 'audit-reports', 'audit-reports', 'audit-events'][index]] : [])])]
        });
      }
      refreshRetryAttempt = 0;
      lastSuccessfulRefreshAt = refreshCompletedAt;
      if (includeExtended) lastExtendedRefreshAt = lastSuccessfulRefreshAt;
      if (active) setCloudDataStatus(startingUserId, { phase: 'READY', hasSnapshot: true });
      return true;
    } catch (error) {
      if (!active) return false;
      if (active) setCloudDataStatus(startingUserId, { phase: 'ERROR' });
      if (error.status === 401) {
        stop();
        return false;
      }
      // Keep diagnostics useful without logging tokens, account records,
      // request bodies, or raw server exception messages.
      const causes = error.causes || [error];
      console.warn('[Mobile] Server data refresh was deferred.', {
        failures: causes.map(cause => ({
          status: Number(cause?.status) || null,
          code: /^[A-Za-z0-9_/-]{1,80}$/.test(String(cause?.code || '')) ? cause.code : 'REFRESH_FAILED',
          referenceId: /^(AUTH|SEC|SECU|MOB|WEB)-[A-Z0-9-]{1,80}$/.test(String(cause?.referenceId || '')) ? cause.referenceId : null
        })),
        resources: error.refreshResources || resources || [],
        retryAfterMs: Number(error.retryAfterMs) || 0
      });
      if (active && ![401, 403].includes(error.status)) {
        const delay = Math.max(Number(error?.retryAfterMs) || 0, Math.min(30000, 1000 * 2 ** Math.min(refreshRetryAttempt++, 5)));
        refreshNotBefore = Date.now() + delay;
        refreshRetryTimer = setTimeout(() => {
          const retryResources = error.refreshResources || resources;
          const next = { force: true, extended: extended || extendedRefreshQueued,
            session: (error.refreshResources ? error.refreshResources.includes('session') : session) || sessionRefreshQueued,
            resources: fullRefreshQueued || !retryResources ? null : [...new Set([...retryResources, ...pendingResources])] };
          extendedRefreshQueued = sessionRefreshQueued = fullRefreshQueued = false;
          pendingResources.clear();
          void refresh(next);
        }, delay);
      }
      return false;
    } finally {
      requestInFlight = false;
      if (active && forcedRefreshQueued) {
        const next = { force: true, extended: extendedRefreshQueued, session: sessionRefreshQueued,
          resources: fullRefreshQueued ? null : [...pendingResources] };
        forcedRefreshQueued = extendedRefreshQueued = sessionRefreshQueued = false;
        fullRefreshQueued = false;
        pendingResources.clear();
        return await refresh(next);
      }
    }
  };

  activeCloudRefresh = refresh;
  // Establish a complete scoped replica when an authenticated owner starts.
  stop.initialRefresh = refresh({ force: true, extended: true, session: true });
  // Batch remote invalidations; only affected endpoints re-read the database.
  const scheduleRefresh = event => {
    if (event.revision) setServerReadRevision(event.revision);
    for (const listener of cloudChangeListeners) {
      try { listener(event); } catch { /* Isolate view errors. */ }
    }
    const resources = event.resources || [];
    if (!event.reset && resources.length && resources.every(resource => ['terminal-diagnostics', 'diagnostics', 'system-diagnostics', 'notifications'].includes(resource))) return;
    forcedRefreshQueued ||= requestInFlight;
    extendedRefreshQueued ||= Boolean(event.reset || resources.some(resource => ['users', 'tickets', 'audit-reports', 'audit-events', 'recovery-reviews'].includes(resource)));
    sessionRefreshQueued ||= Boolean(event.reset || resources.includes('session'));
    fullRefreshQueued ||= Boolean(event.reset);
    resources.forEach(resource => pendingResources.add(resource));
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      const next = { force: true, extended: extendedRefreshQueued, session: sessionRefreshQueued,
        resources: fullRefreshQueued ? null : [...pendingResources] };
      extendedRefreshQueued = sessionRefreshQueued = false;
      fullRefreshQueued = false;
      pendingResources.clear();
      void refresh(next);
    }, 100);
  };
  const resumeStream = () => {
    if (active && !stopStream && getNetworkStatus() && (!appState || appState === 'active')) {
      stopStream = startRealtimeSync(scheduleRefresh, () => {
        // Use the existing authentication handler to revoke invalid sessions.
        void authenticatedRequest('/auth/session').catch(() => {});
      });
    }
  };
  unsubscribeNetwork = subscribeToNetwork(online => {
    const reconnected = online && !networkOnline;
    networkOnline = online;
    if (!online) { stopStream?.(); stopStream = null; }
    else {
      resumeStream();
      // The subscription immediately reports current connectivity. Startup
      // already loads the replica; only an actual recovery needs another load.
      if (reconnected) void refresh({ force: true, extended: true, session: true });
    }
  });
  unsubscribeMutations = subscribeToServerMutations(path => {
    // Match the server's dependent resources while its revision event is in
    // transit. A log upload does not require a profile or price-history read.
    const dependencies = {
      users: ['users', 'fields', 'block-farms', 'crop-cycles', 'logs', 'audit-reports', 'recovery-reviews', 'session', 'notifications'],
      fields: ['fields', 'block-farms', 'crop-cycles', 'logs', 'audit-reports', 'session'],
      'block-farms': ['block-farms', 'fields', 'users', 'crop-cycles', 'logs', 'audit-reports', 'session'],
      'crop-cycles': ['crop-cycles', 'fields', 'logs', 'audit-reports'],
      logs: ['logs', 'fields', 'crop-cycles', 'audit-reports'],
      'audit-reports': ['audit-reports', 'logs', 'crop-year-compilations'],
      'crop-year-compilations': ['crop-year-compilations'],
      'recovery-reviews': ['recovery-reviews', 'users', 'session'],
      prices: ['prices', 'notifications'], tickets: ['tickets'],
      'terminal-diagnostics': ['terminal-diagnostics'], diagnostics: ['diagnostics']
    };
    const resources = dependencies[path.split('/')[2]];
    scheduleRefresh(resources ? { resources: [...resources, 'audit-events'] } : { reset: true });
  });
  resumeStream();
  appStateSubscription = AppState.addEventListener('change', nextState => {
    const returnedToForeground = appState !== 'active' && nextState === 'active';
    appState = nextState;
    if (nextState !== 'active') { stopStream?.(); stopStream = null; }
    if (returnedToForeground) {
      resumeStream();
      void refresh({ force: true, extended: true, session: true });
      if (getOutboxCount() > 0) performMobileSync('APP_FOREGROUND').catch(() => {});
    }
  });
  return stop;
};

let activeCloudSyncStop = null;
let activeCloudRefresh = null;
let cloudSyncGeneration = 0;

const stopActiveCloudSync = () => {
  cloudSyncGeneration += 1;
  if (typeof activeCloudSyncStop === 'function') activeCloudSyncStop();
  activeCloudSyncStop = null;
};

export const restartCloudSyncIfReady = async () => {
  stopActiveCloudSync();
  const generation = cloudSyncGeneration;

  const token = await getItem(STORAGE_KEYS.AUTH_TOKEN);
  if (generation !== cloudSyncGeneration) return false;
  const activeRole = canonicalRole(CURRENT_SESSION?.role || CURRENT_SESSION?.roleKey);
  const sessionUserId = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '').trim();
  const accountReady = CURRENT_SESSION?.phoneVerified === true
    && CURRENT_SESSION?.requiresPasswordChange !== true
    && CURRENT_SESSION?.pendingFirstLoginVerification !== true;

  if (!token || !activeRole || !sessionUserId || !accountReady
    || !auth?.currentUser || auth.currentUser.uid !== sessionUserId) {
    setCloudDataStatus(sessionUserId, { phase: 'ERROR' });
    return false;
  }

  activeCloudSyncStop = listenToCloudSync();
  if (activeRole === ROLES.SRA_ADMIN) {
    const initialRefreshSucceeded = await activeCloudSyncStop.initialRefresh;
    if (!initialRefreshSucceeded) return false;
  }
  return true;
};

export const retryCloudDataLoad = () => typeof activeCloudRefresh === 'function'
  ? activeCloudRefresh({ force: true, extended: true, session: true })
  : restartCloudSyncIfReady();

let mobileSyncPromise = null;
let mobileSyncContinuationTimer = null;
const MOBILE_SYNC_BATCH_INTERVAL_MS = 75 * 1000;

const cancelMobileSyncContinuation = () => {
  if (mobileSyncContinuationTimer) clearTimeout(mobileSyncContinuationTimer);
  mobileSyncContinuationTimer = null;
};

const scheduleMobileSyncContinuation = (result = {}) => {
  cancelMobileSyncContinuation();
  if (!getNetworkStatus() || getOutboxCount() === 0) return false;
  if (AppState.currentState && AppState.currentState !== 'active') return false;

  const ownerUserId = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '').trim();
  if (!ownerUserId || !auth?.currentUser || auth.currentUser.uid !== ownerUserId) return false;

  const queue = getOutboxQueue();
  const retryableStatuses = new Set(['queued', 'retryable', 'failed', 'server_failure', 'authentication']);
  const queueIds = new Set(queue.map(item => item.mutationId));
  const candidates = queue.filter(item => retryableStatuses.has(item.status)
    && (!item.dependsOnMutationId || !queueIds.has(item.dependsOnMutationId)));
  if (candidates.length === 0) return false;

  const now = Date.now();
  const nextAttemptTimes = candidates
    .map(item => Date.parse(item.nextAttemptAt || ''))
    .filter(Number.isFinite);
  const earliestRetryAt = nextAttemptTimes.length > 0 ? Math.min(...nextAttemptTimes) : now;
  const serverRetryAt = Date.parse(result.retryAt || '');
  const pacingFloor = Number(result.processedCount || 0) > 0
    ? now + MOBILE_SYNC_BATCH_INTERVAL_MS
    : now + 1000;
  const resumeAt = Number.isFinite(serverRetryAt)
    ? Math.max(pacingFloor, serverRetryAt)
    : Math.max(pacingFloor, earliestRetryAt);

  mobileSyncContinuationTimer = setTimeout(() => {
    mobileSyncContinuationTimer = null;
    const activeUserId = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '').trim();
    if (activeUserId !== ownerUserId || !getNetworkStatus() || AppState.currentState !== 'active') return;
    performMobileSync('OUTBOX_CONTINUATION').catch(() => {});
  }, Math.max(1000, resumeAt - now));
  return true;
};

const canonicalStageName = stageNumber => {
  const numericStage = Number(stageNumber);
  return SUGARCANE_STAGES.find(stage => stage.stageNumber === numericStage)?.name || null;
};

const reconcileSuccessfulMutations = async (queueBefore, responses = {}) => {
  let logsChanged = false;
  let fieldsChanged = false;
  let auditsChanged = false;
  let ticketsChanged = false;

  queueBefore.forEach(item => {
    const response = responses[item.mutationId];
    if (!response?.success) return;

    if (item.type === 'operation_log' || item.type === 'takeover_log') {
      const serverRecord = response.data;
      if (!serverRecord?.id) return;
      const localId = item.payload?.id;
      const existingIndex = operationLogs.findIndex(log => log.id === localId || log.id === serverRecord.id);
      const reconciled = {
        ...(existingIndex >= 0 ? operationLogs[existingIndex] : {}),
        ...fromOperationLogDocument(serverRecord.id, serverRecord),
        synced: true,
        isOffline: false,
        cloudQueueStatus: 'synced',
        syncedAt: new Date().toISOString()
      };
      if (existingIndex >= 0) operationLogs[existingIndex] = reconciled;
      else operationLogs.unshift(reconciled);
      logsChanged = true;

      // The server completes the linked plan atomically with operation
      // creation. Mirror that acknowledgement into the local field cache so
      // active Planner work disappears immediately, including after an
      // offline operation is synchronized later.
      const plannedOperationId = String(serverRecord.plannedOperationId || item.payload?.plannedOperationId || '').trim();
      const fieldId = String(serverRecord.fieldId || item.payload?.fieldId || '').trim().toUpperCase();
      const targetField = fields.find(field => String(field.id || '').trim().toUpperCase() === fieldId);
      const plannedEntryIndex = Array.isArray(targetField?.operationSchedule)
        ? targetField.operationSchedule.findIndex(entry => String(entry.id || '') === plannedOperationId)
        : -1;
      if (plannedOperationId && plannedEntryIndex >= 0) {
        const completedAt = serverRecord.createdAt || new Date().toISOString();
        targetField.operationSchedule = targetField.operationSchedule.map((entry, index) => index === plannedEntryIndex
          ? {
            ...entry,
            completedOperationLogId: serverRecord.id,
            completedAt,
            updatedAt: completedAt
          }
          : entry);
        fieldsChanged = true;
        console.info(`[PLANNER] Completed plan acknowledged: ${plannedOperationId}`);
      }
      console.info(`[OPERATION] Server acknowledged: ${serverRecord.id}`);
    }

    if (item.type === 'operation_amendment') {
      const serverRecord = response.data;
      if (!serverRecord?.id) return;
      const existingIndex = operationLogs.findIndex(log => log.id === serverRecord.id || log.id === item.payload?.id);
      const reconciled = {
        ...(existingIndex >= 0 ? operationLogs[existingIndex] : {}),
        ...fromOperationLogDocument(serverRecord.id, serverRecord),
        synced: true,
        isOffline: false,
        cloudQueueStatus: 'synced',
        syncedAt: new Date().toISOString()
      };
      if (existingIndex >= 0) operationLogs[existingIndex] = reconciled;
      else operationLogs.unshift(reconciled);
      logsChanged = true;
      console.info(`[OPERATION] Amendment acknowledged: ${serverRecord.id}`);
    }

    if (item.type === 'stage_update') {
      const serverCycle = response.data;
      if (!serverCycle?.id) return;
      const cycleIndex = cropCycles.findIndex(cycle => cycle.id === serverCycle.id);
      if (cycleIndex >= 0) cropCycles[cycleIndex] = { ...cropCycles[cycleIndex], ...serverCycle };
      else cropCycles.push(fromCycleDocument(serverCycle.id, serverCycle));
      const targetField = fields.find(field => field.currentCycleId === serverCycle.id);
      if (targetField) {
        targetField.stageNumber = Number(serverCycle.currentStageNumber);
        targetField.stage = canonicalStageName(serverCycle.currentStageNumber);
        targetField.month = Number(serverCycle.elapsedMonths || 0);
        targetField.isCompleted = Boolean(serverCycle.completedAt);
        targetField.synced = true;
        targetField.lastSync = 'Just now';
        fieldsChanged = true;
        console.info(`[FIELD] Stage refreshed: ${targetField.id}`);
      }
    }

    if (item.type === 'operation_schedule') {
      const serverField = response.data;
      const fieldId = String(serverField?.id || item.payload?.fieldId || '').trim().toUpperCase();
      const targetField = fields.find(field => String(field.id || '').trim().toUpperCase() === fieldId);
      const hasNewerLocalSchedule = getOutboxQueue().some(queued => (
        queued.type === 'operation_schedule'
        && queued.mutationId !== item.mutationId
        && String(queued.payload?.fieldId || '').trim().toUpperCase() === fieldId
      ));
      if (targetField && !hasNewerLocalSchedule && Array.isArray(serverField?.operationSchedule)) {
        targetField.operationSchedule = serverField.operationSchedule.map(entry => ({ ...entry }));
        targetField.updatedAt = serverField.updatedAt || targetField.updatedAt;
        fieldsChanged = true;
        console.info(`[PLANNER] Server acknowledged schedule: ${fieldId}`);
      }
    }

    if (item.type === 'ticket' || item.type === 'ticket_message') {
      const serverRecord = response.data;
      const ticketId = serverRecord?.id || item.payload?.id;
      if (serverRecord && ticketId) {
        const canonical = fromSupportTicketDocument(ticketId, serverRecord);
        const ticketIndex = supportTickets.findIndex(ticket => ticket.id === ticketId);
        if (ticketIndex >= 0) supportTickets[ticketIndex] = canonical;
        else supportTickets.unshift(canonical);
        ticketsChanged = true;
      }
    }

    if (['audit_report', 'audit_submission', 'audit_return', 'audit_certification', 'audit_qr_import'].includes(item.type)) {
      const serverRecord = response.data?.report || response.data;
      const reportId = serverRecord?.id || serverRecord?.reportId || item.payload?.id || item.payload?.reportId;
      if (serverRecord && reportId) {
        const normalized = fromAuditReportDocument(reportId, serverRecord);
        const reportIndex = auditReports.findIndex(report => (report.reportId || report.id) === reportId);
        if (reportIndex >= 0) auditReports[reportIndex] = { ...auditReports[reportIndex], ...normalized };
        else auditReports.unshift(normalized);
        auditsChanged = true;
      }
    }
  });

  if (logsChanged) {
    const deduped = sortOperationsNewestFirst(cleanupDuplicateLogs(operationLogs));
    operationLogs.length = 0;
    operationLogs.push(...deduped);
    await saveItem(STORAGE_KEYS.LOGS, operationLogs);
  }
  if (fieldsChanged) await saveItem(STORAGE_KEYS.FIELDS, fields);
  if (auditsChanged) await saveItem(STORAGE_KEYS.AUDIT_REPORTS, auditReports);
  if (ticketsChanged) await saveItem(STORAGE_KEYS.TICKETS, supportTickets);
};

export const performMobileSync = async (trigger = 'MANUAL_SYNC') => {
  if (mobileSyncPromise) return mobileSyncPromise;

  mobileSyncPromise = (async () => {
    console.info(`[SYNC] Trigger: ${trigger}`);
    let storageState = getOutboxStorageState();
    if (!storageState.ready && storageState.error) {
      await initSyncEngine(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '');
      storageState = getOutboxStorageState();
    }
    if (!storageState.ready) {
      IS_SYNCED = false;
      notify();
      return { success: false, reason: 'QUEUE_STORAGE_UNAVAILABLE',
        error: storageState.error || 'Saved offline work is still loading. Retry Sync Now.',
        attemptedCount: 0, processedCount: 0, failedCount: 1, remainingCount: getOutboxCount(), responses: {} };
    }
    const remainingBefore = getOutboxCount();
    if (remainingBefore === 0) {
      IS_SYNCED = true;
      if (CURRENT_SESSION) CURRENT_SESSION.pendingLogs = 0;
      notify();
      if (canReportAgriculturalSyncTelemetry()) {
        reportMobileSync({
          pendingMutationCount: 0,
          failedMutationCount: 0,
          syncState: 'UNKNOWN',
          connectionState: getNetworkStatus() ? 'ONLINE' : 'OFFLINE',
          syncSucceeded: false
        }).catch(() => {});
      }
      return { success: true, attemptedCount: 0, processedCount: 0, failedCount: 0, remainingCount: 0, responses: {} };
    }
    if (!getNetworkStatus()) {
      return {
        success: false, attemptedCount: 0, processedCount: 0, failedCount: 0,
        remainingCount: remainingBefore, reason: 'OFFLINE',
        remainingItems: getOutboxQueue().map(item => ({
          mutationId: item.mutationId, entityKey: item.entityKey, type: item.type,
          status: item.status, retryCount: Number(item.retryCount || 0),
          lastError: item.lastError || null, dependsOnMutationId: item.dependsOnMutationId || null
        }))
      };
    }
    if (!CURRENT_SESSION?.employeeId || !auth?.currentUser) {
      return {
        success: false, attemptedCount: 0, processedCount: 0, failedCount: 0,
        remainingCount: remainingBefore, reason: 'AUTHENTICATION_REQUIRED',
        remainingItems: getOutboxQueue()
      };
    }

    try {
      const syncOwner = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '');
      const generation = cloudSyncGeneration;
      const isCurrent = () => syncOwner === String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '') && generation === cloudSyncGeneration;
      const refreshed = await refreshMobileSessionForSync({ isCurrent });
      if (!isCurrent()) throw Object.assign(new Error('The signed-in account changed.'), { code: 'AUTH_CONTEXT_CHANGED' });
      if (refreshed?.user) {
        CURRENT_SESSION = { ...normalizeSessionUser(refreshed.user), lastActiveAt: Date.now() };
        await saveItem(STORAGE_KEYS.SESSION, CURRENT_SESSION);
      }
    } catch (error) {
      console.info(`[SYNC] Failed: AUTHENTICATION ${error?.message || 'Session refresh failed'}`);
      const reason = error?.code === 'AUTH_CONTEXT_CHANGED' ? 'AUTH_CONTEXT_CHANGED'
        : error?.status === 401 || ['auth/user-token-expired', 'auth/invalid-user-token', 'auth/user-disabled'].includes(error?.code) ? 'AUTHENTICATION_REQUIRED'
        : error?.status === 403 ? 'AUTHORIZATION_FAILURE'
        : error?.status === 429 ? 'RATE_LIMITED'
        : error?.isNetworkError || error?.code === 'auth/network-request-failed' ? 'SERVER_UNAVAILABLE'
        : 'AUTHENTICATION_RECOVERY';
      const retryable = ['RATE_LIMITED', 'SERVER_UNAVAILABLE', 'AUTHENTICATION_RECOVERY'].includes(reason);
      const result = {
        success: false,
        attemptedCount: 0,
        processedCount: 0,
        failedCount: 0,
        remainingCount: remainingBefore,
        reason,
        ...(retryable ? { retryAt: new Date(Date.now() + Math.max(30000, Number(error?.retryAfterMs) || 0)).toISOString() } : {}),
        remainingItems: getOutboxQueue()
      };
      if (retryable) scheduleMobileSyncContinuation(result);
      return result;
    }

    if (trigger === 'MANUAL_SYNC') {
      await retryCorrectableOutboxItems();
    }
    const queueBefore = getOutboxQueue();
    const result = await flushOutboxToApi();
    await reconcileSuccessfulMutations(queueBefore, result.responses);
    IS_SYNCED = getOutboxCount() === 0;
    if (CURRENT_SESSION) CURRENT_SESSION.pendingLogs = getPendingSyncCount(CURRENT_SESSION);
    notify();
    const normalizedResult = {
      attemptedCount: Number(result.attemptedCount || 0),
      processedCount: Number(result.processedCount || 0),
      failedCount: Number(result.failedCount || 0),
      remainingCount: getOutboxCount(),
      ...result,
      success: result.success === true && getOutboxCount() === 0
    };
    scheduleMobileSyncContinuation(normalizedResult);
    const failedRemainingCount = getOutboxQueue()
      .filter(item => item.status && !['queued', 'syncing'].includes(item.status))
      .length;
    const reportedFailedCount = Math.max(normalizedResult.failedCount, failedRemainingCount);
    if (canReportAgriculturalSyncTelemetry()) {
      reportMobileSync({
        pendingMutationCount: normalizedResult.remainingCount,
        failedMutationCount: reportedFailedCount,
        syncState: reportedFailedCount > 0
          ? 'SYNC_FAILED'
          : normalizedResult.remainingCount > 0 ? 'PENDING_SYNC' : 'UP_TO_DATE',
        connectionState: 'ONLINE',
        syncSucceeded: normalizedResult.success && normalizedResult.processedCount > 0
      }).catch(() => {});
    }
    return normalizedResult;
  })();

  try {
    return await mobileSyncPromise;
  } finally {
    mobileSyncPromise = null;
  }
};

export const fetchAuditHistoryPage = async ({ cursor = null, limit = 20 } = {}) => {
  if (canonicalRole(CURRENT_SESSION?.role || CURRENT_SESSION?.roleKey) !== ROLES.SRA_ADMIN) {
    return { reports: [], hasMore: false, nextCursor: null };
  }
  const query = new URLSearchParams({ view: 'history', limit: String(limit) });
  if (cursor) query.set('cursor', cursor);
  const response = await authenticatedRequest(`/api/audit-reports?${query.toString()}`);
  return {
    reports: responseRecords(response).map(record => fromAuditReportDocument(record.id, record)),
    hasMore: Boolean(response.hasMore),
    nextCursor: response.nextCursor || null
  };
};

export const getUserDirectoryPagination = () => ({
  hasMore: userDirectoryHasMore,
  nextCursor: userDirectoryNextCursor
});

export const fetchUserDirectoryPage = async ({ cursor = null, limit = 50 } = {}) => {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor) query.set('cursor', cursor);
  const response = await authenticatedRequest(`/api/users?${query.toString()}`);
  return {
    users: responseRecords(response).map(record => fromUserDocument(record.id || record.employeeId, record)),
    hasMore: Boolean(response.page?.hasMore),
    nextCursor: response.page?.nextCursor || null
  };
};

export const loadMoreUserDirectory = async ({ limit = 50 } = {}) => {
  if (!userDirectoryHasMore || !userDirectoryNextCursor) {
    return { users: [], hasMore: false, nextCursor: null };
  }
  const page = await fetchUserDirectoryPage({ cursor: userDirectoryNextCursor, limit });
  const byId = new Map(users.map(user => [String(user.id || user.employeeId || ''), user]));
  page.users.forEach(user => byId.set(String(user.id || user.employeeId || ''), user));
  users.length = 0;
  users.push(...Array.from(byId.values()).sort((left, right) =>
    String(left.displayName || left.name || '').localeCompare(String(right.displayName || right.name || ''))));
  userDirectoryHasMore = page.hasMore;
  userDirectoryNextCursor = page.nextCursor;
  notify();
  return page;
};

export const getAuditEventsPagination = () => ({
  hasMore: auditEventsHasMore,
  nextCursor: auditEventsNextCursor
});

export const fetchAuditEventsPage = async ({ cursor = null, limit = 50 } = {}) => {
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor) query.set('cursor', cursor);
  const response = await authenticatedRequest(`/api/audit-events?${query.toString()}`);
  return {
    events: sortNewestFirst(responseRecords(response), ['createdAt']),
    hasMore: Boolean(response.page?.hasMore),
    nextCursor: response.page?.nextCursor || null
  };
};

export const loadMoreAuditEvents = async ({ limit = 50 } = {}) => {
  if (!auditEventsHasMore || !auditEventsNextCursor) {
    return { events: [], hasMore: false, nextCursor: null };
  }
  const page = await fetchAuditEventsPage({ cursor: auditEventsNextCursor, limit });
  const byId = new Map(systemHistory.map(event => [String(event.id || ''), event]));
  page.events.forEach(event => byId.set(String(event.id || ''), event));
  systemHistory.length = 0;
  systemHistory.push(...sortNewestFirst(Array.from(byId.values()), ['createdAt']));
  auditEventsHasMore = page.hasMore;
  auditEventsNextCursor = page.nextCursor;
  notify();
  return page;
};

// Register automatic sync on network reconnection
setOnReconnectCallback(async trigger => {
  const result = await performMobileSync(trigger || 'NETWORK_RESTORED');
  // Reconnecting always uploads eligible saved work and refreshes authoritative reads.
  if (typeof activeCloudRefresh === 'function') {
    await activeCloudRefresh({ force: true });
  }
  return result;
});

let offlineStoragePromise = null;
let offlineStorageHydrated = false;
export const initializeOfflineStorage = () => {
  if (!offlineStoragePromise) {
    const request = hydrateOfflineStorage().catch(error => {
      if (offlineStoragePromise === request) offlineStoragePromise = null;
      throw error;
    });
    offlineStoragePromise = request;
  }
  return offlineStoragePromise;
};

const hydrateOfflineStorage = async () => {
  try {
    await ensureCurrentCacheSchema();
    const stored = await hydrateAllStorage({ strict: true });
    if (stored[STORAGE_KEYS.AUTH_TOKEN] && stored[STORAGE_KEYS.SESSION]) {
      CURRENT_SESSION = normalizeSessionUser(stored[STORAGE_KEYS.SESSION]);
    } else if (stored[STORAGE_KEYS.SESSION]) {
      CURRENT_SESSION = normalizeSessionUser(stored[STORAGE_KEYS.SESSION]);
    } else {
      CURRENT_SESSION = { ...DEFAULT_GUEST_SESSION };
    }
    await initSyncEngine(CURRENT_SESSION.employeeId || CURRENT_SESSION.id);
    if (Array.isArray(stored[STORAGE_KEYS.BLOCK_FARMS]) && stored[STORAGE_KEYS.BLOCK_FARMS].length > 0) {
      blockFarms.length = 0;
      blockFarms.push(...uniqueRecordsById(stored[STORAGE_KEYS.BLOCK_FARMS]
        .map(farm => fromBlockFarmDocument(farm.id, farm))));
    }
    if (Array.isArray(stored[STORAGE_KEYS.CROP_CYCLES]) && stored[STORAGE_KEYS.CROP_CYCLES].length > 0) {
      cropCycles.length = 0;
      stored[STORAGE_KEYS.CROP_CYCLES].forEach(cycle => cropCycles.push(cycle));
    }
    if (Array.isArray(stored[STORAGE_KEYS.USERS]) && stored[STORAGE_KEYS.USERS].length > 0) {
      users.length = 0;
      stored[STORAGE_KEYS.USERS].forEach(u => users.push(normalizeSessionUser(u)));
    }
    if (Array.isArray(stored[STORAGE_KEYS.LOGS]) && stored[STORAGE_KEYS.LOGS].length > 0) {
      operationLogs.length = 0;
      const normalized = sortOperationsNewestFirst(cleanupDuplicateLogs(stored[STORAGE_KEYS.LOGS])
        .filter(l => l && l.cycleId && (l.status === 'ACTIVE' || l.status === 'ARCHIVED'))
        .map(l => {
        const effCost = Number(l.totalCost != null ? l.totalCost : (l.cost || 0));
        const displayDate = formatDisplayDate(l.date || l.period);
        return {
          ...l,
          synced: l.synced !== undefined ? l.synced : true,
          isOffline: l.isOffline === true,
          cloudQueueStatus: l.cloudQueueStatus || (l.isOffline ? 'offline_queued' : 'synced'),
          cost: effCost,
          totalCost: effCost,
          date: displayDate,
          period: displayDate,
          isoDate: toISODateString(displayDate)
        };
      }));
      normalized.forEach(l => operationLogs.push(l));
    }
    draftLogs.length = 0;
    const draftKey = currentDraftKey();
    const scopedDrafts = draftKey ? await getItem(draftKey, [], { strict: true }) : [];
    draftLogs.push(...recoverAbandonedDraftClaims(scopedDrafts));
    await persistCurrentUserDrafts();
    // Preserve legacy drafts in their original key. Only safe, attributable
    // drafts are copied into the current account scope; invalid drafts remain
    // untouched for inspection and never become submittable.
    if (Array.isArray(stored[STORAGE_KEYS.DRAFTS]) && currentActorId()) {
      const safeLegacy = stored[STORAGE_KEYS.DRAFTS].filter(draft => {
        const field = fields.find(item => String(item.id || '').trim().toUpperCase() === String(draft?.fieldId || '').trim().toUpperCase());
        const creator = String(draft?.createdByUserId || draft?.submittedByUserId || draft?.loggedById || '').trim();
        return creator === currentActorId() && String(field?.memberUserId || '').trim() === currentActorId();
      });
      safeLegacy.forEach(draft => {
        if (!draftLogs.some(existing => existing.id === draft.id)) draftLogs.push({
          ...draft,
          createdByUserId: currentActorId(),
          status: 'DRAFT',
          localOnly: true,
          submittedOperationId: draft.submittedOperationId || createClientRecordId('OP', draft.fieldId)
        });
      });
      if (safeLegacy.length) await persistCurrentUserDrafts();
    }
    if (Array.isArray(stored[STORAGE_KEYS.ARCHIVED_FIELDS]) && stored[STORAGE_KEYS.ARCHIVED_FIELDS].length > 0) {
      archivedFields.length = 0;
      stored[STORAGE_KEYS.ARCHIVED_FIELDS].forEach(af => {
        const { soilType: _removedSoilType, ...field } = af;
        archivedFields.push(field);
      });
    }
    if (Array.isArray(stored[STORAGE_KEYS.FIELDS]) && stored[STORAGE_KEYS.FIELDS].length > 0) {
      const cleanFields = mergeActiveFields(stored[STORAGE_KEYS.FIELDS], archivedFields);
      fields.length = 0;
      cleanFields.forEach(f => {
        const { soilType: _removedSoilType, ...field } = f;
        fields.push(field);
      });
    }
    if (Array.isArray(stored[STORAGE_KEYS.DRAFTS]) && currentActorId()) {
      const safeLegacyAfterFieldHydration = stored[STORAGE_KEYS.DRAFTS].filter(draft => {
        const field = fields.find(item => String(item.id || '').trim().toUpperCase() === String(draft?.fieldId || '').trim().toUpperCase());
        const creator = String(draft?.createdByUserId || draft?.submittedByUserId || draft?.loggedById || '').trim();
        return creator === currentActorId() && String(field?.memberUserId || '').trim() === currentActorId();
      });
      safeLegacyAfterFieldHydration.forEach(draft => {
        if (!draftLogs.some(existing => existing.id === draft.id)) draftLogs.push({
          ...draft,
          createdByUserId: currentActorId(),
          status: 'DRAFT',
          localOnly: true,
          submittedOperationId: draft.submittedOperationId || createClientRecordId('OP', draft.fieldId)
        });
      });
      if (safeLegacyAfterFieldHydration.length) await persistCurrentUserDrafts();
    }
    if (Array.isArray(stored[STORAGE_KEYS.TICKETS]) && stored[STORAGE_KEYS.TICKETS].length > 0) {
      supportTickets.length = 0;
      supportTickets.push(...sortNewestFirst(stored[STORAGE_KEYS.TICKETS], ['createdAt']));
    }
    if (stored[STORAGE_KEYS.PREFS]) {
      const { autoSyncEnabled: _retiredAutoSyncPreference, ...preferences } = stored[STORAGE_KEYS.PREFS];
      SECURITY_PREFERENCES = { ...SECURITY_PREFERENCES, ...preferences };
    }

    // Hydrate cached price circulars
    if (Array.isArray(stored[STORAGE_KEYS.PRICES]) && stored[STORAGE_KEYS.PRICES].length > 0) {
      priceHistory.length = 0;
      stored[STORAGE_KEYS.PRICES].forEach(p => {
        try {
          priceHistory.push(fromPriceDocument(p.id, p));
        } catch (error) {
          console.warn('[Mobile] A non-canonical cached SRA price record was ignored.');
        }
      });
    }

    // Hydrate cached pending member registrations
    if (Array.isArray(stored[STORAGE_KEYS.PENDING_USERS]) && stored[STORAGE_KEYS.PENDING_USERS].length > 0) {
      pendingUsers.length = 0;
      stored[STORAGE_KEYS.PENDING_USERS]
        .filter(user => user.status === 'PENDING'
          || (user.phoneVerificationStatus === 'PENDING_VERIFICATION' && Boolean(user.phoneVerificationRequestedAt)))
        .forEach(u => pendingUsers.push(u));
    }

    // Hydrate cached audit reports
    if (Array.isArray(stored[STORAGE_KEYS.AUDIT_REPORTS]) && stored[STORAGE_KEYS.AUDIT_REPORTS].length > 0) {
      auditReports.length = 0;
      auditReports.push(...sortNewestFirst(
        stored[STORAGE_KEYS.AUDIT_REPORTS]
          .filter(Boolean)
          .map(report => fromAuditReportDocument(report.id || report.reportId, report))
          .filter(report => ['PENDING_REVIEW', 'COMPILED', 'PENDING_SUBMISSION', 'RETURNED', 'CERTIFIED'].includes(report.status)),
        ['compiledAt', 'createdAt']
      ));
    }

    // Hydrate cached system history
    if (Array.isArray(stored[STORAGE_KEYS.SYSTEM_HISTORY]) && stored[STORAGE_KEYS.SYSTEM_HISTORY].length > 0) {
      systemHistory.length = 0;
      systemHistory.push(...sortNewestFirst(stored[STORAGE_KEYS.SYSTEM_HISTORY], ['createdAt', 'rawTimestamp', 'timestamp']));
    }

    // SRA sessions may remain authenticated offline. Restore only the
    // account-scoped, read-only snapshot previously issued to this SRA user;
    // pending workflow state and mutation authority are never restored here.
    if (canonicalRole(CURRENT_SESSION?.canonicalRole || CURRENT_SESSION?.role || CURRENT_SESSION?.roleKey) === ROLES.SRA_ADMIN) {
      clearCanonicalRuntimeData();
      const sraUserId = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '').trim();
      if (sraUserId) {
        const snapshot = await getItem(sraOfflineSnapshotStorageKey(sraUserId), null);
        applySraOfflineSnapshot(snapshot, CURRENT_SESSION);
      }
    }
    
    const pendingCount = getPendingSyncCount(CURRENT_SESSION);
    if (pendingCount > 0) {
      IS_SYNCED = false;
      if (CURRENT_SESSION) CURRENT_SESSION.pendingLogs = pendingCount;
    } else {
      IS_SYNCED = true;
      if (CURRENT_SESSION) CURRENT_SESSION.pendingLogs = 0;
    }

    const hydratedOwnerId = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '');
    const refreshMeta = stored[STORAGE_KEYS.CLOUD_REFRESH_META];
    const cachedSnapshotReady = hydratedOwnerId && refreshMeta?.ownerUserId === hydratedOwnerId
      && [STORAGE_KEYS.BLOCK_FARMS, STORAGE_KEYS.CROP_CYCLES, STORAGE_KEYS.FIELDS, STORAGE_KEYS.LOGS, STORAGE_KEYS.PRICES]
        .every(key => Array.isArray(stored[key]));
    if (cachedSnapshotReady) setCloudDataStatus(hydratedOwnerId, { phase: 'READY', hasSnapshot: true });
    else if (hydratedOwnerId && (draftLogs.length > 0 || getOutboxCount() > 0
      || fields.some(field => String(field.memberUserId || '') === hydratedOwnerId)
      || blockFarms.some(farm => String(farm.managerUserId || '') === hydratedOwnerId))) {
      setCloudDataStatus(hydratedOwnerId, { hasSavedData: true });
    }
    offlineStorageHydrated = true;
    notify();

    try {
      if (auth) {
        onAuthStateChanged(auth, firebaseUser => {
          const sessionUserId = String(CURRENT_SESSION?.employeeId || CURRENT_SESSION?.id || '').trim();
          if (!firebaseUser || !sessionUserId || firebaseUser.uid !== sessionUserId) {
            stopActiveCloudSync();
          }
        });
      }
      // Publish background device telemetry
      if (CURRENT_SESSION && CURRENT_SESSION.name && canReportAgriculturalSyncTelemetry()) {
        publishTerminalTelemetry(CURRENT_SESSION, pendingCount).catch(() => {});
      }
      // Splash owns restoration after this hydration barrier. Reconnect and
      // foreground events reuse the same canonical store and outbox.
    } catch (cloudErr) {
      console.warn('[dataStore] Cloud synchronization listener was deferred.');
    }
  } catch (error) {
    console.warn('[dataStore] Startup data hydration was incomplete.');
    throw error;
  }
};

// Auto-invoke hydration on bundle load
initializeOfflineStorage().catch(() => {});
