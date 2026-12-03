/**
 * @file New composable auth provider for marketplace session state.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import apiClient from '../../lib/apiClient';

/**
 * @typedef {import('./auth-types').UserSession} UserSession
 * @typedef {{ user: UserSession | null; loading: boolean; login: (credentials: { email: string; password: string }) => Promise<UserSession>; logout: () => void; refreshProfile: () => Promise<UserSession | null>; }} AuthContextValue
 */

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const mountedRef = useRef(true);

  useEffect(() => {
    const token = sessionStorage.getItem('token') || localStorage.getItem('token');
    const savedUser = sessionStorage.getItem('user') || localStorage.getItem('user');
    if (token && savedUser) {
      try {
        setUser(JSON.parse(savedUser));
      } catch {
        sessionStorage.removeItem('token');
        sessionStorage.removeItem('user');
        localStorage.removeItem('token');
        localStorage.removeItem('user');
      }
    }
    setLoading(false);
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const login = async ({ email, password }) => {
    const response = await apiClient.post('/auth/login', { email, password });
    const authUser = response.data.user;
    const token = response.data.token;
    if (typeof token === 'string') {
      sessionStorage.setItem('token', token);
    }
    if (authUser) {
      const nextUser = { ...authUser };
      sessionStorage.setItem('user', JSON.stringify(nextUser));
      setUser(nextUser);
    }
    return authUser;
  };

  const register = async ({ full_name, email, phone, password, referral_code }) => {
    const response = await apiClient.post('/auth/register', {
      full_name,
      email,
      phone,
      password,
      referral_code,
    });
    const authUser = response.data.user;
    const token = response.data.token;
    if (typeof token === 'string') {
      sessionStorage.setItem('token', token);
    }
    if (authUser) {
      const nextUser = { ...authUser };
      sessionStorage.setItem('user', JSON.stringify(nextUser));
      setUser(nextUser);
    }
    return authUser;
  };

  const logout = () => {
    sessionStorage.removeItem('token');
    sessionStorage.removeItem('user');
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    setUser(null);
  };

  const refreshProfile = async () => {
    const response = await apiClient.get('/auth/profile');
    if (!mountedRef.current) return null;
    const updatedUser = response.data;
    sessionStorage.setItem('user', JSON.stringify(updatedUser));
    setUser(updatedUser);
    return updatedUser;
  };

  const value = useMemo(
    () => ({ user, loading, login, register, logout, refreshProfile }),
    [user, loading]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return context;
}
