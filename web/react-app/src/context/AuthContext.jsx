import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { roleKeyFromUser } from '../utils/authRouting';
import { getWebClientInstanceId, reportWebActivity, resetWebTelemetryState } from '../services/telemetryService';
import { clearAuthenticatedReadState, responseErrorFromPayload, webClientHeaders } from '../services/apiClient';
import { API_STARTUP_TIMEOUT_MS, API_RECOVERY_RETRY_MS } from '../services/connectivityPolicy';
import { assertWebOnline } from '../services/onlinePolicy';
import { createSessionGuard } from '../services/sessionGuard';
import { startRealtimeSync } from '../services/realtimeService';

const AuthContext = createContext(null);
const LOGIN_REQUEST_TIMEOUT_MS = API_STARTUP_TIMEOUT_MS;

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [roleKey, setRoleKey] = useState('');
  const [sessionUnavailable, setSessionUnavailable] = useState(false);
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const sessionRequests = useRef(null);
  if (!sessionRequests.current) sessionRequests.current = createSessionGuard();

  const clearSession = useCallback((notice = '') => {
    sessionRequests.current.invalidate();
    clearAuthenticatedReadState();
    resetWebTelemetryState();
    setUser(null);
    setRoleKey('');
    setSessionUnavailable(false);
    setIsLoading(false);
    if (notice) setSessionExpiredNotice(notice);
    localStorage.removeItem('hugpong_auth_token');
    localStorage.removeItem('hugpong_user');
    localStorage.removeItem('hugpong_role');
  }, []);

  const saveSession = useCallback((sessionUser, canonicalRoleKey, { preserveReadState = false } = {}) => {
    sessionRequests.current.invalidate();
    if (!preserveReadState) {
      clearAuthenticatedReadState();
      resetWebTelemetryState();
    }
    setUser(sessionUser);
    setRoleKey(canonicalRoleKey);
    setSessionExpiredNotice('');
    setSessionUnavailable(false);
    setIsLoading(false);
    // Browser authentication is held only in the server's HttpOnly cookie.
    // Remove any token left by an older client build.
    localStorage.removeItem('hugpong_auth_token');
    localStorage.removeItem('hugpong_user');
    localStorage.removeItem('hugpong_role');
  }, []);

  const refreshSession = useCallback(() => sessionRequests.current.refresh(async ({ controller, isCurrent }) => {
    if (!isCurrent()) return { stale: true };
    const timeout = window.setTimeout(() => controller.abort(), API_STARTUP_TIMEOUT_MS);
    try {
      assertWebOnline();
      const response = await fetch('/auth/session', {
        headers: webClientHeaders(),
        credentials: 'include', signal: controller.signal
      });
      const data = await response.json().catch(() => ({}));
      if (!isCurrent()) return { stale: true };

      if (response.ok && data.authenticated && data.user) {
        const resolvedRole = roleKeyFromUser(data.user, data.roleKey);
        saveSession(data.user, resolvedRole, {
          preserveReadState: Boolean(user && user.employeeId === data.user.employeeId && roleKeyFromUser(user) === resolvedRole)
        });
        return { user: data.user, roleKey: resolvedRole, authenticated: true };
      } else if (response.status === 401 || response.status === 403 || response.ok) {
        if (user) {
          clearSession(responseErrorFromPayload(data, response.status, 'Your session expired. Please sign in again.').message);
        } else {
          clearSession();
        }
        return { user: null, roleKey: '', authenticated: false };
      } else {
        setSessionUnavailable(true);
        return { user: null, roleKey: '', authenticated: false, unavailable: true };
      }
    } catch (err) {
      if (!isCurrent()) return { stale: true };
      console.warn('[AuthContext] Session resolution is temporarily unavailable.');
      setSessionUnavailable(true);
      return { user: null, roleKey: '', authenticated: false, unavailable: true };
    } finally {
      window.clearTimeout(timeout);
      if (isCurrent()) setIsLoading(false);
    }
  }), [clearSession, saveSession, user]);

  useEffect(() => {
    refreshSession();
  }, []);

  useEffect(() => {
    const revalidate = () => { void refreshSession(); };
    window.addEventListener('hugpong:connection-restored', revalidate);
    window.addEventListener('hugpong:session-recheck', revalidate);
    return () => {
      window.removeEventListener('hugpong:connection-restored', revalidate);
      window.removeEventListener('hugpong:session-recheck', revalidate);
    };
  }, [refreshSession]);

  useEffect(() => {
    if (isLoading || !user || user.phoneVerified !== true || user.requiresPasswordChange === true) return undefined;
    return startRealtimeSync();
  }, [isLoading, user?.employeeId, user?.phoneVerified, user?.requiresPasswordChange]);

  useEffect(() => {
    if (!sessionUnavailable) return undefined;
    const retry = window.setInterval(() => {
      if (navigator.onLine !== false) void refreshSession();
    }, API_RECOVERY_RETRY_MS);
    return () => window.clearInterval(retry);
  }, [sessionUnavailable, refreshSession]);

  useEffect(() => {
    const handleRevokedSession = event => {
      clearSession(event?.detail?.message || 'Your session ended. Please sign in again.');
    };
    window.addEventListener('hugpong:session-revoked', handleRevokedSession);
    return () => window.removeEventListener('hugpong:session-revoked', handleRevokedSession);
  }, [clearSession]);

  useEffect(() => {
    // A cached user can exist briefly while the server cookie is being
    // validated. Wait for that authoritative check so an expired browser
    // session does not generate a second, avoidable telemetry 401.
    if (isLoading || !user) return undefined;
    const report = () => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false) {
        reportWebActivity().catch(() => {});
      }
    };
    report();
    const interval = window.setInterval(report, 60 * 60 * 1000);
    const onVisibility = () => report();
    window.addEventListener('focus', report);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', report);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isLoading, user?.employeeId]);

  const login = async (contactNumber, password, sessionAcknowledged = false) => {
    sessionRequests.current.invalidate();
    setSessionExpiredNotice('');
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), LOGIN_REQUEST_TIMEOUT_MS);
    let res;
    try {
      res = await fetch('/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...webClientHeaders(),
          'x-client-instance-id': getWebClientInstanceId()
        },
        body: JSON.stringify({ contactNumber, password, sessionAcknowledged, clientPlatform: 'web' }),
        credentials: 'include',
        signal: controller.signal
      });
    } catch (cause) {
      const timedOut = cause?.name === 'AbortError';
      const error = new Error(timedOut
        ? 'HUGPONG is taking longer than expected. Your login details have been kept. Check your connection and try again.'
        : 'Unable to reach HUGPONG. Your login details have been kept. Check your connection and try again.');
      error.code = timedOut ? 'LOGIN_REQUEST_TIMEOUT' : 'LOGIN_NETWORK_UNAVAILABLE';
      error.isNetworkError = true;
      throw error;
    } finally {
      window.clearTimeout(timeout);
      setIsLoading(false);
    }
    const data = await res.json().catch(() => ({}));

    if (!res.ok || !data.success) {
      throw responseErrorFromPayload(data, res.status, 'Authentication failed. Check your sign-in details and try again.');
    }

    const resolvedRole = roleKeyFromUser(data.user, data.roleKey);
    if (resolvedRole === 'member') {
      try {
        await fetch('/auth/logout', { method: 'POST', credentials: 'include', headers: webClientHeaders() });
      } finally {
        clearSession();
      }
      throw new Error('Farm Member accounts are restricted to the HUGPONG mobile application.');
    }
    // Check verification and password change requirements
    const isVerified = data.user && data.user.phoneVerified === true;
    const isSuperAdminDefault =
      data.user &&
      (data.user.role === 'Super Admin' || resolvedRole === 'superadmin') &&
      data.user.phoneVerified !== false;
    const needsVerification =
      data.user &&
      (data.user.phoneVerified === false ||
        data.user.pendingFirstLoginVerification === true ||
        (!isVerified && !isSuperAdminDefault));
    const needsPasswordChange =
      data.user && data.user.requiresPasswordChange === true && data.user.passwordChanged !== true;

    if (!needsVerification && !needsPasswordChange) {
      saveSession(data.user, resolvedRole);
    }

    return {
      user: data.user,
      roleKey: resolvedRole,
      token: data.token,
      needsVerification,
      needsPasswordChange
    };
  };

  const requestPhoneVerification = async (authToken) => {
    const token = authToken || '';
    const res = await fetch('/auth/request-phone-verification', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...webClientHeaders(),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      credentials: 'include'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw responseErrorFromPayload(data, res.status, 'The verification code could not be sent.');
    }
    return data;
  };

  const requestPhoneVerificationReview = async (authToken) => {
    const token = authToken || '';
    const res = await fetch('/auth/request-phone-verification-review', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...webClientHeaders(),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      credentials: 'include'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw responseErrorFromPayload(data, res.status, 'The verification review request could not be submitted.');
    }
    if (data.user) setUser(prev => ({ ...prev, ...data.user }));
    return data;
  };

  const verifyPhone = async (code, authToken) => {
    const token = authToken || '';
    const res = await fetch('/auth/verify-phone', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...webClientHeaders(),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({ code }),
      credentials: 'include'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw responseErrorFromPayload(data, res.status, 'Phone verification failed.');
    }

    if (data.user) {
      setUser(prev => ({ ...prev, ...data.user, phoneVerified: true, pendingFirstLoginVerification: false }));
    }
    return data;
  };

  const changePassword = async (newPassword, authToken, sessionAction = 'KEEP_CURRENT') => {
    const token = authToken || '';
    const res = await fetch('/auth/change-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...webClientHeaders(),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({ newPassword, sessionAction }),
      credentials: 'include'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      throw responseErrorFromPayload(data, res.status, 'Password update failed.');
    }

    if (data.signOutRequired === true) {
      clearSession('Your password was changed and all devices were signed out. Sign in with your new password.');
    } else if (data.user) {
      setUser(prev => ({ ...prev, ...data.user, requiresPasswordChange: false, passwordChanged: true }));
    }
    return data;
  };

  const logout = async () => {
    sessionRequests.current.invalidate();
    try {
      await fetch('/auth/logout', { method: 'POST', credentials: 'include', headers: webClientHeaders() });
    } catch (e) {
      console.warn('[AuthContext] Remote sign-out was not acknowledged.');
    } finally {
      clearSession();
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        roleKey,
        isAuthenticated: Boolean(user && user.phoneVerified !== false && (user.requiresPasswordChange !== true || user.passwordChanged === true)),
        hasPendingVerificationUser: user,
        sessionExpiredNotice,
        sessionUnavailable,
        isLoading,
        login,
        logout,
        requestPhoneVerification,
        requestPhoneVerificationReview,
        verifyPhone,
        changePassword,
        refreshSession,
        saveSession,
        clearSession
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
