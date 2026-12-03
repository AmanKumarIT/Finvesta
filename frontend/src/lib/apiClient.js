/**
 * @file Provides a stable typed API client and fetcher utility.
 */
import axios from 'axios';

/**
 * @typedef {'admin' | 'user'} UserRole
 */

/**
 * @typedef {Object} ApiResponse
 * @property {any} data
 * @property {Record<string, any>=} meta
 */

/**
 * @type {import('axios').AxiosInstance}
 */
// A demo build MUST talk to the demo backend. vercel.json rewrites /api/* to
// the PRODUCTION Railway service, and the baseURL below only escapes that
// rewrite when VITE_API_URL is set — so a demo deployment that forgets it would
// quietly log the client into the LIVE platform and run the walkthrough against
// real members' money. Refuse to build/boot instead.
if (import.meta.env.VITE_DEMO === 'true' && !import.meta.env.VITE_API_URL) {
  throw new Error(
    'FATAL: VITE_DEMO=true requires VITE_API_URL pointing at the demo backend. ' +
    'Without it every request falls through vercel.json to PRODUCTION.'
  );
}

const apiClient = axios.create({
  baseURL: import.meta.env.VITE_API_URL ? `${import.meta.env.VITE_API_URL}/api` : '/api',
  headers: {
    'Content-Type': 'application/json',
  },
  timeout: 20000,
});

apiClient.interceptors.request.use((config) => {
  const token = sessionStorage.getItem('token') || localStorage.getItem('token');
  if (token && config.headers) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Endpoints that answer 401 for bad user input (wrong password etc.). Their
// 401 must reach the calling page so it can show its own error toast instead
// of triggering the session-expired logout + hard redirect.
const AUTH_INPUT_PATHS = ['/auth/login', '/auth/register'];

// Change-password answers 401 both for a wrong current password (input error)
// and, via the auth middleware, for a missing/expired session. Only the
// middleware's session errors should log the member out.
const PASSWORD_CHANGE_PATH = '/auth/change-password';
const SESSION_ERRORS = ['Authentication required', 'User not found. Please login again.', 'Invalid or expired token'];

function isAuthInputRequest(error) {
  const url = (error?.config?.url || '').split('?')[0];
  if (AUTH_INPUT_PATHS.some((p) => url.endsWith(p))) return true;
  if (url.endsWith(PASSWORD_CHANGE_PATH)) {
    return !SESSION_ERRORS.includes(error?.response?.data?.error);
  }
  return false;
}

apiClient.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401 && !isAuthInputRequest(error)) {
      sessionStorage.removeItem('token');
      localStorage.removeItem('token');
      localStorage.removeItem('user');
      window.location.href = '/login';
    }
    return Promise.reject(error);
  }
);

/**
 * @template T
 * @param {import('axios').AxiosRequestConfig} config
 * @returns {Promise<T>}
 */
export async function fetcher(config) {
  const response = await apiClient.request(/** @type {import('axios').AxiosRequestConfig} */ (config));
  return /** @type {T} */ (response.data?.data ?? response.data);
}

export default apiClient;
