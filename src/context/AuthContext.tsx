import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, User as FirebaseUser } from 'firebase/auth';
import { auth, googleAuthProvider } from '../lib/firebase.ts';
import { apiFetch, setTenantHeaders } from '../lib/api.ts';

export interface ErpUser {
  id: string;
  email: string;
  fullName: string;
  isSuperAdmin: boolean;
  roleCode: string;
  roleName: string;
  companyId: string;
  companyName: string;
  branchId: string | null;
  distributorId: string | null;
  enableManufacturing?: boolean;
  manufacturingSettings?: any;
  permissions: string[];
}

export interface CompanyInfo {
  id: string;
  name: string;
  legalName: string;
  code: string;
  industryType: string;
  ntn?: string | null;
  strn?: string | null;
  costingMethod: string;
  defaultGstRate: string;
  enableManufacturing?: boolean;
  manufacturingSettings?: any;
  status: string;
}

export interface BranchInfo {
  id: string;
  companyId: string;
  regionId: string | null;
  name: string;
  code: string;
  branchType: string;
  province: string;
  city: string;
}

export interface RegionInfo {
  id: string;
  companyId: string;
  name: string;
  code: string;
  province: string;
}

interface AuthContextValue {
  firebaseUser: FirebaseUser | null;
  erpUser: ErpUser | null;
  accessibleCompanies: CompanyInfo[];
  companyBranches: BranchInfo[];
  companyRegions: RegionInfo[];
  loading: boolean;
  error: string | null;
  signInWithGoogle: () => Promise<void>;
  logout: () => Promise<void>;
  switchCompany: (companyId: string) => Promise<void>;
  refreshSession: () => Promise<void>;
  can: (moduleKey: string, actionKey: string) => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [erpUser, setErpUser] = useState<ErpUser | null>(null);
  const [accessibleCompanies, setAccessibleCompanies] = useState<CompanyInfo[]>([]);
  const [companyBranches, setCompanyBranches] = useState<BranchInfo[]>([]);
  const [companyRegions, setCompanyRegions] = useState<RegionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadErpProfile = useCallback(async () => {
    try {
      setError(null);
      const res = await apiFetch<{
        user: ErpUser;
        accessibleCompanies: CompanyInfo[];
        companyBranches: BranchInfo[];
        companyRegions: RegionInfo[];
      }>('/api/v1/auth/me');
      setErpUser(res.user);
      setAccessibleCompanies(res.accessibleCompanies);
      setCompanyBranches(res.companyBranches);
      setCompanyRegions(res.companyRegions);
      setTenantHeaders(res.user.companyId, res.user.branchId);
    } catch (err: any) {
      setError(err?.message || 'Unable to load ERP profile.');
    }
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (fbUser) => {
      setFirebaseUser(fbUser);
      if (fbUser) {
        setLoading(true);
        await loadErpProfile();
        setLoading(false);
      } else {
        setErpUser(null);
        setAccessibleCompanies([]);
        setCompanyBranches([]);
        setCompanyRegions([]);
        setTenantHeaders(null, null);
        setLoading(false);
      }
    });
    return () => unsub();
  }, [loadErpProfile]);

  const signInWithGoogle = async () => {
    setError(null);
    try {
      await signInWithPopup(auth, googleAuthProvider);
    } catch (err: any) {
      setError(err?.message || 'Google sign-in failed.');
    }
  };

  const logout = async () => {
    setTenantHeaders(null, null);
    await signOut(auth);
  };

  const switchCompany = async (companyId: string) => {
    setTenantHeaders(companyId, null);
    await loadErpProfile();
  };

  const can = useCallback(
    (moduleKey: string, actionKey: string) => {
      if (!erpUser) return false;
      if (erpUser.isSuperAdmin) return true;
      return erpUser.permissions.includes(`${moduleKey}:${actionKey}`);
    },
    [erpUser]
  );

  return (
    <AuthContext.Provider
      value={{
        firebaseUser,
        erpUser,
        accessibleCompanies,
        companyBranches,
        companyRegions,
        loading,
        error,
        signInWithGoogle,
        logout,
        switchCompany,
        refreshSession: loadErpProfile,
        can,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
