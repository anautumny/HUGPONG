'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { COLLECTIONS, ROLES, canonicalRole } = require('../schema/firestoreSchema');
const { assertPhoneVerificationAuthority } = require('../domain/phoneVerificationPolicy');
const { normalizeExpoPushToken, sendExpoPushNotification, checkExpoPushReceipt } = require('./mobilePushService');
const { encodeCursor, decodeCursor } = require('./cursorPagination');
const { notificationEligibleFrom, eventIsEligible } = require('../domain/notificationEligibility');
const { subscriptionRef, coversEvent, notificationSubscriptions } = require('./notificationSubscriptions');

const RETENTION_MS = 28 * 24 * 60 * 60 * 1000;
const CHANNEL_ID = 'system-updates';
const hash = value => createHash('sha256').update(value).digest('hex');
const userIdOf = user => String(user?.employeeId || user?.userId || user?.id || '').trim();

// Lazily initialize existing accounts; never backfill broadcasts from before
// the account's first authenticated notification subscription.
async function ensureNotificationStart(database, userId, now = new Date().toISOString()) {
  const ref = database.collection(COLLECTIONS.USERS).doc(userId);
  return database.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists || snapshot.data().status !== 'ACTIVE') {
      throw Object.assign(new Error('An active account is required.'), { status: 403 });
    }
    const account = snapshot.data();
    if (notificationEligibleFrom(account) !== null) return account.notificationStartedAt;
    const createdAt = Date.parse(account.createdAt || '');
    const startedAt = new Date(Math.max(Date.parse(now), Number.isFinite(createdAt) ? createdAt : 0)).toISOString();
    transaction.update(ref, { notificationStartedAt: startedAt });
    return startedAt;
  });
}

function notificationFromAudit(event) {
  const shared = { sourceEventId: event.id, entityId: event.entityId, createdAt: event.createdAt };
  if (event.eventType === 'SRA_PRICE_PUBLISHED') return {
    ...shared, id: `notif-price-${event.entityId}`, type: 'price', title: 'SRA price updated',
    body: 'An official SRA price reference has been published. Open HUGPONG to view the latest prices.', resources: ['prices']
  };
  if (event.eventType === 'USER_PHONE_VERIFICATION_REVIEW_REQUESTED') return {
    ...shared, id: `notif-${event.id}`, type: 'verification-request', title: 'Phone verification requested',
    body: 'An account is waiting for authorized phone verification. Open HUGPONG to review requests.', resources: ['users']
  };
  if (event.eventType === 'USER_PHONE_VERIFIED_BY_AUTHORITY') return {
    ...shared, id: `notif-${event.id}`, type: 'verification-result', title: 'Phone verification completed',
    body: 'Your phone verification has been completed. Open HUGPONG to continue account setup.', resources: ['session', 'users']
  };
  return null;
}

// The domain mutation, audit and notification intent commit atomically.
function queueSystemNotification(writer, database, audit) {
  const event = notificationFromAudit(audit);
  if (!event) return;
  queueNotificationEvent(writer, database, event);
}

function queueNotificationEvent(writer, database, event) {
  const createdAtMs = Date.parse(event.createdAt);
  writer.create(database.collection(COLLECTIONS.NOTIFICATION_EVENTS).doc(event.id), {
    ...event, dispatchState: 'PENDING', nextAttemptAtMs: Date.now(), attempts: 0,
    expiresAtMs: createdAtMs + RETENTION_MS, deleteAfter: new Date(createdAtMs + RETENTION_MS)
  });
}

const fieldNotificationMessages = {
  takeover: ['Manager Takeover started', 'Your Farm Manager entered Manager Takeover'],
  details: ['Field details updated', 'Your Farm Manager updated the plot details'],
  assigned: ['Field assigned', 'Your Farm Manager assigned you to'],
  unassigned: ['Field assignment ended', 'Your Farm Manager ended your assignment'],
  stage: ['Crop stage updated', 'Your Farm Manager updated the crop stage'],
  stagePlan: ['Stage plan updated', 'Your Farm Manager updated the stage plan'],
  operation: ['Field operation recorded', 'Your Farm Manager recorded an operation'],
  correction: ['Field operation corrected', 'Your Farm Manager corrected an operation'],
  archive: ['Field operation archived', 'Your Farm Manager archived operation records'],
  fieldArchived: ['Field archived', 'Your Farm Manager archived']
};

function queueFieldNotification(writer, database, { fieldId, recipientUserId, actorUserId, sourceEventId, change, createdAt }) {
  if (!recipientUserId || recipientUserId === actorUserId) return;
  const [title, message] = fieldNotificationMessages[change];
  const preposition = ['assigned', 'fieldArchived'].includes(change) ? '' : 'for ';
  queueNotificationEvent(writer, database, {
    id: `notif-field-${hash(JSON.stringify([sourceEventId, fieldId, recipientUserId, change])).slice(0, 40)}`,
    type: 'field', sourceEventId, fieldId, recipientUserId, change, title,
    body: `${message} ${preposition}field ${fieldId}.`, resources: ['fields', 'crop-cycles', 'logs'], createdAt
  });
}

async function canReceiveNotification(database, event, actor) {
  const userId = userIdOf(actor);
  const role = canonicalRole(actor?.role || actor?.canonicalRole);
  if (!userId || actor?.status !== 'ACTIVE') return false;
  if (event.type === 'field') return role === ROLES.MEMBER_FARMER && userId === event.recipientUserId;
  if (!eventIsEligible(event, actor)) return false;
  if (event.type === 'price') return [ROLES.MEMBER_FARMER, ROLES.FARM_MANAGER, ROLES.SRA_ADMIN].includes(role);
  if (event.type === 'verification-result') return userId === event.entityId;
  if (event.type !== 'verification-request') return false;
  if (![ROLES.FARM_MANAGER, ROLES.SRA_ADMIN, ROLES.SUPER_ADMIN].includes(role)) return false;
  const target = await database.collection(COLLECTIONS.USERS).doc(event.entityId).get();
  if (!target.exists || target.data().phoneVerifiedAt || !['ACTIVE', 'PENDING'].includes(target.data().status)) return false;
  const data = target.data();
  try {
    await assertPhoneVerificationAuthority(database, { actorId: userId, actorRole: role, targetUserId: target.id,
      targetRole: data.role, requestedBlockFarmId: data.requestedBlockFarmId, affiliatedBlockFarmId: data.affiliatedBlockFarmId });
    return true;
  } catch (error) {
    if (error.status === 403) return false;
    throw error;
  }
}

async function registerPushDevice(database, user, { token, clientInstanceId }) {
  const normalized = normalizeExpoPushToken(token);
  const userId = userIdOf(user);
  if (!normalized || !userId || !/^[A-Za-z0-9._:-]{1,160}$/.test(String(clientInstanceId || ''))) {
    throw Object.assign(new Error('A valid notification token and installation ID are required.'), { status: 400 });
  }
  const id = hash(normalized);
  const ref = database.collection(COLLECTIONS.MOBILE_PUSH_DEVICES).doc(id);
  await database.runTransaction(async transaction => {
    const [previous, subscription] = await Promise.all([
      transaction.get(ref), transaction.get(subscriptionRef(database, user, clientInstanceId))
    ]);
    if (!subscription.exists || subscription.data().activeFrom == null || subscription.data().expiresAtMs <= Date.now()
      || subscription.data().authVersion !== Number(user.authVersion || 1)
      || (user.notificationSessionKey && user.notificationSessionKey !== subscription.data().sessionKey)) {
      throw Object.assign(new Error('Sign in again to enable device notifications.'), { status: 409 });
    }
    const current = previous.data() || {};
    const now = new Date().toISOString();
    const sameBinding = current.enabled && current.userId === userId && current.authVersion === Number(user.authVersion || 1)
      && current.notificationSessionKey === subscription.data().sessionKey;
    transaction.set(ref, { userId, token: normalized, clientInstanceId, enabled: true,
      registeredAt: sameBinding ? (current.registeredAt || now) : now,
      notificationSessionKey: subscription.data().sessionKey,
      expiresAtMs: Date.now() + 7 * 24 * 60 * 60 * 1000,
      authVersion: Number(user.authVersion || 1), updatedAt: now });
  });
  return { registered: true };
}

async function unregisterPushDevice(database, user, clientInstanceId) {
  const matches = await database.collection(COLLECTIONS.MOBILE_PUSH_DEVICES).where('userId', '==', userIdOf(user)).get();
  for (const doc of matches.docs) {
    if (doc.data().clientInstanceId === clientInstanceId) await database.runTransaction(async transaction => {
      const latest = await transaction.get(doc.ref);
      if (latest.data()?.userId === userIdOf(user) && latest.data()?.clientInstanceId === clientInstanceId) {
        if (user.notificationSessionKey && latest.data()?.notificationSessionKey !== user.notificationSessionKey) return;
        transaction.update(doc.ref, { enabled: false });
      }
    });
  }
}

function publicNotification(event) {
  return { id: event.id, type: event.type, title: event.title, body: event.body, createdAt: event.createdAt,
    resources: event.resources, entityId: event.type === 'price' ? event.entityId : undefined,
    ...(event.type === 'field' && !['unassigned', 'fieldArchived'].includes(event.change) ? { fieldId: event.fieldId } : {}) };
}

async function notificationInbox(database, actor, { cursor, limit = 50, now = Date.now() } = {}) {
  const eligibleFrom = notificationEligibleFrom(actor);
  if (eligibleFrom === null || actor?.status !== 'ACTIVE') return { data: [], eligibleFrom: null, page: { hasMore: false, nextCursor: null } };
  const subscriptions = await notificationSubscriptions(database, actor);
  const role = canonicalRole(actor?.role || actor?.canonicalRole);
  const after = decodeCursor(cursor);
  const events = database.collection(COLLECTIONS.NOTIFICATION_EVENTS);
  const readPage = (selection, threshold) => {
    let query = selection.where('createdAt', '>=', new Date(threshold).toISOString()).orderBy('createdAt', 'desc').orderBy('__name__', 'desc');
    if (after) query = query.startAfter(after.value, after.id);
    return query.limit(limit + 1).get();
  };
  const [system, field] = await Promise.all([
    readPage(events.where('type', 'in', ['price', 'verification-request', 'verification-result']), Math.max(now - RETENTION_MS, eligibleFrom)),
    role === ROLES.MEMBER_FARMER ? readPage(events.where('recipientUserId', '==', userIdOf(actor)), now - RETENTION_MS) : null
  ]);
  // Read shared and member-specific events independently so other members' alerts cannot fill a page.
  const page = [...system.docs, ...(field?.docs || [])].sort((left, right) => {
    const a = left.data().createdAt;
    const b = right.data().createdAt;
    if (a !== b) return a > b ? -1 : 1;
    return left.id === right.id ? 0 : (left.id > right.id ? -1 : 1);
  });
  const scanned = page.slice(0, limit);
  const reviewEvents = userIdOf(actor) && actor?.status === 'ACTIVE' && [ROLES.FARM_MANAGER, ROLES.SRA_ADMIN, ROLES.SUPER_ADMIN].includes(role)
    ? scanned.map(doc => doc.data()).filter(event => event.type === 'verification-request' && event.expiresAtMs > now) : [];
  const lookup = new Map();
  const preload = async (collection, ids) => {
    const refs = [...new Set(ids.filter(Boolean))].map(id => database.collection(collection).doc(id));
    if (!refs.length) return [];
    const rows = typeof database.getAll === 'function' ? await database.getAll(...refs) : await Promise.all(refs.map(ref => ref.get()));
    rows.forEach((row, index) => lookup.set(`${collection}/${refs[index].id}`, row));
    return rows;
  };
  const targets = await preload(COLLECTIONS.USERS, reviewEvents.map(event => event.entityId));
  if (role === ROLES.FARM_MANAGER) await preload(COLLECTIONS.BLOCK_FARMS, targets.filter(row => row.exists).map(row => {
    const target = row.data();
    return String(target.requestedBlockFarmId || target.affiliatedBlockFarmId || '').trim().toUpperCase();
  }));
  // Request-scoped reads feed the existing authority policy; no authorization is cached across requests.
  const scopedDatabase = { collection: name => ({ doc: id => ({ get: async () => {
    const key = `${name}/${id}`;
    if (!lookup.has(key)) lookup.set(key, await database.collection(name).doc(id).get());
    return lookup.get(key);
  } }) }) };
  const data = [];
  for (const doc of scanned) {
    const event = { id: doc.id, ...doc.data() };
    if (event.expiresAtMs > now && (event.type === 'field' || subscriptions.some(subscription => coversEvent(subscription, event)))
      && await canReceiveNotification(scopedDatabase, event, actor)) data.push(publicNotification(event));
  }
  const last = scanned.at(-1);
  return { data, eligibleFrom: new Date(eligibleFrom).toISOString(), page: { hasMore: page.length > limit,
    nextCursor: page.length > limit && last ? encodeCursor(last.data().createdAt, last.id) : null } };
}

async function dispatchNotification(database, eventId, { send = sendExpoPushNotification, checkReceipt = checkExpoPushReceipt, now = Date.now(), owner = randomUUID(), pageSize = 20, maxPages = Infinity } = {}) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 20 || !(maxPages === Infinity || Number.isInteger(maxPages) && maxPages >= 1)) {
    throw new Error('Invalid notification dispatch page bounds.');
  }
  const ref = database.collection(COLLECTIONS.NOTIFICATION_EVENTS).doc(eventId);
  const event = await database.runTransaction(async tx => {
    const doc = await tx.get(ref);
    if (!doc.exists) return null;
    const event = { id: doc.id, ...doc.data() };
    if (event.dispatchState !== 'PENDING' || event.nextAttemptAtMs > now) return null;
    if (event.expiresAtMs <= now) { tx.update(ref, { dispatchState: 'EXPIRED' }); return null; }
    tx.update(ref, { leaseOwner: owner, nextAttemptAtMs: now + 300000 });
    return event;
  });
  if (!event) return;
  let retry = event.deliveryRetry === true;
  let awaitingReceipt = event.deliveryAwaitingReceipt === true;
  let cursor = event.deliveryCursor || null;
  let pages = 0;
  try {
    do {
      let query = database.collection(COLLECTIONS.MOBILE_PUSH_DEVICES);
      query = (event.recipientUserId ? query.where('userId', '==', event.recipientUserId) : query.where('enabled', '==', true)).orderBy('__name__');
      if (cursor) query = query.startAfter(cursor);
      const devices = await query.limit(pageSize).get();
      for (const doc of devices.docs) {
        const device = doc.data();
        if (!device.enabled || !Number.isFinite(device.expiresAtMs) || device.expiresAtMs <= now
          || !eventIsEligible(event, { notificationStartedAt: device.registeredAt })) continue;
        const account = await database.collection(COLLECTIONS.USERS).doc(device.userId).get();
        if (!account.exists || Number(account.data().authVersion || 1) !== device.authVersion
          || canonicalRole(account.data().role) === ROLES.SUPER_ADMIN) continue;
        if (!await canReceiveNotification(database, event, { ...account.data(), employeeId: account.id })) continue;
        const receiptRef = database.collection(COLLECTIONS.NOTIFICATION_DELIVERIES).doc(hash(`${eventId}:${doc.id}`));
        const receipt = await receiptRef.get();
        const previous = receipt.data() || {};
        if (previous.permanent || previous.confirmed || previous.unconfirmed) continue;
        const disableDevice = () => database.runTransaction(async tx => {
          const latest = await tx.get(doc.ref);
          if (latest.data()?.userId === device.userId) tx.update(doc.ref, { enabled: false });
        });
        if (previous.accepted) {
          if (now - Date.parse(previous.attemptedAt) < 900000) { awaitingReceipt = true; continue; }
          const result = await checkReceipt(previous.ticketId);
          if (result.pending) {
            // Expo removes receipts after 24 hours. Keep an honest terminal
            // state instead of claiming a handset delivery or resending forever.
            if (now - Date.parse(previous.attemptedAt) >= 86400000) await receiptRef.set({ unconfirmed: true }, { merge: true });
            else awaitingReceipt = true;
            continue;
          }
          if (result.success) { await receiptRef.set({ confirmed: true, confirmedAt: new Date(now).toISOString() }, { merge: true }); continue; }
          const permanent = ['DeviceNotRegistered', 'MessageTooBig'].includes(result.code);
          await receiptRef.set({ accepted: false, permanent, errorCode: result.code }, { merge: true });
          if (result.code === 'DeviceNotRegistered') await disableDevice();
          retry ||= !permanent;
          continue;
        }
        // Recheck binding immediately before send: account switching must not
        // reuse an earlier page's token ownership.
        const current = await doc.ref.get();
        if (!current.data()?.enabled || current.data().userId !== device.userId
          || current.data().registeredAt !== device.registeredAt || current.data().authVersion !== device.authVersion) continue;
        const subscription = await subscriptionRef(database, { employeeId: device.userId }, device.clientInstanceId).get();
        if (!subscription.exists || subscription.data().activeFrom == null || subscription.data().expiresAtMs <= now
          || subscription.data().authVersion !== device.authVersion || subscription.data().sessionKey !== device.notificationSessionKey
          || !coversEvent(subscription.data(), event, true)) continue;
        const deliveryExpiresAt = Math.min(event.expiresAtMs, device.expiresAtMs, subscription.data().expiresAtMs);
        const result = await send(device.token, { title: event.title, body: event.body, channelId: CHANNEL_ID,
          ttl: Math.max(1, Math.min(2419200, Math.floor((deliveryExpiresAt - now) / 1000))), tag: event.id,
          data: { hugpongType: 'system-update', notificationId: event.id, recipientUserId: device.userId,
            createdAt: event.createdAt, resources: event.resources, type: event.type } });
        const permanent = ['DeviceNotRegistered', 'MessageTooBig', 'PUSH_TOKEN_INVALID'].includes(result.code);
        await receiptRef.set({ eventId, deviceId: doc.id, userId: device.userId, accepted: result.success === true,
          permanent, ticketId: result.ticketId || null, errorCode: result.code || null,
          attemptedAt: new Date(now).toISOString(), deleteAfter: new Date(event.expiresAtMs) });
        if (result.code === 'DeviceNotRegistered') await disableDevice();
        awaitingReceipt ||= result.success === true;
        if (!result.success && !permanent) retry = true;
      }
      cursor = devices.docs.length === pageSize ? devices.docs.at(-1).id : null;
      pages++;
      // Renew the distributed lease for large recipient sets.
      if (cursor && pages < maxPages) await ref.set({ nextAttemptAtMs: Date.now() + 300000 }, { merge: true });
    } while (cursor && pages < maxPages);
    await database.runTransaction(async tx => {
      const latest = await tx.get(ref);
      if (latest.data()?.leaseOwner !== owner) return;
      // Small durable pages let a free Worker alarm finish below its outbound
      // request limit. Resume the same fanout after eviction, retaining retry
      // state until the entire recipient set has been scanned.
      tx.update(ref, { dispatchState: cursor || retry || awaitingReceipt ? 'PENDING' : 'COMPLETE',
        attempts: (event.attempts || 0) + (cursor ? 0 : 1),
        deliveryCursor: cursor, deliveryRetry: !!cursor && retry, deliveryAwaitingReceipt: !!cursor && awaitingReceipt,
        nextAttemptAtMs: Date.now() + (cursor ? 1000 : retry ? Math.min(300000, 1000 * 2 ** Math.min(event.attempts || 0, 9)) : 900000), leaseOwner: null });
    });
  } catch (error) {
    // The durable lease expires; the listener timer retries after process or provider failure.
    throw error;
  }
}

function startNotificationDelivery(database, { logger = console, retryMs = 1000, dispatch = dispatchNotification } = {}) {
  let stopped = false, unsubscribe = null, timer = null, listenerRetry = null, running = false, pending = [], retryAttempt = 0;
  const schedule = delay => { clearTimeout(timer); if (!stopped) { timer = setTimeout(drain, delay); timer.unref?.(); } };
  async function drain() {
    if (stopped || running) return;
    running = true;
    try {
      const due = pending.find(event => event.nextAttemptAtMs <= Date.now());
      if (due) await dispatch(database, due.id);
    } catch { logger.warn('[Notifications] Durable delivery deferred; retry scheduled.'); }
    finally {
      running = false;
      // Snapshot changes provide new work; a one-shot timer handles retry/lease deadlines.
      if (pending.length) schedule(Math.max(1000, Math.min(...pending.map(event => event.nextAttemptAtMs)) - Date.now()));
    }
  }
  function listen() {
    if (stopped) return;
    unsubscribe = database.collection(COLLECTIONS.NOTIFICATION_EVENTS).where('dispatchState', '==', 'PENDING')
      .orderBy('nextAttemptAtMs').limit(25).onSnapshot(snapshot => {
        retryAttempt = 0;
        pending = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        if (pending.length) schedule(Math.max(0, Math.min(...pending.map(event => event.nextAttemptAtMs)) - Date.now()));
        else { clearTimeout(timer); timer = null; }
      }, () => {
        unsubscribe?.(); unsubscribe = null;
        clearTimeout(timer);
        if (!stopped) {
          listenerRetry = setTimeout(listen, Math.min(30000, retryMs * 2 ** Math.min(retryAttempt++, 5)));
          listenerRetry.unref?.();
        }
        logger.warn('[Notifications] Delivery listener disconnected; retry scheduled.');
      });
  }
  listen();
  return { stop() { stopped = true; clearTimeout(timer); clearTimeout(listenerRetry); unsubscribe?.(); } };
}

module.exports = { RETENTION_MS, CHANNEL_ID, notificationFromAudit, queueSystemNotification, queueFieldNotification, canReceiveNotification, ensureNotificationStart,
  registerPushDevice, unregisterPushDevice, notificationInbox, dispatchNotification, startNotificationDelivery };
