import type { User, AuthResponse, Role, AdminDirectoryAccount, AccountDirectoryEntry } from '../types';

export interface DecodedJwtPayload {
  sub?: string;
  username?: string;
  role?: Role | string;
  type?: 'access' | 'refresh';
  exp?: number;
  iat?: number;
}

export function parseJwtPayload(token: string): DecodedJwtPayload | null;
export function isTokenExpired(token: string, skewSeconds?: number): boolean;
export function buildOfflineUserFromToken(token: string): User | null;

export const authService: {
  getCurrentUser(): User | null;
  setCurrentUser(user: User | null): void;
  getAuthStatus(): Promise<{ initialized: boolean; userCount: number; deptCount: number }>;
  getAdminAccounts(): Promise<AdminDirectoryAccount[]>;
  getAccountsDirectory(): Promise<AccountDirectoryEntry[]>;
  verifyToken(): Promise<{ valid: boolean; user: User | null; expired?: boolean; sessionTimeoutMs?: number }>;
  refreshAuthToken(): Promise<AuthResponse | null>;
  login(username: string, password: string, rememberMe?: boolean): Promise<AuthResponse>;
  logout(): Promise<void>;
  changeInitialPassword(newPassword: string): Promise<User>;
  enrollFaceId(payload: {
    descriptors?: number[][];
    descriptor?: number[];
    livenessScore: number;
    deviceLabel?: string;
    identifier?: string;
    password?: string;
  }): Promise<{ message: string; user: User }>;
  removeFaceId(): Promise<{ message: string; user: User }>;
  loginWithFaceId(payload: {
    identifier?: string;
    descriptor: number[];
    livenessScore: number;
    rememberMe?: boolean;
  }): Promise<AuthResponse>;
  registerFingerprint(payload?: {
    deviceLabel?: string;
    identifier?: string;
    password?: string;
  }): Promise<{ message: string; user: User }>;
  loginWithFingerprint(payload?: {
    identifier?: string;
    rememberMe?: boolean;
  }): Promise<AuthResponse>;
  removeFingerprint(credId: string): Promise<{ message: string; user: User }>;
  loginWithLinkToken(tokenOrUrl: string, rememberMe?: boolean): Promise<AuthResponse>;
  getMyAccessLink(): Promise<PersonalAccessLinkInfo>;
  rotateMyAccessLink(): Promise<PersonalAccessLinkInfo>;
  getUserAccessLink(userId: string): Promise<PersonalAccessLinkInfo>;
  rotateUserAccessLink(userId: string): Promise<PersonalAccessLinkInfo>;
};

export interface PersonalAccessLinkInfo {
  url: string;
  token: string;
  userId: string;
  username: string;
  fullName: string;
  role: Role;
  departmentName: string;
  employeeCode: string;
  position: string;
  qrTokenVersion: number;
  updatedAt?: string;
}
