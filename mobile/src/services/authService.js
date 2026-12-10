import { signInWithCustomToken, signOut } from 'firebase/auth';
import { auth } from '../firebase/config';
import { STORAGE_KEYS, getItem, saveItem, removeItem, removeItems } from './storageService';
import { friendlyErrorMessage } from '../domain/presentationContract';
import { createClientRecordId } from './secureId';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import {
  API_BASE_URL,
  API_REQUEST_TIMEOUT_MS,
  API_STARTUP_TIMEOUT_MS,
  getApiBaseUrl,
  logApiDiagnostic
} from '../config/apiConfig';

const MOBILE_APP_VERSION = String(Constants.expoConfig?.version || '1.0.0');
const MOBILE_OS = `${Platform.OS} ${Platform.Version}`.slice(0, 80);
const MOBILE_DEVICE_MODEL = String(Platform.constants?.Model || Platform.constants?.model || 'unknown').slice(0, 80);
let serverReadRevision = '';
let authenticationGeneration = 0;
let credentialWrites = Promise.resolve();
let firebaseTransitions = Promise.resolve();
let apiSessionRecovery = null;
function authContextChanged() {
  return Object.assign(new Error('The signed-in account changed. Please try again.'), { code: 'AUTH_CONTEXT_CHANGED' });
}
function currentAuthContext(extra = () => true) {
  const generation = authenticationGeneration;
  const owner = auth?.currentUser?.uid || '';
  return () => generation === authenticationGeneration && owner === (auth?.currentUser?.uid || '') && extra();
}
async function writeAuthToken(token, isCurrent) {
  const request = credentialWrites.catch(() => {}).then(async () => {
    if (!isCurrent()) throw authContextChanged();
    if (!await saveItem(STORAGE_KEYS.AUTH_TOKEN, token)) throw Object.assign(new Error('Your sign-in could not be saved on this device. Please retry.'), { code: 'LOCAL_SESSION_WRITE_FAILED' });
    if (!isCurrent()) throw authContextChanged();
  });
  credentialWrites = request;
  return request;
}
async function clearCredentials(isCurrent) {
  const transition = firebaseTransitions.catch(() => {}).then(async () => {
    if (isCurrent() && auth) await signOut(auth).catch(() => {});
  });
  firebaseTransitions = transition;
  await transition;
  const removal = credentialWrites.catch(() => {}).then(async () => {
    if (isCurrent()) await removeItems([STORAGE_KEYS.AUTH_TOKEN, STORAGE_KEYS.SESSION]);
  });
  credentialWrites = removal;
  await removal;
}
export function setServerReadRevision(revision = '') {
  serverReadRevision = /^[a-f0-9]{64}$/.test(revision) ? revision : '';
}

function mobileHeaders(clientInstanceId) {
  return {
    'x-client-platform': 'mobile',
    ...(serverReadRevision ? { 'x-hugpong-sync-revision': serverReadRevision } : {}),
    'x-client-instance-id': clientInstanceId,
    'x-app-version': MOBILE_APP_VERSION,
    'x-device-model': MOBILE_DEVICE_MODEL,
    'x-device-os': MOBILE_OS
  };
}

const mutationListeners = new Set();
export function subscribeToServerMutations(listener) {
  mutationListeners.add(listener);
  return () => mutationListeners.delete(listener);
}

export async function mobileStreamHeaders() {
  const token = await getItem(STORAGE_KEYS.AUTH_TOKEN);
  if (!token) throw new Error('No authenticated server session is available.');
  return { ...mobileHeaders(await getMobileClientInstanceId()), Authorization: `Bearer ${token}`, Accept: 'text/event-stream' };
}

function mobileNetworkReference() {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return createClientRecordId('MOB', day).replace(/-([A-Z0-9]{10})[A-Z0-9]+$/, '-$1');
}

async function fetchFromApi(path, options = {}, timeoutMs = API_REQUEST_TIMEOUT_MS) {
  const origin = getApiBaseUrl();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${origin}${path}`, { ...options, signal: controller.signal });
  } catch (cause) {
    logApiDiagnostic(`${options.method || 'GET'} ${path} could not reach ${origin}.`, cause);
    const referenceId = mobileNetworkReference();
    const error = new Error(`Unable to connect to HUGPONG. Check your internet connection and try again. Reference ID: ${referenceId}`);
    error.code = cause?.name === 'AbortError' ? 'API_REQUEST_TIMEOUT' : 'API_UNREACHABLE';
    error.isNetworkError = true;
    error.referenceId = referenceId;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export { API_BASE_URL };

export async function getMobileClientInstanceId() {
  let value = await getItem(STORAGE_KEYS.CLIENT_INSTANCE_ID);
  if (!value) {
    value = createClientRecordId('MOBILE');
    await saveItem(STORAGE_KEYS.CLIENT_INSTANCE_ID, value);
  }
  return value;
}

let serverProbePromise = null;

export function probeServerConnectivity() {
  // Login, foreground events, and the monitor share one readiness request.
  if (!serverProbePromise) {
    serverProbePromise = checkServerReadiness().finally(() => { serverProbePromise = null; });
  }
  return serverProbePromise;
}

async function checkServerReadiness() {
  try {
    const clientInstanceId = await getMobileClientInstanceId();
    const response = await fetchFromApi('/health/ready', {
      method: 'GET',
      headers: mobileHeaders(clientInstanceId)
    }, API_STARTUP_TIMEOUT_MS);
    const result = await response.json().catch(() => ({}));
    return response.ok && result.success === true && result.status === 'ready';
  } catch {
    return false;
  }
}

async function parseResponse(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.success) {
    const errorCode = data.code || data.data?.code || '';
    const message = data.message || data.error || friendlyErrorMessage(errorCode, `Request failed (${response.status}).`);
    const nextAction = data.nextAction ? ` ${data.nextAction}` : '';
    const reference = data.referenceId ? ` Reference ID: ${data.referenceId}` : '';
    const error = new Error(`${message}${nextAction}${reference}`.trim());
    error.status = response.status;
    error.data = data.data;
    error.code = errorCode;
    error.referenceId = data.referenceId || '';
    error.nextAction = data.nextAction || '';
    const retryAfterHeader = response.headers?.get?.('retry-after');
    const retryAfterValue = retryAfterHeader ?? data.retryAfterSeconds;
    const numericRetryAfter = Number(retryAfterValue);
    let retryAfterSeconds = Number.isFinite(numericRetryAfter) && numericRetryAfter > 0
      ? Math.ceil(numericRetryAfter)
      : 0;
    if (!retryAfterSeconds && typeof retryAfterValue === 'string') {
      const retryAt = Date.parse(retryAfterValue);
      if (Number.isFinite(retryAt)) retryAfterSeconds = Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));
    }
    if (retryAfterSeconds > 0) {
      error.retryAfterSeconds = retryAfterSeconds;
      error.retryAfterMs = retryAfterSeconds * 1000;
      if (response.status === 429) error.message = `${error.message} Try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`;
    }
    throw error;
  }
  return data;
}

export async function signInToFirebase(customToken, { isCurrent = () => true } = {}) {
  if (!auth || !customToken) throw new Error('Firebase authentication token was not issued.');
  const request = firebaseTransitions.catch(() => {}).then(async () => {
    if (!isCurrent()) throw authContextChanged();
    await signInWithCustomToken(auth, customToken);
    if (!isCurrent()) throw authContextChanged();
  });
  firebaseTransitions = request;
  return request;
}

export async function publicAuthRequest(path, body) {
  const clientInstanceId = await getMobileClientInstanceId();
  const response = await fetchFromApi(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...mobileHeaders(clientInstanceId)
    },
    body: JSON.stringify(body || {})
  });
  return parseResponse(response);
}

export async function publicAuthGet(path) {
  const clientInstanceId = await getMobileClientInstanceId();
  const response = await fetchFromApi(path, {
    method: 'GET',
    headers: mobileHeaders(clientInstanceId)
  });
  return parseResponse(response);
}

export async function authenticatedRequest(path, options = {}) {
  const requestGeneration = authenticationGeneration;
  const requestUserId = auth?.currentUser?.uid || '';
  const token = options.token || await getItem(STORAGE_KEYS.AUTH_TOKEN);
  const clientInstanceId = await getMobileClientInstanceId();
  if (!token) throw new Error('No authenticated server session is available.');
  if (requestGeneration !== authenticationGeneration || requestUserId !== (auth?.currentUser?.uid || '')) throw authContextChanged();
  const hasRequestBody = options.body !== undefined;
  const response = await fetchFromApi(path, {
    method: options.method || 'GET',
    headers: {
      ...mobileHeaders(clientInstanceId),
      ...(hasRequestBody ? { 'Content-Type': 'application/json' } : {}),
      Authorization: `Bearer ${token}`,
      ...(options.headers || {})
    },
    body: hasRequestBody ? JSON.stringify(options.body) : undefined
  });
  try {
    const result = await parseResponse(response);
    if (requestGeneration !== authenticationGeneration || requestUserId !== (auth?.currentUser?.uid || '')) throw authContextChanged();
    if (path.startsWith('/api/') && !['GET', 'HEAD'].includes(String(options.method || 'GET').toUpperCase())
      && !path.startsWith('/api/notifications/') && !path.startsWith('/api/terminal-diagnostics/')
      && !path.startsWith('/api/diagnostics/') && !path.endsWith('/qr/verify')) {
      for (const listener of mutationListeners) {
        try { listener(path); } catch { /* A view must not reject a committed mutation. */ }
      }
    }
    return result;
  } catch (error) {
    if (error.status === 401 && options.preserveCredentialsOn401 !== true && requestGeneration === authenticationGeneration && requestUserId === (auth?.currentUser?.uid || '')
      ) {
      const current = () => requestGeneration === authenticationGeneration && requestUserId === (auth?.currentUser?.uid || '');
      if (!options.sessionRecoveryAttempted && auth?.currentUser) {
        try {
          if (token === await getItem(STORAGE_KEYS.AUTH_TOKEN)) {
            if (!apiSessionRecovery || apiSessionRecovery.generation !== requestGeneration || apiSessionRecovery.owner !== requestUserId) {
              const recovery = { generation: requestGeneration, owner: requestUserId };
              recovery.promise = refreshMobileSessionFromFirebase({ forceRefresh: true, isCurrent: current })
                .finally(() => { if (apiSessionRecovery === recovery) apiSessionRecovery = null; });
              apiSessionRecovery = recovery;
            }
            await apiSessionRecovery.promise;
          }
          if (!current()) throw authContextChanged();
          return await authenticatedRequest(path, { ...options, token: await getItem(STORAGE_KEYS.AUTH_TOKEN), sessionRecoveryAttempted: true });
        } catch (recoveryError) {
          const definitive = [401, 403].includes(recoveryError.status)
            || ['auth/user-token-expired', 'auth/invalid-user-token', 'auth/user-disabled'].includes(recoveryError.code);
          if (!definitive) throw recoveryError;
          error = recoveryError;
        }
      }
      if (current() && (token === await getItem(STORAGE_KEYS.AUTH_TOKEN) || options.sessionRecoveryAttempted)) {
        const generation = ++authenticationGeneration;
        await clearCredentials(() => generation === authenticationGeneration);
      }
    }
    throw error;
  }
}

export async function loginWithServer(identifier, password, sessionAcknowledged = false) {
  const generation = ++authenticationGeneration;
  const isCurrent = () => generation === authenticationGeneration;
  const result = await publicAuthRequest('/auth/login', { contactNumber: identifier, password, sessionAcknowledged, clientPlatform: 'mobile' });
  if (!isCurrent()) throw authContextChanged();
  await signInToFirebase(result.firebaseCustomToken, { isCurrent });
  await writeAuthToken(result.token, isCurrent);
  return result;
}

export async function refreshServerSession(token, { isCurrent = () => true, expectedUserId = '' } = {}) {
  const generation = authenticationGeneration;
  const originalOwner = auth?.currentUser?.uid || '';
  let restoredOwner = '';
  const current = () => generation === authenticationGeneration && isCurrent()
    && ((auth?.currentUser?.uid || '') === originalOwner || (!originalOwner && restoredOwner && auth?.currentUser?.uid === restoredOwner));
  const result = await authenticatedRequest('/auth/session', { token, headers: { 'Cache-Control': 'no-cache' } });
  if (!current()) throw authContextChanged();
  restoredOwner = String(result.user?.employeeId || result.user?.id || originalOwner);
    if (expectedUserId && !restoredOwner) {
      throw Object.assign(new Error('The saved account could not be verified. Please try again.'), { status: 503, code: 'AUTH_SESSION_RESPONSE_INVALID' });
    }
  if ((expectedUserId && restoredOwner !== String(expectedUserId)) || (originalOwner && restoredOwner !== originalOwner)) {
    throw Object.assign(new Error('The saved account does not match the verified server session.'), { status: 401, code: 'AUTH_IDENTITY_MISMATCH' });
  }
  await signInToFirebase(result.firebaseCustomToken, { isCurrent: current });
  await writeAuthToken(result.token, current);
  return result;
}

export async function verifyPasswordWithServer(password, authorization = {}) {
  const takeover = authorization.purpose === 'MANAGER_TAKEOVER';
  return authenticatedRequest('/auth/verify-password', {
    method: 'POST',
    body: { password, ...authorization, ...(takeover ? { takeoverAttemptId: authorization.takeoverAttemptId || createClientRecordId('TAKEOVER') } : {}) }
  });
}

export async function refreshMobileSessionFromFirebase({ forceRefresh = false, isCurrent = () => true } = {}) {
  if (!auth?.currentUser) throw new Error('Firebase authentication must be restored before synchronization.');
  const current = currentAuthContext(isCurrent);
  // Normal app restoration can reuse Firebase's locally cached, unexpired ID
  // token. Explicit synchronization still forces a fresh token and revocation
  // check before it is allowed to write.
  const firebaseIdToken = forceRefresh
    ? await auth.currentUser.getIdToken(true)
    : await auth.currentUser.getIdToken();
  const clientInstanceId = await getMobileClientInstanceId();
  if (!current()) throw authContextChanged();
  const response = await fetchFromApi('/auth/mobile-session', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...mobileHeaders(clientInstanceId),
      Authorization: `Bearer ${firebaseIdToken}`
    },
    body: JSON.stringify({})
  });
  const result = await parseResponse(response);
  if (!current()) throw authContextChanged();
  await writeAuthToken(result.token, current);
  return result;
}

export async function refreshMobileSessionForSync({ isCurrent = () => true } = {}) {
  const current = currentAuthContext(isCurrent);
  const token = await getItem(STORAGE_KEYS.AUTH_TOKEN);
  if (!current()) throw authContextChanged();
  if (token) {
    try {
      // The API rechecks the live account, assignments and revocation version.
      // A valid API session does not need another Google token exchange before
      // every upload. Keep Firebase credentials available if this token expired.
      const result = await authenticatedRequest('/auth/session', {
        token, preserveCredentialsOn401: true, headers: { 'Cache-Control': 'no-cache' }
      });
      if (!current()) throw authContextChanged();
      await writeAuthToken(result.token, current);
      return result;
    } catch (error) {
      if (!current()) throw authContextChanged();
      if (error.status !== 401) throw error;
    }
  }
  return refreshMobileSessionFromFirebase({ forceRefresh: true, isCurrent: current });
}

export async function changePasswordWithServer(currentPassword, newPassword, sessionAction = 'KEEP_CURRENT') {
  const current = currentAuthContext();
  const result = await authenticatedRequest('/auth/change-password', {
    method: 'POST',
    body: { currentPassword, newPassword, sessionAction }
  });
  if (result.signOutRequired) {
    if (!current()) throw authContextChanged();
    const generation = ++authenticationGeneration;
    await clearCredentials(() => generation === authenticationGeneration);
  } else {
    await signInToFirebase(result.firebaseCustomToken, { isCurrent: current });
    await writeAuthToken(result.token, current);
  }
  return result;
}

export async function changePhoneWithServer(phone, currentPassword) {
  return authenticatedRequest('/auth/change-phone', {
    method: 'POST',
    body: { phone, currentPassword }
  });
}

export async function verifyPhoneChangeWithServer(phone, code) {
  const current = currentAuthContext();
  const result = await authenticatedRequest('/auth/change-phone/verify', {
    method: 'POST',
    body: { phone, code }
  });
  await signInToFirebase(result.firebaseCustomToken, { isCurrent: current });
  await writeAuthToken(result.token, current);
  return result;
}

export async function requestPhoneVerificationWithServer() {
  return authenticatedRequest('/auth/request-phone-verification', { method: 'POST', body: {} });
}

export async function requestPhoneVerificationReviewWithServer() {
  return authenticatedRequest('/auth/request-phone-verification-review', { method: 'POST', body: {} });
}

export async function verifyPhoneWithServer(code) {
  const current = currentAuthContext();
  const result = await authenticatedRequest('/auth/verify-phone', { method: 'POST', body: { code } });
  await signInToFirebase(result.firebaseCustomToken, { isCurrent: current });
  await writeAuthToken(result.token, current);
  return result;
}

export async function registerWithServer(payload) {
  return publicAuthRequest('/auth/register', payload);
}

export async function requestRegistrationOtp(phone, displayName) {
  return publicAuthRequest('/auth/registration-otp/request', { phone, displayName });
}

export async function fetchRegistrationBlockFarms() {
  return publicAuthGet('/auth/registration-block-farms');
}

export async function requestRegistrationPhoneVerification(phone) {
  return publicAuthRequest('/auth/registration-phone-verification/request', { phone });
}

export async function verifyRegistrationOtp(phone, code) {
  return publicAuthRequest('/auth/registration-otp/verify', { phone, code });
}

export async function requestPasswordRecovery(identifier) {
  return publicAuthRequest('/auth/password-recovery/request', { identifier });
}

export async function verifyPasswordRecovery(recoveryId, code) {
  return publicAuthRequest('/auth/password-recovery/verify', { recoveryId, code });
}

export async function completePasswordRecovery(recoveryId, resetToken, newPassword) {
  return publicAuthRequest('/auth/password-recovery/complete', { recoveryId, resetToken, newPassword });
}

export async function requestPasswordRecoveryReview(userId, phone, mobilePushToken = null) {
  return publicAuthRequest('/auth/password-recovery-review/request', { userId, phone, mobilePushToken });
}

export async function checkPasswordRecoveryReview(reviewId, claimToken) {
  return publicAuthRequest('/auth/password-recovery-review/status', { reviewId, claimToken });
}

export async function completePasswordRecoveryReview(reviewId, claimToken, newPassword) {
  return publicAuthRequest('/auth/password-recovery-review/complete', { reviewId, claimToken, newPassword });
}

const pendingRecoveryReads = new Map();
let recoveryReadGeneration = -1;
export function fetchPasswordRecoveryReviews({ cursor = null } = {}) {
  if (recoveryReadGeneration !== authenticationGeneration) {
    pendingRecoveryReads.clear(); recoveryReadGeneration = authenticationGeneration;
  }
  const key = `${auth?.currentUser?.uid || ''}:${cursor || ''}`;
  if (pendingRecoveryReads.has(key)) return pendingRecoveryReads.get(key);
  const request = authenticatedRequest(`/api/recovery-reviews${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
    .finally(() => { if (pendingRecoveryReads.get(key) === request) pendingRecoveryReads.delete(key); });
  pendingRecoveryReads.set(key, request);
  return request;
}

export async function decidePasswordRecoveryReview(reviewId, approve) {
  return authenticatedRequest(`/api/recovery-reviews/${encodeURIComponent(reviewId)}/${approve ? 'approve' : 'reject'}`, {
    method: 'POST',
    body: {}
  });
}

export async function logoutFromServer(options = {}) {
  const generation = ++authenticationGeneration;
  const isCurrent = () => generation === authenticationGeneration;
  if (options.skipRemote !== true) {
    try {
      if (isCurrent()) await authenticatedRequest('/auth/push-device/unregister', { method: 'POST', body: {} });
    } catch { /* Offline logout still completes locally. */ }
    try {
      if (isCurrent()) await authenticatedRequest('/auth/logout', { method: 'POST', body: {} });
    } catch (error) {
      // Local sign-out must still complete when the server is offline.
    }
  }
  await clearCredentials(isCurrent);
}
