/**
 * ══════════════════════════════════════════════════════════════
 * HUGPONG — Central Authenticated API Client
 * Preserves exact server-authoritative mutation boundaries,
 * idempotency envelopes, and session handling.
 * ══════════════════════════════════════════════════════════════
 */

import { friendlyErrorMessage } from '../domain/presentationContract';
import { fetchOperationPages } from './operationPages';
import { assertWebOnline } from './onlinePolicy';

// Keep a short shared cache for navigation; the authenticated change stream
// invalidates it after remote writes. Screen subscriptions do not poll.
const READ_CACHE_TTL_MS = 2 * 60 * 1000;
const DEFAULT_REFRESH_INTERVAL_MS = 0;
const FOCUS_REFRESH_MIN_AGE_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15000;
const readCache = new Map();
const inFlightReads = new Map();
const resourceReadRevisions = new Map();
let authenticatedReadGeneration = 0;
let readRevision = 0;
let serverReadRevision = '';
let mutationCooldownUntil = 0;
const WEB_APP_VERSION = String(import.meta.env.VITE_APP_VERSION || '1.0.0');

function browserOs() {
  if (typeof navigator === 'undefined') return 'unknown';
  return String(navigator.userAgentData?.platform || navigator.platform || 'web').slice(0, 80);
}

export function webClientHeaders() {
  return {
    'x-client-platform': 'web',
    ...(serverReadRevision ? { 'x-hugpong-sync-revision': serverReadRevision } : {}),
    'x-app-version': WEB_APP_VERSION,
    'x-device-model': 'browser',
    'x-device-os': browserOs()
  };
}

export function responseErrorFromPayload(result = {}, status = 0, fallback = 'Request was rejected by the server.') {
  const errorCode = result.code || result.data?.code || '';
  const message = result.message || result.error || friendlyErrorMessage(errorCode, fallback || `Request failed (${status}).`);
  const nextAction = result.nextAction ? ` ${result.nextAction}` : '';
  const reference = result.referenceId ? ` Reference ID: ${result.referenceId}` : '';
  const error = new Error(`${message}${nextAction}${reference}`.trim());
  error.status = status;
  error.data = result.data;
  error.code = errorCode;
  error.referenceId = result.referenceId || '';
  error.nextAction = result.nextAction || '';
  return error;
}

function retryAfterSeconds(response, result = {}) {
  const value = response?.headers?.get?.('retry-after') ?? result.retryAfterSeconds;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return Math.ceil(numeric);
  if (typeof value === 'string') {
    const retryAt = Date.parse(value);
    if (Number.isFinite(retryAt)) return Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));
  }
  return 0;
}

export function getMutationCooldownRemainingSeconds(now = Date.now()) {
  return Math.max(0, Math.ceil((mutationCooldownUntil - now) / 1000));
}

function localMutationCooldownError(seconds) {
  const error = new Error(`Too many requests. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`);
  error.status = 429;
  error.code = 'CLIENT_MUTATION_COOLDOWN';
  error.retryAfterSeconds = seconds;
  error.retryAfterMs = seconds * 1000;
  return error;
}

function networkReference() {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const random = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase();
  return `WEB-${day}-${random}`;
}

function resourceName(path) {
  return String(path || '')
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/^\/api\//, '')
    .split(/[/?#]/)[0];
}

const RELATED_RESOURCES = Object.freeze({
  'block-farms': ['block-farms', 'fields', 'users', 'audit-events'],
  fields: ['fields', 'crop-cycles', 'logs', 'audit-events'],
  'crop-cycles': ['crop-cycles', 'fields', 'logs', 'audit-events'],
  logs: ['logs', 'fields', 'crop-cycles', 'audit-events'],
  prices: ['prices', 'audit-events', 'notifications'],
  tickets: ['tickets', 'audit-events'],
  users: ['users', 'fields', 'crop-cycles', 'block-farms', 'audit-events', 'notifications'],
  'audit-reports': ['audit-reports', 'audit-events'],
  'crop-year-compilations': ['crop-year-compilations'],
  'recovery-reviews': ['recovery-reviews', 'users'],
  'audit-events': ['audit-events'],
  telemetry: ['terminal-diagnostics'],
  'terminal-diagnostics': ['terminal-diagnostics'],
  backups: ['backups']
});

export function affectedResources(path) {
  const primary = resourceName(path);
  return RELATED_RESOURCES[primary] || (primary ? [primary] : []);
}

function clearReadCache(resources = []) {
  const affected = new Set(resources);
  if (!affected.size) {
    readRevision += 1;
    resourceReadRevisions.clear();
    inFlightReads.clear();
    readCache.clear();
    return;
  }
  // Assignment/session changes invalidate the entire scoped graph. Global
  // prices and this account's tickets remain reusable unless explicitly changed;
  // login/logout and role changes still clear every read through the auth boundary.
  if (affected.has('session')) {
    ['users', 'fields', 'block-farms', 'crop-cycles', 'logs', 'audit-reports',
      'crop-year-compilations', 'terminal-diagnostics', 'recovery-reviews',
      'audit-events', 'system-diagnostics', 'notifications'].forEach(resource => affected.add(resource));
    for (const path of [...readCache.keys(), ...inFlightReads.keys()]) {
      const resource = resourceName(path);
      if (!['prices', 'tickets'].includes(resource)) affected.add(resource);
    }
  }
  for (const resource of affected) resourceReadRevisions.set(resource, (resourceReadRevisions.get(resource) || 0) + 1);
  // Detach pre-change requests only for affected resources. Unrelated pending
  // reads remain shared, and can still populate their navigation cache.
  for (const path of inFlightReads.keys()) {
    if (affected.has(resourceName(path))) inFlightReads.delete(path);
  }
  for (const path of readCache.keys()) {
    if (affected.has(resourceName(path))) readCache.delete(path);
  }
}

export function invalidateAuthenticatedResources(resources = [], revision = '') {
  if (/^[a-f0-9]{64}$/.test(revision)) serverReadRevision = revision;
  clearReadCache(resources);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('hugpong:server-mutation', {
      detail: { resources, all: resources.length === 0 }
    }));
    if (!resources.length || resources.includes('session')) {
      window.dispatchEvent(new CustomEvent('hugpong:session-recheck'));
    }
  }
}

// For paginated/modular views that already own their request lifecycle.
export function subscribeToResourceInvalidation(resources, listener) {
  const changed = event => {
    if (!resources.length || mutationAffects(event, resources)) listener();
  };
  window.addEventListener('hugpong:server-mutation', changed);
  window.addEventListener('hugpong:connection-restored', listener);
  return () => {
    window.removeEventListener('hugpong:server-mutation', changed);
    window.removeEventListener('hugpong:connection-restored', listener);
  };
}

// Browser API responses are authorization-scoped even when their URL is the
// same. Advance the generation at every login/logout boundary so neither a
// cached response nor an older in-flight request can cross into another
// account's UI.
export function clearAuthenticatedReadState() {
  authenticatedReadGeneration += 1;
  mutationCooldownUntil = 0;
  serverReadRevision = '';
  readCache.clear();
  inFlightReads.clear();
  resourceReadRevisions.clear();
}

function announceServerMutation(path) {
  const resources = affectedResources(path);
  clearReadCache(resources);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('hugpong:server-mutation', {
      detail: { path, resources }
    }));
  }
}

export function announceConnectionRestored() {
  clearReadCache();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('hugpong:connection-restored'));
  }
}

function canRefreshInBackground() {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  return true;
}

function mutationAffects(event, resources) {
  if (event?.detail?.all) return true;
  const changed = new Set(event?.detail?.resources || affectedResources(event?.detail?.path));
  return resources.some(resource => changed.has(resource));
}

export function createMutationContext(path, body, suppliedBaseVersion = null) {
  const mutationId = `MUT-WEB-${globalThis.crypto.randomUUID().replace(/-/g, '').toUpperCase()}`;
  return {
    mutationId,
    idempotencyKey: mutationId,
    entityKey: String(path || '').replace(/^\/api\//, '').replace(/\?.*$/, ''),
    baseVersion: suppliedBaseVersion ?? 'UNVERSIONED'
  };
}

export async function authenticatedRequest(path, options = {}) {
  assertWebOnline();
  const requestAuthGeneration = authenticatedReadGeneration;
  const token = options.token || '';
  const method = String(options.method || 'GET').toUpperCase();
  // Match the server's endpoint semantics: querying notification state is a
  // read even though IDs are sent in a POST body. Announcing it as a write
  // would recursively invalidate the notification inbox subscription.
  const requestPath = String(path).split(/[?#]/, 1)[0].replace(/\/{2,}/g, '/').replace(/\/$/, '');
  const readOnlyQuery = method === 'POST' && requestPath === '/api/notifications/state/query';
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !readOnlyQuery;
  const backgroundActivity = method === 'POST' && [
    '/api/terminal-diagnostics/activity', '/api/terminal-diagnostics/sync',
    '/api/notifications/state', '/auth/push-device', '/auth/push-device/unregister', '/auth/mobile-session'
  ].includes(requestPath);
  const cooldownSeconds = isMutation && !backgroundActivity ? getMutationCooldownRemainingSeconds() : 0;
  if (cooldownSeconds > 0) throw localMutationCooldownError(cooldownSeconds);
  let requestBody = options.body;

  if (path.startsWith('/api/') && isMutation && requestBody && typeof requestBody === 'object' && !requestBody._mutation) {
    requestBody = {
      ...requestBody,
      _mutation: createMutationContext(path, requestBody, options.baseVersion)
    };
  }

  const controller = new AbortController();
  const timeoutMs = Number.isFinite(Number(options.timeoutMs))
    ? Math.max(1000, Number(options.timeoutMs))
    : REQUEST_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const abortFromCaller = () => controller.abort();
  options.signal?.addEventListener?.('abort', abortFromCaller, { once: true });
  let response;
  const hasRequestBody = requestBody !== undefined;
  try {
    response = await fetch(path, {
      method,
      headers: {
        ...webClientHeaders(),
        ...(hasRequestBody ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(options.headers || {})
      },
      body: hasRequestBody ? JSON.stringify(requestBody) : undefined,
      credentials: 'include',
      signal: controller.signal
    });
  } catch (cause) {
    if (options.signal?.aborted) {
      throw Object.assign(new Error('The request was canceled.'), { code: 'REQUEST_ABORTED' });
    }
    clearReadCache();
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('hugpong:api-unavailable'));
    const timedOut = cause?.name === 'AbortError' && !options.signal?.aborted;
    const referenceId = networkReference();
    const message = timedOut
      ? 'The server is taking too long to respond. Check your connection and try again.'
      : 'Unable to reach HUGPONG. Check your connection and try again.';
    const error = new Error(`${message} Reference ID: ${referenceId}`);
    error.code = timedOut ? 'API_REQUEST_TIMEOUT' : 'API_UNREACHABLE';
    error.isNetworkError = true;
    error.referenceId = referenceId;
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener?.('abort', abortFromCaller);
  }

  const result = await response.json().catch(() => ({}));

  if (!response.ok || !result.success) {
    if (response.status >= 500 && typeof window !== 'undefined') {
      clearReadCache();
      window.dispatchEvent(new CustomEvent('hugpong:api-unavailable'));
    }
    const errorCode = result.code || result.data?.code || '';
    const error = responseErrorFromPayload(result, response.status);
    const waitSeconds = retryAfterSeconds(response, result);
    if (waitSeconds > 0) {
      error.retryAfterSeconds = waitSeconds;
      error.retryAfterMs = waitSeconds * 1000;
      if (response.status === 429) error.message = `${error.message} Try again in ${waitSeconds} second${waitSeconds === 1 ? '' : 's'}.`;
    }
    if (response.status === 429 && isMutation && !backgroundActivity) {
      const safeWaitSeconds = Math.max(1, waitSeconds || 60);
      mutationCooldownUntil = Math.max(mutationCooldownUntil, Date.now() + (safeWaitSeconds * 1000));
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('hugpong:mutation-rate-limited', {
          detail: { retryAfterSeconds: safeWaitSeconds, retryAt: new Date(mutationCooldownUntil).toISOString() }
        }));
      }
    }
    if (response.status === 401 && requestAuthGeneration !== authenticatedReadGeneration) error.code = 'AUTH_CONTEXT_CHANGED';
    if (response.status === 401 && requestAuthGeneration === authenticatedReadGeneration && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('hugpong:session-revoked', {
        detail: { code: errorCode, message: error.message }
      }));
    }
    throw error;
  }

  if (isMutation && requestAuthGeneration === authenticatedReadGeneration) {
    announceServerMutation(path);
  }

  return result;
}

export function authenticatedRead(path, { force = false, maxAgeMs = READ_CACHE_TTL_MS } = {}) {
  try { assertWebOnline(); } catch (error) { return Promise.reject(error); }
  const now = Date.now();
  const cached = readCache.get(path);
  if (!force && cached && now - cached.createdAt < maxAgeMs) {
    return Promise.resolve(cached.value);
  }
  if (inFlightReads.has(path)) return inFlightReads.get(path);

  const requestGeneration = authenticatedReadGeneration;
  const requestRevision = readRevision;
  const resource = resourceName(path);
  const resourceRevision = resourceReadRevisions.get(resource) || 0;
  const isFullOperationsRead = /^\/api\/logs(?:\?|$)/.test(path) && !/[?&](limit|cursor)=/.test(path);
  const request = (isFullOperationsRead
    ? fetchOperationPages(authenticatedRequest, () => requestGeneration === authenticatedReadGeneration, path)
    : authenticatedRequest(path))
    .then(value => {
      if (requestGeneration !== authenticatedReadGeneration) {
        const error = new Error('The authenticated account changed while this request was loading.');
        error.code = 'AUTH_CONTEXT_CHANGED';
        throw error;
      }
      if (requestRevision === readRevision && resourceRevision === (resourceReadRevisions.get(resource) || 0)) {
        readCache.set(path, { value, createdAt: Date.now() });
      }
      return value;
    })
    .finally(() => {
      if (inFlightReads.get(path) === request) inFlightReads.delete(path);
    });
  inFlightReads.set(path, request);
  return request;
}

export function peekAuthenticatedRead(path) {
  return readCache.get(path)?.value || null;
}

export function subscribeToAuthenticatedResource(path, {
  onData,
  onError,
  intervalMs = DEFAULT_REFRESH_INTERVAL_MS
} = {}) {
  let active = true;
  let inFlight = false;
  let forcedRefreshQueued = false;
  let lastSuccessfulRefreshAt = 0;
  let errorRetryTimer = null;
  let retryAttempt = 0;
  let retryNotBefore = 0;
  const resources = affectedResources(path);

  const refresh = async ({ force = false } = {}) => {
    if (!active || Date.now() < retryNotBefore) return;
    if (inFlight) {
      // A mutation can complete while an older GET is still in flight. Never
      // let that stale response become the final subscription value; queue one
      // authoritative read after it settles instead of dropping invalidation.
      if (force) forcedRefreshQueued = true;
      return;
    }
    inFlight = true;
    clearTimeout(errorRetryTimer);
    try {
      const result = await authenticatedRead(path, { force });
      lastSuccessfulRefreshAt = Date.now();
      retryAttempt = 0;
      retryNotBefore = 0;
      if (active && !forcedRefreshQueued && typeof onData === 'function') onData(result);
    } catch (error) {
      const delay = Math.max(Number(error?.retryAfterMs) || 0, Math.min(30000, 1000 * 2 ** Math.min(retryAttempt++, 5)));
      retryNotBefore = Date.now() + delay;
      if (active && error?.code !== 'AUTH_CONTEXT_CHANGED' && typeof onError === 'function') onError(error);
      if (active && ![401, 403].includes(error?.status) && error?.code !== 'AUTH_CONTEXT_CHANGED') {
        errorRetryTimer = setTimeout(() => { if (canRefreshInBackground()) void refresh({ force: true }); }, delay);
      }
    } finally {
      inFlight = false;
      if (active && forcedRefreshQueued) {
        forcedRefreshQueued = false;
        void refresh({ force: true });
      }
    }
  };

  const cached = peekAuthenticatedRead(path);
  if (cached && typeof onData === 'function') onData(cached);
  refresh();
  const timer = intervalMs > 0
    ? setInterval(() => {
      if (canRefreshInBackground()) refresh();
    }, intervalMs)
    : null;
  const handleFocus = () => {
    if (canRefreshInBackground() && (retryAttempt > 0 || Date.now() - lastSuccessfulRefreshAt >= FOCUS_REFRESH_MIN_AGE_MS)) refresh({ force: retryAttempt > 0 });
  };
  const handleMutation = event => {
    if (mutationAffects(event, resources)) refresh({ force: true });
  };
  const handleConnectionRestored = () => refresh({ force: true });
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleFocus);
    window.addEventListener('hugpong:server-mutation', handleMutation);
    window.addEventListener('hugpong:connection-restored', handleConnectionRestored);
  }
  return () => {
    active = false;
    clearTimeout(errorRetryTimer);
    if (timer) clearInterval(timer);
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('hugpong:server-mutation', handleMutation);
      window.removeEventListener('hugpong:connection-restored', handleConnectionRestored);
    }
  };
}

export function subscribeToAuthenticatedLoader(load, {
  onData,
  onError,
  intervalMs = DEFAULT_REFRESH_INTERVAL_MS,
  resources = []
} = {}) {
  let active = true;
  let inFlight = false;
  let forcedRefreshQueued = false;
  let lastSuccessfulRefreshAt = 0;
  let errorRetryTimer = null;
  let retryAttempt = 0;
  let retryNotBefore = 0;
  let cooldownInvalidated = false;
  let lastLoadGeneration = authenticatedReadGeneration;

  const refresh = async ({ force = false, retryOnly = false, changedResources = null } = {}) => {
    if (!active) return;
    if (Date.now() < retryNotBefore) { cooldownInvalidated ||= !retryOnly; return; }
    if (cooldownInvalidated) { retryOnly = false; changedResources = null; cooldownInvalidated = false; }
    if (inFlight) {
      if (force) forcedRefreshQueued = true;
      return;
    }
    inFlight = true;
    clearTimeout(errorRetryTimer);
    const generation = authenticatedReadGeneration;
    if (generation !== lastLoadGeneration) {
      // Previous endpoint values belong to the earlier authentication scope.
      retryOnly = false;
      changedResources = null;
      lastLoadGeneration = generation;
    }
    try {
      const value = await load({ force, retryOnly, changedResources });
      if (active && generation === authenticatedReadGeneration && !forcedRefreshQueued && typeof onData === 'function' && value?.refreshError) onData(value);
      if (value?.refreshError) throw value.refreshError;
      lastSuccessfulRefreshAt = Date.now();
      retryAttempt = 0;
      retryNotBefore = 0;
      if (active && generation === authenticatedReadGeneration && !forcedRefreshQueued && typeof onData === 'function') onData(value);
    } catch (error) {
      const delay = Math.max(Number(error?.retryAfterMs) || 0, Math.min(30000, 1000 * 2 ** Math.min(retryAttempt++, 5)));
      retryNotBefore = Date.now() + delay;
      if (active && error?.code !== 'AUTH_CONTEXT_CHANGED' && typeof onError === 'function') onError(error);
      if (active && ![401, 403].includes(error?.status) && error?.code !== 'AUTH_CONTEXT_CHANGED') {
        errorRetryTimer = setTimeout(() => { if (canRefreshInBackground()) void refresh({ force: true, retryOnly: true }); }, delay);
      }
    } finally {
      inFlight = false;
      if (active && forcedRefreshQueued) {
        forcedRefreshQueued = false;
        void refresh({ force: true });
      }
    }
  };

  refresh();
  const timer = intervalMs > 0
    ? setInterval(() => {
      if (canRefreshInBackground()) refresh();
    }, intervalMs)
    : null;
  const handleFocus = () => {
    if (canRefreshInBackground() && (retryAttempt > 0 || Date.now() - lastSuccessfulRefreshAt >= FOCUS_REFRESH_MIN_AGE_MS)) refresh({ force: retryAttempt > 0 });
  };
  const handleMutation = event => {
    if (!resources.length || mutationAffects(event, resources)) refresh({ force: true,
      changedResources: event?.detail?.all ? null : event?.detail?.resources || null });
  };
  const handleConnectionRestored = () => refresh({ force: true });
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', handleFocus);
    window.addEventListener('hugpong:server-mutation', handleMutation);
    window.addEventListener('hugpong:connection-restored', handleConnectionRestored);
  }

  return () => {
    active = false;
    clearTimeout(errorRetryTimer);
    if (timer) clearInterval(timer);
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('hugpong:server-mutation', handleMutation);
      window.removeEventListener('hugpong:connection-restored', handleConnectionRestored);
    }
  };
}

// Each existing subscription retains its last successful endpoint responses.
export function captureAuthenticatedContext() {
  const generation = authenticatedReadGeneration;
  return () => generation === authenticatedReadGeneration;
}

export async function settleResourceReads(requests, previous, {
  retryOnly = false, groups = [], changedResources = null, resourceNames = []
} = {}) {
  // Mounted dashboards already own a snapshot. Resource events refresh only
  // changed tiles, even after the navigation cache expires. Cold loads, focus,
  // reconnects, session changes and unknown resets still revalidate everything.
  const selective = Array.isArray(changedResources) && changedResources.length > 0
    && !changedResources.includes('session') && resourceNames.length === requests.length;
  const required = new Set(requests.flatMap((_request, index) =>
    !previous.has(index) || previous.failed?.has(index)
      || (!retryOnly && (!selective || changedResources.includes(resourceNames[index]))) ? [index] : []));
  for (const group of groups) if (group.some(index => required.has(index))) group.forEach(index => required.add(index));
  const outcomes = await Promise.allSettled(requests.map((request, index) => {
    if (!required.has(index)) return previous.get(index);
    return typeof request === 'function' ? Promise.resolve().then(request) : request;
  }));
  const failures = outcomes.filter(result => result.status === 'rejected').map(result => result.reason);
  const authorityFailure = failures.find(error => [401, 403].includes(error?.status) || error?.code === 'AUTH_CONTEXT_CHANGED');
  if (authorityFailure) throw authorityFailure;
  const failed = new Set(outcomes.flatMap((result, index) => result.status === 'rejected' ? [index] : []));
  for (const group of groups) if (group.some(index => failed.has(index))) group.forEach(index => failed.add(index));
  previous.failed = failed;
  const values = outcomes.map((result, index) => {
    if (!failed.has(index)) { previous.set(index, result.value); return result.value; }
    return previous.get(index) || { data: [] };
  });
  const refreshError = failures.length ? Object.assign(new Error('Some data could not be updated. Saved data is shown; retrying automatically.'), {
    retryAfterMs: Math.max(...failures.map(error => Number(error?.retryAfterMs) || 0)), causes: failures
  }) : null;
  return { values, refreshError, errors: outcomes.map(result => result.status === 'rejected' ? result.reason : null) };
}

export default {
  request: authenticatedRequest,
  read: authenticatedRead,
  peek: peekAuthenticatedRead,
  createMutationContext,
  clearAuthenticatedReadState,
  announceConnectionRestored,
  subscribeToAuthenticatedResource,
  subscribeToAuthenticatedLoader
};
