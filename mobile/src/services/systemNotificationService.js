import { AppState, Platform } from 'react-native';
import { authenticatedRequest } from './authService';
import { getItem, saveItem } from './storageService';
import { subscribeToNetwork, getNetworkStatus } from './networkService';
import { getApplicationNotificationModule, getRecoveryPushToken, requestApplicationNotificationPermission, setSystemNotificationHandler } from './recoveryNotificationService';

let inboxOwner = '';
let inbox = [];
const userIdOf = session => String(session?.employeeId || session?.id || '');
const eligible = (event, session) => {
  const from = Date.parse(session?.notificationStartedAt || '');
  const created = Date.parse(event?.createdAt || '');
  if (event?.type === 'field') return Number.isFinite(created) && Date.now() - created < 28 * 24 * 60 * 60 * 1000;
  return Number.isFinite(from) && Number.isFinite(created) && created >= from;
};
export const getSystemNotifications = session => userIdOf(session) && userIdOf(session) === inboxOwner
  ? inbox.filter(event => eligible(event, session)) : [];

// One application owner uses the existing change feed/native module. No polling.
export function startSystemNotifications({ getSession, subscribe, subscribeToCloudChanges, refreshResources, onChange, onOpen }) {
  const Notifications = getApplicationNotificationModule();
  let stopped = false, timer = null, retry = 0, running = false, queued = false;
  let generation = 0, owner = '', identity = '', binding = '', seen = new Set(), loaded = false, baselineKnown = false;
  const scheduled = new Set();
  let retryNotBefore = 0;
  let nativeCleanup = Promise.resolve(), needsNativeUnregister = false;
  const current = (id, version) => !stopped && owner === id && generation === version && userIdOf(getSession()) === id;
  const schedule = (delay = 100) => { clearTimeout(timer); if (!stopped) timer = setTimeout(sync, Math.max(delay, retryNotBefore - Date.now())); };
  const persistSeen = id => saveItem(`@hugpong_system_alerts_v2_${id}`, [...seen].slice(-500));
  async function clearOtherAccountAlerts(id, version) {
    if (!Notifications) return;
    try {
      const [pending, displayed] = await Promise.all([
        Notifications.getAllScheduledNotificationsAsync?.() || [], Notifications.getPresentedNotificationsAsync?.() || []
      ]);
      if (!current(id, version)) return;
      const stale = data => ['system-update', 'planner-reminder'].includes(data?.hugpongType)
        && (!id || data.recipientUserId !== id);
      await Promise.all([
        ...pending.filter(item => stale(item.content?.data)).map(item => Notifications.cancelScheduledNotificationAsync(item.identifier)),
        ...displayed.filter(item => stale(item.request?.content?.data)).map(item => Notifications.dismissNotificationAsync(item.request.identifier))
      ]);
    } catch { /* The in-app ownership gate still clears immediately if native cleanup is unavailable. */ }
  }
  async function hydrate(id, version) {
    const [cached, presented] = await Promise.all([getItem(`@hugpong_system_inbox_v2_${id}`, []), getItem(`@hugpong_system_alerts_v2_${id}`, null)]);
    if (!current(id, version)) return;
    inbox = Array.isArray(cached) ? cached.filter(event => eligible(event, getSession())) : [];
    seen = new Set(Array.isArray(presented) ? presented : []);
    baselineKnown = Array.isArray(presented);
    loaded = true; onChange();
  }
  function checkOwner() {
    const session = getSession(), id = userIdOf(session);
    const next = `${id}:${session?.notificationStartedAt || ''}:${session?.authVersion || ''}:${session?.phoneVerified}:${session?.requiresPasswordChange}`;
    if (next === identity) return;
    needsNativeUnregister ||= Boolean(owner && owner !== id);
    identity = next; generation++; owner = id; inboxOwner = id; retryNotBefore = 0;
    inbox = []; seen = new Set(); loaded = false; scheduled.clear(); binding = '';
    const version = generation;
    nativeCleanup = nativeCleanup.catch(() => {}).then(async () => {
      if (!current(id, version)) return;
      if (needsNativeUnregister && Notifications?.unregisterForNotificationsAsync) {
        try { await Notifications.unregisterForNotificationsAsync(); needsNativeUnregister = false; }
        catch { /* Remote logout and the foreground ownership gate remain active. */ }
      }
      await clearOtherAccountAlerts(id, version);
    });
    if (id) void hydrate(id, generation).then(() => schedule());
  }
  async function sync() {
    if (stopped || !owner || !getNetworkStatus() || AppState.currentState !== 'active') return;
    if (Date.now() < retryNotBefore) { schedule(retryNotBefore - Date.now()); return; }
    if (running) { queued = true; return; }
    running = true;
    const id = owner, version = generation;
    try {
      await nativeCleanup;
      if (!loaded) await hydrate(id, version);
      if (!current(id, version)) return;
      if (Notifications) try {
        if (Platform.OS === 'android') await Notifications.setNotificationChannelAsync('system-updates', {
          name: 'HUGPONG updates', importance: Notifications.AndroidImportance.HIGH,
          // Omit sound to keep Android's default. This SDK validates any
          // channel sound string as a bundled custom audio filename.
          description: 'Field, official price, and account-verification updates.'
        });
        await requestApplicationNotificationPermission();
        const token = await getRecoveryPushToken();
        if (!current(id, version)) return;
        if (token && binding !== `${id}:${token}`) {
          await authenticatedRequest('/auth/push-device', { method: 'POST', body: { token } });
          if (!current(id, version)) return;
          binding = `${id}:${token}`;
        }
      } catch { binding = ''; /* Native push configuration must not block the durable in-app inbox. */ }
      const session = getSession();
      if (session?.phoneVerified !== true || session?.requiresPasswordChange === true) return;
      const events = [];
      let cursor = null;
      do {
        const result = await authenticatedRequest(`/api/notifications/inbox?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        if (!current(id, version)) return;
        events.push(...result.data);
        cursor = result.page?.hasMore ? result.page.nextCursor : null;
      } while (cursor && events.length < 50);
      inbox = events.filter(event => eligible(event, getSession())).slice(0, 50);
      // First installation establishes an inbox baseline, without playing a
      // month of old alerts. Later reconnects alert only unseen events.
      if (!baselineKnown) { inbox.forEach(event => seen.add(event.id)); baselineKnown = true; await persistSeen(id); }
      await saveItem(`@hugpong_system_inbox_v2_${id}`, inbox);
      if (!current(id, version)) return;
      onChange();
      if (Notifications && inbox.length) {
        const [displayed, permission] = await Promise.all([
          Notifications.getPresentedNotificationsAsync(),
          Notifications.getPermissionsAsync()
        ]);
        if (!current(id, version)) return;
        for (const item of displayed) {
          const data = item.request?.content?.data || {};
          if (data.recipientUserId === id && data.notificationId) seen.add(data.notificationId);
        }
        const candidates = inbox.filter(event => !seen.has(event.id) && !scheduled.has(event.id));
        const state = permission.status === 'granted' && candidates.length
          ? await authenticatedRequest('/api/notifications/state/query', { method: 'POST', body: { expectedUserId: id, ids: candidates.map(event => event.id) } })
          : { data: [] };
        if (!current(id, version)) return;
        const read = new Set((state.data || []).filter(item => item.read || item.dismissed).map(item => item.id));
        read.forEach(notificationId => seen.add(notificationId));
        if (permission.status === 'granted') for (const event of candidates) {
          if (!current(id, version)) return;
          if (seen.has(event.id) || scheduled.has(event.id) || read.has(event.id)) continue;
          scheduled.add(event.id);
          try {
            await Notifications.scheduleNotificationAsync({ identifier: event.id,
              content: { title: event.title, body: event.body, sound: 'default',
                data: { hugpongType: 'system-update', notificationId: event.id, recipientUserId: id, createdAt: event.createdAt, resources: event.resources, type: event.type } },
              trigger: Platform.OS === 'android' ? { channelId: 'system-updates' } : null });
          } catch (error) { scheduled.delete(event.id); throw error; }
        }
        await persistSeen(id);
      }
      retry = 0;
      retryNotBefore = 0;
    } catch (error) {
      if (current(id, version)) {
        const delay = Math.max(Number(error?.retryAfterMs) || 0, Math.min(30000, 1000 * 2 ** Math.min(retry++, 5)));
        retryNotBefore = Date.now() + delay;
        if (![401, 403].includes(error?.status) && error?.code !== 'AUTH_CONTEXT_CHANGED') schedule(delay);
      }
    } finally {
      running = false;
      if (queued) { queued = false; schedule(); }
    }
  }
  async function received(notification, opened = false) {
    const data = notification?.request?.content?.data || {};
    if (data.hugpongType === 'password-recovery-review') return !userIdOf(getSession());
    if (data.hugpongType === 'planner-reminder') return Boolean(owner && data.recipientUserId === owner && owner === userIdOf(getSession()));
    if (data.hugpongType !== 'system-update' || data.recipientUserId !== userIdOf(getSession())) return false;
    if (!owner || !eligible(data, getSession())) return false;
    const id = owner, version = generation;
    if (!loaded) await hydrate(id, version);
    if (!current(id, version)) return false;
    const show = !seen.has(data.notificationId);
    seen.add(data.notificationId);
    await persistSeen(id);
    if (!current(id, version)) return false;
    Promise.resolve(refreshResources(data.resources || [])).catch(() => {});
    schedule();
    if (opened) onOpen?.(data);
    return show;
  }
  setSystemNotificationHandler(notification => received(notification));
  const receiveSub = Notifications?.addNotificationReceivedListener(notification => { void received(notification); });
  const responseSub = Notifications?.addNotificationResponseReceivedListener(response => { void received(response.notification, true); });
  const tokenSub = Notifications?.addPushTokenListener?.(() => { binding = ''; schedule(); });
  Notifications?.getLastNotificationResponseAsync().then(response => { if (response) void received(response.notification, true); }).catch(() => {});
  const stopData = subscribe(checkOwner);
  const stopCloud = subscribeToCloudChanges(event => {
    if (event.reset || event.resources?.some(resource => ['prices', 'users', 'notifications'].includes(resource))) schedule();
  });
  const stopNetwork = subscribeToNetwork(online => {
    if (online) { binding = ''; schedule(); Promise.resolve(refreshResources(['prices', 'session'])).catch(() => {}); }
  });
  const foreground = AppState.addEventListener('change', state => {
    if (state === 'active') { binding = ''; checkOwner(); schedule(); }
  });
  checkOwner();
  return () => {
    stopped = true; generation++; clearTimeout(timer); setSystemNotificationHandler(null);
    stopData(); stopCloud(); stopNetwork(); foreground.remove(); receiveSub?.remove(); responseSub?.remove(); tokenSub?.remove();
    inboxOwner = ''; inbox = [];
  };
}
