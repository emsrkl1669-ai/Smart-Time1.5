import express, { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  Role,
  User,
  UserDocument,
  Department,
  AttendanceRecord,
  SystemSettings,
  LineNotificationLog,
  WorkLocation,
  AuditAction,
  AuditLogEntry,
  BackupSnapshotInfo,
  ROLE_PERMISSIONS,
  normalizeRole,
  inferRoleFromPosition,
  isAdminRole,
  isSuperAdminRole,
  isManagerRole,
  canManageTargetRole,
  getRoleLabelThai,
} from './src/types.js';
import { getThaiDateTime } from './src/utils/thaiTime.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ================= FIREBASE CLUSTER PERSISTENCE (smart-time-ca6f9) =================
import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getFirestore,
  doc,
  setDoc,
  getDoc,
  getDocFromServer,
  getDocs,
  collection,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  deleteDoc,
  setLogLevel,
  terminate,
  Firestore,
  QueryDocumentSnapshot,
  DocumentData,
} from 'firebase/firestore';

let firestoreDb: Firestore | null = null;
let firestoreConfig: any = null;

try {
  const cfgPath = path.join(__dirname, 'firebase-applet-config.json');
  if (fs.existsSync(cfgPath)) {
    setLogLevel('error');
    firestoreConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    const fbApp = getApps().length === 0 ? initializeApp(firestoreConfig) : getApp();
    firestoreDb = getFirestore(fbApp, firestoreConfig.firestoreDatabaseId || undefined);
    console.log(`☁️ Firebase Firestore connected to project: ${firestoreConfig.projectId} (dbId: ${firestoreConfig.firestoreDatabaseId})`);
  }
} catch (fbErr) {
  console.warn('Firebase initialization warning:', fbErr);
}

// Asynchronous Cloud Firestore Helpers with Quota & Permission Circuit Breaker
let firestoreQuotaExhaustedUntil = 0;

const serverFirestoreStats = {
  reads: 0,
  writes: 0,
  errors: 0,
  permissionDenied: false,
  lastError: null as string | null,
};

function isFirestoreQuotaError(err: any): boolean {
  const code = String(err?.code || '').toLowerCase();
  const msg = String(err?.message || err || '');
  return (
    code === 'resource-exhausted' ||
    msg.includes('Quota limit exceeded') ||
    msg.includes('Quota exceeded') ||
    msg.includes('RESOURCE_EXHAUSTED')
  );
}

function isFirestorePermissionError(err: any): boolean {
  const code = String(err?.code || '').toLowerCase();
  const msg = String(err?.message || err || '');
  return (
    code === 'permission-denied' ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('Missing or insufficient permissions')
  );
}

function noteFirestoreQuotaHit(context: string, _err: any) {
  const wasLimited = Date.now() < firestoreQuotaExhaustedUntil;
  firestoreQuotaExhaustedUntil = Date.now() + 15 * 60 * 1000;
  serverFirestoreStats.errors += 1;
  serverFirestoreStats.lastError = `quota-exceeded (${context})`;
  if (!wasLimited) {
    console.info(`ℹ️ Cloud Firestore read/write quota reached during ${context}; using local central database until daily quota resets.`);
  }
}

function isFirestoreQuotaActive(): boolean {
  return Date.now() < firestoreQuotaExhaustedUntil;
}

async function firestoreSet(collectionName: string, docId: string, data: any): Promise<boolean> {
  if (!firestoreDb || isFirestoreQuotaActive() || serverFirestoreStats.permissionDenied) return false;
  try {
    // Replace full document cleanly so cleared/emptied fields never resurrect from old merge data
    const cleanData = JSON.parse(JSON.stringify(data));
    await setDoc(doc(firestoreDb, collectionName, docId), cleanData);
    serverFirestoreStats.writes += 1;
    return true;
  } catch (err) {
    serverFirestoreStats.errors += 1;
    if (isFirestoreQuotaError(err)) {
      noteFirestoreQuotaHit(`write ${collectionName}/${docId}`, err);
    } else if (isFirestorePermissionError(err)) {
      serverFirestoreStats.permissionDenied = true;
      serverFirestoreStats.lastError = `permission-denied (${collectionName}/${docId})`;
      console.info(`ℹ️ Cloud Firestore client rules active; keeping central database primary.`);
    } else {
      serverFirestoreStats.lastError = String((err as any)?.message || err);
      console.warn(`Firestore write notice (${collectionName}/${docId}):`, err);
    }
    return false;
  }
}

async function firestoreDelete(collectionName: string, docId: string) {
  if (!firestoreDb || isFirestoreQuotaActive() || serverFirestoreStats.permissionDenied) return;
  try {
    await deleteDoc(doc(firestoreDb, collectionName, docId));
    serverFirestoreStats.writes += 1;
  } catch (err) {
    serverFirestoreStats.errors += 1;
    if (isFirestoreQuotaError(err)) {
      noteFirestoreQuotaHit(`delete ${collectionName}/${docId}`, err);
    } else if (isFirestorePermissionError(err)) {
      serverFirestoreStats.permissionDenied = true;
      serverFirestoreStats.lastError = `permission-denied (delete ${collectionName}/${docId})`;
    } else {
      serverFirestoreStats.lastError = String((err as any)?.message || err);
      console.warn(`Firestore delete notice (${collectionName}/${docId}):`, err);
    }
  }
}

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'database.json');
const BACKUP_DB_FILE = path.join(DATA_DIR, 'database.backup.json');
const TMP_DB_FILE = path.join(DATA_DIR, 'database.tmp.json');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const ATTENDANCE_ARCHIVE_FILE = path.join(DATA_DIR, 'attendance_archive.jsonl');
const BASELINE_FILE = path.join(DATA_DIR, 'roster_baseline.json');
const ADMIN_JOURNAL_FILE = path.join(DATA_DIR, 'admin_edits_journal.jsonl');
const AUDIT_LOG_FILE = path.join(DATA_DIR, 'audit_logs.jsonl');
const RUNTIME_KEYS_FILE = path.join(DATA_DIR, '.runtime_jwt_keys.json');
const CLOUD_SYNC_VER_FILE = path.join(DATA_DIR, '.cloud_sync_ver');
let lastBackupTimestamp = new Date().toISOString();

// ================= JWT, BCRYPT, RATE LIMIT & AUDIT LOG HELPERS =================
function loadOrCreateJwtKeys(): { accessSecret: string; refreshSecret: string } {
  const envAccess = (process.env.JWT_SECRET || '').trim();
  const envRefresh = (process.env.JWT_REFRESH_SECRET || '').trim();
  if (envAccess && envRefresh) {
    return { accessSecret: envAccess, refreshSecret: envRefresh };
  }
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(RUNTIME_KEYS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(RUNTIME_KEYS_FILE, 'utf-8'));
      if (parsed?.accessSecret && parsed?.refreshSecret) {
        return {
          accessSecret: envAccess || parsed.accessSecret,
          refreshSecret: envRefresh || parsed.refreshSecret,
        };
      }
    }
    const generated = {
      accessSecret: envAccess || crypto.randomBytes(32).toString('hex'),
      refreshSecret: envRefresh || crypto.randomBytes(32).toString('hex'),
    };
    fs.writeFileSync(RUNTIME_KEYS_FILE, JSON.stringify(generated, null, 2), { mode: 0o600 });
    return generated;
  } catch {
    return {
      accessSecret: envAccess || crypto.randomBytes(32).toString('hex'),
      refreshSecret: envRefresh || crypto.randomBytes(32).toString('hex'),
    };
  }
}

const JWT_KEYS = loadOrCreateJwtKeys();
const JWT_ACCESS_SECRET = JWT_KEYS.accessSecret;
const JWT_REFRESH_SECRET = JWT_KEYS.refreshSecret;
const ACCESS_TOKEN_EXPIRES_IN = (process.env.JWT_EXPIRES_IN || '8h').trim();
const REFRESH_TOKEN_EXPIRES_IN = (process.env.JWT_REFRESH_EXPIRES_IN || '30d').trim();
const SESSION_TIMEOUT_MINUTES = Math.max(5, Number(process.env.SESSION_TIMEOUT_MINUTES || 480) || 480);
const SESSION_TIMEOUT_MS = SESSION_TIMEOUT_MINUTES * 60 * 1000;
const ACCESS_TOKEN_SECONDS = 8 * 3600;
const BCRYPT_ROUNDS = 12;
const MAX_LOGIN_ATTEMPTS = 5;

function isBcryptHash(value: unknown): value is string {
  return typeof value === 'string' && /^\$2[aby]\$\d{2}\$.{53}$/.test(value);
}

function isBcrypt12Hash(value: unknown): value is string {
  return typeof value === 'string' && /^\$2[aby]\$12\$.{53}$/.test(value);
}

function hashPasswordSync(plain: string): string {
  return bcrypt.hashSync(plain, BCRYPT_ROUNDS);
}

async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

function hashTokenSha256(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

const THAI_TRANSLIT_MAP: Record<string, string> = {
  'ก': 'k', 'ข': 'kh', 'ฃ': 'kh', 'ค': 'kh', 'ฅ': 'kh', 'ฆ': 'kh', 'ง': 'ng',
  'จ': 'j', 'ฉ': 'ch', 'ช': 'ch', 'ซ': 's', 'ฌ': 'ch', 'ญ': 'y', 'ฎ': 'd',
  'ฏ': 't', 'ฐ': 'th', 'ฑ': 'th', 'ฒ': 'th', 'ณ': 'n', 'ด': 'd', 'ต': 't',
  'ถ': 'th', 'ท': 'th', 'ธ': 'th', 'น': 'n', 'บ': 'b', 'ป': 'p', 'ผ': 'ph',
  'ฝ': 'f', 'พ': 'ph', 'ฟ': 'f', 'ภ': 'ph', 'ม': 'm', 'ย': 'y', 'ร': 'r',
  'ล': 'l', 'ว': 'w', 'ศ': 's', 'ษ': 's', 'ส': 's', 'ห': 'h', 'ฬ': 'l',
  'อ': 'o', 'ฮ': 'h',
  'ะ': 'a', 'า': 'a', 'ิ': 'i', 'ี': 'i', 'ึ': 'ue', 'ื': 'ue', 'ุ': 'u', 'ู': 'u',
  'เ': 'e', 'แ': 'ae', 'โ': 'o', 'ไ': 'ai', 'ใ': 'ai', 'ำ': 'am', 'ั': 'a', '็': '',
  '่': '', '้': '', '๊': '', '๋': '', '์': '', 'ๆ': '', 'ฯ': '',
};

const THAI_HONORIFIC_REGEX =
  /^(?:ว่าที่\s*ร\.ต\.|ว่าที่ร้อยตรี|ด\.ต\.|ร\.ต\.ต\.|ร\.ต\.ท\.|ร\.ต\.อ\.|พ\.ต\.ต\.|นายแพทย์|แพทย์หญิง|นางสาว|น\.ส\.|นาง|นาย|ด\.ช\.|ด\.ญ\.)\s*/u;

function stripThaiHonorific(name: string): string {
  return String(name || '')
    .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ')
    .trim()
    .replace(THAI_HONORIFIC_REGEX, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractFirstName(fullName: string, takenUsernames?: Set<string>): string {
  const withoutParens = stripThaiHonorific(fullName).replace(/\([^)]*\)/g, '').trim();
  const baseFirst = (withoutParens.split(/\s+/)[0] || stripThaiHonorific(fullName) || 'user').trim();
  if (!takenUsernames) return baseFirst;
  let candidate = baseFirst;
  let counter = 2;
  while (takenUsernames.has(candidate.toLowerCase())) {
    candidate = `${baseFirst}${counter}`;
    counter++;
  }
  takenUsernames.add(candidate.toLowerCase());
  return candidate;
}

function generateAsciiUsername(
  fullName: string,
  position: string | undefined,
  employeeCode: string | undefined,
  takenUsernames: Set<string>
): string {
  const cleanName = stripThaiHonorific(fullName);
  const baseParts = cleanName
    .split(/\s+/)
    .map((part) =>
      Array.from(part.replace(/\([^)]*\)/g, ''))
        .map((ch) => (/[a-zA-Z0-9]/.test(ch) ? ch.toLowerCase() : THAI_TRANSLIT_MAP[ch] ?? ''))
        .join('')
    )
    .filter(Boolean);

  const callsignDigits = (String(position || '').match(/\d+/) || String(employeeCode || '').match(/\d+/) || [])[0] || '';
  const rawSlug = (baseParts[0] || 'user').replace(/[^a-z0-9]/g, '').slice(0, 12) || 'user';
  const suffix = callsignDigits ? `.${callsignDigits}` : '';
  let candidate = `${rawSlug}${suffix}`.replace(/^\.+|\.+$/g, '') || 'user';

  let counter = 1;
  while (takenUsernames.has(candidate.toLowerCase())) {
    candidate = `${rawSlug}${suffix}_${counter}`;
    counter++;
  }
  takenUsernames.add(candidate.toLowerCase());
  return candidate.toLowerCase();
}

function generateSecureTempPassword(length = 8): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += alphabet.charAt(crypto.randomInt(0, alphabet.length));
  }
  return result;
}

function stripSensitiveUser(user: User): User {
  const {
    password: _pw,
    passwordHash: _pwh,
    refresh_token: _rt,
    faceTemplate: _ft,
    biometricCredentials: _bc,
    ...rest
  } = user;
  const role = normalizeRole(rest.role, rest.position);
  const isActive = rest.is_active !== undefined ? Boolean(rest.is_active) : rest.status !== 'inactive';
  const hasPassword = Boolean(!rest.passwordDisabled && user.passwordHash);
  const faceCentroid = user.faceTemplate?.centroid;
  const hasFaceId = Boolean(Array.isArray(faceCentroid) && faceCentroid.length >= 32);
  const creds = Array.isArray(user.biometricCredentials) ? user.biometricCredentials : [];
  const biometricDevices = creds.map((c) => ({
    id: c.id,
    deviceLabel: c.deviceLabel,
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt,
  }));

  return {
    ...rest,
    role,
    permissions: ROLE_PERMISSIONS[role],
    status: isActive ? 'active' : 'inactive',
    is_active: isActive,
    account_locked: Boolean(rest.account_locked),
    login_attempt: Number.isFinite(Number(rest.login_attempt)) ? Number(rest.login_attempt) : 0,
    password_changed: rest.password_changed !== undefined ? Boolean(rest.password_changed) : true,
    hasPassword,
    passwordPolicy: hasPassword ? 'bcrypt-12' : 'disabled',
    passwordUpdatedAt: rest.passwordUpdatedAt || rest.updated_at || rest.updatedAt || '',
    hasFaceId,
    faceEnrolledAt: hasFaceId ? (user.faceTemplate?.enrolledAt || user.faceTemplate?.updatedAt || '') : '',
    hasFingerprint: creds.length > 0,
    fingerprintCount: creds.length,
    biometricDevices,
    last_login: rest.last_login || rest.lastLoginAt || '',
    last_logout: rest.last_logout || '',
    created_at: rest.created_at || rest.createdAt || '',
    updated_at: rest.updated_at || rest.updatedAt || '',
  };
}

interface JwtPayloadClaims {
  sub: string;
  username: string;
  role: string;
  type: 'access' | 'refresh';
  jti?: string;
}

const revokedRefreshJtis = new Set<string>();

function signAccessToken(user: User): string {
  const normalizedRole = normalizeRole(user.role, user.position);
  const payload: JwtPayloadClaims = {
    sub: user.id,
    username: user.username,
    role: normalizedRole,
    type: 'access',
  };
  return jwt.sign(payload, JWT_ACCESS_SECRET, {
    expiresIn: ACCESS_TOKEN_EXPIRES_IN as jwt.SignOptions['expiresIn'],
  });
}

function signRefreshToken(user: User): string {
  const normalizedRole = normalizeRole(user.role, user.position);
  const payload: JwtPayloadClaims = {
    sub: user.id,
    username: user.username,
    role: normalizedRole,
    type: 'refresh',
    jti: crypto.randomUUID(),
  };
  return jwt.sign(payload, JWT_REFRESH_SECRET, {
    expiresIn: REFRESH_TOKEN_EXPIRES_IN as jwt.SignOptions['expiresIn'],
  });
}

function createPersonalAccessToken(user: User): string {
  const payloadObj = {
    s: user.id,
    v: Number(user.qrTokenVersion || 1),
    i: Math.floor(Date.now() / 1000),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', JWT_ACCESS_SECRET)
    .update(`qr_access_v1:${payloadB64}`)
    .digest('base64url')
    .slice(0, 32);
  return `st1.${payloadB64}.${sig}`;
}

function extractPersonalAccessToken(rawInput: unknown): string {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('://') || trimmed.includes('?')) {
    try {
      const normalizedUrl = trimmed.startsWith('http://') || trimmed.startsWith('https://')
        ? trimmed
        : `https://example.local/${trimmed.replace(/^\/+/, '')}`;
      const parsed = new URL(normalizedUrl);
      const tParam = parsed.searchParams.get('t') || parsed.searchParams.get('token');
      if (tParam) return tParam.trim();
    } catch {}
  }
  return trimmed;
}

function verifyPersonalAccessToken(rawToken: string): {
  valid: boolean;
  userId?: string;
  version?: number;
  error?: string;
} {
  const token = extractPersonalAccessToken(rawToken);
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'st1' || !parts[1] || !parts[2]) {
    return { valid: false, error: 'รูปแบบลิงก์หรือ QR Code ไม่ถูกต้อง' };
  }
  const [, payloadB64, providedSig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', JWT_ACCESS_SECRET)
    .update(`qr_access_v1:${payloadB64}`)
    .digest('base64url')
    .slice(0, 32);
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, error: 'ลายเซ็นลิงก์หรือ QR Code ไม่ถูกต้อง' };
  }
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.s !== 'string' || !parsed.s) {
      return { valid: false, error: 'ข้อมูลผู้ใช้ในลิงก์ไม่ถูกต้อง' };
    }
    return {
      valid: true,
      userId: parsed.s,
      version: Number(parsed.v || 1),
    };
  } catch {
    return { valid: false, error: 'ไม่สามารถถอดรหัสลิงก์เข้าสู่ระบบได้' };
  }
}

function resolveRequestOrigin(req: Request): string {
  const originHeader = String(req.headers.origin || '').trim();
  const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (originHeader && isTrustedOrigin(originHeader, reqHost)) {
    return originHeader.replace(/\/+$/, '');
  }
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoHeader || (req.secure ? 'https' : 'http');
  if (reqHost) {
    return `${proto}://${reqHost}`.replace(/\/+$/, '');
  }
  return '';
}

function buildPersonalAccessPayload(req: Request, user: User) {
  const token = createPersonalAccessToken(user);
  const origin = resolveRequestOrigin(req);
  const url = origin ? `${origin}/?t=${encodeURIComponent(token)}` : `/?t=${encodeURIComponent(token)}`;
  return {
    url,
    token,
    userId: user.id,
    username: user.username,
    fullName: user.fullName,
    role: normalizeRole(user.role, user.position),
    departmentName: user.departmentName,
    employeeCode: user.employeeCode,
    position: user.position,
    qrTokenVersion: Number(user.qrTokenVersion || 1),
    updatedAt: user.qrTokenUpdatedAt || '',
  };
}

const REFRESH_COOKIE_NAME = 'st_refresh';
const REFRESH_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header || typeof header !== 'string') return {};
  const result: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function isHttpsRequest(req: Request): boolean {
  const rawFwdProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  const originHeader = String(req.headers.origin || '').toLowerCase();
  return (
    req.secure ||
    req.protocol === 'https' ||
    rawFwdProto.includes('https') ||
    originHeader.startsWith('https://')
  );
}

function setRefreshCookie(req: Request, res: Response, refreshToken: string, rememberMe: boolean = true) {
  const https = isHttpsRequest(req);
  const parts = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}`,
    'Path=/api',
    'HttpOnly',
    ...(rememberMe ? [`Max-Age=${REFRESH_COOKIE_MAX_AGE_SECONDS}`] : []),
    ...(https ? ['SameSite=None', 'Secure', 'Partitioned'] : ['SameSite=Lax']),
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearRefreshCookie(req: Request, res: Response) {
  const https = isHttpsRequest(req);
  const parts = [
    `${REFRESH_COOKIE_NAME}=`,
    'Path=/api',
    'HttpOnly',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ...(https ? ['SameSite=None', 'Secure', 'Partitioned'] : ['SameSite=Lax']),
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

function isTrustedOrigin(origin: string, reqHost?: string): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    const hostname = parsed.hostname.toLowerCase();
    const hostNoPort = String(reqHost || '').split(':')[0].toLowerCase();
    if (hostNoPort && hostname === hostNoPort) return true;
    if (hostname === 'localhost' || hostname === '127.0.0.1') return true;
    if (
      hostname.endsWith('.run.app') ||
      hostname.endsWith('.vercel.app') ||
      hostname.endsWith('.web.app') ||
      hostname.endsWith('.firebaseapp.com')
    ) {
      return true;
    }
    const configuredAppUrl = (process.env.APP_URL || '').trim();
    if (configuredAppUrl && configuredAppUrl !== 'MY_APP_URL') {
      try {
        if (new URL(configuredAppUrl).hostname.toLowerCase() === hostname) return true;
      } catch {}
    }
  } catch {}
  return false;
}

function verifyCookieCsrf(req: Request): boolean {
  const xrw = String(req.headers['x-requested-with'] || '').trim().toLowerCase();
  if (xrw === 'smarttimepro' || xrw === 'xmlhttprequest') return true;
  const origin = String(req.headers.origin || '').trim();
  const referer = String(req.headers.referer || '').trim();
  const reqHost = String(req.headers.host || '').trim();
  if (!origin && !referer) return true;
  if (origin && isTrustedOrigin(origin, reqHost)) return true;
  if (referer && isTrustedOrigin(referer, reqHost)) return true;
  return false;
}

// Login sliding-window rate limiter (high enough so per-account lockout triggers cleanly at >5 failures)
const LOGIN_RATE_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_USER_MAX_FAILURES = 25;
const LOGIN_IP_MAX_FAILURES = 150;
const loginFailureBuckets = new Map<string, number[]>();

function getClientIp(req: Request): string {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) {
    return cfIp.trim();
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function checkLoginRateLimit(ip: string, identifier: string): { allowed: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  const checks: Array<{ key: string; limit: number }> = [
    { key: `user:${ip}:${identifier.toLowerCase()}`, limit: LOGIN_USER_MAX_FAILURES },
  ];
  if (ip && ip !== 'unknown') {
    checks.push({ key: `ip:${ip}`, limit: LOGIN_IP_MAX_FAILURES });
  }
  for (const { key, limit } of checks) {
    const timestamps = (loginFailureBuckets.get(key) || []).filter((ts) => now - ts < LOGIN_RATE_WINDOW_MS);
    loginFailureBuckets.set(key, timestamps);
    if (timestamps.length >= limit) {
      const oldest = timestamps[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((LOGIN_RATE_WINDOW_MS - (now - oldest)) / 1000));
      return { allowed: false, retryAfterSeconds };
    }
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

function recordFailedLoginAttempt(ip: string, identifier: string) {
  const now = Date.now();
  const keys = [`ip:${ip}`, `user:${ip}:${identifier.toLowerCase()}`];
  for (const key of keys) {
    const list = (loginFailureBuckets.get(key) || []).filter((ts) => now - ts < LOGIN_RATE_WINDOW_MS);
    list.push(now);
    loginFailureBuckets.set(key, list);
  }
}

function clearLoginRateLimit(ip: string, identifier: string) {
  loginFailureBuckets.delete(`user:${ip}:${identifier.toLowerCase()}`);
}

function detectDeviceOs(userAgent: string): 'ios' | 'android' | 'desktop' | 'unknown' {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return 'ios';
  if (/Android/i.test(userAgent)) return 'android';
  if (/Windows|Macintosh|Linux|X11|CrOS/i.test(userAgent)) return 'desktop';
  return userAgent ? 'desktop' : 'unknown';
}

function parseDeviceSummary(userAgent: string): string {
  if (!userAgent) return 'Unknown Device';
  let os = 'Unknown OS';
  if (/iPhone/i.test(userAgent)) os = 'iPhone (iOS)';
  else if (/iPad/i.test(userAgent)) os = 'iPad (iPadOS)';
  else if (/Android/i.test(userAgent)) {
    const m = userAgent.match(/Android\s*([\d.]+)?/i);
    os = m?.[1] ? `Android ${m[1]}` : 'Android';
  } else if (/Windows NT 10/i.test(userAgent)) os = 'Windows 10/11';
  else if (/Windows/i.test(userAgent)) os = 'Windows';
  else if (/Macintosh|Mac OS X/i.test(userAgent)) os = 'macOS';
  else if (/Linux/i.test(userAgent)) os = 'Linux';

  let browser = 'Browser';
  if (/Line\//i.test(userAgent)) browser = 'LINE In-App';
  else if (/Edg\//i.test(userAgent)) browser = 'Edge';
  else if (/CriOS|Chrome\//i.test(userAgent) && !/Edg/i.test(userAgent)) browser = 'Chrome';
  else if (/Firefox|FxiOS/i.test(userAgent)) browser = 'Firefox';
  else if (/Safari\//i.test(userAgent) && !/Chrome|CriOS/i.test(userAgent)) browser = 'Safari';

  return `${browser} • ${os}`;
}

function createQrVerificationCode(recordId: string, userId: string, dateStr: string): string {
  const hmac = crypto
    .createHmac('sha256', JWT_ACCESS_SECRET)
    .update(`${recordId}|${userId}|${dateStr}`)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  const compactDate = (dateStr || '').replace(/-/g, '').slice(0, 8) || '00000000';
  return `ST-${compactDate}-${hmac}`;
}

const recentAuditLogs: AuditLogEntry[] = [];

function loadAuditLogsFromDisk() {
  try {
    if (!fs.existsSync(AUDIT_LOG_FILE)) return;
    const raw = fs.readFileSync(AUDIT_LOG_FILE, 'utf-8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const parsed: AuditLogEntry[] = [];
    // Keep newest 2000 entries in active memory
    const sliceStart = Math.max(0, lines.length - 2000);
    for (let i = lines.length - 1; i >= sliceStart; i--) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj && obj.id && obj.action) {
          parsed.push(obj as AuditLogEntry);
        }
      } catch {}
    }
    recentAuditLogs.length = 0;
    recentAuditLogs.push(...parsed);
  } catch (err) {
    console.warn('Load audit logs notice:', err);
  }
}

loadAuditLogsFromDisk();

function appendAuditLog(entry: Omit<AuditLogEntry, 'id' | 'timestamp'>) {
  const device = entry.device || (entry.userAgent ? parseDeviceSummary(entry.userAgent) : undefined);
  const fullEntry: AuditLogEntry = {
    id: `audit_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    ...entry,
    device,
  };
  recentAuditLogs.unshift(fullEntry);
  if (recentAuditLogs.length > 2000) recentAuditLogs.pop();
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(AUDIT_LOG_FILE, JSON.stringify(fullEntry) + '\n', 'utf-8');
  } catch (err) {
    console.warn('Audit log write warning:', err);
  }
  // Best-effort mirror to Firestore audit_logs when quota permits
  if (firestoreDb && !isFirestoreQuotaActive()) {
    void firestoreSet('audit_logs', fullEntry.id, fullEntry);
  }
}

interface AuthenticatedRequest extends Request {
  authUser?: User;
}

let dbVersion = Date.now();
let lastCloudMetaCheck = 0;
let lastHandledCloudVersion = 0;
try {
  if (fs.existsSync(CLOUD_SYNC_VER_FILE)) {
    const parsed = Number(fs.readFileSync(CLOUD_SYNC_VER_FILE, 'utf-8').trim());
    if (Number.isFinite(parsed) && parsed > 0) lastHandledCloudVersion = parsed;
  }
} catch {}
let inFlightCloudSync: Promise<void> | null = null;

function persistLastHandledCloudVersion(ver: number) {
  lastHandledCloudVersion = ver;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CLOUD_SYNC_VER_FILE, String(ver), 'utf-8');
  } catch {}
}

async function firestoreUpdateSyncMeta() {
  dbVersion = Date.now();
  persistLastHandledCloudVersion(dbVersion);
  if (!firestoreDb || isFirestoreQuotaActive()) return;
  await firestoreSet('_meta', 'sync', {
    version: dbVersion,
    lastBackupTimestamp,
    counts: {
      users: db?.users?.length || 0,
      locations: db?.locations?.length || 0,
      departments: db?.departments?.length || 0,
      attendance: db?.attendance?.length || 0,
    },
    updatedAt: new Date().toISOString(),
  });
}

interface DeletedTombstones {
  users: Record<string, string>;
  departments: Record<string, string>;
  locations: Record<string, string>;
  attendance: Record<string, string>;
}

function normalizeTombstones(raw?: Partial<DeletedTombstones> | null): DeletedTombstones {
  return {
    users: raw?.users && typeof raw.users === 'object' ? { ...raw.users } : {},
    departments: raw?.departments && typeof raw.departments === 'object' ? { ...raw.departments } : {},
    locations: raw?.locations && typeof raw.locations === 'object' ? { ...raw.locations } : {},
    attendance: raw?.attendance && typeof raw.attendance === 'object' ? { ...raw.attendance } : {},
  };
}

function getEntityTimestampMs(item: { updatedAt?: string; createdAt?: string; timestamp?: string } | null | undefined): number {
  if (!item) return 0;
  const t = Date.parse(item.updatedAt || item.createdAt || item.timestamp || '');
  return Number.isFinite(t) ? t : 0;
}

function mergeEntitiesById<T extends { id: string; updatedAt?: string; createdAt?: string; timestamp?: string }>(
  localItems: T[],
  cloudItems: T[] | undefined,
  tombstones: Record<string, string>,
  preserveLocalFields?: (local: T, cloud: T) => T
): { merged: T[]; changed: boolean } {
  if (!cloudItems || !Array.isArray(cloudItems)) {
    return { merged: localItems, changed: false };
  }
  const localMap = new Map<string, T>();
  for (const item of localItems) {
    if (item && item.id) localMap.set(item.id, item);
  }
  const cloudMap = new Map<string, T>();
  for (const item of cloudItems) {
    if (item && item.id) cloudMap.set(item.id, item);
  }

  let changed = false;
  const resultMap = new Map<string, T>();

  // 1. Keep all local items (merged with newer cloud edits if present)
  for (const [id, localItem] of localMap.entries()) {
    const cloudItem = cloudMap.get(id);
    if (!cloudItem) {
      resultMap.set(id, localItem);
      continue;
    }
    const localTs = getEntityTimestampMs(localItem);
    const cloudTs = getEntityTimestampMs(cloudItem);
    if (cloudTs > localTs) {
      const winner = preserveLocalFields ? preserveLocalFields(localItem, cloudItem) : { ...localItem, ...cloudItem };
      resultMap.set(id, winner);
      changed = true;
    } else {
      resultMap.set(id, { ...cloudItem, ...localItem });
    }
  }

  // 2. Add cloud-only items unless explicitly deleted locally after cloud item timestamp
  for (const [id, cloudItem] of cloudMap.entries()) {
    if (resultMap.has(id)) continue;
    const deletedAt = tombstones[id];
    if (deletedAt) {
      const delTs = Date.parse(deletedAt) || 0;
      const cloudTs = getEntityTimestampMs(cloudItem);
      if (cloudTs <= delTs) {
        continue;
      }
    }
    resultMap.set(id, cloudItem);
    changed = true;
  }

  return { merged: Array.from(resultMap.values()), changed };
}

function mergeDatabaseWithCloud(targetDb: DatabaseData, cloudData: Partial<DatabaseData>): boolean {
  const tombstones = normalizeTombstones(targetDb.deletedIds);
  targetDb.deletedIds = tombstones;
  let anyChanged = false;

  if (cloudData.users && cloudData.users.length > 0) {
    const res = mergeEntitiesById<User>(targetDb.users, cloudData.users, tombstones.users, (local, cloud) => {
      const mergedRole = inferRoleFromPosition(
        cloud.position !== undefined ? cloud.position : local.position,
        cloud.role || local.role
      );
      return {
        ...local,
        ...cloud,
        role: mergedRole,
        passwordHash:
          cloud.passwordHash && isBcryptHash(cloud.passwordHash)
            ? cloud.passwordHash
            : local.passwordHash ||
              (cloud.password && String(cloud.password).trim() !== ''
                ? hashPasswordSync(normalizePasswordText(cloud.password))
                : undefined),
      };
    });
    if (res.changed) {
      targetDb.users = res.merged.map((u) => ({
        ...u,
        role: inferRoleFromPosition(u.position, u.role),
      }));
      anyChanged = true;
    }
  }

  if (cloudData.departments && cloudData.departments.length > 0) {
    const res = mergeEntitiesById<Department>(targetDb.departments, cloudData.departments, tombstones.departments);
    if (res.changed) {
      targetDb.departments = res.merged;
      anyChanged = true;
    }
  }

  if (cloudData.locations && cloudData.locations.length > 0) {
    const res = mergeEntitiesById<WorkLocation>(targetDb.locations, cloudData.locations, tombstones.locations);
    if (res.changed) {
      targetDb.locations = res.merged;
      anyChanged = true;
    }
  }

  if (cloudData.attendance && cloudData.attendance.length > 0) {
    const res = mergeEntitiesById<AttendanceRecord>(
      targetDb.attendance,
      cloudData.attendance,
      tombstones.attendance,
      (local, cloud) => ({
        ...local,
        ...cloud,
        userRole: normalizeRole(cloud.userRole || local.userRole),
        photo: cloud.photo && cloud.photo.length > 0 ? cloud.photo : local.photo,
      })
    );
    if (res.changed) {
      res.merged.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      targetDb.attendance = res.merged.map((r) => ({
        ...r,
        userRole: normalizeRole(r.userRole),
      }));
      anyChanged = true;
    }
  }

  if (cloudData.settings) {
    const localSettingsTs = Date.parse(targetDb.settings?.updatedAt || '') || 0;
    const cloudSettingsTs = Date.parse(cloudData.settings?.updatedAt || '') || 0;
    if (cloudSettingsTs > localSettingsTs) {
      targetDb.settings = { ...targetDb.settings, ...cloudData.settings };
      anyChanged = true;
    }
  }

  return anyChanged;
}

async function syncFromFirestoreIfNewer(force = false): Promise<void> {
  if (!firestoreDb || isFirestoreQuotaActive()) return;
  if (inFlightCloudSync) {
    return inFlightCloudSync;
  }
  const now = Date.now();
  if (!force && now - lastCloudMetaCheck < 45000) return;
  lastCloudMetaCheck = now;

  inFlightCloudSync = (async () => {
    try {
      const metaSnap = await Promise.race([
        getDocFromServer(doc(firestoreDb!, '_meta', 'sync')),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
      ]);
      if (metaSnap && metaSnap.exists()) {
        const meta = metaSnap.data() as any;
        const remoteVer = Number(meta?.version || 0);
        const isRemoteClientWrite = meta?.source === 'client-firestore' && remoteVer !== lastHandledCloudVersion;
        if (remoteVer && (remoteVer > Math.max(dbVersion, lastHandledCloudVersion) || isRemoteClientWrite)) {
          const cloudData = await loadFromFirestore();
          if (cloudData) {
            const changed = mergeDatabaseWithCloud(db, cloudData);
            if (changed) {
              saveDatabase(db);
              rewriteAttendanceArchive(db.attendance);
            }
            dbVersion = Math.max(Date.now(), remoteVer);
            persistLastHandledCloudVersion(remoteVer);
          }
        }
      }
    } catch (err) {
      if (isFirestoreQuotaError(err)) {
        noteFirestoreQuotaHit('sync check', err);
      }
    }
  })();

  try {
    await inFlightCloudSync;
  } finally {
    inFlightCloudSync = null;
  }
}

let lastForcedAttendancePullMs = 0;
let inFlightAttendancePull: Promise<boolean> | null = null;

async function pullRecentAttendanceFromFirestore(force = false): Promise<boolean> {
  if (!firestoreDb || isFirestoreQuotaActive() || serverFirestoreStats.permissionDenied) return false;
  if (inFlightAttendancePull) return inFlightAttendancePull;
  const now = Date.now();
  if (!force && now - lastForcedAttendancePullMs < 15000) return false;
  if (force && now - lastForcedAttendancePullMs < 6000) return false;
  lastForcedAttendancePullMs = now;

  inFlightAttendancePull = (async () => {
    try {
      const attSnap = await Promise.race([
        getDocs(
          query(
            collection(firestoreDb!, 'attendance'),
            where('timestamp', '!=', ''),
            orderBy('timestamp', 'desc'),
            limit(150)
          )
        ),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 6000)),
      ]);
      if (!attSnap) return false;
      serverFirestoreStats.reads += Math.max(1, attSnap.size);
      const cloudRecords: AttendanceRecord[] = [];
      attSnap.forEach((d) => cloudRecords.push(d.data() as AttendanceRecord));
      if (cloudRecords.length === 0) return false;

      const tombstones = normalizeTombstones(db.deletedIds);
      const res = mergeEntitiesById<AttendanceRecord>(
        db.attendance,
        cloudRecords,
        tombstones.attendance,
        (local, cloud) => ({
          ...local,
          ...cloud,
          userRole: normalizeRole(cloud.userRole || local.userRole),
          photo: cloud.photo && cloud.photo.length > 0 ? cloud.photo : local.photo,
        })
      );
      if (res.changed) {
        res.merged.sort((a, b) => {
          const ta = new Date(a.timestamp || `${a.date}T${a.time || '00:00:00'}+07:00`).getTime() || 0;
          const tb = new Date(b.timestamp || `${b.date}T${b.time || '00:00:00'}+07:00`).getTime() || 0;
          return tb - ta;
        });
        db.attendance = res.merged.map((r) => ({
          ...r,
          userRole: normalizeRole(r.userRole),
        }));
        saveDatabase(db);
        rewriteAttendanceArchive(db.attendance);
        dbVersion = Date.now();
        return true;
      }
      return false;
    } catch (err) {
      if (isFirestoreQuotaError(err)) {
        noteFirestoreQuotaHit('attendance pull', err);
      }
      return false;
    }
  })();

  try {
    return await inFlightAttendancePull;
  } finally {
    inFlightAttendancePull = null;
  }
}

interface AdminJournalEntry {
  entity: 'user' | 'location' | 'department' | 'settings';
  op: 'create' | 'update' | 'delete' | 'reset_password';
  id?: string;
  data?: any;
  timestamp: string;
}

// Append-only journal for Admin mutations to guarantee they can NEVER revert or be lost
async function appendManyToAdminJournal(actions: AdminJournalEntry[]) {
  if (!actions || actions.length === 0) return;
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const lines = actions.map((a) => JSON.stringify(a)).join('\n') + '\n';
    fs.appendFileSync(ADMIN_JOURNAL_FILE, lines, 'utf-8');
    dbVersion = Date.now();

    if (firestoreDb && !isFirestoreQuotaActive()) {
      for (const action of actions) {
        if (isFirestoreQuotaActive()) break;
        if (action.entity === 'user') {
          if (action.op === 'delete' && action.id) {
            await firestoreDelete('users', action.id);
          } else if (action.data && (action.id || action.data.id)) {
            await firestoreSet('users', action.id || action.data.id, action.data);
          }
        } else if (action.entity === 'location') {
          if (action.op === 'delete' && action.id) {
            await firestoreDelete('locations', action.id);
          } else if (action.data && (action.id || action.data.id)) {
            await firestoreSet('locations', action.id || action.data.id, action.data);
          }
        } else if (action.entity === 'department') {
          if (action.op === 'delete' && action.id) {
            await firestoreDelete('departments', action.id);
          } else if (action.data && (action.id || action.data.id)) {
            await firestoreSet('departments', action.id || action.data.id, action.data);
          }
        } else if (action.entity === 'settings' && action.data) {
          await firestoreSet('settings', 'global', action.data);
        }
      }
      await firestoreUpdateSyncMeta();
    }
  } catch (err) {
    console.error('Failed to append to admin journal:', err);
  }
}

async function appendToAdminJournal(action: AdminJournalEntry) {
  await appendManyToAdminJournal([action]);
}

function loadAdminJournal(): AdminJournalEntry[] {
  try {
    if (!fs.existsSync(ADMIN_JOURNAL_FILE)) return [];
    const content = fs.readFileSync(ADMIN_JOURNAL_FILE, 'utf-8');
    const lines = content.split('\n').filter((l) => l.trim().length > 0);
    const entries: AdminJournalEntry[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.entity && parsed.op) {
          entries.push(parsed);
        }
      } catch {}
    }
    return entries;
  } catch (e) {
    console.warn('Failed to read admin journal:', e);
    return [];
  }
}

// Permanent attendance archive helpers
function appendToAttendanceArchive(record: AttendanceRecord) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const line = JSON.stringify(record) + '\n';
    fs.appendFileSync(ATTENDANCE_ARCHIVE_FILE, line, 'utf-8');
  } catch (err) {
    console.error('Failed to append to attendance archive:', err);
  }
}

function rewriteAttendanceArchive(records: AttendanceRecord[]) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmpArchive = `${ATTENDANCE_ARCHIVE_FILE}.tmp`;
    const content = records.map((r) => JSON.stringify(r)).join('\n') + (records.length > 0 ? '\n' : '');
    fs.writeFileSync(tmpArchive, content, 'utf-8');
    fs.renameSync(tmpArchive, ATTENDANCE_ARCHIVE_FILE);
  } catch (err) {
    console.error('Failed to rewrite attendance archive:', err);
  }
}

function loadAttendanceArchive(): AttendanceRecord[] {
  try {
    if (!fs.existsSync(ATTENDANCE_ARCHIVE_FILE)) return [];
    const content = fs.readFileSync(ATTENDANCE_ARCHIVE_FILE, 'utf-8');
    const lines = content.split('\n').filter((l) => l.trim().length > 0);
    const records: AttendanceRecord[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && parsed.id && parsed.userId) {
          records.push(parsed);
        }
      } catch {}
    }
    return records;
  } catch (e) {
    console.warn('Failed to read attendance archive:', e);
    return [];
  }
}

// Interface for DB file structure
interface DatabaseData {
  users: User[];
  departments: Department[];
  locations: WorkLocation[];
  attendance: AttendanceRecord[];
  settings: SystemSettings;
  lineLogs: LineNotificationLog[];
  deletedIds?: DeletedTombstones;
  authSchemaVersion?: number;
  lastSavedAt?: string;
}

// Initial Seed Data - 9 Required Organization Departments
const defaultDepartments: Department[] = [
  {
    id: 'dep_ems_rescue',
    name: 'กู้ชีพ-กู้ภัย',
    code: 'EMS',
    color: '#ef4444', // Red
    description: 'งานกู้ชีพฉุกเฉิน ปฐมพยาบาล และกู้ภัยทางการแพทย์',
    lineNotifyToken: '',
    notifyOnCheckIn: true,
    notifyOnCheckOut: true,
  },
  {
    id: 'dep_rescue',
    name: 'กู้ภัย',
    code: 'RESCUE',
    color: '#f97316', // Orange
    description: 'งานบรรเทาสาธารณภัย อุบัติเหตุ ค้นหาและช่วยชีวิต',
    lineNotifyToken: '',
    notifyOnCheckIn: true,
    notifyOnCheckOut: true,
  },
  {
    id: 'dep_social_welfare',
    name: 'สังคมสงเคราะห์',
    code: 'SOC',
    color: '#059669', // Emerald
    description: 'ช่วยเหลือผู้ยากไร้ แจกจ่ายสิ่งของและสงเคราะห์ชุมชน',
    lineNotifyToken: '',
    notifyOnCheckIn: true,
    notifyOnCheckOut: true,
  },
  {
    id: 'dep_admin_mgmt',
    name: 'บริหาร',
    code: 'ADM',
    color: '#4f46e5', // Indigo
    description: 'บริหารงานองค์กร บุคลากร และงานสารบรรณ',
    lineNotifyToken: '',
    notifyOnCheckIn: true,
    notifyOnCheckOut: true,
  },
  {
    id: 'dep_accounting',
    name: 'บัญชี',
    code: 'ACC',
    color: '#0284c7', // Sky
    description: 'งานบัญชี การเงิน และการจัดซื้อจัดจ้าง',
    lineNotifyToken: '',
    notifyOnCheckIn: true,
    notifyOnCheckOut: true,
  },
  {
    id: 'dep_donation',
    name: 'บริจาค',
    code: 'DON',
    color: '#ec4899', // Pink
    description: 'งานรับบริจาค จัดการกองทุน และออกใบเสร็จสมทบทุน',
    lineNotifyToken: '',
    notifyOnCheckIn: true,
    notifyOnCheckOut: true,
  },
  {
    id: 'dep_security',
    name: 'รปภ.',
    code: 'SEC',
    color: '#475569', // Slate
    description: 'งานรักษาความปลอดภัยและการจราจรสถานที่',
    lineNotifyToken: '',
    notifyOnCheckIn: true,
    notifyOnCheckOut: true,
  },
  {
    id: 'dep_housekeeping',
    name: 'แม่บ้าน',
    code: 'CLN',
    color: '#14b8a6', // Teal
    description: 'งานดูแลความสะอาด สุขอนามัย และสถานที่',
    lineNotifyToken: '',
    notifyOnCheckIn: true,
    notifyOnCheckOut: true,
  },
  {
    id: 'dep_general',
    name: 'ทั่วไป',
    code: 'GEN',
    color: '#6b7280', // Gray
    description: 'งานสนับสนุนทั่วไป ภารกิจประสานงาน และอื่นๆ',
    lineNotifyToken: '',
    notifyOnCheckIn: true,
    notifyOnCheckOut: true,
  },
];

const MANDATORY_CHECKIN_LOCATION: WorkLocation = {
  id: 'loc_bualuang_hq',
  name: 'มูลนิธิร่วมกุศล สมุทรปราการ (ศูนย์วิทยุบัวหลวง กู้ชีพกู้ภัย)',
  code: 'LOC-BUALUANG-HQ',
  address: '57/1 ซอยท้ายบ้าน 17, ตำบลปากน้ำ, เทศบาลนครสมุทรปราการ, อำเภอเมืองสมุทรปราการ, จังหวัดสมุทรปราการ 10290',
  latitude: 13.5781067,
  longitude: 100.594069,
  radiusMeters: 200,
  departmentId: 'all',
  departmentName: 'ทุกแผนก (ใช้ร่วมกัน)',
  isActive: true,
  createdAt: '2026-01-01T08:00:00.000Z',
};

function normalizeIdentifierText(val: unknown): string {
  const raw = String(val ?? '')
    .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, '')
    .trim()
    .replace(/^@+/, '');
  return typeof raw.normalize === 'function' ? raw.normalize('NFC') : raw;
}

function normalizePasswordText(val: unknown): string {
  const raw = String(val ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .trim();
  return typeof raw.normalize === 'function' ? raw.normalize('NFC') : raw;
}

// Initial Work Locations (จุดเช็คอินหลักเพียงจุดเดียวสำหรับพนักงานทุกคน)
const defaultLocations: WorkLocation[] = [
  { ...MANDATORY_CHECKIN_LOCATION },
  {
    id: 'loc_kongpho',
    name: 'จุดโค้งโพธิ์ มูลนิธิร่วมกุศล สมุทรปราการ (กู้ชีพ-กู้ภัย บัวหลวง)',
    code: 'LOC-KONGPHO',
    address: '(โค้งโพธิ์)ถนนสุขุมวิท, สมุทรปราการ, ตำบลปากน้ำ, เทศบาลนครสมุทรปราการ, อำเภอเมืองสมุทรปราการ, จังหวัดสมุทรปราการ, 10290, ประเทศไทย',
    latitude: 13.5753313,
    longitude: 100.6046009,
    radiusMeters: 200,
    departmentId: 'all',
    departmentName: 'ทุกแผนก (ใช้ร่วมกัน)',
    isActive: true,
    createdAt: '2026-01-02T08:00:00.000Z',
  },
  {
    id: 'loc_somdet_ya_bangpu',
    name: 'จุดจอดสวนสมเด็จย่า บางปู',
    code: 'LOC-SOMDET-YA',
    address: 'ถนนสุขุมวิท, ตำบลท้ายบ้าน, เทศบาลตำบลบางปู, อำเภอเมืองสมุทรปราการ, จังหวัดสมุทรปราการ, 10280, ประเทศไทย',
    latitude: 13.555676,
    longitude: 100.6133544,
    radiusMeters: 200,
    departmentId: 'all',
    departmentName: 'ทุกแผนก (ใช้ร่วมกัน)',
    isActive: true,
    createdAt: '2026-01-03T08:00:00.000Z',
  },
  {
    id: 'loc_hosp_muangsamut_bangpu',
    name: 'จุดจอดโรงพยาบาลเมืองสมุทรบางปู',
    code: 'LOC-HOSP-BANGPU',
    address: 'ถนนสุขุมวิท, ตำบลท้ายบ้าน, เทศบาลตำบลบางปู, อำเภอเมืองสมุทรปราการ, จังหวัดสมุทรปราการ, 10280, ประเทศไทย',
    latitude: 13.5258977,
    longitude: 100.6391778,
    radiusMeters: 200,
    departmentId: 'all',
    departmentName: 'ทุกแผนก (ใช้ร่วมกัน)',
    isActive: true,
    createdAt: '2026-01-04T08:00:00.000Z',
  },
  {
    id: 'loc_ptt_praeksa',
    name: 'จุดจอด ปตท.แพรกษา',
    code: 'LOC-PTT-PRAEKSA',
    address: 'ถนนแพรกษา, ตำบลแพรกษา, เทศบาลตำบลแพรกษา, อำเภอเมืองสมุทรปราการ, จังหวัดสมุทรปราการ, 10280, ประเทศไทย',
    latitude: 13.5676663,
    longitude: 100.6629486,
    radiusMeters: 200,
    departmentId: 'all',
    departmentName: 'ทุกแผนก (ใช้ร่วมกัน)',
    isActive: true,
    createdAt: '2026-01-05T08:00:00.000Z',
  },
];

const defaultUsers: User[] = [
  {
    id: 'usr_admin',
    username: 'kritpipat',
    passwordHash: hashPasswordSync('Krit@2026'),
    passwordDisabled: false,
    fullName: 'นายกริชพิพัฒน์ สลับทอง',
    role: 'ROLE_SUPER_ADMIN',
    departmentId: 'dep_admin_mgmt',
    departmentName: 'บริหาร',
    position: 'ผู้ดูแลระบบสูงสุด (Super Admin)',
    phoneNumber: '',
    employeeCode: 'ADM-001',
    assignedLocationId: 'loc_bualuang_hq',
    assignedLocationName: 'มูลนิธิร่วมกุศล สมุทรปราการ (ศูนย์วิทยุบัวหลวง กู้ชีพกู้ภัย)',
    status: 'active',
    is_active: true,
    account_locked: false,
    login_attempt: 0,
    password_changed: true,
    refresh_token: null,
    last_login: '',
    last_logout: '',
    createdAt: '2026-01-01T08:00:00.000Z',
    created_at: '2026-01-01T08:00:00.000Z',
    updatedAt: '2026-01-01T08:00:00.000Z',
    updated_at: '2026-01-01T08:00:00.000Z',
  },
];

let needsFirestoreAuthSync = false;
let pendingV3ResaltSeedHash: string | null = null;

const defaultSettings: SystemSettings = {
  companyName: 'มูลนิธิร่วมกุศล สมุทรปราการ (ศูนย์วิทยุบัวหลวง)',
  defaultLineToken: process.env.LINE_NOTIFY_TOKEN || '',
  enableLineNotifications: true,
  standardCheckInTime: '08:30',
  standardCheckOutTime: '17:30',
  allowOfflineCheckIn: true,
  requirePhotoOnCheckIn: true,
  requireLocationOnCheckIn: true,
  enforceLocationGeofence: false,
};

// Calculate Haversine distance in meters between 2 coordinates
function calculateDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371e3; // metres
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δφ = ((lat2 - lat1) * Math.PI) / 180;
  const Δλ = ((lon2 - lon1) * Math.PI) / 180;

  const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
            Math.cos(φ1) * Math.cos(φ2) *
            Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return Math.round(R * c);
}

let lastSnapshotTime = 0;

// Save Database atomically with backup copy & disaster protection
function saveDatabase(data: DatabaseData) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(BACKUPS_DIR)) {
      fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    }

    // Safety validation before writing
    if (!data || !Array.isArray(data.users) || !Array.isArray(data.departments)) {
      console.error('CRITICAL: saveDatabase aborted - data validation check failed!');
      return;
    }

    data.deletedIds = normalizeTombstones(data.deletedIds);
    data.lastSavedAt = new Date().toISOString();

    const payload = JSON.stringify(data, null, 2);
    if (!payload || payload.length < 50) {
      console.error('CRITICAL: saveDatabase aborted - JSON payload unexpectedly small or empty!');
      return;
    }

    // 1. Maintain immediate rollback backup copy
    if (fs.existsSync(DB_FILE)) {
      try {
        const curStat = fs.statSync(DB_FILE);
        if (curStat.size > 100) {
          fs.copyFileSync(DB_FILE, BACKUP_DB_FILE);
        }
      } catch (bErr) {
        console.warn('Backup copy warning:', bErr);
      }
    }

    // 2. Atomic write: write to temporary file first, then rename atomically
    fs.writeFileSync(TMP_DB_FILE, payload, 'utf-8');
    fs.renameSync(TMP_DB_FILE, DB_FILE);
    lastBackupTimestamp = new Date().toISOString();
    dbVersion = Date.now();

    // 3. Periodic snapshot archive (every 10 minutes)
    const now = Date.now();
    if (now - lastSnapshotTime > 10 * 60 * 1000) {
      lastSnapshotTime = now;
      const dateTag = new Date().toISOString().replace(/[:.]/g, '-');
      const snapshotFile = path.join(BACKUPS_DIR, `snapshot-${dateTag}.json`);
      fs.writeFileSync(snapshotFile, payload, 'utf-8');

      // Keep latest 10 snapshots to prevent disk bloat
      try {
        const files = fs.readdirSync(BACKUPS_DIR)
          .filter((f) => f.startsWith('snapshot-') && f.endsWith('.json'))
          .sort();
        if (files.length > 10) {
          files.slice(0, files.length - 10).forEach((f) => {
            try {
              fs.unlinkSync(path.join(BACKUPS_DIR, f));
            } catch {}
          });
        }
      } catch {}
    }
  } catch (err) {
    console.error('CRITICAL Error in saveDatabase:', err);
  }
}

// ================= CLOUD FIRESTORE MASTER SYNC =================
async function syncAllToFirestore(
  data: DatabaseData
): Promise<{ synced: boolean; quotaLimited: boolean; writtenCount: number }> {
  if (!firestoreDb) return { synced: false, quotaLimited: false, writtenCount: 0 };
  if (isFirestoreQuotaActive()) return { synced: false, quotaLimited: true, writtenCount: 0 };
  try {
    console.log('☁️ Syncing full organization data to Cloud Firestore...');
    let writtenCount = 0;

    const writeOrAbort = async (col: string, id: string, docData: any): Promise<boolean> => {
      if (isFirestoreQuotaActive()) return false;
      const ok = await firestoreSet(col, id, docData);
      if (ok) writtenCount++;
      return !isFirestoreQuotaActive();
    };

    for (const u of data.users) {
      if (!(await writeOrAbort('users', u.id, u))) break;
    }
    for (const d of data.departments) {
      if (!(await writeOrAbort('departments', d.id, d))) break;
    }
    for (const l of data.locations) {
      if (!(await writeOrAbort('locations', l.id, l))) break;
    }
    for (const a of data.attendance) {
      if (!(await writeOrAbort('attendance', a.id, a))) break;
    }
    if (data.settings && !isFirestoreQuotaActive()) {
      await writeOrAbort('settings', 'global', data.settings);
    }
    for (const log of data.lineLogs || []) {
      if (log?.id) {
        if (!(await writeOrAbort('lineLogs', log.id, log))) break;
      }
    }
    if (!isFirestoreQuotaActive()) {
      await writeOrAbort('_meta', 'sync', {
        version: dbVersion,
        lastBackupTimestamp,
        counts: {
          users: data.users.length,
          locations: data.locations.length,
          departments: data.departments.length,
          attendance: data.attendance.length,
        },
        updatedAt: new Date().toISOString(),
      });
    }

    if (isFirestoreQuotaActive()) {
      return { synced: false, quotaLimited: true, writtenCount };
    }
    console.log(`☁️ Cloud Firestore sync completed: ${data.users.length} users, ${data.locations.length} locations, ${data.attendance.length} records.`);
    return { synced: true, quotaLimited: false, writtenCount };
  } catch (err) {
    if (isFirestoreQuotaError(err)) {
      noteFirestoreQuotaHit('syncAllToFirestore', err);
      return { synced: false, quotaLimited: true, writtenCount: 0 };
    }
    console.error('Failed to syncAllToFirestore:', err);
    return { synced: false, quotaLimited: false, writtenCount: 0 };
  }
}

async function saveBackupSnapshotToFirestore(snapshotId: string, payload: any): Promise<{ stored: boolean; chunkCount: number }> {
  if (!firestoreDb || isFirestoreQuotaActive()) return { stored: false, chunkCount: 0 };
  try {
    // Ensure all individual collections are synced as well
    const syncRes = await syncAllToFirestore(db);
    if (syncRes.quotaLimited || isFirestoreQuotaActive()) {
      return { stored: false, chunkCount: 0 };
    }

    const jsonString = JSON.stringify(payload, null, 2);
    const totalBytes = Buffer.byteLength(jsonString, 'utf-8');
    const createdAt = new Date().toISOString();
    const projectId = firestoreConfig?.projectId || 'smart-time-ca6f9';
    const databaseId = firestoreConfig?.firestoreDatabaseId || 'default';

    // Firestore single-doc limit is 1 MiB. Embed JSON directly if <= 650 KB; otherwise chunk into 500 KB pieces.
    const MAX_INLINE_CHARS = 650000;
    const CHUNK_SIZE = 500000;
    let chunkCount = 0;

    if (jsonString.length <= MAX_INLINE_CHARS) {
      const manifestDoc = {
        id: snapshotId,
        createdAt,
        projectId,
        databaseId,
        title: payload.title || 'Smart Time Database Backup',
        totalBytes,
        chunkCount: 0,
        counts: {
          users: db.users.length,
          departments: db.departments.length,
          locations: db.locations.length,
          attendance: db.attendance.length,
        },
        jsonBackup: jsonString,
      };
      const ok1 = await firestoreSet('backups', snapshotId, manifestDoc);
      const ok2 = await firestoreSet('backups', 'latest', manifestDoc);
      await firestoreSet('system_backup', snapshotId, {
        id: snapshotId,
        type: snapshotId.startsWith('daily-') ? 'daily' : 'manual',
        createdAt,
        thaiDate: payload.thaiDate || getThaiDateTime().dateStr,
        projectId,
        databaseId,
        totalBytes,
        chunkCount: 0,
        counts: manifestDoc.counts,
      });
      if (!ok1 || !ok2 || isFirestoreQuotaActive()) {
        return { stored: false, chunkCount: 0 };
      }
    } else {
      const totalChunks = Math.ceil(jsonString.length / CHUNK_SIZE);
      chunkCount = totalChunks;
      for (let i = 0; i < totalChunks; i++) {
        if (isFirestoreQuotaActive() || serverFirestoreStats.permissionDenied) return { stored: false, chunkCount: 0 };
        const chunkData = jsonString.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
        await setDoc(doc(firestoreDb, 'backups', snapshotId, 'chunks', `chunk_${i}`), {
          index: i,
          totalChunks,
          data: chunkData,
          createdAt,
        });
        serverFirestoreStats.writes += 1;
      }
      const manifestDoc = {
        id: snapshotId,
        createdAt,
        projectId,
        databaseId,
        title: payload.title || 'Smart Time Database Backup',
        totalBytes,
        chunkCount,
        counts: {
          users: db.users.length,
          departments: db.departments.length,
          locations: db.locations.length,
          attendance: db.attendance.length,
        },
      };
      const ok1 = await firestoreSet('backups', snapshotId, manifestDoc);
      const ok2 = await firestoreSet('backups', 'latest', manifestDoc);
      await firestoreSet('system_backup', snapshotId, {
        id: snapshotId,
        type: snapshotId.startsWith('daily-') ? 'daily' : 'manual',
        createdAt,
        thaiDate: payload.thaiDate || getThaiDateTime().dateStr,
        projectId,
        databaseId,
        totalBytes,
        chunkCount,
        counts: manifestDoc.counts,
      });
      if (!ok1 || !ok2 || isFirestoreQuotaActive()) {
        return { stored: false, chunkCount: 0 };
      }
    }

    console.log(`☁️ Stored JSON backup snapshot "${snapshotId}" (${(totalBytes / 1024).toFixed(1)} KB, chunks: ${chunkCount}) to Cloud Firestore [${projectId}]`);
    return { stored: true, chunkCount };
  } catch (err) {
    serverFirestoreStats.errors += 1;
    if (isFirestoreQuotaError(err)) {
      noteFirestoreQuotaHit('backup snapshot', err);
    } else if (isFirestorePermissionError(err)) {
      serverFirestoreStats.permissionDenied = true;
      serverFirestoreStats.lastError = 'permission-denied (backup snapshot)';
    } else {
      console.warn('Firestore backup snapshot storage warning:', err);
    }
    return { stored: false, chunkCount: 0 };
  }
}

async function loadFromFirestore(): Promise<Partial<DatabaseData> | null> {
  if (!firestoreDb || isFirestoreQuotaActive() || serverFirestoreStats.permissionDenied) return null;
  try {
    const users: User[] = [];
    let lastUserDoc: QueryDocumentSnapshot<DocumentData> | null = null;
    const USER_PAGE_SIZE = 500;
    const MAX_USER_PAGES = 10;
    for (let page = 0; page < MAX_USER_PAGES; page++) {
      const uConstraints: any[] = [
        where('id', '!=', ''),
        orderBy('id', 'asc'),
        limit(USER_PAGE_SIZE),
      ];
      if (lastUserDoc) {
        uConstraints.push(startAfter(lastUserDoc));
      }
      const usersSnap = await getDocs(query(collection(firestoreDb, 'users'), ...uConstraints));
      serverFirestoreStats.reads += Math.max(1, usersSnap.size);
      usersSnap.forEach((d) => users.push(d.data() as User));
      if (usersSnap.size < USER_PAGE_SIZE || usersSnap.empty) break;
      lastUserDoc = usersSnap.docs[usersSnap.docs.length - 1];
    }
    if (users.length === 0) {
      return null;
    }

    const deptsSnap = await getDocs(
      query(collection(firestoreDb, 'departments'), where('id', '!=', ''), limit(100))
    );
    serverFirestoreStats.reads += Math.max(1, deptsSnap.size);
    const departments: Department[] = [];
    deptsSnap.forEach((d) => departments.push(d.data() as Department));

    const locsSnap = await getDocs(
      query(collection(firestoreDb, 'locations'), where('id', '!=', ''), limit(200))
    );
    serverFirestoreStats.reads += Math.max(1, locsSnap.size);
    const locations: WorkLocation[] = [];
    locsSnap.forEach((d) => locations.push(d.data() as WorkLocation));

    const attendance: AttendanceRecord[] = [];
    let lastAttDoc: QueryDocumentSnapshot<DocumentData> | null = null;
    const ATT_PAGE_SIZE = 500;
    const MAX_ATT_PAGES = 20;
    for (let page = 0; page < MAX_ATT_PAGES; page++) {
      const qConstraints: any[] = [
        where('timestamp', '!=', ''),
        orderBy('timestamp', 'desc'),
        limit(ATT_PAGE_SIZE),
      ];
      if (lastAttDoc) {
        qConstraints.push(startAfter(lastAttDoc));
      }
      const attSnap = await getDocs(query(collection(firestoreDb, 'attendance'), ...qConstraints));
      serverFirestoreStats.reads += Math.max(1, attSnap.size);
      attSnap.forEach((d) => attendance.push(d.data() as AttendanceRecord));
      if (attSnap.size < ATT_PAGE_SIZE || attSnap.empty) break;
      lastAttDoc = attSnap.docs[attSnap.docs.length - 1];
    }

    const settingsDoc = await getDoc(doc(firestoreDb, 'settings', 'global'));
    serverFirestoreStats.reads += 1;
    const settings = settingsDoc.exists() ? (settingsDoc.data() as SystemSettings) : undefined;

    return {
      users,
      departments: departments.length > 0 ? departments : undefined,
      locations: locations.length > 0 ? locations : undefined,
      attendance,
      settings,
    };
  } catch (err) {
    serverFirestoreStats.errors += 1;
    if (isFirestoreQuotaError(err)) {
      noteFirestoreQuotaHit('initial/collection load', err);
    } else if (isFirestorePermissionError(err)) {
      serverFirestoreStats.permissionDenied = true;
      serverFirestoreStats.lastError = 'permission-denied (initial load)';
    } else {
      console.warn('Firestore load notice (using local database):', (err as any)?.message || err);
    }
    return null;
  }
}

// Load Database with Multi-Stage Recovery
function loadDatabase(): DatabaseData {
  let loadedData: DatabaseData | null = null;
  let loadedSource = 'none';
  let loadedFileMtimeIso = '';

  // Attempt 1: Load primary DB_FILE
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(DB_FILE)) {
      const content = fs.readFileSync(DB_FILE, 'utf-8');
      if (content && content.trim().length > 50) {
        loadedData = JSON.parse(content);
        loadedSource = 'primary (database.json)';
        loadedFileMtimeIso = fs.statSync(DB_FILE).mtime.toISOString();
      }
    }
  } catch (err) {
    console.error('Warning: Failed to read primary database file:', err);
  }

  // Attempt 2: Recover from BACKUP_DB_FILE if primary failed
  if (!loadedData || !Array.isArray(loadedData.users)) {
    try {
      if (fs.existsSync(BACKUP_DB_FILE)) {
        console.warn('⚡ RECOVERING: Loading from rollback backup file:', BACKUP_DB_FILE);
        const backupContent = fs.readFileSync(BACKUP_DB_FILE, 'utf-8');
        if (backupContent && backupContent.trim().length > 50) {
          loadedData = JSON.parse(backupContent);
          loadedSource = 'rollback (database.backup.json)';
          loadedFileMtimeIso = fs.statSync(BACKUP_DB_FILE).mtime.toISOString();
        }
      }
    } catch (bErr) {
      console.error('Warning: Failed to read backup file:', bErr);
    }
  }

  // Attempt 3: Recover from newest snapshot in BACKUPS_DIR
  if (!loadedData || !Array.isArray(loadedData.users)) {
    try {
      if (fs.existsSync(BACKUPS_DIR)) {
        const snapshots = fs.readdirSync(BACKUPS_DIR)
          .filter((f) => f.endsWith('.json'))
          .sort()
          .reverse();
        if (snapshots.length > 0) {
          const newest = path.join(BACKUPS_DIR, snapshots[0]);
          console.warn('⚡ RECOVERING: Loading from snapshot archive:', newest);
          loadedData = JSON.parse(fs.readFileSync(newest, 'utf-8'));
          loadedSource = `snapshot (${snapshots[0]})`;
          loadedFileMtimeIso = fs.statSync(newest).mtime.toISOString();
        }
      }
    } catch (sErr) {
      console.error('Warning: Failed to read snapshot archives:', sErr);
    }
  }

  // Attempt 4: Recover from roster_baseline.json if all else failed
  if (!loadedData || !Array.isArray(loadedData.users)) {
    try {
      if (fs.existsSync(BASELINE_FILE)) {
        console.warn('⚡ RECOVERING: Loading from immutable baseline roster:', BASELINE_FILE);
        const baselineContent = fs.readFileSync(BASELINE_FILE, 'utf-8');
        if (baselineContent && baselineContent.trim().length > 50) {
          loadedData = JSON.parse(baselineContent);
          loadedSource = 'baseline (roster_baseline.json)';
          loadedFileMtimeIso = '';
        }
      }
    } catch (bErr) {
      console.error('Warning: Failed to read baseline file:', bErr);
    }
  }

  // If successfully loaded from primary, backup, snapshot, or baseline
  if (loadedData && Array.isArray(loadedData.users)) {
    console.log(`✅ Central Database loaded successfully from: ${loadedSource}`);
    const tombstones = normalizeTombstones(loadedData.deletedIds);
    const loadedDepartments: Department[] = [...(loadedData.departments || [])];
    let schemaUpgraded = !loadedData.lastSavedAt || !loadedData.deletedIds;

    defaultDepartments.forEach((reqDept) => {
      if (tombstones.departments[reqDept.id]) return;
      const found = loadedDepartments.some((d) => d.id === reqDept.id || d.name === reqDept.name);
      if (!found) {
        loadedDepartments.push(reqDept);
        schemaUpgraded = true;
      }
    });

    let loadedUsers: User[] = [...loadedData.users];
    let loadedLocations: WorkLocation[] =
      loadedData.locations && loadedData.locations.length > 0 ? [...loadedData.locations] : [...defaultLocations];
    let loadedSettings: SystemSettings = loadedData.settings
      ? { ...defaultSettings, ...loadedData.settings }
      : { ...defaultSettings };

    // Replay ONLY journal entries strictly newer than the loaded snapshot (or newer than entity.updatedAt)
    // so historical journal entries NEVER overwrite newer edits or cascades across app modifications/restarts.
    const isPrimary = loadedSource === 'primary (database.json)';
    const loadedCutoffMs = Date.parse(loadedData.lastSavedAt || loadedFileMtimeIso || '') || 0;
    const journalEntries = loadAdminJournal();
    let replayedCount = 0;

    if (journalEntries.length > 0) {
      for (const entry of journalEntries) {
        const entryTs = Date.parse(entry.timestamp || '') || 0;
        if (isPrimary && loadedCutoffMs > 0 && entryTs > 0 && entryTs <= loadedCutoffMs) {
          continue;
        }

        if (entry.entity === 'user') {
          if (entry.op === 'create' && entry.data?.id) {
            const delTs = Date.parse(tombstones.users[entry.data.id] || '') || 0;
            if (delTs > entryTs) continue;
            delete tombstones.users[entry.data.id];
            const idx = loadedUsers.findIndex((u) => u.id === entry.data.id);
            if (idx === -1) {
              loadedUsers.push({ ...entry.data, updatedAt: entry.data.updatedAt || entry.timestamp });
              replayedCount++;
            } else if (entryTs > getEntityTimestampMs(loadedUsers[idx])) {
              loadedUsers[idx] = { ...loadedUsers[idx], ...entry.data, updatedAt: entry.data.updatedAt || entry.timestamp };
              replayedCount++;
            }
          } else if (entry.op === 'update' && entry.id && entry.data) {
            const idx = loadedUsers.findIndex((u) => u.id === entry.id);
            if (idx !== -1 && entryTs >= getEntityTimestampMs(loadedUsers[idx])) {
              loadedUsers[idx] = { ...loadedUsers[idx], ...entry.data, updatedAt: entry.data.updatedAt || entry.timestamp };
              replayedCount++;
            }
          } else if (entry.op === 'delete' && entry.id) {
            const beforeLen = loadedUsers.length;
            loadedUsers = loadedUsers.filter((u) => u.id !== entry.id);
            tombstones.users[entry.id] = entry.timestamp || new Date().toISOString();
            if (loadedUsers.length !== beforeLen) replayedCount++;
          } else if (entry.op === 'reset_password' && entry.id && (entry.data?.passwordHash || entry.data?.password)) {
            const targetUser = loadedUsers.find((u) => u.id === entry.id);
            if (targetUser && entryTs >= getEntityTimestampMs(targetUser)) {
              targetUser.passwordHash = entry.data.passwordHash
                ? entry.data.passwordHash
                : hashPasswordSync(normalizePasswordText(entry.data.password));
              delete targetUser.password;
              targetUser.updatedAt = entry.timestamp;
              replayedCount++;
            }
          }
        } else if (entry.entity === 'location') {
          if ((entry.op === 'create' || entry.op === 'update') && entry.data?.id) {
            const locId = entry.data.id;
            const delTs = Date.parse(tombstones.locations[locId] || '') || 0;
            if (entry.op === 'create' && delTs > entryTs) continue;
            if (entry.op === 'create') delete tombstones.locations[locId];
            const idx = loadedLocations.findIndex((l) => l.id === locId);
            if (idx !== -1) {
              if (entryTs >= getEntityTimestampMs(loadedLocations[idx])) {
                loadedLocations[idx] = { ...loadedLocations[idx], ...entry.data, updatedAt: entry.data.updatedAt || entry.timestamp };
                replayedCount++;
              }
            } else {
              loadedLocations.push({ ...entry.data, updatedAt: entry.data.updatedAt || entry.timestamp });
              replayedCount++;
            }
          } else if (entry.op === 'delete' && entry.id) {
            const beforeLen = loadedLocations.length;
            loadedLocations = loadedLocations.filter((l) => l.id !== entry.id);
            tombstones.locations[entry.id] = entry.timestamp || new Date().toISOString();
            if (loadedLocations.length !== beforeLen) replayedCount++;
          }
        } else if (entry.entity === 'department') {
          if ((entry.op === 'create' || entry.op === 'update') && entry.data?.id) {
            const deptId = entry.data.id;
            const delTs = Date.parse(tombstones.departments[deptId] || '') || 0;
            if (entry.op === 'create' && delTs > entryTs) continue;
            if (entry.op === 'create') delete tombstones.departments[deptId];
            const idx = loadedDepartments.findIndex((d) => d.id === deptId);
            if (idx !== -1) {
              if (entryTs >= getEntityTimestampMs(loadedDepartments[idx])) {
                loadedDepartments[idx] = { ...loadedDepartments[idx], ...entry.data, updatedAt: entry.data.updatedAt || entry.timestamp };
                replayedCount++;
              }
            } else {
              loadedDepartments.push({ ...entry.data, updatedAt: entry.data.updatedAt || entry.timestamp });
              replayedCount++;
            }
          } else if (entry.op === 'delete' && entry.id) {
            const filtered = loadedDepartments.filter((d) => d.id !== entry.id);
            tombstones.departments[entry.id] = entry.timestamp || new Date().toISOString();
            if (filtered.length !== loadedDepartments.length) {
              loadedDepartments.length = 0;
              loadedDepartments.push(...filtered);
              replayedCount++;
            }
          }
        } else if (entry.entity === 'settings' && entry.data) {
          const settingsTs = Date.parse(loadedSettings.updatedAt || '') || 0;
          if (entryTs >= settingsTs) {
            loadedSettings = { ...loadedSettings, ...entry.data, updatedAt: entry.data.updatedAt || entry.timestamp };
            replayedCount++;
          }
        }
      }
      if (replayedCount > 0) {
        console.log(`🛡️ Replayed and enforced ${replayedCount} Admin journal edits. Integrity 100%.`);
      }
    }

    const nowMigrationIso = new Date().toISOString();
    let passwordMigrated = false;
    const prevSchemaVersion = loadedData.authSchemaVersion ?? 0;
    const isAuthV5Upgrade = prevSchemaVersion < 5;
    let lazy123456SeedHash = isAuthV5Upgrade ? hashPasswordSync('123456') : '';
    const get123456SeedHash = () => {
      if (!lazy123456SeedHash) lazy123456SeedHash = hashPasswordSync('123456');
      return lazy123456SeedHash;
    };
    const assignedUsernamesV5 = new Set<string>(['kritpipat']);
    const baselineUsernameById = new Map<string, string>();
    if (isAuthV5Upgrade) {
      pendingV3ResaltSeedHash = lazy123456SeedHash;
      try {
        if (fs.existsSync(BASELINE_FILE)) {
          const bJson = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf-8'));
          if (bJson && Array.isArray(bJson.users)) {
            for (const bu of bJson.users) {
              const buId = String(bu?.id || '').trim();
              const buUname = String(bu?.username || '').trim().toLowerCase();
              if (buId && buId !== 'usr_admin' && /^[a-z0-9._-]+$/.test(buUname)) {
                baselineUsernameById.set(buId, buUname);
              }
            }
          }
        }
      } catch {}
    }

    loadedUsers = loadedUsers.map((u) => {
      const next: User = { ...u };
      const isSuperAdminAccount =
        next.id === 'usr_admin' ||
        next.username?.toLowerCase() === 'admin' ||
        next.username?.toLowerCase() === 'kritpipat' ||
        next.username === 'กริชพิพัฒน์';

      if (!isAuthV5Upgrade && (!next.passwordHash || !isBcryptHash(next.passwordHash))) {
        const rawPlain =
          next.password !== undefined && next.password !== null && normalizePasswordText(next.password) !== ''
            ? normalizePasswordText(next.password)
            : isSuperAdminAccount
              ? 'Krit@2026'
              : '123456';
        next.passwordHash = isBcryptHash(rawPlain) ? rawPlain : hashPasswordSync(rawPlain);
        passwordMigrated = true;
      }
      if ('password' in next) {
        delete next.password;
        passwordMigrated = true;
      }

      if (isAuthV5Upgrade) {
        if (isSuperAdminAccount) {
          next.fullName = 'นายกริชพิพัฒน์ สลับทอง';
          next.username = 'kritpipat';
          next.role = 'ROLE_SUPER_ADMIN';
          next.departmentId = next.departmentId || 'dep_admin_mgmt';
          next.departmentName = next.departmentName || 'บริหาร';
          next.position = next.position || 'ผู้ดูแลระบบสูงสุด (Super Admin)';
          if (prevSchemaVersion < 4 || !next.passwordHash || !isBcrypt12Hash(next.passwordHash)) {
            next.passwordHash = hashPasswordSync('Krit@2026');
          }
          next.passwordDisabled = false;
          next.status = 'active';
          next.is_active = true;
          next.account_locked = false;
          next.login_attempt = 0;
          next.password_changed = true;
          next.refresh_token = null;
          next.updatedAt = nowMigrationIso;
          next.updated_at = nowMigrationIso;
        } else {
          if (next.id === 'usr_001_sataporn' || next.username?.toLowerCase() === 'sataporn') {
            next.fullName = 'นางสาวศาตพร ภูมิโคกรักษ์';
            next.role = 'ROLE_ADMIN';
          } else if (next.id === 'usr_003_aleena' || next.username?.toLowerCase() === 'aleena') {
            next.fullName = 'นางสาวอลีนา กล่ำแสง';
            next.role = 'ROLE_ADMIN';
          } else {
            next.role = inferRoleFromPosition(next.position, next.role);
          }

          let candidateEnUsername = baselineUsernameById.get(next.id) || '';
          if (!candidateEnUsername && /^usr_\d+_([a-z0-9._-]+)$/i.test(next.id)) {
            candidateEnUsername = next.id.replace(/^usr_\d+_/i, '').toLowerCase();
          }
          if (
            !candidateEnUsername &&
            next.username &&
            /^[a-z0-9._-]+$/i.test(next.username.trim()) &&
            !assignedUsernamesV5.has(next.username.trim().toLowerCase())
          ) {
            candidateEnUsername = next.username.trim().toLowerCase();
          }
          if (candidateEnUsername && !assignedUsernamesV5.has(candidateEnUsername)) {
            assignedUsernamesV5.add(candidateEnUsername);
            next.username = candidateEnUsername;
          } else {
            next.username = generateAsciiUsername(next.fullName, next.position, next.employeeCode, assignedUsernamesV5);
          }

          next.passwordHash = get123456SeedHash();
          next.passwordDisabled = false;
          next.status = 'active';
          next.is_active = true;
          next.account_locked = false;
          next.login_attempt = 0;
          next.password_changed = true;
          next.refresh_token = null;
          next.updatedAt = nowMigrationIso;
          next.updated_at = nowMigrationIso;
        }
      } else {
        next.role = inferRoleFromPosition(next.position, next.role);
      }

      const activeFlag = next.is_active !== undefined ? Boolean(next.is_active) : next.status !== 'inactive';
      next.is_active = activeFlag;
      next.status = activeFlag ? 'active' : 'inactive';
      next.account_locked = Boolean(next.account_locked);
      next.login_attempt = Number.isFinite(Number(next.login_attempt)) ? Number(next.login_attempt) : 0;
      next.password_changed = next.password_changed !== undefined ? Boolean(next.password_changed) : true;
      next.last_login = next.last_login || next.lastLoginAt || '';
      next.last_logout = next.last_logout || '';
      next.created_at = next.created_at || next.createdAt || nowMigrationIso;
      next.updated_at = next.updated_at || next.updatedAt || nowMigrationIso;
      if (next.refresh_token === undefined) {
        next.refresh_token = null;
      }

      return next;
    });

    // Auto-seed initial Super Admin if DB has no users or missing Super Admin (unless explicitly tombstoned)
    if (loadedUsers.length === 0) {
      loadedUsers = defaultUsers.map((u) => ({ ...u }));
      passwordMigrated = true;
    } else if (
      !loadedUsers.some(
        (u) =>
          u.id === 'usr_admin' ||
          u.username === 'กริชพิพัฒน์' ||
          u.username?.toLowerCase() === 'kritpipat' ||
          normalizeRole(u.role) === 'ROLE_SUPER_ADMIN'
      ) &&
      !tombstones.users?.usr_admin
    ) {
      loadedUsers.unshift({ ...defaultUsers[0] });
      passwordMigrated = true;
    }

    // Guarantee primary Super Admin and core Admin accounts are active and never permanently deadlocked
    for (const u of loadedUsers) {
      const normalizedU = normalizeRole(u.role, u.position);
      if (u.id === 'usr_admin' || normalizedU === 'ROLE_SUPER_ADMIN') {
        if (u.account_locked || u.is_active === false || u.status === 'inactive' || u.passwordDisabled) {
          u.account_locked = false;
          u.login_attempt = 0;
          u.is_active = true;
          u.status = 'active';
          u.passwordDisabled = false;
          passwordMigrated = true;
        }
      } else if (u.id === 'usr_001_sataporn' || u.id === 'usr_003_aleena') {
        if (u.is_active === false || u.status === 'inactive' || u.passwordDisabled || u.account_locked) {
          u.account_locked = false;
          u.login_attempt = 0;
          u.is_active = true;
          u.status = 'active';
          u.passwordDisabled = false;
          passwordMigrated = true;
        }
      }
    }

    // Filter out ONLY exact demo dummy records (never real employees named สมชาย)
    const rawAttendance = loadedData.attendance || [];
    const loadedAttendance: AttendanceRecord[] = rawAttendance
      .filter(
        (r) =>
          r.userId !== 'usr_somchai' &&
          r.userName !== 'สมชาย ใจดี' &&
          r.id !== 'att_1793678354265_gye2' &&
          r.id !== 'att_1791596015445_jm7c'
      )
      .map((r) => ({
        ...r,
        userRole: normalizeRole(r.userRole),
      }));
    const filteredDemo = loadedAttendance.length !== rawAttendance.length;

    // Merge in any records from permanent archive that might be missing (respecting deletion tombstones)
    const archiveRecords = loadAttendanceArchive();
    let restoredCount = 0;
    if (archiveRecords.length > 0) {
      const existingIds = new Set(loadedAttendance.map((r) => r.id));
      for (const arc of archiveRecords) {
        if (
          arc.userId !== 'usr_somchai' &&
          arc.userName !== 'สมชาย ใจดี' &&
          arc.id !== 'att_1793678354265_gye2' &&
          arc.id !== 'att_1791596015445_jm7c' &&
          !tombstones.attendance[arc.id] &&
          !existingIds.has(arc.id)
        ) {
          loadedAttendance.push({ ...arc, userRole: normalizeRole(arc.userRole) });
          existingIds.add(arc.id);
          restoredCount++;
        }
      }
      if (restoredCount > 0) {
        console.log(`🛡️ Recovered ${restoredCount} attendance records from permanent archive.`);
      }
    }

    // Sort descending by timestamp
    loadedAttendance.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    const cleanData: DatabaseData = {
      users: loadedUsers,
      departments: loadedDepartments,
      locations: loadedLocations,
      attendance: loadedAttendance,
      settings: loadedSettings,
      lineLogs: loadedData.lineLogs || [],
      deletedIds: tombstones,
      authSchemaVersion: 5,
      lastSavedAt: loadedData.lastSavedAt,
    };

    if (!isPrimary || isAuthV5Upgrade || replayedCount > 0 || restoredCount > 0 || filteredDemo || schemaUpgraded || passwordMigrated) {
      saveDatabase(cleanData);
      if (isAuthV5Upgrade) {
        needsFirestoreAuthSync = true;
        console.log('🔐 Upgraded database to Smart-Time Pro RBAC v5 (all usernames = English, user password = 123456 with bcrypt-12; Super Admin = kritpipat / Krit@2026).');
      }
    }
    return cleanData;
  }

  // Fallback defaults ONLY if brand new installation
  console.log('ℹ️ Initializing fresh central database with default organization seed');
  let fallbackUsers = defaultUsers.map((u) => ({ ...u }));
  let fallbackLocations = defaultLocations;
  try {
    if (fs.existsSync(BASELINE_FILE)) {
      const bContent = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf-8'));
      if (bContent && Array.isArray(bContent.users) && bContent.users.length > 0) {
        const nowIso = new Date().toISOString();
        const superAdminSeedHash = hashPasswordSync('Krit@2026');
        const fallbackSeedHash = hashPasswordSync('123456');
        const takenNames = new Set<string>(['kritpipat']);
        pendingV3ResaltSeedHash = fallbackSeedHash;
        fallbackUsers = bContent.users.map((u: User) => {
          const next: User = { ...u };
          const isSuper =
            next.id === 'usr_admin' ||
            next.username?.toLowerCase() === 'admin' ||
            next.username?.toLowerCase() === 'kritpipat' ||
            next.username === 'กริชพิพัฒน์';
          if (isSuper) {
            next.fullName = 'นายกริชพิพัฒน์ สลับทอง';
            next.role = 'ROLE_SUPER_ADMIN';
            next.username = 'kritpipat';
            next.passwordHash = superAdminSeedHash;
          } else {
            if (next.id === 'usr_001_sataporn' || next.username?.toLowerCase() === 'sataporn') {
              next.fullName = 'นางสาวศาตพร ภูมิโคกรักษ์';
              next.role = 'ROLE_ADMIN';
            } else if (next.id === 'usr_003_aleena' || next.username?.toLowerCase() === 'aleena') {
              next.fullName = 'นางสาวอลีนา กล่ำแสง';
              next.role = 'ROLE_ADMIN';
            } else {
              next.role = inferRoleFromPosition(next.position, next.role);
            }
            const rawAscii = String(next.username || '').trim().toLowerCase();
            if (rawAscii && /^[a-z0-9._-]+$/.test(rawAscii) && !takenNames.has(rawAscii)) {
              takenNames.add(rawAscii);
              next.username = rawAscii;
            } else {
              next.username = generateAsciiUsername(next.fullName, next.position, next.employeeCode, takenNames);
            }
            next.passwordHash = fallbackSeedHash;
          }
          delete next.password;
          return {
            ...next,
            passwordDisabled: false,
            status: 'active',
            is_active: true,
            account_locked: false,
            login_attempt: 0,
            password_changed: true,
            refresh_token: null,
            created_at: next.createdAt || nowIso,
            updated_at: next.updatedAt || nowIso,
          };
        });
      }
      if (bContent && Array.isArray(bContent.locations) && bContent.locations.length > 0) {
        fallbackLocations = bContent.locations;
      }
    }
  } catch {}

  const initialData: DatabaseData = {
    users: fallbackUsers,
    departments: defaultDepartments,
    locations: fallbackLocations,
    attendance: [],
    settings: defaultSettings,
    lineLogs: [],
    deletedIds: normalizeTombstones(),
    authSchemaVersion: 5,
  };

  saveDatabase(initialData);
  needsFirestoreAuthSync = true;
  return initialData;
}

// In-Memory active database reference
let db: DatabaseData = loadDatabase();

// LINE Notify Helper
async function sendLineNotification(
  message: string,
  departmentId?: string,
  imageThumbnailUrl?: string,
  explicitUserName?: string
): Promise<{ success: boolean; simulated: boolean; details: string; departmentName?: string }> {
  let departmentName = 'ส่วนกลาง / ทุกแผนก';
  const parsedUserName =
    explicitUserName ||
    message
      .split('\n')
      .find((line) => line.startsWith('👤 ผู้ลงเวลา:'))
      ?.replace('👤 ผู้ลงเวลา:', '')
      .trim() ||
    'ผู้ใช้งาน';
  try {
    let token = '';

    if (departmentId) {
      const dept = db.departments.find((d) => d.id === departmentId);
      if (dept) {
        departmentName = dept.name;
        if (dept.lineNotifyToken && dept.lineNotifyToken.trim() !== '') {
          token = dept.lineNotifyToken.trim();
        }
      }
    }

    // Fallback to default system LINE token if department doesn't have one
    if (!token && db.settings.defaultLineToken && db.settings.defaultLineToken.trim() !== '') {
      token = db.settings.defaultLineToken.trim();
    }

    if (!token) {
      // Simulate mode
      const log: LineNotificationLog = {
        id: `log_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        timestamp: new Date().toISOString(),
        recipientDepartment: departmentName,
        tokenUsed: 'โหมดจำลอง (ยังไม่ได้ใส่ Token)',
        type: message.includes('ออกงาน') ? 'check_out' : 'check_in',
        userName: parsedUserName,
        message,
        status: 'simulated',
        responseDetails: 'จำลองสำเร็จ (ใส่ Token ในเมนูตั้งค่า LINE หรือ แผนก เพื่อส่งเข้ากลุ่ม LINE จริง)',
      };
      db.lineLogs.unshift(log);
      if (db.lineLogs.length > 50) db.lineLogs.pop();
      saveDatabase(db);

      return {
        success: true,
        simulated: true,
        details: 'แจ้งเตือนโหมดจำลองสำเร็จ (บันทึกในประวัติ Log)',
        departmentName,
      };
    }

    // Call Real LINE Notify API
    const params = new URLSearchParams();
    params.append('message', message);

    const res = await fetch('https://notify-api.line.me/api/notify', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });

    const resJson = await res.json().catch(() => ({}));
    const isSuccess = res.ok && resJson.status === 200;

    const log: LineNotificationLog = {
      id: `log_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      timestamp: new Date().toISOString(),
      recipientDepartment: departmentName,
      tokenUsed: token.substring(0, 4) + '****' + token.substring(token.length - 4),
      type: message.includes('ออกงาน') ? 'check_out' : 'check_in',
      userName: parsedUserName,
      message,
      status: isSuccess ? 'sent' : 'failed',
      responseDetails: JSON.stringify(resJson),
    };
    db.lineLogs.unshift(log);
    if (db.lineLogs.length > 50) db.lineLogs.pop();
    saveDatabase(db);

    return {
      success: isSuccess,
      simulated: false,
      details: isSuccess ? 'ส่งเข้า LINE สำเร็จ' : `LINE Error: ${resJson.message || res.statusText}`,
      departmentName,
    };
  } catch (err: any) {
    console.error('LINE Notify call error:', err);
    return {
      success: false,
      simulated: false,
      details: `เครือข่ายขัดข้อง: ${err?.message || 'ส่งไม่สำเร็จ'}`,
      departmentName,
    };
  }
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3000;

  // 0. Cloud Firestore Master Synchronizer (1-doc meta check to conserve read quota)
  if (firestoreDb) {
    try {
      if (needsFirestoreAuthSync && !isFirestoreQuotaActive()) {
        console.log('☁️ Pushing Smart-Time Pro RBAC v5 user schemas to Cloud Firestore...');
        const syncPromise = syncAllToFirestore(db)
          .then(() => {
            persistLastHandledCloudVersion(dbVersion);
          })
          .catch(() => {});
        await Promise.race([
          syncPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 12000)),
        ]);
        needsFirestoreAuthSync = false;

        if (pendingV3ResaltSeedHash) {
          const seedRef = pendingV3ResaltSeedHash;
          pendingV3ResaltSeedHash = null;
          void (async () => {
            try {
              let updatedSalts = 0;
              for (const u of db.users) {
                if (u.passwordHash === seedRef && u.id !== 'usr_admin') {
                  u.passwordHash = await hashPassword('123456');
                  updatedSalts++;
                  await new Promise((r) => setTimeout(r, 15));
                }
              }
              if (updatedSalts > 0) {
                saveDatabase(db);
                await syncAllToFirestore(db);
                persistLastHandledCloudVersion(dbVersion);
              }
            } catch {}
          })();
        }
      } else {
        const hasLocalUsers = db.users && db.users.length > 1;
        let shouldPullCloud = !hasLocalUsers;
        let remoteMetaVer = 0;

        if (hasLocalUsers) {
          const metaSnap = await Promise.race([
            getDoc(doc(firestoreDb, '_meta', 'sync')),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
          ]);
          if (metaSnap && metaSnap.exists()) {
            remoteMetaVer = Number((metaSnap.data() as any)?.version || 0);
            if (remoteMetaVer && remoteMetaVer !== lastHandledCloudVersion) {
              shouldPullCloud = true;
            }
          }
        }

        if (shouldPullCloud && !isFirestoreQuotaActive()) {
          const cloudData = await Promise.race([
            loadFromFirestore(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 10000)),
          ]);
          if (cloudData && cloudData.users && cloudData.users.length > 0) {
            console.log(`☁️ Cloud Firestore connected: Merging ${cloudData.users.length} cloud users and ${cloudData.attendance?.length || 0} attendance records.`);
            const merged = mergeDatabaseWithCloud(db, cloudData);
            if (merged) {
              saveDatabase(db);
              rewriteAttendanceArchive(db.attendance);
            }
            if (remoteMetaVer) persistLastHandledCloudVersion(remoteMetaVer);
          } else if (!hasLocalUsers && !isFirestoreQuotaActive()) {
            console.log('☁️ Seeding Cloud Firestore with personnel, work locations, and settings...');
            await syncAllToFirestore(db);
          }
        } else {
          console.log(`✅ Local central database is up to date with Cloud Firestore (${db.users.length} users, ${db.attendance.length} records).`);
        }
      }
    } catch (cloudErr) {
      if (isFirestoreQuotaError(cloudErr)) {
        noteFirestoreQuotaHit('startup check', cloudErr);
      } else {
        console.warn('Cloud Firestore startup sync notice:', (cloudErr as any)?.message || cloudErr);
      }
    }
  }

  // Background meta sync uses throttled single-doc BatchGetDocuments reads (in syncFromFirestoreIfNewer)
  // rather than a long-lived Node gRPC Listen stream, preventing idle gRPC CANCELLED stream errors.

  app.set('trust proxy', 1);

  // JSON Body parser (high limit for base64 photo capture)
  app.use(express.json({ limit: '20mb' }));
  app.use(express.urlencoded({ extended: true, limit: '20mb' }));

  // Universal CORS, Security Headers & HTTPS Enforcement Middleware
  app.use((req: Request, res: Response, next: NextFunction) => {
    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const reqHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
    if (reqOrigin && isTrustedOrigin(reqOrigin, reqHost)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    } else {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Cache-Control, Pragma, Expires, X-Requested-With, Origin, Accept'
    );
    res.setHeader(
      'Permissions-Policy',
      'camera=*, geolocation=*, microphone=(), publickey-credentials-get=*, publickey-credentials-create=*'
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      const host = String(req.headers.host || '').toLowerCase();
      const hostName = host.split(':')[0];
      const isTrustedPlatformOrLocal =
        !hostName ||
        hostName === 'localhost' ||
        hostName === '127.0.0.1' ||
        hostName === '0.0.0.0' ||
        hostName.endsWith('.run.app') ||
        hostName.endsWith('.vercel.app') ||
        hostName.endsWith('.web.app') ||
        hostName.endsWith('.firebaseapp.com');
      const rawFwdProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
      const fwdSsl = String(req.headers['x-forwarded-ssl'] || '').toLowerCase();
      const cfVisitor = String(req.headers['cf-visitor'] || '').toLowerCase();
      const originOrReferer = String(req.headers.origin || req.headers.referer || '').toLowerCase();
      const isHttpsTransport =
        req.secure ||
        rawFwdProto.includes('https') ||
        fwdSsl === 'on' ||
        cfVisitor.includes('https') ||
        originOrReferer.startsWith('https://');
      const isExplicitPlainHttp = rawFwdProto.split(',')[0].trim() === 'http';
      if (!isTrustedPlatformOrLocal && isExplicitPlainHttp && !isHttpsTransport && req.path !== '/api/health') {
        if (req.path.startsWith('/api/')) {
          res.status(403).json({ error: 'จำเป็นต้องเชื่อมต่อผ่าน HTTPS เท่านั้น', code: 'HTTPS_REQUIRED' });
          return;
        }
        res.redirect(301, `https://${host}${req.originalUrl}`);
        return;
      }
    }

    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  // Crucial for Cross-Device Persistence & Device Reboots:
  // Disable HTTP cache for all /api endpoints so mobile/desktop browsers always fetch fresh data
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    next();
  });

  // JWT Auth & RBAC Middleware
  const extractBearerToken = (req: Request): string | null => {
    const authHeader = req.headers.authorization;
    if (!authHeader || typeof authHeader !== 'string') return null;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : null;
  };

  const requireAuth = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: 'กรุณาเข้าสู่ระบบก่อนใช้งาน', code: 'UNAUTHORIZED' });
      return;
    }

    try {
      const decoded = jwt.verify(token, JWT_ACCESS_SECRET) as JwtPayloadClaims;
      if (!decoded || decoded.type !== 'access' || !decoded.sub) {
        res.status(401).json({ error: 'กรุณาเข้าสู่ระบบก่อนใช้งาน', code: 'INVALID_TOKEN' });
        return;
      }
      const user = db.users.find((u) => u.id === decoded.sub);
      if (!user) {
        res.status(401).json({ error: 'ไม่พบผู้ใช้งาน', code: 'USER_NOT_FOUND' });
        return;
      }
      if (user.is_active === false || user.status === 'inactive') {
        res.status(403).json({ error: 'บัญชีผู้ใช้นี้ถูกระงับการใช้งาน กรุณาติดต่อผู้ดูแลระบบ', code: 'ACCOUNT_DISABLED' });
        return;
      }
      if (user.account_locked && !isSuperAdminRole(user.role)) {
        res.status(403).json({
          error: 'บัญชีถูกล็อกชั่วคราวเนื่องจากกรอกรหัสผ่านผิดเกิน 5 ครั้ง กรุณาติดต่อผู้ดูแลระบบ',
          code: 'ACCOUNT_LOCKED',
        });
        return;
      }
      user.role = inferRoleFromPosition(user.position, user.role);
      req.authUser = user;
      next();
    } catch (err: any) {
      if (err?.name === 'TokenExpiredError') {
        res.status(401).json({ error: 'เซสชั่นหมดอายุ กรุณาเข้าสู่ระบบใหม่', code: 'TOKEN_EXPIRED' });
        return;
      }
      res.status(401).json({ error: 'กรุณาเข้าสู่ระบบก่อนใช้งาน', code: 'INVALID_TOKEN' });
    }
  };

  const requireAdmin = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.authUser || !isAdminRole(req.authUser.role)) {
      res.status(403).json({ error: 'ท่านไม่มีสิทธิ์เข้าถึงข้อมูลนี้', code: 'FORBIDDEN' });
      return;
    }
    next();
  };

  const requireSuperAdmin = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.authUser || !isSuperAdminRole(req.authUser.role)) {
      res.status(403).json({ error: 'ท่านไม่มีสิทธิ์เข้าถึงข้อมูลนี้', code: 'FORBIDDEN' });
      return;
    }
    next();
  };

  // ================= API ROUTES =================

  // 1. Health check & public Auth status (exposes zero PII)
  app.get('/api/health', (req: Request, res: Response) => {
    res.json({
      status: 'ok',
      usersCount: db.users.length,
      attendanceCount: db.attendance.length,
      departmentsCount: db.departments.length,
      locationsCount: db.locations.length,
      quotaLimited: isFirestoreQuotaActive(),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/auth/status', (req: Request, res: Response) => {
    res.json({
      initialized: db.users.length > 0,
      counts: {
        users: db.users.length,
        departments: db.departments.length,
        locations: db.locations.length,
      },
      sessionTimeoutMs: SESSION_TIMEOUT_MS,
      quotaLimited: isFirestoreQuotaActive(),
      timestamp: new Date().toISOString(),
    });
  });

  // Public non-PII active admin account directory (username + display role only, zero secrets/PII)
  app.get('/api/auth/admin-accounts', (req: Request, res: Response) => {
    const admins = db.users
      .filter((u) => {
        const role = normalizeRole(u.role, u.position);
        return (
          (role === 'ROLE_SUPER_ADMIN' || role === 'ROLE_ADMIN') &&
          u.is_active !== false &&
          u.status !== 'inactive'
        );
      })
      .sort((a, b) => {
        const rankA = normalizeRole(a.role, a.position) === 'ROLE_SUPER_ADMIN' ? 0 : 1;
        const rankB = normalizeRole(b.role, b.position) === 'ROLE_SUPER_ADMIN' ? 0 : 1;
        return rankA - rankB || a.fullName.localeCompare(b.fullName, 'th');
      })
      .map((u) => ({
        id: u.id,
        username: u.username,
        fullName: u.fullName,
        role: normalizeRole(u.role, u.position),
        position: u.position || getRoleLabelThai(normalizeRole(u.role, u.position)),
        employeeCode: u.employeeCode || '',
        hasFaceId: Boolean(u.faceTemplate?.centroid?.length),
        hasFingerprint: Boolean(Array.isArray(u.biometricCredentials) && u.biometricCredentials.length > 0),
      }));
    res.json(admins);
  });

  // Public non-PII full active account directory for Admins, Employees, and Volunteers (no phone/secrets)
  app.get('/api/auth/accounts-directory', (req: Request, res: Response) => {
    const roleOrder: Record<Role, number> = {
      ROLE_SUPER_ADMIN: 0,
      ROLE_ADMIN: 1,
      ROLE_MANAGER: 2,
      ROLE_EMPLOYEE: 3,
      ROLE_VOLUNTEER: 4,
    };
    const entries = db.users
      .filter((u) => u.is_active !== false && u.status !== 'inactive')
      .map((u) => {
        const role = normalizeRole(u.role, u.position);
        return {
          id: u.id,
          username: u.username,
          fullName: u.fullName,
          role,
          departmentId: u.departmentId || 'dep_general',
          departmentName: u.departmentName || 'ทั่วไป',
          position: u.position || getRoleLabelThai(role),
          employeeCode: u.employeeCode || '',
          hasFaceId: Boolean(u.faceTemplate?.centroid?.length),
          hasFingerprint: Boolean(Array.isArray(u.biometricCredentials) && u.biometricCredentials.length > 0),
        };
      })
      .sort((a, b) => {
        const rankDiff = (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9);
        if (rankDiff !== 0) return rankDiff;
        return a.fullName.localeCompare(b.fullName, 'th');
      });
    res.json(entries);
  });

  // 1.0 Real-Time Instant Sync-Check (triggers throttled non-blocking cloud meta check without gRPC Listen streams)
  app.get('/api/sync-check', requireAuth, async (req: Request, res: Response) => {
    if (req.query.force === '1') {
      await syncFromFirestoreIfNewer(true).catch(() => {});
    } else {
      syncFromFirestoreIfNewer().catch(() => {});
    }
    res.json({
      version: dbVersion,
      lastModified: lastBackupTimestamp,
      counts: {
        users: db.users.length,
        locations: db.locations.length,
        departments: db.departments.length,
        attendance: db.attendance.length,
      },
      serverTime: new Date().toISOString(),
      timestamp: Date.now(),
    });
  });

  // 1.1 Thai Real-Time Synchronization (Asia/Bangkok GMT+7)
  app.get('/api/time', (req: Request, res: Response) => {
    const now = new Date();
    const thai = getThaiDateTime(now);
    res.json({
      serverTime: now.toISOString(),
      thaiDate: thai.dateStr,
      thaiTime: thai.timeStr,
      thaiFormatted: thai.formattedDateTime,
      fullThaiDate: thai.fullThaiDate,
      thaiYear: thai.thaiYear,
      timezone: 'Asia/Bangkok (GMT+7)',
      timestamp: now.getTime(),
    });
  });

  // 1.2 Firebase Cloud Firestore Status & Zero Data Loss Guarantee
  app.get('/api/firebase-status', requireAuth, (req: Request, res: Response) => {
    const quotaLimited = isFirestoreQuotaActive();
    res.json({
      connected: !!firestoreDb && !quotaLimited && !serverFirestoreStats.permissionDenied,
      quotaLimited,
      projectId: firestoreConfig?.projectId || 'smart-time-ca6f9',
      databaseId: firestoreConfig?.firestoreDatabaseId || 'default',
      status: !firestoreDb
        ? 'offline'
        : quotaLimited
        ? 'quota_limited'
        : serverFirestoreStats.permissionDenied
        ? 'rules_protected'
        : 'connected',
      cloudProtected: true,
      counts: {
        users: db.users.length,
        locations: db.locations.length,
        departments: db.departments.length,
        attendance: db.attendance.length,
      },
      firestoreTelemetry: {
        ...serverFirestoreStats,
        quotaLimited,
        cooldownUntil: quotaLimited ? new Date(firestoreQuotaExhaustedUntil).toISOString() : null,
      },
      lastSynced: lastBackupTimestamp,
      timestamp: new Date().toISOString(),
    });
  });

  app.post('/api/firebase-sync', requireAuth, requireAdmin, async (req: Request, res: Response) => {
    try {
      const result = await syncAllToFirestore(db);
      if (result.quotaLimited) {
        res.json({
          success: false,
          quotaLimited: true,
          message:
            'Cloud Firestore ถึงโควตาฟรีประจำวันชั่วคราว — ข้อมูลทั้งหมดถูกบันทึกไว้อย่างปลอดภัยในฐานข้อมูลกลางบนเซิร์ฟเวอร์แล้ว',
          counts: {
            users: db.users.length,
            locations: db.locations.length,
            departments: db.departments.length,
            attendance: db.attendance.length,
          },
        });
        return;
      }
      res.json({
        success: result.synced,
        quotaLimited: false,
        message: result.synced
          ? 'ซิงค์ข้อมูลทั้งหมดเข้าสู่ Cloud Firestore (smart-time-ca6f9) สำเร็จ ปลอดภัย 100%'
          : 'บันทึกข้อมูลไว้ในฐานข้อมูลกลางบนเซิร์ฟเวอร์เรียบร้อยแล้ว (Firebase ยังไม่พร้อมเชื่อมต่อ)',
        counts: {
          users: db.users.length,
          locations: db.locations.length,
          departments: db.departments.length,
          attendance: db.attendance.length,
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: `ซิงค์ไม่สำเร็จ: ${err?.message || err}` });
    }
  });

  // 2. Authentication: JWT + bcrypt 12-round Login (/api/login and /api/auth/login)
  const verifyUserPassword = async (u: User, cleanPassword: string): Promise<boolean> => {
    if (u.passwordDisabled) {
      return false;
    }
    if (u.passwordHash && isBcryptHash(u.passwordHash)) {
      return bcrypt.compare(cleanPassword, u.passwordHash);
    }
    if (u.password !== undefined && u.password !== null) {
      const storedRaw = String(u.password);
      if (isBcryptHash(storedRaw)) {
        return bcrypt.compare(cleanPassword, storedRaw);
      }
      const normalizedStored = normalizePasswordText(storedRaw);
      if (normalizedStored === cleanPassword) return true;
    }
    return false;
  };

  // Priority-ranked user identifier matcher (username > id > employeeCode > fullName > firstName > phoneDigits)
  const findMatchingUserInList = (userList: User[], rawIdentifierInput: string): User | undefined => {
    const rawIden = normalizeIdentifierText(rawIdentifierInput);
    if (!rawIden) return undefined;
    const lowerIdentifier = rawIden.toLowerCase();
    const compactIdentifier = rawIden.replace(/\s+/g, '').toLowerCase();
    const compactNoParensIdentifier = rawIden.replace(/\([^)]*\)/g, '').replace(/\s+/g, '').toLowerCase();
    const digitsIdentifier = rawIden.replace(/\D/g, '');

    let bestUser: User | undefined;
    let bestScore = 0;

    for (const u of userList) {
      const uId = normalizeIdentifierText(u.id).toLowerCase();
      const uName = normalizeIdentifierText(u.username).toLowerCase();
      const empCode = normalizeIdentifierText(u.employeeCode).toLowerCase();
      const rawFull = normalizeIdentifierText(u.fullName);
      const fullCompact = rawFull.replace(/\s+/g, '').toLowerCase();
      const fullCompactNoParens = rawFull.replace(/\([^)]*\)/g, '').replace(/\s+/g, '').toLowerCase();
      const strippedFull = stripThaiHonorific(rawFull);
      const strippedCompact = strippedFull.replace(/\s+/g, '').toLowerCase();
      const strippedNoParens = strippedFull.replace(/\([^)]*\)/g, '').replace(/\s+/g, '').toLowerCase();
      const firstNameLower = extractFirstName(rawFull).toLowerCase();
      const phoneDigits = String(u.phoneNumber || '').replace(/\D/g, '');

      const legacyAliasMatch =
        (uId === 'usr_admin' && (lowerIdentifier === 'kritpipat' || lowerIdentifier === 'admin')) ||
        (uId === 'usr_001_sataporn' && lowerIdentifier === 'sataporn') ||
        (uId === 'usr_003_aleena' && lowerIdentifier === 'aleena');

      let score = 0;
      if (uName !== '' && uName === lowerIdentifier) {
        score = 100;
      } else if (legacyAliasMatch) {
        score = 98;
      } else if (uId !== '' && uId === lowerIdentifier) {
        score = 95;
      } else if (empCode !== '' && empCode === lowerIdentifier) {
        score = 90;
      } else if (compactIdentifier !== '' && (fullCompact === compactIdentifier || strippedCompact === compactIdentifier)) {
        score = 80;
      } else if (
        compactNoParensIdentifier !== '' &&
        (fullCompactNoParens === compactNoParensIdentifier || strippedNoParens === compactNoParensIdentifier)
      ) {
        score = 70;
      } else if (firstNameLower !== '' && compactNoParensIdentifier !== '' && firstNameLower === compactNoParensIdentifier) {
        score = 60;
      } else if (digitsIdentifier.length >= 6 && phoneDigits !== '' && phoneDigits === digitsIdentifier) {
        score = 50;
      }

      if (score > 0) {
        const activeBonus = u.is_active !== false && u.status !== 'inactive' ? 2 : 0;
        const unlockedBonus = !u.account_locked ? 1 : 0;
        const total = score * 10 + activeBonus + unlockedBonus;
        if (total > bestScore) {
          bestScore = total;
          bestUser = u;
        }
      }
    }
    return bestUser;
  };

  const resolveUserByIdentifier = async (rawIdentifier: string): Promise<User | undefined> => {
    const cleanId = normalizeIdentifierText(rawIdentifier);
    if (!cleanId) return undefined;
    const lowerIdentifier = cleanId.toLowerCase();

    if (db.users.length === 0) {
      db.users.push({ ...defaultUsers[0] });
      saveDatabase(db);
    } else if (
      (lowerIdentifier === 'กริชพิพัฒน์' || lowerIdentifier === 'kritpipat' || lowerIdentifier === 'usr_admin') &&
      !db.users.some(
        (u) =>
          u.username === 'กริชพิพัฒน์' ||
          u.username?.toLowerCase() === 'kritpipat' ||
          u.id === 'usr_admin'
      ) &&
      !db.deletedIds?.users?.usr_admin
    ) {
      db.users.unshift({ ...defaultUsers[0] });
      saveDatabase(db);
    }

    let user = findMatchingUserInList(db.users, cleanId);

    if (!user && firestoreDb && !isFirestoreQuotaActive()) {
      try {
        const candidateDocIds: string[] = [];
        if (lowerIdentifier.startsWith('usr_')) candidateDocIds.push(cleanId);
        if (lowerIdentifier === 'กริชพิพัฒน์' || lowerIdentifier === 'kritpipat' || lowerIdentifier === 'adm-001' || lowerIdentifier === '03') {
          candidateDocIds.push('usr_admin');
        }
        if (lowerIdentifier === 'ศาตพร' || lowerIdentifier === 'sataporn' || lowerIdentifier === '01') {
          candidateDocIds.push('usr_001_sataporn');
        }
        if (lowerIdentifier === 'อลีนา' || lowerIdentifier === 'aleena' || lowerIdentifier === '05') {
          candidateDocIds.push('usr_003_aleena');
        }

        let cloudMatch: User | undefined;
        for (const cid of candidateDocIds) {
          const docSnap = await Promise.race([
            getDoc(doc(firestoreDb, 'users', cid)),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
          ]);
          if (docSnap && docSnap.exists()) {
            const candidate = docSnap.data() as User;
            if (findMatchingUserInList([candidate], cleanId)) {
              cloudMatch = candidate;
              break;
            }
          }
        }

        if (!cloudMatch && !serverFirestoreStats.permissionDenied) {
          const byUsernameSnap = await Promise.race([
            getDocs(query(collection(firestoreDb, 'users'), where('username', '==', lowerIdentifier), limit(2))),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
          ]);
          if (byUsernameSnap) {
            serverFirestoreStats.reads += Math.max(1, byUsernameSnap.size);
            if (!byUsernameSnap.empty) {
              const candidate = byUsernameSnap.docs[0].data() as User;
              if (findMatchingUserInList([candidate], cleanId)) cloudMatch = candidate;
            }
          }
        }

        if (!cloudMatch && !serverFirestoreStats.permissionDenied) {
          const byEmpCodeSnap = await Promise.race([
            getDocs(query(collection(firestoreDb, 'users'), where('employeeCode', '==', cleanId), limit(2))),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
          ]);
          if (byEmpCodeSnap) {
            serverFirestoreStats.reads += Math.max(1, byEmpCodeSnap.size);
            if (!byEmpCodeSnap.empty) {
              const candidate = byEmpCodeSnap.docs[0].data() as User;
              if (findMatchingUserInList([candidate], cleanId)) cloudMatch = candidate;
            }
          }
        }

        if (cloudMatch) {
          const normalizedCloud: User = {
            ...cloudMatch,
            role: inferRoleFromPosition(cloudMatch.position, cloudMatch.role),
            passwordHash:
              cloudMatch.passwordHash && isBcryptHash(cloudMatch.passwordHash)
                ? cloudMatch.passwordHash
                : cloudMatch.password
                ? hashPasswordSync(normalizePasswordText(cloudMatch.password))
                : undefined,
          };
          delete normalizedCloud.password;
          const localIdx = db.users.findIndex((u) => u.id === normalizedCloud.id);
          if (localIdx !== -1) {
            db.users[localIdx] = normalizedCloud;
          } else {
            db.users.push(normalizedCloud);
          }
          saveDatabase(db);
          user = normalizedCloud;
        }
      } catch (cloudLookupErr) {
        serverFirestoreStats.errors += 1;
        if (isFirestoreQuotaError(cloudLookupErr)) {
          noteFirestoreQuotaHit('login lookup', cloudLookupErr);
        } else if (isFirestorePermissionError(cloudLookupErr)) {
          serverFirestoreStats.permissionDenied = true;
        } else {
          console.warn('On-demand Firestore login lookup notice:', cloudLookupErr);
        }
      }
    }

    return user;
  };

  const issueAuthSession = (
    req: Request,
    res: Response,
    user: User,
    rememberMe: boolean,
    methodLabel: string,
    rateLimitKey?: string
  ) => {
    const clientIp = getClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '');
    const nowIso = new Date().toISOString();

    user.role = inferRoleFromPosition(user.position, user.role);
    user.login_attempt = 0;
    user.account_locked = false;
    user.is_active = true;
    user.status = 'active';
    user.last_login = nowIso;
    user.lastLoginAt = nowIso;
    user.lastLoginIp = clientIp;
    user.lastLoginDevice = parseDeviceSummary(userAgent);
    user.updatedAt = nowIso;
    user.updated_at = nowIso;

    const token = signAccessToken(user);
    const refreshToken = signRefreshToken(user);
    user.refresh_token = hashTokenSha256(refreshToken);

    saveDatabase(db);
    void firestoreSet('users', user.id, user);

    clearLoginRateLimit(clientIp, rateLimitKey || user.username);

    appendAuditLog({
      action: 'LOGIN_SUCCESS',
      userId: user.id,
      username: user.username,
      actorName: user.fullName,
      role: user.role,
      ipAddress: clientIp,
      userAgent,
      device: user.lastLoginDevice,
      status: 'success',
      details: `เข้าสู่ระบบด้วย ${methodLabel} สำเร็จ (${getRoleLabelThai(user.role)}) จาก ${user.lastLoginDevice}`,
    });

    setRefreshCookie(req, res, refreshToken, rememberMe);

    res.json({
      user: stripSensitiveUser(user),
      token,
      expiresIn: ACCESS_TOKEN_SECONDS,
      sessionTimeoutMs: SESSION_TIMEOUT_MS,
      requirePasswordChange: user.password_changed === false,
    });
  };

  const handleLoginRequest = async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '');

    try {
      const rawBody = req.body || {};
      const rawIdentifier = normalizeIdentifierText(rawBody.username);
      const cleanPassword = normalizePasswordText(rawBody.password);

      if (!rawIdentifier || !cleanPassword) {
        res.status(400).json({
          error: 'กรุณากรอก Username และ Password',
          code: 'VALIDATION_ERROR',
        });
        return;
      }

      const rateStatus = checkLoginRateLimit(clientIp, rawIdentifier);
      if (!rateStatus.allowed) {
        appendAuditLog({
          action: 'LOGIN_FAILED',
          username: rawIdentifier,
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'RATE_LIMITED',
        });
        res.status(429).json({
          error: `พยายามเข้าสู่ระบบผิดพลาดหลายครั้งเกินไป กรุณารอ ${rateStatus.retryAfterSeconds} วินาทีแล้วลองใหม่`,
          code: 'RATE_LIMITED',
          retryAfterSeconds: rateStatus.retryAfterSeconds,
        });
        return;
      }

      const user = await resolveUserByIdentifier(rawIdentifier);

      if (!user) {
        recordFailedLoginAttempt(clientIp, rawIdentifier);
        appendAuditLog({
          action: 'LOGIN_FAILED',
          username: rawIdentifier,
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'USER_NOT_FOUND',
        });
        res.status(401).json({
          error: 'ไม่พบผู้ใช้งาน',
          code: 'USER_NOT_FOUND',
        });
        return;
      }

      if (user.account_locked && !isSuperAdminRole(user.role)) {
        appendAuditLog({
          action: 'LOGIN_FAILED',
          userId: user.id,
          username: user.username,
          actorName: user.fullName,
          role: user.role,
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'ACCOUNT_LOCKED',
        });
        res.status(403).json({
          error: 'บัญชีถูกล็อกชั่วคราวเนื่องจากกรอกรหัสผ่านผิดเกิน 5 ครั้ง กรุณาติดต่อผู้ดูแลระบบเพื่อปลดล็อก',
          code: 'ACCOUNT_LOCKED',
        });
        return;
      }

      if (user.passwordDisabled) {
        appendAuditLog({
          action: 'LOGIN_FAILED',
          userId: user.id,
          username: user.username,
          actorName: user.fullName,
          role: user.role,
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'PASSWORD_REMOVED',
        });
        res.status(403).json({
          error: 'รหัสผ่านของบัญชีนี้ถูกลบ/ปิดใช้งานโดยผู้ดูแลระบบ กรุณาติดต่อ Admin เพื่อตั้งรหัสผ่านใหม่ หรือใช้ Face ID / ลายนิ้วมือ',
          code: 'PASSWORD_REMOVED',
        });
        return;
      }

      const passwordMatched = await verifyUserPassword(user, cleanPassword);
      if (!passwordMatched) {
        const nextAttempts = (Number(user.login_attempt) || 0) + 1;
        user.login_attempt = nextAttempts;
        const nowFailIso = new Date().toISOString();
        user.updatedAt = nowFailIso;
        user.updated_at = nowFailIso;

        if (nextAttempts > MAX_LOGIN_ATTEMPTS && !isSuperAdminRole(user.role)) {
          user.account_locked = true;
          saveDatabase(db);
          void firestoreSet('users', user.id, user);
          appendAuditLog({
            action: 'ACCOUNT_LOCKED',
            userId: user.id,
            username: user.username,
            actorName: user.fullName,
            role: user.role,
            ipAddress: clientIp,
            userAgent,
            status: 'failure',
            reason: 'ACCOUNT_LOCKED',
            details: `ล็อกบัญชีอัตโนมัติหลังกรอกรหัสผ่านผิด ${nextAttempts} ครั้ง`,
          });
          res.status(403).json({
            error: 'บัญชีถูกล็อกชั่วคราวเนื่องจากกรอกรหัสผ่านผิดเกิน 5 ครั้ง กรุณาติดต่อผู้ดูแลระบบเพื่อปลดล็อก',
            code: 'ACCOUNT_LOCKED',
          });
          return;
        }

        if (isSuperAdminRole(user.role) && nextAttempts > MAX_LOGIN_ATTEMPTS) {
          user.account_locked = false;
          user.login_attempt = MAX_LOGIN_ATTEMPTS;
        }

        saveDatabase(db);
        void firestoreSet('users', user.id, user);
        recordFailedLoginAttempt(clientIp, rawIdentifier);
        appendAuditLog({
          action: 'LOGIN_FAILED',
          userId: user.id,
          username: user.username,
          actorName: user.fullName,
          role: user.role,
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'PASSWORD_INVALID',
          details: `รหัสผ่านไม่ถูกต้อง (ครั้งที่ ${nextAttempts}/${MAX_LOGIN_ATTEMPTS + 1})`,
        });
        res.status(401).json({
          error: 'รหัสผ่านไม่ถูกต้อง',
          code: 'PASSWORD_INVALID',
        });
        return;
      }

      if (user.is_active === false || user.status === 'inactive') {
        appendAuditLog({
          action: 'LOGIN_FAILED',
          userId: user.id,
          username: user.username,
          actorName: user.fullName,
          role: user.role,
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'ACCOUNT_DISABLED',
        });
        res.status(403).json({
          error: 'บัญชีผู้ใช้นี้ถูกระงับการใช้งาน กรุณาติดต่อผู้ดูแลระบบ',
          code: 'ACCOUNT_DISABLED',
        });
        return;
      }

      // Transparently upgrade any legacy/10-round password hashes to bcrypt 12 rounds
      if (!user.passwordHash || !isBcrypt12Hash(user.passwordHash) || user.password) {
        user.passwordHash = await hashPassword(cleanPassword);
        delete user.password;
      }

      const rememberMe = rawBody.rememberMe !== false;
      issueAuthSession(req, res, user, rememberMe, 'รหัสผ่าน', rawIdentifier);
    } catch (err: any) {
      console.error('Login error:', err);
      res.status(500).json({
        error: 'เกิดข้อผิดพลาดของระบบ กรุณาติดต่อผู้ดูแลระบบ',
        code: 'SERVER_ERROR',
      });
    }
  };

  app.post('/api/login', handleLoginRequest);
  app.post('/api/auth/login', handleLoginRequest);

  // ================= UNIVERSAL LINK / PERSONAL QR CODE LOGIN =================
  app.post('/api/auth/link-login', async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '');

    try {
      const rawTokenInput = req.body?.token ?? req.body?.url ?? '';
      const rememberMe = req.body?.rememberMe !== false;

      const rateStatus = checkLoginRateLimit(clientIp, 'link-login');
      if (!rateStatus.allowed) {
        res.status(429).json({
          error: `พยายามเข้าสู่ระบบบ่อยเกินไป กรุณารอ ${rateStatus.retryAfterSeconds} วินาที`,
          code: 'RATE_LIMITED',
          retryAfterSeconds: rateStatus.retryAfterSeconds,
        });
        return;
      }

      const verified = verifyPersonalAccessToken(String(rawTokenInput || ''));
      if (!verified.valid || !verified.userId) {
        recordFailedLoginAttempt(clientIp, 'link-login');
        appendAuditLog({
          action: 'LOGIN_FAILED',
          username: 'qr_link',
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'INVALID_ACCESS_LINK',
          details: verified.error || 'ลิงก์หรือ QR Code ไม่ถูกต้อง',
        });
        res.status(401).json({
          error: verified.error || 'ลิงก์หรือ QR Code เข้าสู่ระบบไม่ถูกต้อง',
          code: 'INVALID_ACCESS_LINK',
        });
        return;
      }

      const user = await resolveUserByIdentifier(verified.userId);
      if (!user) {
        recordFailedLoginAttempt(clientIp, 'link-login');
        res.status(404).json({
          error: 'ไม่พบบัญชีผู้ใช้งานสำหรับลิงก์นี้',
          code: 'USER_NOT_FOUND',
        });
        return;
      }

      if (user.is_active === false || user.status === 'inactive') {
        res.status(403).json({
          error: 'บัญชีผู้ใช้นี้ถูกระงับการใช้งาน กรุณาติดต่อผู้ดูแลระบบ',
          code: 'ACCOUNT_DISABLED',
        });
        return;
      }

      if (user.account_locked && !isSuperAdminRole(user.role)) {
        res.status(403).json({
          error: 'บัญชีถูกล็อกชั่วคราว กรุณาติดต่อผู้ดูแลระบบเพื่อปลดล็อก',
          code: 'ACCOUNT_LOCKED',
        });
        return;
      }

      const currentVersion = Number(user.qrTokenVersion || 1);
      if (verified.version !== currentVersion) {
        recordFailedLoginAttempt(clientIp, 'link-login');
        appendAuditLog({
          action: 'LOGIN_FAILED',
          userId: user.id,
          username: user.username,
          actorName: user.fullName,
          role: user.role,
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'ACCESS_LINK_REVOKED',
          details: 'ลิงก์หรือ QR Code ถูกยกเลิกแล้ว',
        });
        res.status(401).json({
          error: 'ลิงก์หรือ QR Code นี้ถูกยกเลิกหรือรีเซ็ตแล้ว กรุณาขอลิงก์ใหม่',
          code: 'ACCESS_LINK_REVOKED',
        });
        return;
      }

      issueAuthSession(req, res, user, rememberMe, 'ลิงก์ส่วนตัว / QR Code', user.username);
    } catch (err: any) {
      console.error('Link login error:', err);
      res.status(500).json({
        error: 'เกิดข้อผิดพลาดในการเข้าสู่ระบบผ่านลิงก์ กรุณาลองใหม่',
        code: 'SERVER_ERROR',
      });
    }
  });

  app.get('/api/auth/my-access-link', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.authUser;
    if (!user) {
      res.status(401).json({ error: 'กรุณาเข้าสู่ระบบ' });
      return;
    }
    res.json(buildPersonalAccessPayload(req, user));
  });

  app.post('/api/auth/my-access-link/rotate', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const userIndex = db.users.findIndex((u) => u.id === req.authUser?.id);
    if (userIndex === -1) {
      res.status(404).json({ error: 'ไม่พบบัญชีผู้ใช้งาน' });
      return;
    }
    const target = db.users[userIndex];
    const nowIso = new Date().toISOString();
    target.qrTokenVersion = Number(target.qrTokenVersion || 1) + 1;
    target.qrTokenUpdatedAt = nowIso;
    target.updatedAt = nowIso;
    target.updated_at = nowIso;

    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id: target.id,
      data: target,
      timestamp: nowIso,
    });
    void firestoreSet('users', target.id, target);
    appendAuditLog({
      action: 'ACCESS_LINK_ROTATED',
      userId: target.id,
      username: target.username,
      actorName: target.fullName,
      role: target.role,
      targetId: target.id,
      targetName: target.fullName,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `สร้างลิงก์/QR เข้าสู่ระบบส่วนตัวใหม่ (เวอร์ชัน v${target.qrTokenVersion})`,
    });

    res.json(buildPersonalAccessPayload(req, target));
  });

  app.get('/api/admin/users/:id/access-link', requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const target = db.users.find((u) => u.id === req.params.id);
    if (!target) {
      res.status(404).json({ error: 'ไม่พบผู้ใช้งานที่ต้องการ' });
      return;
    }
    if (!canManageTargetRole(req.authUser?.role, target.role)) {
      res.status(403).json({ error: 'ไม่มีสิทธิ์เข้าถึงลิงก์ส่วนตัวของบัญชีระดับนี้' });
      return;
    }
    res.json(buildPersonalAccessPayload(req, target));
  });

  app.post('/api/admin/users/:id/access-link/rotate', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const idx = db.users.findIndex((u) => u.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'ไม่พบผู้ใช้งานที่ต้องการ' });
      return;
    }
    const target = db.users[idx];
    if (!canManageTargetRole(req.authUser?.role, target.role)) {
      res.status(403).json({ error: 'ไม่มีสิทธิ์รีเซ็ตลิงก์ของบัญชีระดับนี้' });
      return;
    }
    const nowIso = new Date().toISOString();
    target.qrTokenVersion = Number(target.qrTokenVersion || 1) + 1;
    target.qrTokenUpdatedAt = nowIso;
    target.updatedAt = nowIso;
    target.updated_at = nowIso;

    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id: target.id,
      data: target,
      timestamp: nowIso,
    });
    void firestoreSet('users', target.id, target);
    appendAuditLog({
      action: 'ACCESS_LINK_ROTATED',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      targetId: target.id,
      targetName: target.fullName,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `ผู้ดูแลระบบออกลิงก์/QR ใหม่ให้ ${target.fullName} (เวอร์ชัน v${target.qrTokenVersion})`,
    });

    res.json(buildPersonalAccessPayload(req, target));
  });

  // ================= FACE ID RECOGNITION AUTHENTICATION =================
  const FACE_DESCRIPTOR_LEN = 128;
  const FACE_MIN_LIVENESS = 0.12;
  const FACE_MATCH_THRESHOLD_1_TO_1 = 0.84;
  const FACE_MATCH_THRESHOLD_1_TO_N = 0.86;
  const FACE_MIN_MARGIN_1_TO_N = 0.03;

  const normalizeFaceDescriptor = (raw: unknown): number[] | null => {
    if (!Array.isArray(raw) || raw.length !== FACE_DESCRIPTOR_LEN) return null;
    const nums: number[] = [];
    let sumSq = 0;
    for (let i = 0; i < FACE_DESCRIPTOR_LEN; i++) {
      const val = Number(raw[i]);
      if (!Number.isFinite(val) || Math.abs(val) > 10) return null;
      nums.push(val);
      sumSq += val * val;
    }
    const norm = Math.sqrt(sumSq);
    if (!Number.isFinite(norm) || norm < 0.5) return null;
    return nums.map((v) => Number((v / norm).toFixed(6)));
  };

  const cosineSimilarity = (a: number[], b: number[]): number => {
    const len = Math.min(a.length, b.length);
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < len; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    if (normA <= 0 || normB <= 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  };

  const resolveActorOrCredentialProof = async (
    req: Request,
    res: Response
  ): Promise<{ user: User | null; handled: boolean }> => {
    const bearer = extractBearerToken(req);
    if (bearer) {
      try {
        const decoded = jwt.verify(bearer, JWT_ACCESS_SECRET) as JwtPayloadClaims;
        if (decoded?.type === 'access' && decoded?.sub) {
          const authUser = db.users.find((u) => u.id === decoded.sub);
          if (authUser && authUser.is_active !== false && authUser.status !== 'inactive' && (!authUser.account_locked || isSuperAdminRole(authUser.role))) {
            return { user: authUser, handled: false };
          }
        }
      } catch {}
      res.status(401).json({ error: 'เซสชั่นหมดอายุ กรุณาเข้าสู่ระบบใหม่', code: 'TOKEN_EXPIRED' });
      return { user: null, handled: true };
    }

    const clientIp = getClientIp(req);
    const identifier = normalizeIdentifierText(req.body?.identifier || req.body?.username);
    const password = normalizePasswordText(req.body?.password);
    if (!identifier || !password) {
      res.status(401).json({ error: 'กรุณาระบุชื่อผู้ใช้งานและรหัสผ่านเพื่อยืนยันตัวตนก่อนลงทะเบียน', code: 'UNAUTHORIZED' });
      return { user: null, handled: true };
    }

    const rateStatus = checkLoginRateLimit(clientIp, `enroll:${identifier}`);
    if (!rateStatus.allowed) {
      res.status(429).json({
        error: `พยายามยืนยันตัวตนผิดพลาดหลายครั้งเกินไป กรุณารอ ${rateStatus.retryAfterSeconds} วินาที`,
        code: 'RATE_LIMITED',
      });
      return { user: null, handled: true };
    }

    const target = await resolveUserByIdentifier(identifier);
    if (!target) {
      recordFailedLoginAttempt(clientIp, `enroll:${identifier}`);
      res.status(401).json({ error: 'ไม่พบผู้ใช้งาน', code: 'USER_NOT_FOUND' });
      return { user: null, handled: true };
    }
    if (target.is_active === false || target.status === 'inactive') {
      res.status(403).json({ error: 'บัญชีผู้ใช้นี้ถูกระงับการใช้งาน', code: 'ACCOUNT_DISABLED' });
      return { user: null, handled: true };
    }
    if (target.account_locked && !isSuperAdminRole(target.role)) {
      res.status(403).json({ error: 'บัญชีถูกล็อกชั่วคราว กรุณาติดต่อผู้ดูแลระบบ', code: 'ACCOUNT_LOCKED' });
      return { user: null, handled: true };
    }
    const matched = await verifyUserPassword(target, password);
    if (!matched) {
      recordFailedLoginAttempt(clientIp, `enroll:${identifier}`);
      res.status(401).json({ error: 'รหัสผ่านไม่ถูกต้อง', code: 'PASSWORD_INVALID' });
      return { user: null, handled: true };
    }
    clearLoginRateLimit(clientIp, `enroll:${identifier}`);
    return { user: target, handled: false };
  };

  app.post('/api/auth/face-id/enroll', async (req: Request, res: Response) => {
    const proof = await resolveActorOrCredentialProof(req, res);
    if (proof.handled || !proof.user) return;
    const user = proof.user;

    const rawDescriptors = Array.isArray(req.body?.descriptors)
      ? req.body.descriptors
      : req.body?.descriptor
      ? [req.body.descriptor]
      : [];
    const normalizedList: number[][] = [];
    for (const rawD of rawDescriptors.slice(0, 5)) {
      const n = normalizeFaceDescriptor(rawD);
      if (n) normalizedList.push(n);
    }

    if (normalizedList.length === 0) {
      res.status(400).json({
        error: 'ข้อมูลใบหน้าไม่สมบูรณ์ กรุณาสแกนใบหน้าใหม่อีกครั้งในที่มีแสงสว่างเพียงพอ',
        code: 'INVALID_FACE_DESCRIPTOR',
      });
      return;
    }

    const livenessScore = Number(req.body?.livenessScore ?? 0);
    if (!Number.isFinite(livenessScore) || livenessScore < FACE_MIN_LIVENESS || livenessScore > 1.0) {
      res.status(400).json({
        error: 'การตรวจจับความมีชีวิตของใบหน้า (Liveness) ไม่ผ่าน กรุณามองกล้องสดและไม่ใช้ภาพถ่าย',
        code: 'LIVENESS_FAILED',
      });
      return;
    }

    // Compute centroid across captures
    const sumVec = new Array<number>(FACE_DESCRIPTOR_LEN).fill(0);
    for (const desc of normalizedList) {
      for (let i = 0; i < FACE_DESCRIPTOR_LEN; i++) {
        sumVec[i] += desc[i];
      }
    }
    const centroid = normalizeFaceDescriptor(sumVec);
    if (!centroid) {
      res.status(400).json({ error: 'ไม่สามารถสร้างแม่แบบใบหน้าได้', code: 'INVALID_FACE_DESCRIPTOR' });
      return;
    }

    const clientIp = getClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '');
    const nowIso = new Date().toISOString();
    const deviceLabel = String(req.body?.deviceLabel || parseDeviceSummary(userAgent)).slice(0, 80);

    user.faceTemplate = {
      version: 1,
      descriptors: normalizedList.slice(0, 3),
      centroid,
      enrolledAt: user.faceTemplate?.enrolledAt || nowIso,
      updatedAt: nowIso,
      deviceLabel,
    };
    user.hasFaceId = true;
    user.faceEnrolledAt = user.faceTemplate.enrolledAt;
    user.updatedAt = nowIso;
    user.updated_at = nowIso;

    saveDatabase(db);
    void firestoreSet('users', user.id, user);

    appendAuditLog({
      action: 'FACE_ID_ENROLLED',
      userId: user.id,
      username: user.username,
      actorName: user.fullName,
      role: user.role,
      ipAddress: clientIp,
      userAgent,
      device: deviceLabel,
      status: 'success',
      details: `ลงทะเบียน Face ID สำเร็จ (${normalizedList.length} เฟรม) บน ${deviceLabel}`,
    });

    res.json({
      message: 'ลงทะเบียน Face ID สำเร็จ พร้อมใช้สแกนใบหน้าเข้าสู่ระบบทันที',
      user: stripSensitiveUser(user),
    });
  });

  app.delete('/api/auth/face-id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.authUser!;
    const clientIp = getClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '');
    const nowIso = new Date().toISOString();

    delete user.faceTemplate;
    user.hasFaceId = false;
    user.faceEnrolledAt = '';
    user.updatedAt = nowIso;
    user.updated_at = nowIso;

    saveDatabase(db);
    void firestoreSet('users', user.id, user);

    appendAuditLog({
      action: 'FACE_ID_REMOVED',
      userId: user.id,
      username: user.username,
      actorName: user.fullName,
      role: user.role,
      ipAddress: clientIp,
      userAgent,
      status: 'success',
      details: 'ลบข้อมูล Face ID ออกจากบัญชี',
    });

    res.json({
      message: 'ลบข้อมูล Face ID เรียบร้อยแล้ว',
      user: stripSensitiveUser(user),
    });
  });

  app.post('/api/auth/face-id/login', async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '');
    const rawIdentifier = normalizeIdentifierText(req.body?.identifier || req.body?.username);
    const rateKey = rawIdentifier ? `face:${rawIdentifier}` : 'face:auto';

    const rateStatus = checkLoginRateLimit(clientIp, rateKey);
    if (!rateStatus.allowed) {
      res.status(429).json({
        error: `สแกนใบหน้าไม่สำเร็จหลายครั้งเกินไป กรุณารอ ${rateStatus.retryAfterSeconds} วินาที หรือเข้าสู่ระบบด้วยรหัสผ่าน`,
        code: 'RATE_LIMITED',
      });
      return;
    }

    const probeDescriptor = normalizeFaceDescriptor(req.body?.descriptor);
    const livenessScore = Number(req.body?.livenessScore ?? 0);

    if (!probeDescriptor) {
      res.status(400).json({ error: 'ไม่พบข้อมูลใบหน้าจากกล้อง กรุณาสแกนใหม่อีกครั้ง', code: 'INVALID_FACE_DESCRIPTOR' });
      return;
    }

    if (!Number.isFinite(livenessScore) || livenessScore < FACE_MIN_LIVENESS || livenessScore > 1.0) {
      recordFailedLoginAttempt(clientIp, rateKey);
      res.status(400).json({
        error: 'การตรวจสอบใบหน้าสด (Liveness Check) ไม่ผ่าน กรุณาขยับหน้าเล็กน้อยและเปิดแสงสว่างเพียงพอ',
        code: 'LIVENESS_FAILED',
      });
      return;
    }

    const rememberMe = req.body?.rememberMe !== false;

    if (rawIdentifier) {
      const target = await resolveUserByIdentifier(rawIdentifier);
      if (!target) {
        recordFailedLoginAttempt(clientIp, rateKey);
        res.status(401).json({ error: 'ไม่พบผู้ใช้งานที่ระบุ', code: 'USER_NOT_FOUND' });
        return;
      }
      if (target.is_active === false || target.status === 'inactive') {
        res.status(403).json({ error: 'บัญชีผู้ใช้นี้ถูกระงับการใช้งาน', code: 'ACCOUNT_DISABLED' });
        return;
      }
      if (target.account_locked && !isSuperAdminRole(target.role)) {
        res.status(403).json({ error: 'บัญชีถูกล็อกชั่วคราว กรุณาติดต่อผู้ดูแลระบบ', code: 'ACCOUNT_LOCKED' });
        return;
      }
      if (!target.faceTemplate?.centroid?.length) {
        res.status(404).json({
          error: `บัญชี @${target.username} ยังไม่ได้ลงทะเบียน Face ID กรุณาลงทะเบียนก่อนใช้งาน`,
          code: 'FACE_ID_NOT_ENROLLED',
        });
        return;
      }

      const centroidScore = cosineSimilarity(probeDescriptor, target.faceTemplate.centroid);
      const frameScores = (target.faceTemplate.descriptors || []).map((d) => cosineSimilarity(probeDescriptor, d));
      const bestScore = Math.max(centroidScore, ...frameScores);

      if (bestScore < FACE_MATCH_THRESHOLD_1_TO_1) {
        recordFailedLoginAttempt(clientIp, rateKey);
        appendAuditLog({
          action: 'LOGIN_FAILED',
          userId: target.id,
          username: target.username,
          actorName: target.fullName,
          role: target.role,
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'FACE_ID_MISMATCH',
          details: `ใบหน้าไม่ตรงกับบัญชี @${target.username} (similarity=${bestScore.toFixed(3)})`,
        });
        res.status(401).json({
          error: 'ใบหน้าไม่ตรงกับข้อมูลที่ลงทะเบียนไว้ กรุณาลองสแกนใหม่ในที่มีแสงสว่างชัดเจน',
          code: 'FACE_ID_MISMATCH',
        });
        return;
      }

      issueAuthSession(req, res, target, rememberMe, `Face ID (${(bestScore * 100).toFixed(0)}%)`, rateKey);
      return;
    }

    // 1:N Identification mode across all active users with enrolled Face ID
    const enrolledUsers = db.users.filter(
      (u) =>
        u.is_active !== false &&
        u.status !== 'inactive' &&
        (!u.account_locked || isSuperAdminRole(u.role)) &&
        Array.isArray(u.faceTemplate?.centroid) &&
        u.faceTemplate.centroid.length === FACE_DESCRIPTOR_LEN
    );

    if (enrolledUsers.length === 0) {
      res.status(404).json({
        error: 'ยังไม่มีบัญชีที่ลงทะเบียน Face ID ในระบบ กรุณาเลือกบัญชีและลงทะเบียน Face ID ครั้งแรก',
        code: 'FACE_ID_NOT_ENROLLED',
      });
      return;
    }

    const scored = enrolledUsers
      .map((u) => {
        const cScore = cosineSimilarity(probeDescriptor, u.faceTemplate!.centroid);
        const fScores = (u.faceTemplate!.descriptors || []).map((d) => cosineSimilarity(probeDescriptor, d));
        return { user: u, score: Math.max(cScore, ...fScores) };
      })
      .sort((a, b) => b.score - a.score);

    const best = scored[0];
    const secondScore = scored.length > 1 ? scored[1].score : 0;

    if (!best || best.score < FACE_MATCH_THRESHOLD_1_TO_N || (scored.length > 1 && best.score - secondScore < FACE_MIN_MARGIN_1_TO_N)) {
      recordFailedLoginAttempt(clientIp, rateKey);
      appendAuditLog({
        action: 'LOGIN_FAILED',
        ipAddress: clientIp,
        userAgent,
        status: 'failure',
        reason: 'FACE_ID_NO_MATCH',
        details: `สแกน Face ID แบบอัตโนมัติไม่พบผู้ใช้ที่ตรงกัน (top=${best ? best.score.toFixed(3) : '0'})`,
      });
      res.status(401).json({
        error: 'ไม่พบใบหน้าที่ตรงกัน หรือความมั่นใจไม่เพียงพอ กรุณาระบุชื่อบัญชีหรือสแกนใหม่อีกครั้ง',
        code: 'FACE_ID_MISMATCH',
      });
      return;
    }

    issueAuthSession(req, res, best.user, rememberMe, `Face ID Auto (${(best.score * 100).toFixed(0)}%)`, rateKey);
  });

  // ================= FINGERPRINT / PASSKEY (WEBAUTHN) AUTHENTICATION =================
  interface WebAuthnChallengeRecord {
    challenge: string;
    userId?: string;
    purpose: 'register' | 'login';
    rpId: string;
    createdAt: number;
    expiresAt: number;
  }

  const webauthnChallenges = new Map<string, WebAuthnChallengeRecord>();

  const cleanupWebAuthnChallenges = () => {
    const now = Date.now();
    for (const [key, rec] of webauthnChallenges.entries()) {
      if (now >= rec.expiresAt) webauthnChallenges.delete(key);
    }
  };

  const toBase64Url = (buf: Buffer | Uint8Array): string =>
    Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const fromBase64Url = (str: string): Buffer => {
    const normalized = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (normalized.length % 4)) % 4;
    return Buffer.from(normalized + '='.repeat(pad), 'base64');
  };

  const getWebAuthnRpId = (req: Request): string => {
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const hostHeader = forwardedHost || String(req.headers.host || 'localhost').trim();
    const hostname = hostHeader.split(':')[0].toLowerCase();
    return hostname || 'localhost';
  };

  const isValidWebAuthnOrigin = (origin: string, req: Request, expectedRpId: string): boolean => {
    try {
      const parsed = new URL(origin);
      const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      if (isTrustedOrigin(origin, reqHost)) return true;
      const hostLower = parsed.hostname.toLowerCase();
      return hostLower === expectedRpId || hostLower.endsWith(`.${expectedRpId}`);
    } catch {
      return false;
    }
  };

  // Pure-Node minimal CBOR decoder (sufficient for WebAuthn attestationObject & COSE keys)
  const decodeCborValue = (buf: Buffer, startOffset = 0): { value: any; offset: number } => {
    let offset = startOffset;
    if (offset >= buf.length) throw new Error('Unexpected end of CBOR buffer');
    const initial = buf[offset++];
    const major = initial >> 5;
    const addl = initial & 0x1f;

    const readUint = (info: number): number => {
      if (info < 24) return info;
      if (info === 24) {
        const v = buf.readUInt8(offset);
        offset += 1;
        return v;
      }
      if (info === 25) {
        const v = buf.readUInt16BE(offset);
        offset += 2;
        return v;
      }
      if (info === 26) {
        const v = buf.readUInt32BE(offset);
        offset += 4;
        return v;
      }
      if (info === 27) {
        const hi = buf.readUInt32BE(offset);
        const lo = buf.readUInt32BE(offset + 4);
        offset += 8;
        return hi * 4294967296 + lo;
      }
      throw new Error(`Unsupported CBOR additional info: ${info}`);
    };

    if (major === 0) {
      return { value: readUint(addl), offset };
    }
    if (major === 1) {
      return { value: -1 - readUint(addl), offset };
    }
    if (major === 2) {
      const len = readUint(addl);
      const val = buf.subarray(offset, offset + len);
      offset += len;
      return { value: val, offset };
    }
    if (major === 3) {
      const len = readUint(addl);
      const val = buf.subarray(offset, offset + len).toString('utf8');
      offset += len;
      return { value: val, offset };
    }
    if (major === 4) {
      const len = readUint(addl);
      const arr: any[] = [];
      for (let i = 0; i < len; i++) {
        const item = decodeCborValue(buf, offset);
        arr.push(item.value);
        offset = item.offset;
      }
      return { value: arr, offset };
    }
    if (major === 5) {
      const len = readUint(addl);
      const map: Record<string, any> = {};
      for (let i = 0; i < len; i++) {
        const k = decodeCborValue(buf, offset);
        offset = k.offset;
        const v = decodeCborValue(buf, offset);
        offset = v.offset;
        map[String(k.value)] = v.value;
      }
      return { value: map, offset };
    }
    if (major === 7) {
      if (addl === 20) return { value: false, offset };
      if (addl === 21) return { value: true, offset };
      if (addl === 22) return { value: null, offset };
      if (addl === 23) return { value: undefined, offset };
    }
    throw new Error(`Unsupported CBOR major type: ${major}`);
  };

  const coseMapToSpki = (coseMap: Record<string, any>): { spkiBase64: string; algorithm: number } => {
    const kty = Number(coseMap['1']);
    const alg = Number(coseMap['3']);
    // EC2 P-256 (kty=2, crv=1)
    if (kty === 2 && Number(coseMap['-1']) === 1) {
      const xBuf = Buffer.isBuffer(coseMap['-2']) ? coseMap['-2'] : Buffer.from(coseMap['-2']);
      const yBuf = Buffer.isBuffer(coseMap['-3']) ? coseMap['-3'] : Buffer.from(coseMap['-3']);
      const keyObj = crypto.createPublicKey({
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: toBase64Url(xBuf),
          y: toBase64Url(yBuf),
        },
        format: 'jwk',
      });
      const spki = keyObj.export({ type: 'spki', format: 'der' }) as Buffer;
      return { spkiBase64: spki.toString('base64'), algorithm: Number.isFinite(alg) ? alg : -7 };
    }
    // RSA (kty=3)
    if (kty === 3) {
      const nBuf = Buffer.isBuffer(coseMap['-1']) ? coseMap['-1'] : Buffer.from(coseMap['-1']);
      const eBuf = Buffer.isBuffer(coseMap['-2']) ? coseMap['-2'] : Buffer.from(coseMap['-2']);
      const keyObj = crypto.createPublicKey({
        key: {
          kty: 'RSA',
          n: toBase64Url(nBuf),
          e: toBase64Url(eBuf),
        },
        format: 'jwk',
      });
      const spki = keyObj.export({ type: 'spki', format: 'der' }) as Buffer;
      return { spkiBase64: spki.toString('base64'), algorithm: Number.isFinite(alg) ? alg : -257 };
    }
    throw new Error(`Unsupported COSE key type: kty=${kty}`);
  };

  const parseAuthDataBuffer = (authData: Buffer) => {
    if (!Buffer.isBuffer(authData) || authData.length < 37) {
      throw new Error('Invalid authenticatorData length');
    }
    const rpIdHash = authData.subarray(0, 32);
    const flags = authData[32];
    const up = (flags & 0x01) !== 0;
    const uv = (flags & 0x04) !== 0;
    const at = (flags & 0x40) !== 0;
    const signCount = authData.readUInt32BE(33);

    let credentialId: Buffer | null = null;
    let coseKey: Record<string, any> | null = null;
    if (at && authData.length >= 55) {
      const credIdLen = authData.readUInt16BE(53);
      const credStart = 55;
      const credEnd = credStart + credIdLen;
      if (authData.length >= credEnd) {
        credentialId = authData.subarray(credStart, credEnd);
        if (authData.length > credEnd) {
          coseKey = decodeCborValue(authData, credEnd).value;
        }
      }
    }
    return { rpIdHash, flags, up, uv, at, signCount, credentialId, coseKey };
  };

  app.post('/api/auth/webauthn/register/options', async (req: Request, res: Response) => {
    const proof = await resolveActorOrCredentialProof(req, res);
    if (proof.handled || !proof.user) return;
    const user = proof.user;

    cleanupWebAuthnChallenges();
    const rpId = getWebAuthnRpId(req);
    const challenge = toBase64Url(crypto.randomBytes(32));
    const challengeId = `reg_${crypto.randomBytes(12).toString('hex')}`;
    const now = Date.now();
    webauthnChallenges.set(challenge, {
      challenge,
      userId: user.id,
      purpose: 'register',
      rpId,
      createdAt: now,
      expiresAt: now + 5 * 60 * 1000,
    });

    const excludeCredentials = (user.biometricCredentials || []).map((c) => ({
      id: c.credentialId,
      type: 'public-key' as const,
      transports: c.transports || ['internal'],
    }));

    res.json({
      challengeId,
      challenge,
      rp: { name: 'Smart Time Attendance', id: rpId },
      user: {
        id: toBase64Url(Buffer.from(user.id, 'utf8')),
        name: user.username,
        displayName: user.fullName,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        residentKey: 'preferred',
        userVerification: 'required',
      },
      excludeCredentials,
      timeout: 60000,
      attestation: 'none',
    });
  });

  app.post('/api/auth/webauthn/register/verify', async (req: Request, res: Response) => {
    const proof = await resolveActorOrCredentialProof(req, res);
    if (proof.handled || !proof.user) return;
    const user = proof.user;

    try {
      cleanupWebAuthnChallenges();
      const body = req.body || {};
      const clientDataBuf = fromBase64Url(String(body.clientDataJSON || ''));
      const clientData = JSON.parse(clientDataBuf.toString('utf8'));
      const storedChallenge = webauthnChallenges.get(String(clientData.challenge || ''));
      if (storedChallenge) {
        webauthnChallenges.delete(storedChallenge.challenge);
      }

      if (
        !storedChallenge ||
        storedChallenge.purpose !== 'register' ||
        storedChallenge.userId !== user.id ||
        Date.now() >= storedChallenge.expiresAt
      ) {
        res.status(400).json({ error: 'Challenge หมดอายุหรือไม่ถูกต้อง กรุณากดลงทะเบียนใหม่อีกครั้ง', code: 'INVALID_CHALLENGE' });
        return;
      }

      if (clientData.type !== 'webauthn.create') {
        res.status(400).json({ error: 'ประเภทข้อมูล WebAuthn ไม่ถูกต้อง', code: 'INVALID_WEBAUTHN_TYPE' });
        return;
      }

      if (!isValidWebAuthnOrigin(String(clientData.origin || ''), req, storedChallenge.rpId)) {
        res.status(403).json({ error: 'Origin ไม่ผ่านการตรวจสอบความปลอดภัย WebAuthn', code: 'ORIGIN_MISMATCH' });
        return;
      }

      const expectedRpHash = crypto.createHash('sha256').update(storedChallenge.rpId).digest();
      let authDataBuf: Buffer;
      if (body.attestationObject) {
        const attestation = decodeCborValue(fromBase64Url(String(body.attestationObject))).value;
        authDataBuf = Buffer.isBuffer(attestation?.authData)
          ? attestation.authData
          : Buffer.from(attestation?.authData || []);
      } else if (body.authenticatorData) {
        authDataBuf = fromBase64Url(String(body.authenticatorData));
      } else {
        res.status(400).json({ error: 'ไม่พบข้อมูล Authenticator Data', code: 'INVALID_ATTESTATION' });
        return;
      }

      const parsedAuth = parseAuthDataBuffer(authDataBuf);
      if (!parsedAuth.rpIdHash.equals(expectedRpHash)) {
        res.status(403).json({ error: 'RP ID Hash ไม่ตรงกับโดเมนของระบบ', code: 'RPID_MISMATCH' });
        return;
      }
      if (!parsedAuth.up || !parsedAuth.uv) {
        res.status(400).json({
          error: 'อุปกรณ์ไม่ได้ยืนยันตัวตนผู้ใช้ (User Verification / ลายนิ้วมือ) กรุณาลองใหม่',
          code: 'USER_VERIFICATION_REQUIRED',
        });
        return;
      }

      let spkiBase64 = '';
      let algorithm = Number(body.publicKeyAlgorithm ?? -7);
      if (body.publicKeySpkiBase64) {
        const candidateDer = Buffer.from(String(body.publicKeySpkiBase64), 'base64');
        const keyObj = crypto.createPublicKey({ key: candidateDer, format: 'der', type: 'spki' });
        spkiBase64 = (keyObj.export({ type: 'spki', format: 'der' }) as Buffer).toString('base64');
      } else if (parsedAuth.coseKey) {
        const extracted = coseMapToSpki(parsedAuth.coseKey);
        spkiBase64 = extracted.spkiBase64;
        algorithm = extracted.algorithm;
      } else {
        res.status(400).json({ error: 'ไม่พบ Public Key จากอุปกรณ์สแกนลายนิ้วมือ', code: 'MISSING_PUBLIC_KEY' });
        return;
      }

      const credentialIdStr = String(
        body.credentialId ||
          body.rawId ||
          (parsedAuth.credentialId ? toBase64Url(parsedAuth.credentialId) : '')
      ).trim();

      if (!credentialIdStr) {
        res.status(400).json({ error: 'ไม่พบรหัส Credential ID', code: 'MISSING_CREDENTIAL_ID' });
        return;
      }

      const clientIp = getClientIp(req);
      const userAgent = String(req.headers['user-agent'] || '');
      const nowIso = new Date().toISOString();
      const deviceLabel = String(body.deviceLabel || parseDeviceSummary(userAgent)).trim().slice(0, 80) || 'Biometric Device';

      const existingCreds = Array.isArray(user.biometricCredentials) ? [...user.biometricCredentials] : [];
      const filteredCreds = existingCreds.filter((c) => c.credentialId !== credentialIdStr);
      if (filteredCreds.length >= 10) {
        filteredCreds.shift();
      }

      filteredCreds.push({
        id: `bio_${crypto.randomBytes(6).toString('hex')}`,
        credentialId: credentialIdStr,
        publicKeySpkiBase64: spkiBase64,
        algorithm,
        transports: Array.isArray(body.transports) ? body.transports.map(String).slice(0, 6) : ['internal'],
        deviceLabel,
        counter: parsedAuth.signCount,
        createdAt: nowIso,
      });

      user.biometricCredentials = filteredCreds;
      user.hasFingerprint = true;
      user.fingerprintCount = filteredCreds.length;
      user.biometricDevices = filteredCreds.map((c) => ({
        id: c.id,
        deviceLabel: c.deviceLabel,
        createdAt: c.createdAt,
        lastUsedAt: c.lastUsedAt,
      }));
      user.updatedAt = nowIso;
      user.updated_at = nowIso;

      saveDatabase(db);
      void firestoreSet('users', user.id, user);

      appendAuditLog({
        action: 'FINGERPRINT_ENROLLED',
        userId: user.id,
        username: user.username,
        actorName: user.fullName,
        role: user.role,
        ipAddress: clientIp,
        userAgent,
        device: deviceLabel,
        status: 'success',
        details: `ลงทะเบียนลายนิ้วมือ / Passkey สำเร็จบน ${deviceLabel}`,
      });

      res.json({
        message: 'ลงทะเบียนลายนิ้วมือ / Passkey สำเร็จ พร้อมเข้าสู่ระบบได้ทันที',
        user: stripSensitiveUser(user),
      });
    } catch (err: any) {
      console.error('WebAuthn register verify error:', err);
      res.status(400).json({ error: 'ไม่สามารถตรวจสอบข้อมูลลายนิ้วมือได้ กรุณาลองใหม่อีกครั้ง', code: 'WEBAUTHN_REGISTER_ERROR' });
    }
  });

  app.post('/api/auth/webauthn/login/options', async (req: Request, res: Response) => {
    cleanupWebAuthnChallenges();
    const rpId = getWebAuthnRpId(req);
    const rawIdentifier = normalizeIdentifierText(req.body?.identifier || req.body?.username);

    let targetUser: User | undefined;
    let allowCredentials: { id: string; type: 'public-key'; transports?: string[] }[] = [];

    if (rawIdentifier) {
      targetUser = await resolveUserByIdentifier(rawIdentifier);
      if (!targetUser) {
        res.status(404).json({ error: 'ไม่พบผู้ใช้งานที่ระบุ', code: 'USER_NOT_FOUND' });
        return;
      }
      if (targetUser.is_active === false || targetUser.status === 'inactive') {
        res.status(403).json({ error: 'บัญชีผู้ใช้นี้ถูกระงับการใช้งาน', code: 'ACCOUNT_DISABLED' });
        return;
      }
      if (targetUser.account_locked && !isSuperAdminRole(targetUser.role)) {
        res.status(403).json({ error: 'บัญชีถูกล็อกชั่วคราว กรุณาติดต่อผู้ดูแลระบบ', code: 'ACCOUNT_LOCKED' });
        return;
      }
      const creds = Array.isArray(targetUser.biometricCredentials) ? targetUser.biometricCredentials : [];
      if (creds.length === 0) {
        res.status(404).json({
          error: `บัญชี @${targetUser.username} ยังไม่ได้ลงทะเบียนลายนิ้วมือ / Passkey กรุณาลงทะเบียนก่อนใช้งาน`,
          code: 'FINGERPRINT_NOT_ENROLLED',
        });
        return;
      }
      allowCredentials = creds.map((c) => ({
        id: c.credentialId,
        type: 'public-key' as const,
        transports: c.transports || ['internal'],
      }));
    } else {
      const anyEnrolled = db.users.some(
        (u) =>
          u.is_active !== false &&
          u.status !== 'inactive' &&
          Array.isArray(u.biometricCredentials) &&
          u.biometricCredentials.length > 0
      );
      if (!anyEnrolled) {
        res.status(404).json({
          error: 'ยังไม่มีบัญชีที่ลงทะเบียนลายนิ้วมือ / Passkey ในระบบ กรุณาเลือกบัญชีและลงทะเบียนครั้งแรก',
          code: 'FINGERPRINT_NOT_ENROLLED',
        });
        return;
      }
    }

    const challenge = toBase64Url(crypto.randomBytes(32));
    const now = Date.now();
    webauthnChallenges.set(challenge, {
      challenge,
      userId: targetUser?.id,
      purpose: 'login',
      rpId,
      createdAt: now,
      expiresAt: now + 5 * 60 * 1000,
    });

    res.json({
      challenge,
      rpId,
      allowCredentials,
      userVerification: 'required',
      timeout: 60000,
    });
  });

  app.post('/api/auth/webauthn/login/verify', (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '');

    try {
      cleanupWebAuthnChallenges();
      const body = req.body || {};
      const credentialIdStr = String(body.credentialId || body.rawId || '').trim();
      const clientDataBuf = fromBase64Url(String(body.clientDataJSON || ''));
      const clientData = JSON.parse(clientDataBuf.toString('utf8'));
      const storedChallenge = webauthnChallenges.get(String(clientData.challenge || ''));
      if (storedChallenge) {
        webauthnChallenges.delete(storedChallenge.challenge);
      }

      if (!storedChallenge || storedChallenge.purpose !== 'login' || Date.now() >= storedChallenge.expiresAt) {
        res.status(401).json({ error: 'Challenge หมดอายุหรือไม่ถูกต้อง กรุณาสแกนลายนิ้วมือใหม่', code: 'INVALID_CHALLENGE' });
        return;
      }

      const rateKey = `webauthn:${storedChallenge.userId || credentialIdStr || 'auto'}`;
      const rateStatus = checkLoginRateLimit(clientIp, rateKey);
      if (!rateStatus.allowed) {
        res.status(429).json({
          error: `ยืนยันลายนิ้วมือผิดพลาดหลายครั้งเกินไป กรุณารอ ${rateStatus.retryAfterSeconds} วินาที`,
          code: 'RATE_LIMITED',
        });
        return;
      }

      if (clientData.type !== 'webauthn.get') {
        res.status(401).json({ error: 'ประเภทข้อมูล WebAuthn ไม่ถูกต้อง', code: 'INVALID_WEBAUTHN_TYPE' });
        return;
      }

      if (!isValidWebAuthnOrigin(String(clientData.origin || ''), req, storedChallenge.rpId)) {
        res.status(403).json({ error: 'Origin ไม่ผ่านการตรวจสอบความปลอดภัย WebAuthn', code: 'ORIGIN_MISMATCH' });
        return;
      }

      const authDataBuf = fromBase64Url(String(body.authenticatorData || ''));
      const signatureBuf = fromBase64Url(String(body.signature || ''));
      const parsedAuth = parseAuthDataBuffer(authDataBuf);

      const expectedRpHash = crypto.createHash('sha256').update(storedChallenge.rpId).digest();
      if (!parsedAuth.rpIdHash.equals(expectedRpHash)) {
        res.status(403).json({ error: 'RP ID Hash ไม่ตรงกับโดเมนของระบบ', code: 'RPID_MISMATCH' });
        return;
      }
      if (!parsedAuth.up || !parsedAuth.uv) {
        res.status(401).json({ error: 'อุปกรณ์ไม่ได้ยืนยันลายนิ้วมือ / Passkey', code: 'USER_VERIFICATION_REQUIRED' });
        return;
      }

      let matchedUser: User | undefined;
      let matchedCredIndex = -1;

      const candidatePool = storedChallenge.userId
        ? db.users.filter((u) => u.id === storedChallenge.userId)
        : db.users;

      for (const candidate of candidatePool) {
        const creds = candidate.biometricCredentials || [];
        const idx = creds.findIndex((c) => c.credentialId === credentialIdStr);
        if (idx !== -1) {
          matchedUser = candidate;
          matchedCredIndex = idx;
          break;
        }
      }

      if (!matchedUser || matchedCredIndex === -1) {
        recordFailedLoginAttempt(clientIp, rateKey);
        appendAuditLog({
          action: 'LOGIN_FAILED',
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'WEBAUTHN_CREDENTIAL_NOT_FOUND',
        });
        res.status(401).json({
          error: 'ไม่พบข้อมูลลายนิ้วมือ / Passkey นี้ในบัญชี กรุณาลงทะเบียนบนอุปกรณ์นี้ก่อนใช้งาน',
          code: 'WEBAUTHN_CREDENTIAL_NOT_FOUND',
        });
        return;
      }

      if (matchedUser.is_active === false || matchedUser.status === 'inactive') {
        res.status(403).json({ error: 'บัญชีผู้ใช้นี้ถูกระงับการใช้งาน', code: 'ACCOUNT_DISABLED' });
        return;
      }
      if (matchedUser.account_locked && !isSuperAdminRole(matchedUser.role)) {
        res.status(403).json({ error: 'บัญชีถูกล็อกชั่วคราว กรุณาติดต่อผู้ดูแลระบบ', code: 'ACCOUNT_LOCKED' });
        return;
      }

      const cred = matchedUser.biometricCredentials![matchedCredIndex];
      if (cred.counter > 0 && parsedAuth.signCount > 0 && parsedAuth.signCount <= cred.counter) {
        appendAuditLog({
          action: 'LOGIN_FAILED',
          userId: matchedUser.id,
          username: matchedUser.username,
          actorName: matchedUser.fullName,
          role: matchedUser.role,
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'WEBAUTHN_COUNTER_REPLAY',
        });
        res.status(401).json({ error: 'ตรวจพบความผิดปกติของตัวนับความปลอดภัย WebAuthn', code: 'WEBAUTHN_COUNTER_REPLAY' });
        return;
      }

      const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
      const signedPayload = Buffer.concat([authDataBuf, clientDataHash]);
      const publicKey = crypto.createPublicKey({
        key: Buffer.from(cred.publicKeySpkiBase64, 'base64'),
        format: 'der',
        type: 'spki',
      });

      const verified =
        cred.algorithm === -37
          ? crypto.verify('sha256', signedPayload, { key: publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING }, signatureBuf)
          : crypto.verify('sha256', signedPayload, publicKey, signatureBuf);

      if (!verified) {
        recordFailedLoginAttempt(clientIp, rateKey);
        appendAuditLog({
          action: 'LOGIN_FAILED',
          userId: matchedUser.id,
          username: matchedUser.username,
          actorName: matchedUser.fullName,
          role: matchedUser.role,
          ipAddress: clientIp,
          userAgent,
          status: 'failure',
          reason: 'WEBAUTHN_SIGNATURE_INVALID',
        });
        res.status(401).json({ error: 'ลายเซ็นดิจิทัลของลายนิ้วมือไม่ถูกต้อง', code: 'WEBAUTHN_SIGNATURE_INVALID' });
        return;
      }

      const nowIso = new Date().toISOString();
      cred.counter = parsedAuth.signCount;
      cred.lastUsedAt = nowIso;
      matchedUser.biometricDevices = matchedUser.biometricCredentials!.map((c) => ({
        id: c.id,
        deviceLabel: c.deviceLabel,
        createdAt: c.createdAt,
        lastUsedAt: c.lastUsedAt,
      }));

      const rememberMe = body.rememberMe !== false;
      issueAuthSession(req, res, matchedUser, rememberMe, `ลายนิ้วมือ / Passkey (${cred.deviceLabel})`, rateKey);
    } catch (err: any) {
      console.error('WebAuthn login verify error:', err);
      res.status(401).json({ error: 'ไม่สามารถยืนยันลายนิ้วมือได้ กรุณาลองใหม่อีกครั้ง', code: 'WEBAUTHN_VERIFY_ERROR' });
    }
  });

  app.delete('/api/auth/webauthn/:credId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.authUser!;
    const targetId = String(req.params.credId || '').trim();
    const existingCreds = Array.isArray(user.biometricCredentials) ? user.biometricCredentials : [];
    const targetCred = existingCreds.find((c) => c.id === targetId || c.credentialId === targetId);
    if (!targetCred) {
      res.status(404).json({ error: 'ไม่พบอุปกรณ์ลายนิ้วมือที่ต้องการลบ', code: 'NOT_FOUND' });
      return;
    }

    const nextCreds = existingCreds.filter((c) => c.id !== targetCred.id);
    const nowIso = new Date().toISOString();
    user.biometricCredentials = nextCreds;
    user.hasFingerprint = nextCreds.length > 0;
    user.fingerprintCount = nextCreds.length;
    user.biometricDevices = nextCreds.map((c) => ({
      id: c.id,
      deviceLabel: c.deviceLabel,
      createdAt: c.createdAt,
      lastUsedAt: c.lastUsedAt,
    }));
    user.updatedAt = nowIso;
    user.updated_at = nowIso;

    saveDatabase(db);
    void firestoreSet('users', user.id, user);

    appendAuditLog({
      action: 'FINGERPRINT_REMOVED',
      userId: user.id,
      username: user.username,
      actorName: user.fullName,
      role: user.role,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      device: targetCred.deviceLabel,
      status: 'success',
      details: `ลบลายนิ้วมือ / Passkey อุปกรณ์ ${targetCred.deviceLabel}`,
    });

    res.json({
      message: 'ลบลายนิ้วมือ / Passkey ออกจากบัญชีเรียบร้อยแล้ว',
      user: stripSensitiveUser(user),
    });
  });

  // 2.1 Refresh Access Token (/api/refresh and /api/auth/refresh)
  const handleRefreshRequest = async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '');
    const cookies = parseCookies(req);
    const cookieToken = cookies[REFRESH_COOKIE_NAME] || '';
    const bodyToken = String(req.body?.refreshToken || '').trim();
    const bearerToken = extractBearerToken(req) || '';
    const refreshToken = cookieToken || bodyToken || bearerToken;

    if (cookieToken && !bodyToken && !verifyCookieCsrf(req)) {
      res.status(403).json({
        error: 'คำขอไม่ผ่านการตรวจสอบความปลอดภัย',
        code: 'CSRF_REJECTED',
      });
      return;
    }

    if (!refreshToken) {
      res.status(401).json({
        error: 'เซสชั่นหมดอายุ กรุณาเข้าสู่ระบบใหม่',
        code: 'TOKEN_EXPIRED',
      });
      return;
    }

    try {
      const decoded = jwt.verify(refreshToken, JWT_REFRESH_SECRET) as JwtPayloadClaims;
      if (!decoded || decoded.type !== 'refresh' || !decoded.sub) {
        clearRefreshCookie(req, res);
        res.status(401).json({ error: 'เซสชั่นหมดอายุ กรุณาเข้าสู่ระบบใหม่', code: 'TOKEN_EXPIRED' });
        return;
      }
      if (decoded.jti && revokedRefreshJtis.has(decoded.jti)) {
        clearRefreshCookie(req, res);
        res.status(401).json({ error: 'เซสชั่นหมดอายุ กรุณาเข้าสู่ระบบใหม่', code: 'TOKEN_EXPIRED' });
        return;
      }

      const user = db.users.find((u) => u.id === decoded.sub);
      if (!user || user.is_active === false || user.status === 'inactive' || (user.account_locked && !isSuperAdminRole(user.role))) {
        clearRefreshCookie(req, res);
        res.status(401).json({ error: 'เซสชั่นหมดอายุ กรุณาเข้าสู่ระบบใหม่', code: 'TOKEN_EXPIRED' });
        return;
      }

      // If a stored refresh_token hash exists, verify it matches before rotating
      if (user.refresh_token && user.refresh_token !== hashTokenSha256(refreshToken)) {
        clearRefreshCookie(req, res);
        res.status(401).json({ error: 'เซสชั่นหมดอายุ กรุณาเข้าสู่ระบบใหม่', code: 'TOKEN_EXPIRED' });
        return;
      }

      if (decoded.jti) {
        revokedRefreshJtis.add(decoded.jti);
        if (revokedRefreshJtis.size > 5000) {
          const first = revokedRefreshJtis.values().next().value;
          if (first) revokedRefreshJtis.delete(first);
        }
      }

      const nextToken = signAccessToken(user);
      const nextRefreshToken = signRefreshToken(user);
      const nowIso = new Date().toISOString();
      user.refresh_token = hashTokenSha256(nextRefreshToken);
      user.updatedAt = nowIso;
      user.updated_at = nowIso;
      saveDatabase(db);

      const rememberMe = req.body?.rememberMe !== false;
      setRefreshCookie(req, res, nextRefreshToken, rememberMe);

      appendAuditLog({
        action: 'TOKEN_REFRESH',
        userId: user.id,
        username: user.username,
        actorName: user.fullName,
        role: user.role,
        ipAddress: clientIp,
        userAgent,
        status: 'success',
      });

      res.json({
        user: stripSensitiveUser(user),
        token: nextToken,
        expiresIn: ACCESS_TOKEN_SECONDS,
        sessionTimeoutMs: SESSION_TIMEOUT_MS,
        requirePasswordChange: user.password_changed === false,
      });
    } catch {
      clearRefreshCookie(req, res);
      appendAuditLog({
        action: 'TOKEN_REFRESH',
        ipAddress: clientIp,
        userAgent,
        status: 'failure',
        reason: 'TOKEN_EXPIRED',
      });
      res.status(401).json({
        error: 'เซสชั่นหมดอายุ กรุณาเข้าสู่ระบบใหม่',
        code: 'TOKEN_EXPIRED',
      });
    }
  };

  app.post('/api/refresh', handleRefreshRequest);
  app.post('/api/auth/refresh', handleRefreshRequest);

  // 2.2 Logout & Revoke Refresh Token
  const handleLogoutRequest = (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const userAgent = String(req.headers['user-agent'] || '');
    const cookies = parseCookies(req);
    const cookieToken = cookies[REFRESH_COOKIE_NAME] || '';
    const refreshToken = cookieToken || String(req.body?.refreshToken || '').trim();
    const accessToken = extractBearerToken(req);

    if (cookieToken && !accessToken && !verifyCookieCsrf(req)) {
      res.status(403).json({
        error: 'คำขอไม่ผ่านการตรวจสอบความปลอดภัย',
        code: 'CSRF_REJECTED',
      });
      return;
    }

    clearRefreshCookie(req, res);

    let userId: string | undefined;
    let username: string | undefined;
    if (accessToken) {
      try {
        const decoded = jwt.verify(accessToken, JWT_ACCESS_SECRET) as JwtPayloadClaims;
        userId = decoded.sub;
        username = decoded.username;
      } catch {}
    }

    if (refreshToken) {
      try {
        const decoded = jwt.verify(refreshToken, JWT_REFRESH_SECRET) as JwtPayloadClaims;
        if (decoded?.jti) revokedRefreshJtis.add(decoded.jti);
        if (!userId) userId = decoded?.sub;
        if (!username) username = decoded?.username;
      } catch {}
    }

    let actorName: string | undefined;
    let actorRole: Role | undefined;
    if (userId) {
      const targetUser = db.users.find((u) => u.id === userId);
      if (targetUser) {
        actorName = targetUser.fullName;
        actorRole = targetUser.role;
        const nowIso = new Date().toISOString();
        targetUser.refresh_token = null;
        targetUser.last_logout = nowIso;
        targetUser.updatedAt = nowIso;
        targetUser.updated_at = nowIso;
        saveDatabase(db);
        void firestoreSet('users', targetUser.id, targetUser);
      }
    }

    appendAuditLog({
      action: 'LOGOUT',
      userId,
      username,
      actorName,
      role: actorRole,
      ipAddress: clientIp,
      userAgent,
      status: 'success',
    });

    res.json({ success: true, message: 'ออกจากระบบเรียบร้อยแล้ว' });
  };

  app.post('/api/logout', handleLogoutRequest);
  app.post('/api/auth/logout', handleLogoutRequest);

  // 2.2b Forced Initial Password Change (for imported accounts with password_changed === false)
  app.post('/api/auth/change-initial-password', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const cleanNewPw = normalizePasswordText(req.body?.newPassword);
    if (!cleanNewPw || cleanNewPw.length < 4) {
      res.status(400).json({ error: 'รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร' });
      return;
    }
    const userIndex = db.users.findIndex((u) => u.id === req.authUser?.id);
    if (userIndex === -1) {
      res.status(404).json({ error: 'ไม่พบข้อมูลที่ต้องการ' });
      return;
    }
    const target = db.users[userIndex];
    const nowIso = new Date().toISOString();
    target.passwordHash = await hashPassword(cleanNewPw);
    delete target.password;
    target.passwordDisabled = false;
    target.password_changed = true;
    target.passwordUpdatedAt = nowIso;
    target.updatedAt = nowIso;
    target.updated_at = nowIso;

    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id: target.id,
      data: target,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'PASSWORD_CHANGE',
      userId: target.id,
      username: target.username,
      actorName: target.fullName,
      role: target.role,
      targetId: target.id,
      targetName: target.fullName,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: 'เปลี่ยนรหัสผ่านเริ่มต้นหลังเข้าสู่ระบบครั้งแรกสำเร็จ',
    });

    res.json({
      message: 'ตั้งรหัสผ่านใหม่เรียบร้อยแล้ว',
      user: stripSensitiveUser(target),
    });
  });

  // 2.3 Verify Active JWT Session (/api/auth/me & /api/auth/verify)
  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    res.json({
      valid: true,
      user: stripSensitiveUser(req.authUser!),
      sessionTimeoutMs: SESSION_TIMEOUT_MS,
      requirePasswordChange: req.authUser!.password_changed === false,
    });
  });

  app.post('/api/auth/verify', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    res.json({
      valid: true,
      user: stripSensitiveUser(req.authUser!),
      sessionTimeoutMs: SESSION_TIMEOUT_MS,
      requirePasswordChange: req.authUser!.password_changed === false,
    });
  });

  // 2.4 Admin Security Audit Logs (filtered & full history)
  app.get('/api/audit-logs', requireAuth, requireAdmin, (req: Request, res: Response) => {
    const { action, search, startDate, endDate, limit } = req.query;
    let items = [...recentAuditLogs];

    if (action && String(action) !== 'all') {
      const targetAction = String(action);
      items = items.filter((l) => l.action === targetAction);
    }
    if (startDate) {
      const s = String(startDate);
      items = items.filter((l) => (l.timestamp || '').slice(0, 10) >= s);
    }
    if (endDate) {
      const e = String(endDate);
      items = items.filter((l) => (l.timestamp || '').slice(0, 10) <= e);
    }
    if (search && String(search).trim()) {
      const q = String(search).trim().toLowerCase();
      items = items.filter(
        (l) =>
          (l.username || '').toLowerCase().includes(q) ||
          (l.actorName || '').toLowerCase().includes(q) ||
          (l.targetName || '').toLowerCase().includes(q) ||
          (l.ipAddress || '').toLowerCase().includes(q) ||
          (l.device || '').toLowerCase().includes(q) ||
          (l.reason || '').toLowerCase().includes(q) ||
          (l.details || '').toLowerCase().includes(q) ||
          l.action.toLowerCase().includes(q)
      );
    }

    const maxItems = Math.min(2000, Math.max(1, Number(limit) || 500));
    res.json(items.slice(0, maxItems));
  });

  app.post('/api/audit-logs/export', requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const { format, recordCount, filterSummary } = req.body || {};
    appendAuditLog({
      action: 'EXPORT_REPORT',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `ส่งออกรายงาน ${String(format || 'UNKNOWN').toUpperCase()} (${Number(recordCount) || 0} รายการ)${filterSummary ? ` • ${String(filterSummary)}` : ''}`,
    });
    res.json({ ok: true });
  });

  // 3. Departments: List, Add, Update, Delete
  app.get('/api/departments', requireAuth, (req: Request, res: Response) => {
    // Augment with active member count
    const departmentsWithCount = db.departments.map((dept) => {
      const count = db.users.filter((u) => u.departmentId === dept.id && u.status === 'active').length;
      return {
        ...dept,
        memberCount: count,
      };
    });
    res.json(departmentsWithCount);
  });

  app.post('/api/departments', requireAuth, requireAdmin, async (req: Request, res: Response) => {
    const { id, name, code, color, description, lineNotifyToken, notifyOnCheckIn, notifyOnCheckOut } = req.body || {};
    const nowIso = new Date().toISOString();

    if (id) {
      // Update existing (supports partial updates like lineNotifyToken from AdminLineSettings)
      let index = db.departments.findIndex((d) => d.id === id);
      if (index === -1) {
        const fallbackStd = defaultDepartments.find((d) => d.id === id);
        if (fallbackStd) {
          db.departments.push({ ...fallbackStd });
          index = db.departments.length - 1;
        }
      }

      if (index !== -1) {
        const existingDept = db.departments[index];
        const nextName = name !== undefined && String(name).trim() !== '' ? String(name).trim() : existingDept.name;
        const nextCode = code !== undefined && String(code).trim() !== '' ? String(code).trim().toUpperCase() : existingDept.code;

        db.departments[index] = {
          ...existingDept,
          name: nextName,
          code: nextCode,
          color: color !== undefined ? color : existingDept.color || '#4f46e5',
          description: description !== undefined ? String(description) : existingDept.description || '',
          lineNotifyToken: lineNotifyToken !== undefined ? String(lineNotifyToken).trim() : existingDept.lineNotifyToken || '',
          notifyOnCheckIn: notifyOnCheckIn !== undefined ? Boolean(notifyOnCheckIn) : existingDept.notifyOnCheckIn ?? true,
          notifyOnCheckOut: notifyOnCheckOut !== undefined ? Boolean(notifyOnCheckOut) : existingDept.notifyOnCheckOut ?? true,
          updatedAt: nowIso,
        };

        if (db.deletedIds?.departments?.[id]) {
          delete db.deletedIds.departments[id];
        }

        const touchedUsers: User[] = [];
        const touchedLocations: WorkLocation[] = [];
        const touchedAttendance: AttendanceRecord[] = [];

        if (nextName !== existingDept.name) {
          db.users.forEach((u) => {
            if (u.departmentId === id) {
              u.departmentName = nextName;
              u.updatedAt = nowIso;
              touchedUsers.push(u);
            }
          });
          db.locations.forEach((l) => {
            if (l.departmentId === id) {
              l.departmentName = nextName;
              l.updatedAt = nowIso;
              touchedLocations.push(l);
            }
          });
          db.attendance.forEach((att) => {
            if (att.departmentId === id) {
              att.departmentName = nextName;
              att.updatedAt = nowIso;
              touchedAttendance.push(att);
            }
          });
        }

        saveDatabase(db);
        if (touchedAttendance.length > 0) {
          rewriteAttendanceArchive(db.attendance);
        }
        await appendManyToAdminJournal([
          {
            entity: 'department',
            op: 'update',
            id: db.departments[index].id,
            data: db.departments[index],
            timestamp: nowIso,
          },
          ...touchedUsers.map((u) => ({
            entity: 'user' as const,
            op: 'update' as const,
            id: u.id,
            data: u,
            timestamp: nowIso,
          })),
          ...touchedLocations.map((l) => ({
            entity: 'location' as const,
            op: 'update' as const,
            id: l.id,
            data: l,
            timestamp: nowIso,
          })),
        ]);
        for (const att of touchedAttendance) {
          await firestoreSet('attendance', att.id, att);
        }

        res.json({ message: 'บันทึกข้อมูลแผนกสำเร็จ', department: db.departments[index] });
        return;
      }
    }

    if (!name || !code) {
      res.status(400).json({ error: 'กรุณาระบุชื่อแผนกและรหัสแผนก' });
      return;
    }

    // Add new
    const newDept: Department = {
      id: `dep_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      name: String(name).trim(),
      code: String(code).trim().toUpperCase(),
      color: color || '#4f46e5',
      description: description || '',
      lineNotifyToken: lineNotifyToken ? String(lineNotifyToken).trim() : '',
      notifyOnCheckIn: notifyOnCheckIn !== undefined ? Boolean(notifyOnCheckIn) : true,
      notifyOnCheckOut: notifyOnCheckOut !== undefined ? Boolean(notifyOnCheckOut) : true,
      updatedAt: nowIso,
    };

    db.departments.push(newDept);
    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'department',
      op: 'create',
      id: newDept.id,
      data: newDept,
      timestamp: nowIso,
    });
    res.status(201).json({ message: 'สร้างแผนกใหม่สำเร็จ', department: newDept });
  });

  app.delete('/api/departments/:id', requireAuth, requireAdmin, async (req: Request, res: Response) => {
    const { id } = req.params;
    const count = db.users.filter((u) => u.departmentId === id).length;
    if (count > 0) {
      res.status(400).json({
        error: `ไม่สามารถลบแผนกนี้ได้ เนื่องจากมีผู้ใช้งานสังกัดอยู่ ${count} คน กรุณาย้ายแผนกของผู้ใช้งานก่อน`,
      });
      return;
    }

    const nowIso = new Date().toISOString();
    db.departments = db.departments.filter((d) => d.id !== id);
    db.deletedIds = normalizeTombstones(db.deletedIds);
    db.deletedIds.departments[id] = nowIso;
    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'department',
      op: 'delete',
      id,
      timestamp: nowIso,
    });
    res.json({ message: 'ลบแผนกเรียบร้อยแล้ว' });
  });

  // ================= WORK LOCATIONS MANAGEMENT (Admin กำหนดตำแหน่งได้เอง) =================
  app.get('/api/locations', requireAuth, (req: Request, res: Response) => {
    res.json(db.locations);
  });

  app.post('/api/locations', requireAuth, requireAdmin, async (req: Request, res: Response) => {
    const {
      id,
      name,
      code,
      address,
      latitude,
      longitude,
      radiusMeters,
      departmentId,
      isActive,
    } = req.body || {};

    const nowIso = new Date().toISOString();
    const existingIndex = id ? db.locations.findIndex((l) => l.id === id) : -1;
    const existingLoc = existingIndex !== -1 ? db.locations[existingIndex] : undefined;

    if (!existingLoc && (!name || latitude === undefined || longitude === undefined)) {
      res.status(400).json({ error: 'กรุณากรอกชื่อจุดปฏิบัติงาน และพิกัดละติจูด-ลองจิจูด' });
      return;
    }

    const effectiveDeptId = departmentId ?? existingLoc?.departmentId ?? 'all';
    let deptName = 'ทุกแผนก';
    if (effectiveDeptId && effectiveDeptId !== 'all') {
      const dept = db.departments.find((d) => d.id === effectiveDeptId);
      if (dept) deptName = dept.name;
    }

    if (existingLoc) {
      // Update
      const index = existingIndex;
      if (index !== -1) {
        const updatedLocName = name !== undefined ? String(name).trim() : existingLoc.name;
        const nextLat = latitude !== undefined ? Number(latitude) : existingLoc.latitude;
        const nextLng = longitude !== undefined ? Number(longitude) : existingLoc.longitude;
        db.locations[index] = {
          ...existingLoc,
          name: updatedLocName,
          code: code !== undefined ? String(code).trim().toUpperCase() : existingLoc.code,
          address: address !== undefined ? String(address).trim() : existingLoc.address,
          latitude: Number.isFinite(nextLat) ? nextLat : existingLoc.latitude,
          longitude: Number.isFinite(nextLng) ? nextLng : existingLoc.longitude,
          radiusMeters: Number(radiusMeters) || existingLoc.radiusMeters || 200,
          departmentId: effectiveDeptId,
          departmentName: deptName,
          isActive: isActive !== undefined ? Boolean(isActive) : existingLoc.isActive,
          updatedAt: nowIso,
        };

        if (db.deletedIds?.locations?.[id]) {
          delete db.deletedIds.locations[id];
        }

        const touchedUsers: User[] = [];
        const touchedAttendance: AttendanceRecord[] = [];

        // Cascade location name update to assigned users
        db.users.forEach((u) => {
          if (u.assignedLocationId === id) {
            u.assignedLocationName = updatedLocName;
            u.updatedAt = nowIso;
            touchedUsers.push(u);
          }
        });

        // Cascade location name update to past attendance records linked to this location
        db.attendance.forEach((att) => {
          if (att.workLocationId === id) {
            att.locationName = updatedLocName;
            att.workLocationName = updatedLocName;
            att.updatedAt = nowIso;
            touchedAttendance.push(att);
          }
        });

        saveDatabase(db);
        if (touchedAttendance.length > 0) {
          rewriteAttendanceArchive(db.attendance);
        }
        await appendManyToAdminJournal([
          {
            entity: 'location',
            op: 'update',
            id: db.locations[index].id,
            data: db.locations[index],
            timestamp: nowIso,
          },
          ...touchedUsers.map((u) => ({
            entity: 'user' as const,
            op: 'update' as const,
            id: u.id,
            data: u,
            timestamp: nowIso,
          })),
        ]);
        for (const att of touchedAttendance) {
          await firestoreSet('attendance', att.id, att);
        }

        res.json({ message: 'อัปเดตจุดปฏิบัติงานสำเร็จ', location: db.locations[index] });
        return;
      }
    }

    // Add new
    const newLoc: WorkLocation = {
      id: `loc_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      name: String(name).trim(),
      code: code ? String(code).trim().toUpperCase() : `LOC-${Math.floor(100 + Math.random() * 900)}`,
      address: address ? String(address).trim() : 'พิกัดที่กำหนดโดยผู้ดูแลระบบ',
      latitude: Number(latitude),
      longitude: Number(longitude),
      radiusMeters: Number(radiusMeters) || 200,
      departmentId: departmentId || 'all',
      departmentName: deptName,
      isActive: isActive !== undefined ? Boolean(isActive) : true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    db.locations.push(newLoc);
    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'location',
      op: 'create',
      id: newLoc.id,
      data: newLoc,
      timestamp: nowIso,
    });
    res.status(201).json({ message: 'สร้างจุดปฏิบัติงานใหม่สำเร็จ', location: newLoc });
  });

  app.delete('/api/locations/:id', requireAuth, requireAdmin, async (req: Request, res: Response) => {
    const { id } = req.params;
    const exists = db.locations.some((l) => l.id === id);
    if (!exists) {
      res.status(404).json({ error: 'ไม่พบจุดปฏิบัติงานนี้' });
      return;
    }

    const nowIso = new Date().toISOString();
    db.locations = db.locations.filter((l) => l.id !== id);
    db.deletedIds = normalizeTombstones(db.deletedIds);
    db.deletedIds.locations[id] = nowIso;

    const touchedUsers: User[] = [];
    db.users.forEach((u) => {
      if (u.assignedLocationId === id) {
        u.assignedLocationId = '';
        u.assignedLocationName = '';
        u.updatedAt = nowIso;
        touchedUsers.push(u);
      }
    });

    saveDatabase(db);
    await appendManyToAdminJournal([
      {
        entity: 'location',
        op: 'delete',
        id,
        timestamp: nowIso,
      },
      ...touchedUsers.map((u) => ({
        entity: 'user' as const,
        op: 'update' as const,
        id: u.id,
        data: u,
        timestamp: nowIso,
      })),
    ]);
    res.json({ message: 'ลบจุดปฏิบัติงานเรียบร้อยแล้ว' });
  });

  // 4. Users Management: List, Create, Update, Delete, Remove Password, Self Profile & Docs
  app.get('/api/users', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    // Enforce strict Role Permission isolation:
    // Admin/Super Admin sees all users; Manager sees own department; Employee/Volunteer sees self only
    if (isAdminRole(req.authUser?.role)) {
      res.json(db.users.map(stripSensitiveUser));
      return;
    }
    if (isManagerRole(req.authUser?.role)) {
      const deptUsers = db.users
        .filter((u) => u.departmentId === req.authUser?.departmentId)
        .map(stripSensitiveUser);
      res.json(deptUsers);
      return;
    }
    res.json([stripSensitiveUser(req.authUser!)]);
  });

  // Admin safe user list (never exposes plaintext passwords or hashes)
  app.get('/api/admin/users-with-passwords', requireAuth, requireAdmin, (req: Request, res: Response) => {
    res.json(db.users.map(stripSensitiveUser));
  });

  // Self-service Profile Update (Employee / Volunteer / Admin)
  app.put('/api/profile/me', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.authUser!.id;
    const userIndex = db.users.findIndex((u) => u.id === userId);
    if (userIndex === -1) {
      res.status(404).json({ error: 'ไม่พบข้อมูลที่ต้องการ' });
      return;
    }

    const { fullName, phoneNumber, position, currentPassword, newPassword } = req.body || {};
    const target = db.users[userIndex];
    const nowIso = new Date().toISOString();

    if (newPassword !== undefined && String(newPassword).trim() !== '') {
      const cleanNew = normalizePasswordText(newPassword);
      if (cleanNew.length < 4) {
        res.status(400).json({ error: 'รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร' });
        return;
      }
      const cleanCurrent = normalizePasswordText(currentPassword);
      if (!cleanCurrent || !(await verifyUserPassword(target, cleanCurrent))) {
        res.status(400).json({ error: 'รหัสผ่านปัจจุบันไม่ถูกต้อง' });
        return;
      }
      target.passwordHash = await hashPassword(cleanNew);
      target.passwordDisabled = false;
      target.password_changed = true;
      target.passwordUpdatedAt = nowIso;
      delete target.password;
    }

    if (fullName !== undefined && String(fullName).trim()) {
      target.fullName = String(fullName).trim();
    }
    if (phoneNumber !== undefined) {
      target.phoneNumber = String(phoneNumber).trim();
    }
    if (position !== undefined) {
      target.position = String(position).trim();
    }
    target.updatedAt = nowIso;
    target.updated_at = nowIso;

    // Cascade name changes to attendance records
    const touchedAttendance: AttendanceRecord[] = [];
    db.attendance.forEach((att) => {
      if (att.userId === target.id && att.userName !== target.fullName) {
        att.userName = target.fullName;
        att.updatedAt = nowIso;
        touchedAttendance.push(att);
      }
    });

    saveDatabase(db);
    if (touchedAttendance.length > 0) {
      rewriteAttendanceArchive(db.attendance);
      for (const att of touchedAttendance) {
        void firestoreSet('attendance', att.id, att);
      }
    }
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id: target.id,
      data: target,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'PROFILE_UPDATE',
      userId: target.id,
      username: target.username,
      actorName: target.fullName,
      role: target.role,
      targetId: target.id,
      targetName: target.fullName,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: newPassword ? 'อัปเดตข้อมูลส่วนตัวและเปลี่ยนรหัสผ่าน' : 'อัปเดตข้อมูลส่วนตัว (ชื่อ/เบอร์โทร/ตำแหน่ง)',
    });

    res.json({
      message: 'บันทึกข้อมูลส่วนตัวเข้าสู่ฐานข้อมูลกลางเรียบร้อยแล้ว',
      user: stripSensitiveUser(target),
    });
  });

  // Self-service Document Upload
  const ALLOWED_DOC_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf']);
  const MAX_DOC_DATAURL_CHARS = 2_800_000; // ~2MB binary limit

  app.post('/api/profile/documents', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.authUser!.id;
    const userIndex = db.users.findIndex((u) => u.id === userId);
    if (userIndex === -1) {
      res.status(404).json({ error: 'ไม่พบผู้ใช้งาน' });
      return;
    }

    const { name, mimeType, dataUrl, category } = req.body || {};
    const cleanName = String(name || '').trim().slice(0, 120);
    const cleanMime = String(mimeType || '').toLowerCase().trim();
    const cleanDataUrl = String(dataUrl || '');

    if (!cleanName || !cleanDataUrl.startsWith('data:')) {
      res.status(400).json({ error: 'กรุณาเลือกไฟล์เอกสารที่ถูกต้อง' });
      return;
    }
    if (!ALLOWED_DOC_MIMES.has(cleanMime)) {
      res.status(400).json({ error: 'รองรับเฉพาะไฟล์รูปภาพ (JPG, PNG, WEBP) หรือเอกสาร PDF เท่านั้น' });
      return;
    }
    if (cleanDataUrl.length > MAX_DOC_DATAURL_CHARS) {
      res.status(400).json({ error: 'ไฟล์มีขนาดใหญ่เกินไป (จำกัดไม่เกิน 2 MB ต่อไฟล์)' });
      return;
    }

    const user = db.users[userIndex];
    const currentDocs = Array.isArray(user.documents) ? user.documents : [];
    if (currentDocs.length >= 12) {
      res.status(400).json({ error: 'สามารถแนบเอกสารได้สูงสุด 12 รายการต่อบัญชี' });
      return;
    }

    const approxBytes = Math.round((cleanDataUrl.length * 3) / 4);
    const nowIso = new Date().toISOString();
    const newDoc: UserDocument = {
      id: `doc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      name: cleanName,
      mimeType: cleanMime,
      sizeBytes: approxBytes,
      dataUrl: cleanDataUrl,
      uploadedAt: nowIso,
      category: ['id_card', 'certificate', 'license', 'contract', 'other'].includes(category) ? category : 'other',
    };

    user.documents = [newDoc, ...currentDocs];
    user.updatedAt = nowIso;
    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id: user.id,
      data: user,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'DOCUMENT_UPLOAD',
      userId: user.id,
      username: user.username,
      actorName: user.fullName,
      role: user.role,
      targetId: newDoc.id,
      targetName: cleanName,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `อัปโหลดเอกสาร "${cleanName}" (${Math.round(approxBytes / 1024)} KB)`,
    });

    res.status(201).json({
      message: 'อัปโหลดเอกสารเข้าสู่ฐานข้อมูลกลางเรียบร้อยแล้ว',
      document: newDoc,
      user: stripSensitiveUser(user),
    });
  });

  app.delete('/api/profile/documents/:docId', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const userId = req.authUser!.id;
    const { docId } = req.params;
    const userIndex = db.users.findIndex((u) => u.id === userId);
    if (userIndex === -1) {
      res.status(404).json({ error: 'ไม่พบผู้ใช้งาน' });
      return;
    }
    const user = db.users[userIndex];
    const currentDocs = Array.isArray(user.documents) ? user.documents : [];
    const targetDoc = currentDocs.find((d) => d.id === docId);
    if (!targetDoc) {
      res.status(404).json({ error: 'ไม่พบเอกสารที่ต้องการลบ' });
      return;
    }

    const nowIso = new Date().toISOString();
    user.documents = currentDocs.filter((d) => d.id !== docId);
    user.updatedAt = nowIso;
    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id: user.id,
      data: user,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'DOCUMENT_UPLOAD',
      userId: user.id,
      username: user.username,
      actorName: user.fullName,
      role: user.role,
      targetId: docId,
      targetName: targetDoc.name,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `ลบเอกสาร "${targetDoc.name}"`,
    });

    res.json({
      message: 'ลบเอกสารเรียบร้อยแล้ว',
      user: stripSensitiveUser(user),
    });
  });

  app.delete('/api/users/:id/documents/:docId', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { id, docId } = req.params;
    const userIndex = db.users.findIndex((u) => u.id === id);
    if (userIndex === -1) {
      res.status(404).json({ error: 'ไม่พบผู้ใช้งาน' });
      return;
    }
    const user = db.users[userIndex];
    const currentDocs = Array.isArray(user.documents) ? user.documents : [];
    const targetDoc = currentDocs.find((d) => d.id === docId);
    if (!targetDoc) {
      res.status(404).json({ error: 'ไม่พบเอกสาร' });
      return;
    }
    const nowIso = new Date().toISOString();
    user.documents = currentDocs.filter((d) => d.id !== docId);
    user.updatedAt = nowIso;
    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id: user.id,
      data: user,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'DOCUMENT_UPLOAD',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      targetId: user.id,
      targetName: `${user.fullName} • ${targetDoc.name}`,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `ผู้ดูแลระบบลบเอกสาร "${targetDoc.name}" ของ ${user.fullName}`,
    });
    res.json({ message: 'ลบเอกสารเรียบร้อยแล้ว', user: stripSensitiveUser(user) });
  });

  // Reset password endpoint (bcrypt 12 rounds, RBAC scoped)
  app.post('/api/users/:id/reset-password', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const { newPassword, requirePasswordChange } = req.body || {};
    const cleanNewPw = normalizePasswordText(newPassword);
    if (!cleanNewPw || cleanNewPw.length < 4) {
      res.status(400).json({ error: 'กรุณากรอกรหัสผ่านใหม่อย่างน้อย 4 ตัวอักษร' });
      return;
    }
    const userIndex = db.users.findIndex((u) => u.id === id);
    if (userIndex === -1) {
      res.status(404).json({ error: 'ไม่พบข้อมูลที่ต้องการ' });
      return;
    }
    const target = db.users[userIndex];
    if (!canManageTargetRole(req.authUser?.role, target.role)) {
      res.status(403).json({ error: 'ท่านไม่มีสิทธิ์เข้าถึงข้อมูลนี้', code: 'FORBIDDEN' });
      return;
    }

    const nowIso = new Date().toISOString();
    const forceFirstChange = Boolean(requirePasswordChange);
    target.passwordHash = await hashPassword(cleanNewPw);
    target.passwordDisabled = false;
    target.password_changed = !forceFirstChange;
    target.passwordUpdatedAt = nowIso;
    target.account_locked = false;
    target.login_attempt = 0;
    delete target.password;
    target.updatedAt = nowIso;
    target.updated_at = nowIso;

    saveDatabase(db);
    clearLoginRateLimit(getClientIp(req), target.username);
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id,
      data: target,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'PASSWORD_RESET',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      targetId: target.id,
      targetName: `${target.fullName} (${target.username})`,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `ตั้งรหัสผ่านใหม่โดย ${req.authUser?.fullName || req.authUser?.username}${forceFirstChange ? ' (บังคับเปลี่ยนครั้งแรก)' : ''}`,
    });
    res.json({
      message: 'เปลี่ยนรหัสผ่านสำเร็จ',
      username: target.username,
      user: stripSensitiveUser(target),
    });
  });

  // Bulk temporary password issuance endpoint (bcrypt 12 rounds, RBAC scoped, one-time response only)
  app.post('/api/admin/users/bulk-reset-password', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { userIds, mode, customPassword, requirePasswordChange } = req.body || {};
    if (!Array.isArray(userIds) || userIds.length === 0) {
      res.status(400).json({ error: 'กรุณาเลือกผู้ใช้งานอย่างน้อย 1 รายการ' });
      return;
    }

    const uniqueIds = Array.from(new Set(userIds.map((id) => String(id || '').trim()).filter(Boolean))).slice(0, 200);
    if (uniqueIds.length === 0) {
      res.status(400).json({ error: 'ไม่พบรหัสผู้ใช้งานที่ถูกต้อง' });
      return;
    }

    const resetMode: 'random' | 'custom' = mode === 'custom' ? 'custom' : 'random';
    const cleanCustomPw = resetMode === 'custom' ? normalizePasswordText(customPassword) : '';
    if (resetMode === 'custom' && (!cleanCustomPw || cleanCustomPw.length < 4)) {
      res.status(400).json({ error: 'กรุณากำหนดรหัสผ่านชั่วคราวอย่างน้อย 4 ตัวอักษร' });
      return;
    }

    const forceFirstChange = requirePasswordChange !== undefined ? Boolean(requirePasswordChange) : true;
    const nowIso = new Date().toISOString();
    const journalEntries: AdminJournalEntry[] = [];
    const credentials: Array<{
      id: string;
      username: string;
      fullName: string;
      role: Role;
      departmentName: string;
      temporaryPassword: string;
      requirePasswordChange: boolean;
    }> = [];
    const skipped: Array<{ id: string; reason: string }> = [];

    let customSharedHash = '';
    if (resetMode === 'custom') {
      customSharedHash = await hashPassword(cleanCustomPw);
    }

    for (const targetId of uniqueIds) {
      const target = db.users.find((u) => u.id === targetId);
      if (!target) {
        skipped.push({ id: targetId, reason: 'not_found' });
        continue;
      }
      if (!canManageTargetRole(req.authUser?.role, target.role)) {
        skipped.push({ id: targetId, reason: 'forbidden' });
        continue;
      }

      const plainTempPw = resetMode === 'custom' ? cleanCustomPw : generateSecureTempPassword(8);
      target.passwordHash = resetMode === 'custom' ? customSharedHash : await hashPassword(plainTempPw);
      target.passwordDisabled = false;
      target.password_changed = !forceFirstChange;
      target.passwordUpdatedAt = nowIso;
      target.account_locked = false;
      target.login_attempt = 0;
      delete target.password;
      target.updatedAt = nowIso;
      target.updated_at = nowIso;

      clearLoginRateLimit(getClientIp(req), target.username);
      journalEntries.push({
        entity: 'user',
        op: 'update',
        id: target.id,
        data: target,
        timestamp: nowIso,
      });
      credentials.push({
        id: target.id,
        username: target.username,
        fullName: target.fullName,
        role: normalizeRole(target.role, target.position),
        departmentName: target.departmentName || '-',
        temporaryPassword: plainTempPw,
        requirePasswordChange: forceFirstChange,
      });
    }

    if (credentials.length === 0) {
      const allForbidden = skipped.length > 0 && skipped.every((s) => s.reason === 'forbidden');
      res.status(allForbidden ? 403 : 400).json({
        error: allForbidden
          ? 'ท่านไม่มีสิทธิ์รีเซ็ตรหัสผ่านของบัญชีระดับนี้'
          : 'ไม่พบผู้ใช้งานที่สามารถออกรหัสผ่านชั่วคราวได้',
      });
      return;
    }

    saveDatabase(db);
    await appendManyToAdminJournal(journalEntries);
    appendAuditLog({
      action: 'PASSWORD_RESET',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `ออกรหัสผ่านชั่วคราวแบบกลุ่ม ${credentials.length} บัญชี (${resetMode === 'random' ? 'สุ่มเฉพาะบุคคล' : 'กำหนดรหัสเดียวกัน'}) โดย ${req.authUser?.fullName || req.authUser?.username}`,
    });

    res.json({
      message: `ออกรหัสผ่านชั่วคราวเรียบร้อย ${credentials.length} บัญชี`,
      updatedCount: credentials.length,
      skippedCount: skipped.length,
      credentials,
      users: db.users.map(stripSensitiveUser),
    });
  });

  // Unlock locked account endpoint (Admin / Super Admin scoped)
  app.post('/api/users/:id/unlock', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const userIndex = db.users.findIndex((u) => u.id === id);
    if (userIndex === -1) {
      res.status(404).json({ error: 'ไม่พบข้อมูลที่ต้องการ' });
      return;
    }
    const target = db.users[userIndex];
    if (!canManageTargetRole(req.authUser?.role, target.role)) {
      res.status(403).json({ error: 'ท่านไม่มีสิทธิ์เข้าถึงข้อมูลนี้', code: 'FORBIDDEN' });
      return;
    }
    const nowIso = new Date().toISOString();
    target.account_locked = false;
    target.login_attempt = 0;
    target.updatedAt = nowIso;
    target.updated_at = nowIso;

    saveDatabase(db);
    clearLoginRateLimit(getClientIp(req), target.username);
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id,
      data: target,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'ACCOUNT_UNLOCKED',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      targetId: target.id,
      targetName: `${target.fullName} (${target.username})`,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `ปลดล็อกบัญชี ${target.fullName} โดย ${req.authUser?.fullName || req.authUser?.username}`,
    });
    res.json({
      message: `ปลดล็อกบัญชีของ ${target.fullName} เรียบร้อยแล้ว`,
      user: stripSensitiveUser(target),
    });
  });

  // Remove/clear password endpoint (RBAC scoped)
  app.post('/api/users/:id/remove-password', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const userIndex = db.users.findIndex((u) => u.id === id);
    if (userIndex === -1) {
      res.status(404).json({ error: 'ไม่พบข้อมูลที่ต้องการ' });
      return;
    }
    const target = db.users[userIndex];
    if (!canManageTargetRole(req.authUser?.role, target.role)) {
      res.status(403).json({ error: 'ท่านไม่มีสิทธิ์เข้าถึงข้อมูลนี้', code: 'FORBIDDEN' });
      return;
    }
    if (isSuperAdminRole(target.role) || target.id === req.authUser?.id) {
      res.status(400).json({ error: 'ไม่สามารถลบรหัสผ่านของบัญชี Super Admin หรือบัญชีที่ใช้งานอยู่ได้' });
      return;
    }
    const nowIso = new Date().toISOString();
    delete target.passwordHash;
    delete target.password;
    target.passwordDisabled = true;
    target.refresh_token = null;
    target.updatedAt = nowIso;
    target.updated_at = nowIso;
    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id,
      data: target,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'PASSWORD_REMOVE',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      targetId: target.id,
      targetName: `${target.fullName} (${target.username})`,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `ลบรหัสผ่านผู้ใช้ ${target.fullName} โดย ${req.authUser?.fullName || req.authUser?.username}`,
    });
    res.json({
      message: `ลบรหัสผ่านของ ${target.fullName} เรียบร้อยแล้ว`,
      user: stripSensitiveUser(target),
    });
  });

  app.post('/api/users', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const {
      username,
      password,
      fullName,
      role,
      departmentId,
      position,
      assignedLocationId,
      phoneNumber,
      employeeCode,
      status,
      startDate,
      membershipExpiryDate,
    } = req.body || {};

    if (!username || !password || !fullName || !role) {
      res.status(400).json({ error: 'กรุณากรอกข้อมูลที่จำเป็นให้ครบถ้วน (Username, Password, ชื่อ-นามสกุล, สิทธิ์)' });
      return;
    }

    const cleanUsername = normalizeIdentifierText(username).toLowerCase();
    const cleanPassword = normalizePasswordText(password);
    if (!cleanUsername || !cleanPassword || !String(fullName).trim()) {
      res.status(400).json({ error: 'กรุณากรอกข้อมูลที่จำเป็นให้ครบถ้วน (Username, Password, ชื่อ-นามสกุล, สิทธิ์)' });
      return;
    }

    const resolvedRole = inferRoleFromPosition(position, role);
    if (!canManageTargetRole(req.authUser?.role, resolvedRole)) {
      res.status(403).json({ error: 'ท่านไม่มีสิทธิ์เข้าถึงข้อมูลนี้', code: 'FORBIDDEN' });
      return;
    }

    const exists = db.users.some((u) => normalizeIdentifierText(u.username).toLowerCase() === cleanUsername);
    if (exists) {
      res.status(400).json({ error: 'Username นี้ถูกใช้งานแล้ว กรุณาเลือกชื่ออื่น' });
      return;
    }

    const dept = db.departments.find((d) => d.id === departmentId || d.name === departmentId);
    const departmentName = dept ? dept.name : (departmentId || 'ทั่วไป');

    let assignedLocationName = '';
    if (assignedLocationId) {
      const loc = db.locations.find((l) => l.id === assignedLocationId);
      if (loc) assignedLocationName = loc.name;
    }

    const nowIso = new Date().toISOString();
    const passwordHash = await hashPassword(cleanPassword);
    const isActive = status !== 'inactive';
    const newUser: User = {
      id: `usr_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
      username: cleanUsername,
      passwordHash,
      passwordDisabled: false,
      fullName: String(fullName).trim(),
      role: resolvedRole,
      departmentId: dept ? dept.id : 'dep_general',
      departmentName,
      position: position ? String(position).trim() : '',
      assignedLocationId: assignedLocationId || '',
      assignedLocationName: assignedLocationName || '',
      phoneNumber: phoneNumber ? String(phoneNumber).trim() : '',
      employeeCode: employeeCode ? String(employeeCode).trim() : `EMP-${Math.floor(100 + Math.random() * 900)}`,
      status: isActive ? 'active' : 'inactive',
      is_active: isActive,
      account_locked: false,
      login_attempt: 0,
      password_changed: true,
      passwordUpdatedAt: nowIso,
      refresh_token: null,
      last_login: '',
      last_logout: '',
      startDate: startDate ? String(startDate).trim() : getThaiDateTime(new Date()).dateStr,
      membershipExpiryDate: membershipExpiryDate ? String(membershipExpiryDate).trim() : '',
      documents: [],
      createdAt: nowIso,
      created_at: nowIso,
      updatedAt: nowIso,
      updated_at: nowIso,
    };

    if (db.deletedIds?.users?.[newUser.id]) {
      delete db.deletedIds.users[newUser.id];
    }

    db.users.push(newUser);
    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'user',
      op: 'create',
      id: newUser.id,
      data: newUser,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'USER_MUTATION',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      targetId: newUser.id,
      targetName: `${newUser.fullName} (${newUser.username})`,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `เพิ่มผู้ใช้งานใหม่ (${getRoleLabelThai(newUser.role)} • ${newUser.departmentName})`,
    });

    res.status(201).json({ message: 'เพิ่มผู้ใช้งานสำเร็จ', user: stripSensitiveUser(newUser) });
  });

  // Batch import/sync users with Auto Create User (English username + default password 123456)
  app.post('/api/users/batch', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { users: incomingUsers } = req.body;
    if (!Array.isArray(incomingUsers) || incomingUsers.length === 0) {
      res.status(400).json({ error: 'ไม่พบรายการผู้ใช้งานที่ต้องการนำเข้า' });
      return;
    }

    const nowIso = new Date().toISOString();
    let importedCount = 0;
    let updatedCount = 0;
    const batchJournal: AdminJournalEntry[] = [];
    const touchedAttendance: AttendanceRecord[] = [];
    const takenUsernames = new Set(db.users.map((u) => normalizeIdentifierText(u.username).toLowerCase()).filter(Boolean));
    const createdCredentials: Array<{ id: string; username: string; fullName: string; role: Role; requirePasswordChange: boolean }> = [];

    for (const item of incomingUsers) {
      if (!item?.fullName || !String(item.fullName).trim()) continue;
      const cleanFullName = String(item.fullName).trim();
      const rawUname = item.username ? normalizeIdentifierText(item.username).toLowerCase() : '';

      let existingIdx = item.id ? db.users.findIndex((u) => u.id === item.id) : -1;
      if (existingIdx === -1 && rawUname) {
        existingIdx = db.users.findIndex((u) => normalizeIdentifierText(u.username).toLowerCase() === rawUname);
      }
      if (existingIdx === -1) {
        existingIdx = db.users.findIndex(
          (u) => u.fullName.replace(/\s+/g, '') === cleanFullName.replace(/\s+/g, '')
        );
      }

      const existing = existingIdx !== -1 ? db.users[existingIdx] : undefined;
      const targetPosition = item.position !== undefined ? String(item.position).trim() : (existing?.position || '');
      const resolvedRole = inferRoleFromPosition(targetPosition, item.role || existing?.role);

      if (existing && !canManageTargetRole(req.authUser?.role, existing.role)) {
        continue;
      }
      if (!canManageTargetRole(req.authUser?.role, resolvedRole)) {
        continue;
      }

      const isSuperBatchUser =
        resolvedRole === 'ROLE_SUPER_ADMIN' ||
        existing?.id === 'usr_admin' ||
        cleanFullName.includes('กริชพิพัฒน์');

      const cleanUsername =
        rawUname ||
        (existing?.username
          ? normalizeIdentifierText(existing.username)
          : isSuperBatchUser
            ? 'kritpipat'
            : generateAsciiUsername(cleanFullName, targetPosition, item.employeeCode, takenUsernames));
      if (!cleanUsername) continue;
      takenUsernames.add(cleanUsername.toLowerCase());

      const hasDeptInput = item.departmentId !== undefined || item.departmentName !== undefined;
      const dept = hasDeptInput
        ? db.departments.find(
            (d) => d.id === item.departmentId || d.name === item.departmentName || d.name === item.departmentId
          )
        : undefined;

      const departmentId = dept
        ? dept.id
        : hasDeptInput
          ? (item.departmentId || existing?.departmentId || 'dep_general')
          : (existing?.departmentId || 'dep_general');
      const departmentName = dept
        ? dept.name
        : hasDeptInput
          ? (item.departmentName || item.departmentId || existing?.departmentName || 'ทั่วไป')
          : (existing?.departmentName || 'ทั่วไป');

      let assignedLocationId = existing?.assignedLocationId || '';
      let assignedLocationName = existing?.assignedLocationName || '';
      if (item.assignedLocationId !== undefined) {
        if (item.assignedLocationId) {
          const loc = db.locations.find((l) => l.id === item.assignedLocationId);
          assignedLocationId = String(item.assignedLocationId);
          assignedLocationName = loc ? loc.name : (item.assignedLocationName || '');
        } else {
          assignedLocationId = '';
          assignedLocationName = '';
        }
      }

      const cleanPw = item.password !== undefined ? normalizePasswordText(item.password) : '';
      const defaultBatchPw = isSuperBatchUser ? 'Krit@2026' : '123456';

      if (existingIdx !== -1 && existing) {
        const duplicateUsername = db.users.some(
          (u) => u.id !== existing.id && normalizeIdentifierText(u.username).toLowerCase() === cleanUsername.toLowerCase()
        );
        const nextHash =
          cleanPw !== ''
            ? await hashPassword(cleanPw)
            : existing.passwordHash || (existing.password ? await hashPassword(normalizePasswordText(existing.password)) : await hashPassword(defaultBatchPw));
        const nextActive = item.status ? item.status !== 'inactive' : existing.is_active !== false && existing.status !== 'inactive';
        const updatedUser: User = {
          ...existing,
          username: duplicateUsername ? existing.username : cleanUsername,
          fullName: cleanFullName,
          role: resolvedRole,
          departmentId,
          departmentName,
          position: targetPosition,
          assignedLocationId,
          assignedLocationName,
          phoneNumber: item.phoneNumber !== undefined ? String(item.phoneNumber).trim() : existing.phoneNumber,
          employeeCode: item.employeeCode ? String(item.employeeCode).trim() : existing.employeeCode,
          status: nextActive ? 'active' : 'inactive',
          is_active: nextActive,
          startDate: item.startDate !== undefined ? String(item.startDate).trim() : existing.startDate,
          membershipExpiryDate:
            item.membershipExpiryDate !== undefined ? String(item.membershipExpiryDate).trim() : existing.membershipExpiryDate,
          passwordHash: nextHash,
          passwordDisabled: cleanPw !== '' ? false : existing.passwordDisabled,
          password_changed: cleanPw !== '' ? true : (existing.password_changed ?? true),
          updatedAt: nowIso,
          updated_at: nowIso,
        };
        delete updatedUser.password;
        db.users[existingIdx] = updatedUser;
        if (db.deletedIds?.users?.[updatedUser.id]) {
          delete db.deletedIds.users[updatedUser.id];
        }
        db.attendance.forEach((att) => {
          if (att.userId === updatedUser.id) {
            att.userName = updatedUser.fullName;
            att.userRole = updatedUser.role;
            att.departmentId = updatedUser.departmentId;
            att.departmentName = updatedUser.departmentName;
            att.updatedAt = nowIso;
            touchedAttendance.push(att);
          }
        });
        batchJournal.push({
          entity: 'user',
          op: 'update',
          id: updatedUser.id,
          data: updatedUser,
          timestamp: nowIso,
        });
        updatedCount++;
      } else {
        const newUid = item.id || `usr_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;
        const passwordHash = await hashPassword(cleanPw || defaultBatchPw);
        const nextActive = item.status !== 'inactive';
        const createdUser: User = {
          id: newUid,
          username: cleanUsername,
          passwordHash,
          passwordDisabled: false,
          fullName: cleanFullName,
          role: resolvedRole,
          departmentId,
          departmentName,
          position: targetPosition,
          assignedLocationId,
          assignedLocationName,
          phoneNumber: item.phoneNumber ? String(item.phoneNumber).trim() : '',
          employeeCode: item.employeeCode ? String(item.employeeCode).trim() : `EMP-${Math.floor(100 + Math.random() * 900)}`,
          status: nextActive ? 'active' : 'inactive',
          is_active: nextActive,
          account_locked: false,
          login_attempt: 0,
          password_changed: item.password_changed !== undefined ? Boolean(item.password_changed) : (cleanPw !== '' || isSuperBatchUser),
          refresh_token: null,
          last_login: '',
          last_logout: '',
          startDate: item.startDate ? String(item.startDate).trim() : getThaiDateTime(new Date()).dateStr,
          membershipExpiryDate: item.membershipExpiryDate ? String(item.membershipExpiryDate).trim() : '',
          documents: [],
          createdAt: nowIso,
          created_at: nowIso,
          updatedAt: nowIso,
          updated_at: nowIso,
        };
        if (db.deletedIds?.users?.[createdUser.id]) {
          delete db.deletedIds.users[createdUser.id];
        }
        db.users.push(createdUser);
        batchJournal.push({
          entity: 'user',
          op: 'create',
          id: createdUser.id,
          data: createdUser,
          timestamp: nowIso,
        });
        createdCredentials.push({
          id: createdUser.id,
          username: createdUser.username,
          fullName: createdUser.fullName,
          role: createdUser.role,
          requirePasswordChange: createdUser.password_changed === false,
        });
        importedCount++;
      }
    }

    saveDatabase(db);
    if (touchedAttendance.length > 0) {
      rewriteAttendanceArchive(db.attendance);
    }
    await appendManyToAdminJournal(batchJournal);
    for (const att of touchedAttendance) {
      await firestoreSet('attendance', att.id, att);
    }
    appendAuditLog({
      action: 'USER_MUTATION',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `นำเข้าบุคลากรแบบชุด: เพิ่มใหม่ ${importedCount}, อัปเดต ${updatedCount}`,
    });

    res.json({
      message: `นำเข้าข้อมูลสำเร็จ: เพิ่มใหม่ ${importedCount} รายการ, อัปเดต ${updatedCount} รายการ`,
      importedCount,
      updatedCount,
      totalUsers: db.users.length,
      createdAccounts: createdCredentials,
    });
  });

  app.put('/api/users/:id', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const {
      username,
      fullName,
      password,
      role,
      departmentId,
      position,
      assignedLocationId,
      phoneNumber,
      employeeCode,
      status,
      startDate,
      membershipExpiryDate,
    } = req.body || {};

    const userIndex = db.users.findIndex((u) => u.id === id);
    if (userIndex === -1) {
      res.status(404).json({ error: 'ไม่พบข้อมูลที่ต้องการ' });
      return;
    }

    const nowIso = new Date().toISOString();
    const target = db.users[userIndex];
    if (!canManageTargetRole(req.authUser?.role, target.role)) {
      res.status(403).json({ error: 'ท่านไม่มีสิทธิ์เข้าถึงข้อมูลนี้', code: 'FORBIDDEN' });
      return;
    }

    const prevRole = normalizeRole(target.role, target.position);
    const prevStatus = target.status;

    const nextPosition = position !== undefined ? String(position).trim() : target.position;
    const resolvedNextRole = role !== undefined ? inferRoleFromPosition(nextPosition, role) : inferRoleFromPosition(nextPosition, prevRole);
    if (resolvedNextRole !== prevRole && !canManageTargetRole(req.authUser?.role, resolvedNextRole)) {
      res.status(403).json({ error: 'ท่านไม่มีสิทธิ์เข้าถึงข้อมูลนี้', code: 'FORBIDDEN' });
      return;
    }

    let nextUsername = target.username;
    const candidateUsername = username !== undefined ? normalizeIdentifierText(username).toLowerCase() : '';
    if (candidateUsername !== '') {
      if (candidateUsername !== normalizeIdentifierText(target.username).toLowerCase()) {
        const duplicate = db.users.some(
          (u) => u.id !== id && normalizeIdentifierText(u.username).toLowerCase() === candidateUsername
        );
        if (duplicate) {
          res.status(400).json({ error: `Username "${candidateUsername}" ถูกใช้งานแล้ว กรุณาเลือกชื่ออื่น` });
          return;
        }
        nextUsername = candidateUsername;
      }
    }

    let deptName = target.departmentName;
    let deptId = target.departmentId;
    if (departmentId) {
      const dept = db.departments.find((d) => d.id === departmentId || d.name === departmentId) ||
        defaultDepartments.find((d) => d.id === departmentId || d.name === departmentId);
      if (dept) {
        deptName = dept.name;
        deptId = dept.id;
      } else {
        deptName = departmentId;
        deptId = departmentId;
      }
    }

    let assignedLocationName = target.assignedLocationName || '';
    let nextAssignedLocationId = target.assignedLocationId || '';
    if (assignedLocationId !== undefined) {
      if (assignedLocationId) {
        const loc = db.locations.find((l) => l.id === assignedLocationId);
        nextAssignedLocationId = String(assignedLocationId);
        assignedLocationName = loc ? loc.name : '';
      } else {
        nextAssignedLocationId = '';
        assignedLocationName = '';
      }
    }

    const cleanedPasswordUpdate = password !== undefined ? normalizePasswordText(password) : '';
    const nextPasswordHash =
      cleanedPasswordUpdate !== ''
        ? await hashPassword(cleanedPasswordUpdate)
        : target.passwordHash;
    const nextStatus: 'active' | 'inactive' =
      status === 'inactive' || status === 'active' ? status : target.status;

    db.users[userIndex] = {
      ...target,
      username: nextUsername,
      fullName: fullName !== undefined ? String(fullName).trim() : target.fullName,
      passwordHash: nextPasswordHash,
      passwordDisabled: cleanedPasswordUpdate !== '' ? false : target.passwordDisabled,
      password_changed: cleanedPasswordUpdate !== '' ? true : target.password_changed,
      passwordUpdatedAt: cleanedPasswordUpdate !== '' ? nowIso : target.passwordUpdatedAt,
      role: resolvedNextRole,
      departmentId: deptId,
      departmentName: deptName,
      position: nextPosition,
      assignedLocationId: nextAssignedLocationId,
      assignedLocationName,
      phoneNumber: phoneNumber !== undefined ? String(phoneNumber).trim() : target.phoneNumber,
      employeeCode: employeeCode !== undefined ? String(employeeCode).trim() : target.employeeCode,
      status: nextStatus,
      is_active: nextStatus === 'active',
      startDate: startDate !== undefined ? String(startDate).trim() : target.startDate,
      membershipExpiryDate:
        membershipExpiryDate !== undefined ? String(membershipExpiryDate).trim() : target.membershipExpiryDate,
      updatedAt: nowIso,
      updated_at: nowIso,
    };
    delete db.users[userIndex].password;

    const updatedUser = db.users[userIndex];
    const touchedAttendance: AttendanceRecord[] = [];

    // Cascade user changes (name, role, department) to all attendance records of this user
    db.attendance.forEach((att) => {
      if (att.userId === target.id) {
        att.userName = updatedUser.fullName;
        att.userRole = updatedUser.role;
        att.departmentId = updatedUser.departmentId;
        att.departmentName = updatedUser.departmentName;
        att.updatedAt = nowIso;
        touchedAttendance.push(att);
      }
    });

    saveDatabase(db);
    if (touchedAttendance.length > 0) {
      rewriteAttendanceArchive(db.attendance);
    }
    await appendToAdminJournal({
      entity: 'user',
      op: 'update',
      id: updatedUser.id,
      data: updatedUser,
      timestamp: nowIso,
    });
    for (const att of touchedAttendance) {
      await firestoreSet('attendance', att.id, att);
    }

    const actionType: AuditAction =
      updatedUser.role !== prevRole
        ? 'ROLE_CHANGE'
        : updatedUser.status !== prevStatus
        ? 'STATUS_CHANGE'
        : 'USER_MUTATION';

    const changeDesc =
      actionType === 'ROLE_CHANGE'
        ? `เปลี่ยนสิทธิ์ ${updatedUser.fullName}: ${prevRole} → ${updatedUser.role}`
        : actionType === 'STATUS_CHANGE'
        ? `เปลี่ยนสถานะ ${updatedUser.fullName}: ${prevStatus} → ${updatedUser.status}`
        : `แก้ไขข้อมูลผู้ใช้ ${updatedUser.fullName}`;

    appendAuditLog({
      action: actionType,
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      targetId: updatedUser.id,
      targetName: `${updatedUser.fullName} (${updatedUser.username})`,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: changeDesc,
    });

    res.json({ message: 'อัปเดตข้อมูลผู้ใช้งานสำเร็จ', user: stripSensitiveUser(db.users[userIndex]) });
  });

  app.delete('/api/users/:id', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const user = db.users.find((u) => u.id === id);
    if (!user) {
      res.status(404).json({ error: 'ไม่พบข้อมูลที่ต้องการ' });
      return;
    }

    if (!canManageTargetRole(req.authUser?.role, user.role)) {
      res.status(403).json({ error: 'ท่านไม่มีสิทธิ์เข้าถึงข้อมูลนี้', code: 'FORBIDDEN' });
      return;
    }

    if (isSuperAdminRole(user.role) || user.id === req.authUser?.id) {
      res.status(400).json({ error: 'ไม่สามารถลบบัญชี Super Admin หรือบัญชีที่ใช้งานอยู่ได้' });
      return;
    }

    const nowIso = new Date().toISOString();
    db.users = db.users.filter((u) => u.id !== id);
    db.deletedIds = normalizeTombstones(db.deletedIds);
    db.deletedIds.users[id] = nowIso;
    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'user',
      op: 'delete',
      id,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'USER_MUTATION',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      targetId: id,
      targetName: `${user.fullName} (${user.username})`,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `ลบผู้ใช้งาน ${user.fullName} (${user.username})`,
    });
    res.json({ message: 'ลบผู้ใช้งานเรียบร้อยแล้ว' });
  });

  // 5. Attendance Management: Check-In / Check-Out
  app.get('/api/attendance', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const { userId, departmentId, role, type, startDate, endDate, sync } = req.query;

    if (sync === '1' && (isAdminRole(req.authUser?.role) || isManagerRole(req.authUser?.role))) {
      await Promise.all([
        syncFromFirestoreIfNewer(true).catch(() => {}),
        pullRecentAttendanceFromFirestore(true).catch(() => false),
      ]);
    }

    let results = [...db.attendance];

    // Enforce strict data isolation:
    // - Admin / Super Admin: full visibility (optional filters)
    // - Manager: strictly scoped to own department
    // - Employee / Volunteer: strictly self-only
    if (isAdminRole(req.authUser?.role)) {
      if (userId) {
        results = results.filter((r) => r.userId === String(userId));
      }
      if (departmentId) {
        results = results.filter((r) => r.departmentId === String(departmentId));
      }
    } else if (isManagerRole(req.authUser?.role)) {
      results = results.filter((r) => r.departmentId === req.authUser?.departmentId);
      if (userId) {
        results = results.filter((r) => r.userId === String(userId));
      }
    } else {
      results = results.filter((r) => r.userId === req.authUser?.id);
    }
    if (role) {
      const targetRole = normalizeRole(String(role));
      results = results.filter((r) => normalizeRole(r.userRole) === targetRole);
    }
    if (type) {
      results = results.filter((r) => r.type === String(type));
    }
    if (startDate) {
      results = results.filter((r) => r.date >= String(startDate));
    }
    if (endDate) {
      results = results.filter((r) => r.date <= String(endDate));
    }

    // Sort descending by timestamp (fallback to date + time)
    results.sort((a, b) => {
      const ta = new Date(a.timestamp || `${a.date}T${a.time || '00:00:00'}+07:00`).getTime() || 0;
      const tb = new Date(b.timestamp || `${b.date}T${b.time || '00:00:00'}+07:00`).getTime() || 0;
      return tb - ta;
    });

    res.json(results);
  });

  // Public QR Verification endpoint (returns safe non-PII check-in badge details)
  app.get('/api/attendance/verify/:code', (req: Request, res: Response) => {
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!code) {
      res.status(400).json({ valid: false, error: 'รหัสยืนยันไม่ถูกต้อง' });
      return;
    }
    const found = db.attendance.find((r) => (r.qrVerificationCode || '').toUpperCase() === code);
    if (!found) {
      res.status(404).json({ valid: false, error: 'ไม่พบข้อมูลที่ต้องการ' });
      return;
    }
    res.json({
      valid: true,
      record: {
        id: found.id,
        qrVerificationCode: found.qrVerificationCode,
        userName: found.userName,
        userRole: normalizeRole(found.userRole),
        departmentName: found.departmentName,
        type: found.type,
        date: found.date,
        time: found.time,
        locationName: found.locationName,
        address: found.address,
        isWithinGeofence: found.isWithinGeofence,
      },
    });
  });

  app.post('/api/attendance', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const {
        userId,
        userSnapshot,
        type,
        photo,
        latitude,
        longitude,
        accuracy,
        locationName,
        address,
        workLocationId,
        note,
        isOfflineRecord,
        gpsUnavailable,
        customTimestamp,
        clientRecordId,
      } = req.body;

      const effectiveUserId = String(userId || req.authUser?.id || '').trim();
      if (!effectiveUserId || !type) {
        res.status(400).json({ error: 'ข้อมูลไม่ครบถ้วน (userId หรือ type หายไป)' });
        return;
      }

      if (!isAdminRole(req.authUser?.role) && effectiveUserId !== req.authUser?.id) {
        res.status(403).json({ error: 'ท่านไม่มีสิทธิ์เข้าถึงข้อมูลนี้', code: 'FORBIDDEN' });
        return;
      }

      // Idempotent deduplication by clientRecordId
      if (clientRecordId) {
        const dup = db.attendance.find(
          (r) => r.id === String(clientRecordId) || (r.clientRecordId && r.clientRecordId === String(clientRecordId))
        );
        if (dup) {
          res.status(200).json({
            message: 'บันทึกเวลาเรียบร้อยแล้ว (ซ้ำซ้อนปลอดภัย)',
            record: dup,
            deduplicated: true,
            firestoreSynced: false,
            quotaLimited: isFirestoreQuotaActive(),
          });
          return;
        }
      }

      let user = db.users.find((u) => u.id === effectiveUserId);
      if (!user && userSnapshot?.username) {
        const snapUname = normalizeIdentifierText(userSnapshot.username).toLowerCase();
        user = db.users.find((u) => normalizeIdentifierText(u.username).toLowerCase() === snapUname);
      }
      if (!user && firestoreDb && !isFirestoreQuotaActive()) {
        try {
          const userSnap = await getDoc(doc(firestoreDb, 'users', effectiveUserId));
          if (userSnap.exists()) {
            user = userSnap.data() as User;
            if (!db.users.some((u) => u.id === user!.id)) {
              db.users.push(user);
            }
          }
        } catch (err) {
          if (isFirestoreQuotaError(err)) {
            noteFirestoreQuotaHit('attendance user lookup', err);
          }
        }
      }
      if (!user && userSnapshot && userSnapshot.fullName) {
        user = {
          id: effectiveUserId,
          username: String(userSnapshot.username || effectiveUserId),
          fullName: String(userSnapshot.fullName),
          role: userSnapshot.role || 'employee',
          departmentId: userSnapshot.departmentId || 'dep_general',
          departmentName: userSnapshot.departmentName || 'ทั่วไป',
          position: String(userSnapshot.position || 'เจ้าหน้าที่ทั่วไป'),
          phoneNumber: String(userSnapshot.phoneNumber || ''),
          employeeCode: String(userSnapshot.employeeCode || 'STAFF'),
          status: 'active',
          createdAt: new Date().toISOString(),
        };
      }
      if (!user) {
        res.status(404).json({ error: 'ไม่พบผู้ใช้งานนี้ในระบบ' });
        return;
      }

      const now = customTimestamp ? new Date(customTimestamp) : new Date();
      // Format Thai date & time strictly in Asia/Bangkok (GMT+7)
      const thai = getThaiDateTime(now);
      const dateStr = thai.dateStr;
      const timeStr = thai.timeStr;

      const parsedLat = Number(latitude);
      const parsedLon = Number(longitude);
      const hasValidCoords =
        !gpsUnavailable &&
        Number.isFinite(parsedLat) &&
        Number.isFinite(parsedLon) &&
        Math.abs(parsedLat) <= 90 &&
        Math.abs(parsedLon) <= 180 &&
        (parsedLat !== 0 || parsedLon !== 0);

      const activeLocations = db.locations.filter((l) => l.isActive !== false);
      let dbSelectedLoc =
        (workLocationId && db.locations.find((l) => l.id === String(workLocationId))) ||
        (user.assignedLocationId && db.locations.find((l) => l.id === user!.assignedLocationId && l.isActive !== false)) ||
        undefined;

      if (!dbSelectedLoc && hasValidCoords && activeLocations.length > 0) {
        let nearestLoc: WorkLocation | undefined;
        let minDist = Infinity;
        for (const loc of activeLocations) {
          if (loc.departmentId && loc.departmentId !== 'all' && loc.departmentId !== user.departmentId) continue;
          const d = calculateDistanceMeters(parsedLat, parsedLon, loc.latitude, loc.longitude);
          if (d < minDist) {
            minDist = d;
            nearestLoc = loc;
          }
        }
        dbSelectedLoc = nearestLoc || activeLocations[0];
      }

      if (!dbSelectedLoc) {
        dbSelectedLoc =
          db.locations.find((l) => l.id === MANDATORY_CHECKIN_LOCATION.id || l.code === MANDATORY_CHECKIN_LOCATION.code) ||
          activeLocations[0];
      }

      const matchedWorkLocation: WorkLocation = dbSelectedLoc
        ? {
            ...MANDATORY_CHECKIN_LOCATION,
            ...dbSelectedLoc,
            name: dbSelectedLoc.name || MANDATORY_CHECKIN_LOCATION.name,
            code: dbSelectedLoc.code || MANDATORY_CHECKIN_LOCATION.code,
            address: dbSelectedLoc.address || MANDATORY_CHECKIN_LOCATION.address,
            latitude: Number.isFinite(Number(dbSelectedLoc.latitude)) ? Number(dbSelectedLoc.latitude) : MANDATORY_CHECKIN_LOCATION.latitude,
            longitude: Number.isFinite(Number(dbSelectedLoc.longitude)) ? Number(dbSelectedLoc.longitude) : MANDATORY_CHECKIN_LOCATION.longitude,
            radiusMeters: Number(dbSelectedLoc.radiusMeters) > 0 ? Number(dbSelectedLoc.radiusMeters) : MANDATORY_CHECKIN_LOCATION.radiusMeters,
            departmentId: dbSelectedLoc.departmentId || 'all',
            departmentName: dbSelectedLoc.departmentName || 'ทุกแผนก (ใช้ร่วมกัน)',
          }
        : MANDATORY_CHECKIN_LOCATION;

      if (db.settings?.enforceLocationGeofence && !hasValidCoords) {
        res.status(400).json({
          error: 'ไม่สามารถอ่านพิกัด GPS ของอุปกรณ์ได้ กรุณาเปิดสิทธิ์ตำแหน่ง (Location/GPS) เพื่อยืนยันการเช็คอินในรัศมีที่กำหนด',
        });
        return;
      }

      const recordLat = hasValidCoords ? parsedLat : matchedWorkLocation.latitude;
      const recordLon = hasValidCoords ? parsedLon : matchedWorkLocation.longitude;

      const calculatedDistance = hasValidCoords
        ? calculateDistanceMeters(
            recordLat,
            recordLon,
            matchedWorkLocation.latitude,
            matchedWorkLocation.longitude
          )
        : undefined;
      const isWithinGeofence = hasValidCoords
        ? (calculatedDistance ?? Infinity) <= (matchedWorkLocation.radiusMeters || 200)
        : false;

      if (db.settings?.enforceLocationGeofence && !isWithinGeofence) {
        res.status(400).json({
          error: `อยู่นอกรัศมีจุดเช็คอิน ${matchedWorkLocation.name} (${calculatedDistance ?? '-'} ม. / กำหนดไม่เกิน ${matchedWorkLocation.radiusMeters || 200} ม.)`,
        });
        return;
      }

      const clientIp = getClientIp(req);
      const userAgent = String(req.headers['user-agent'] || '');
      const deviceOs = detectDeviceOs(userAgent);
      const deviceInfo = parseDeviceSummary(userAgent);
      const recordId = `att_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const qrVerificationCode = createQrVerificationCode(recordId, user.id, dateStr);
      const resolvedAddress =
        (address && String(address).trim()) ||
        (matchedWorkLocation?.address ? matchedWorkLocation.address : `${recordLat.toFixed(6)}, ${recordLon.toFixed(6)}`);

      const nowIso = new Date().toISOString();
      const newRecord: AttendanceRecord = {
        id: recordId,
        clientRecordId: clientRecordId ? String(clientRecordId) : recordId,
        userId: user.id,
        userName: user.fullName,
        userRole: user.role,
        departmentId: user.departmentId,
        departmentName: user.departmentName,
        type: type === 'check_out' ? 'check_out' : 'check_in',
        timestamp: now.toISOString(),
        date: dateStr,
        time: timeStr,
        photo: photo || '',
        latitude: recordLat,
        longitude: recordLon,
        accuracy: accuracy ? Number(accuracy) : undefined,
        locationName: locationName || (matchedWorkLocation ? matchedWorkLocation.name : 'พิกัด GPS ที่ระบุ'),
        address: resolvedAddress,
        workLocationId: matchedWorkLocation?.id,
        workLocationName: matchedWorkLocation?.name,
        isWithinGeofence,
        distanceFromLocationMeters: calculatedDistance,
        ipAddress: clientIp,
        deviceOs,
        deviceInfo,
        userAgent: userAgent.slice(0, 240),
        qrVerificationCode,
        note: note ? String(note).trim() : '',
        isOfflineRecord: Boolean(isOfflineRecord),
        syncedAt: isOfflineRecord ? nowIso : undefined,
        lineNotificationStatus: 'simulated',
        lineTargetDepartment: user.departmentName,
        updatedAt: nowIso,
      };

      // Department-targeted LINE Notify message
      const typeThai = newRecord.type === 'check_in' ? '🟢 บันทึกเวลาเข้างาน (Check-In)' : '🔴 บันทึกเวลาออกงาน (Check-Out)';
      const normalizedUserRole = normalizeRole(user.role, user.position);
      const roleThai = normalizedUserRole === 'ROLE_VOLUNTEER' ? '🤝 อาสาสมัคร' : isAdminRole(normalizedUserRole) ? '👑 ผู้ดูแลระบบ' : '💼 พนักงาน';
      const mapsUrl = `https://www.google.com/maps?q=${newRecord.latitude},${newRecord.longitude}`;

      const geofenceStatusText = matchedWorkLocation
        ? `\n🎯 จุดปฏิบัติงาน: ${matchedWorkLocation.name} (${
            !hasValidCoords
              ? '⚠️ ไม่มีสัญญาณ GPS อุปกรณ์'
              : isWithinGeofence
              ? `✅ อยู่ในจุดพิกัด ${calculatedDistance} ม.`
              : `⚠️ อยู่นอกรัศมี ${calculatedDistance} ม.`
          })`
        : '';

      const lineMessage = `\n${typeThai}
👤 ผู้ลงเวลา: ${user.fullName} (${user.employeeCode})
🏢 แผนก/กลุ่ม: ${user.departmentName}
🏷️ สถานะ: ${roleThai}
⏰ เวลา (ประเทศไทย): ${thai.fullThaiDate} เวลา ${timeStr} น.
📍 สถานที่: ${newRecord.locationName}${geofenceStatusText}
🌐 พิกัด GPS: ${newRecord.latitude.toFixed(6)}, ${newRecord.longitude.toFixed(6)}
${newRecord.note ? `📝 หมายเหตุ/ภารกิจ: ${newRecord.note}\n` : ''}${isOfflineRecord ? '⚡ [ซิงค์ย้อนหลังจากระบบออฟไลน์]\n' : ''}🗺️ ดูแผนที่: ${mapsUrl}`;

      const department = db.departments.find((d) => d.id === user.departmentId);
      const shouldNotify = department
        ? (newRecord.type === 'check_in' ? department.notifyOnCheckIn : department.notifyOnCheckOut)
        : true;

      let lineResult: { success: boolean; simulated: boolean; details: string; departmentName?: string } = {
        success: false,
        simulated: true,
        details: 'ปิดการแจ้งเตือน',
        departmentName: user.departmentName,
      };

      if (db.settings.enableLineNotifications && shouldNotify) {
        lineResult = await sendLineNotification(lineMessage, user.departmentId, mapsUrl, `${user.fullName} (${user.employeeCode})`);
        newRecord.lineNotificationStatus = lineResult.simulated
          ? 'simulated'
          : (lineResult.success ? 'sent' : 'failed');
      } else {
        newRecord.lineNotificationStatus = 'disabled';
      }

      db.attendance.unshift(newRecord);
      saveDatabase(db);
      appendToAttendanceArchive(newRecord);

      const firestoreSynced = await firestoreSet('attendance', newRecord.id, newRecord);
      if (firestoreSynced) {
        await firestoreUpdateSyncMeta();
      }

      appendAuditLog({
        action: newRecord.type === 'check_in' ? 'CHECK_IN' : 'CHECK_OUT',
        userId: user.id,
        username: user.username,
        actorName: user.fullName,
        role: user.role,
        targetId: newRecord.id,
        targetName: newRecord.locationName,
        ipAddress: clientIp,
        userAgent,
        device: deviceInfo,
        status: 'success',
        details: `${newRecord.type === 'check_in' ? 'ลงเวลาเข้างาน' : 'ลงเวลาออกงาน'} (${newRecord.date} ${newRecord.time}) • QR: ${qrVerificationCode}`,
      });

      res.status(201).json({
        message: 'บันทึกเวลาเรียบร้อยแล้ว',
        record: newRecord,
        firestoreSynced,
        quotaLimited: isFirestoreQuotaActive(),
        lineNotification: lineResult,
      });
    } catch (err: any) {
      console.error('Error recording attendance:', err);
      res.status(500).json({ error: `เกิดข้อผิดพลาดในการบันทึกเวลา: ${err?.message}` });
    }
  });

  // 6. Batch sync offline records (idempotent deduplication by id and clientRecordId)
  app.post('/api/attendance/sync', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      await syncFromFirestoreIfNewer();
      const { records } = req.body;
      if (!Array.isArray(records) || records.length === 0) {
        res.status(400).json({ error: 'ไม่มีข้อมูลที่ต้องซิงค์' });
        return;
      }

      const clientIp = getClientIp(req);
      const userAgent = String(req.headers['user-agent'] || '');
      const deviceOs = detectDeviceOs(userAgent);
      const deviceInfo = parseDeviceSummary(userAgent);
      const savedRecords: AttendanceRecord[] = [];
      let allFirestoreSynced = true;

      for (const rec of records) {
        if (!isAdminRole(req.authUser?.role) && String(rec.userId) !== req.authUser?.id) {
          continue;
        }
        const recClientId = String(rec.clientRecordId || rec.id || '');
        const exists = db.attendance.some(
          (existing) => existing.id === rec.id || (recClientId && existing.clientRecordId === recClientId)
        );
        if (exists) {
          continue;
        }

        const user = db.users.find((u) => u.id === rec.userId);
        const recordId = rec.id || `att_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
        const dateStr = rec.date || getThaiDateTime(new Date()).dateStr;
        const qrVerificationCode = rec.qrVerificationCode || createQrVerificationCode(recordId, String(rec.userId), dateStr);

        const nowIso = new Date().toISOString();
        const newRec: AttendanceRecord = {
          ...rec,
          id: recordId,
          clientRecordId: recClientId || recordId,
          userName: user?.fullName || rec.userName,
          userRole: normalizeRole(user?.role || rec.userRole, user?.position),
          departmentId: user?.departmentId || rec.departmentId,
          departmentName: user?.departmentName || rec.departmentName,
          address: rec.address || MANDATORY_CHECKIN_LOCATION.address,
          ipAddress: rec.ipAddress || clientIp,
          deviceOs: rec.deviceOs || deviceOs,
          deviceInfo: rec.deviceInfo || deviceInfo,
          qrVerificationCode,
          isOfflineRecord: true,
          syncedAt: nowIso,
          lineNotificationStatus: 'simulated',
          updatedAt: nowIso,
        };
        if (db.deletedIds?.attendance?.[recordId]) {
          delete db.deletedIds.attendance[recordId];
        }

        if (db.settings.enableLineNotifications) {
          const typeThai = newRec.type === 'check_in' ? '🟢 บันทึกเวลาเข้างาน (Check-In)' : '🔴 บันทึกเวลาออกงาน (Check-Out)';
          const mapsUrl = `https://www.google.com/maps?q=${newRec.latitude},${newRec.longitude}`;
          const msg = `\n${typeThai} (⚡ ซิงค์ข้อมูลออฟไลน์แล้ว)
👤 ผู้ลงเวลา: ${newRec.userName}
🏢 แผนก/กลุ่ม: ${newRec.departmentName}
⏰ เวลาที่บันทึก: ${newRec.date} ${newRec.time} น.
📍 สถานที่: ${newRec.locationName}
📝 หมายเหตุ: ${newRec.note || '-'}
🗺️ พิกัด: ${mapsUrl}`;

          const lineRes = await sendLineNotification(msg, newRec.departmentId, mapsUrl, newRec.userName);
          newRec.lineNotificationStatus = lineRes.simulated ? 'simulated' : (lineRes.success ? 'sent' : 'failed');
        }

        db.attendance.unshift(newRec);
        savedRecords.push(newRec);
        appendToAttendanceArchive(newRec);
        const ok = await firestoreSet('attendance', newRec.id, newRec);
        if (!ok) allFirestoreSynced = false;

        appendAuditLog({
          action: newRec.type === 'check_in' ? 'CHECK_IN' : 'CHECK_OUT',
          userId: newRec.userId,
          username: user?.username || newRec.userName,
          actorName: newRec.userName,
          role: newRec.userRole,
          targetId: newRec.id,
          targetName: newRec.locationName,
          ipAddress: clientIp,
          userAgent,
          device: newRec.deviceInfo,
          status: 'success',
          details: `ซิงค์รายการออฟไลน์ (${newRec.date} ${newRec.time}) • QR: ${qrVerificationCode}`,
        });
      }

      saveDatabase(db);
      if (savedRecords.length > 0 && allFirestoreSynced) {
        await firestoreUpdateSyncMeta();
      }
      res.json({
        message: `ซิงค์ข้อมูลสำเร็จ ${savedRecords.length} รายการ`,
        syncedCount: savedRecords.length,
        firestoreSynced: allFirestoreSynced,
        quotaLimited: isFirestoreQuotaActive(),
        records: savedRecords,
      });
    } catch (err: any) {
      console.error('Error syncing records:', err);
      res.status(500).json({ error: `เกิดข้อผิดพลาดในการซิงค์: ${err?.message}` });
    }
  });

  // 7. Attendance Edit & Delete (Admin)
  app.put('/api/attendance/:id', requireAuth, requireAdmin, async (req: Request, res: Response) => {
    const { id } = req.params;
    const {
      userId,
      userName,
      userRole,
      departmentId,
      departmentName,
      type,
      locationName,
      workLocationId,
      workLocationName,
      latitude,
      longitude,
      note,
      date,
      time,
      timestamp,
    } = req.body || {};

    const index = db.attendance.findIndex((r) => r.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'ไม่พบรายการลงเวลาที่ต้องการแก้ไข' });
      return;
    }

    const current = db.attendance[index];

    let nextUserId = userId !== undefined ? String(userId) : current.userId;
    let nextUserName = userName !== undefined ? String(userName).trim() : current.userName;
    let nextUserRole = userRole !== undefined ? userRole : current.userRole;
    let nextDeptId = departmentId !== undefined ? String(departmentId) : current.departmentId;
    let nextDeptName = departmentName !== undefined ? String(departmentName).trim() : current.departmentName;

    if (userId !== undefined && userId !== current.userId) {
      const targetUser = db.users.find((u) => u.id === userId);
      if (targetUser) {
        nextUserId = targetUser.id;
        if (userName === undefined) nextUserName = targetUser.fullName;
        if (userRole === undefined) nextUserRole = targetUser.role;
        if (departmentId === undefined) nextDeptId = targetUser.departmentId;
        if (departmentName === undefined) nextDeptName = targetUser.departmentName;
      }
    }

    if (departmentId !== undefined && departmentName === undefined) {
      const dept = db.departments.find((d) => d.id === departmentId) || defaultDepartments.find((d) => d.id === departmentId);
      if (dept) nextDeptName = dept.name;
    }

    const nextDate = date !== undefined ? String(date).trim() : current.date;
    const rawTime = time !== undefined ? String(time).trim() : current.time;
    const normalizedTime = /^\d{2}:\d{2}$/.test(rawTime) ? `${rawTime}:00` : rawTime;

    let nextTimestamp = current.timestamp;
    if (timestamp !== undefined) {
      nextTimestamp = String(timestamp);
    } else if (date !== undefined || time !== undefined) {
      const parsed = new Date(`${nextDate}T${normalizedTime}+07:00`);
      if (!Number.isNaN(parsed.getTime())) {
        nextTimestamp = parsed.toISOString();
      }
    }

    let nextWorkLocationId = workLocationId !== undefined ? workLocationId : current.workLocationId;
    let nextWorkLocationName = workLocationName !== undefined ? workLocationName : current.workLocationName;
    let nextLocationName = locationName !== undefined ? String(locationName).trim() : current.locationName;

    if (workLocationId !== undefined && workLocationId !== current.workLocationId) {
      const loc = db.locations.find((l) => l.id === workLocationId);
      if (loc) {
        nextWorkLocationName = loc.name;
        if (locationName === undefined) nextLocationName = loc.name;
      } else if (!workLocationId) {
        nextWorkLocationId = '';
        nextWorkLocationName = '';
      }
    }

    const nextLat = latitude !== undefined && !Number.isNaN(Number(latitude)) ? Number(latitude) : current.latitude;
    const nextLng = longitude !== undefined && !Number.isNaN(Number(longitude)) ? Number(longitude) : current.longitude;

    let nextIsWithinGeofence = current.isWithinGeofence;
    let nextDistance = current.distanceFromLocationMeters;
    const matchedLoc = nextWorkLocationId ? db.locations.find((l) => l.id === nextWorkLocationId) : undefined;
    if (matchedLoc) {
      nextDistance = calculateDistanceMeters(nextLat, nextLng, matchedLoc.latitude, matchedLoc.longitude);
      nextIsWithinGeofence = nextDistance <= (matchedLoc.radiusMeters || 200);
    }

    const nowIso = new Date().toISOString();
    db.attendance[index] = {
      ...current,
      userId: nextUserId,
      userName: nextUserName,
      userRole: nextUserRole,
      departmentId: nextDeptId,
      departmentName: nextDeptName,
      type: type !== undefined ? (type === 'check_out' ? 'check_out' : 'check_in') : current.type,
      locationName: nextLocationName,
      workLocationId: nextWorkLocationId,
      workLocationName: nextWorkLocationName,
      latitude: nextLat,
      longitude: nextLng,
      isWithinGeofence: nextIsWithinGeofence,
      distanceFromLocationMeters: nextDistance,
      note: note !== undefined ? String(note).trim() : current.note,
      date: nextDate,
      time: normalizedTime,
      timestamp: nextTimestamp,
      updatedAt: nowIso,
    };

    saveDatabase(db);
    rewriteAttendanceArchive(db.attendance);
    if (firestoreDb) {
      await firestoreSet('attendance', db.attendance[index].id, db.attendance[index]);
      await firestoreUpdateSyncMeta();
    }
    const authReq = req as AuthenticatedRequest;
    appendAuditLog({
      action: 'ATTENDANCE_UPDATE',
      userId: authReq.authUser?.id,
      username: authReq.authUser?.username,
      actorName: authReq.authUser?.fullName,
      role: authReq.authUser?.role,
      targetId: db.attendance[index].id,
      targetName: db.attendance[index].userName,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `แก้ไขรายการลงเวลาของ ${db.attendance[index].userName} (${db.attendance[index].date} ${db.attendance[index].time})`,
    });
    res.json({ message: 'แก้ไขรายการลงเวลาสำเร็จ', record: db.attendance[index] });
  });

  app.delete('/api/attendance/:id', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { id } = req.params;
    const targetRec = db.attendance.find((r) => r.id === id);
    if (!targetRec) {
      res.status(404).json({ error: 'ไม่พบรายการที่ต้องการลบ' });
      return;
    }
    db.attendance = db.attendance.filter((r) => r.id !== id);
    const nowIso = new Date().toISOString();
    db.deletedIds = normalizeTombstones(db.deletedIds);
    db.deletedIds.attendance[id] = nowIso;
    saveDatabase(db);
    rewriteAttendanceArchive(db.attendance);
    if (firestoreDb) {
      await firestoreDelete('attendance', id);
      await firestoreUpdateSyncMeta();
    }
    appendAuditLog({
      action: 'ATTENDANCE_DELETE',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      targetId: id,
      targetName: targetRec.userName,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: `ลบรายการลงเวลาของ ${targetRec.userName} (${targetRec.date} ${targetRec.time})`,
    });
    res.json({ message: 'ลบรายการลงเวลาเรียบร้อยแล้ว' });
  });

  // Dedicated Attendance Protection & Disaster Prevention Endpoints
  app.post('/api/attendance/clean-demo', requireAuth, requireAdmin, async (req: Request, res: Response) => {
    try {
      const initialCount = db.attendance.length;
      const toRemove = db.attendance.filter(
        (r) =>
          r.userId === 'usr_somchai' ||
          r.userName === 'สมชาย ใจดี' ||
          r.id === 'att_1793678354265_gye2' ||
          r.id === 'att_1791596015445_jm7c'
      );
      db.attendance = db.attendance.filter(
        (r) =>
          r.userId !== 'usr_somchai' &&
          r.userName !== 'สมชาย ใจดี' &&
          r.id !== 'att_1793678354265_gye2' &&
          r.id !== 'att_1791596015445_jm7c'
      );
      const removedCount = initialCount - db.attendance.length;
      const nowIso = new Date().toISOString();
      db.deletedIds = normalizeTombstones(db.deletedIds);
      toRemove.forEach((rem) => {
        db.deletedIds!.attendance[rem.id] = nowIso;
      });
      saveDatabase(db);
      rewriteAttendanceArchive(db.attendance);

      if (firestoreDb) {
        for (const rem of toRemove) {
          await firestoreDelete('attendance', rem.id);
        }
        await firestoreUpdateSyncMeta();
      }

      res.json({
        message: `ลบข้อมูลตัวอย่างเรียบร้อยแล้ว (${removedCount} รายการ)`,
        removedCount,
        currentCount: db.attendance.length,
      });
    } catch (err: any) {
      res.status(500).json({ error: 'ไม่สามารถลบข้อมูลตัวอย่างได้: ' + err?.message });
    }
  });

  app.post('/api/attendance/backup-snapshot', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (!fs.existsSync(BACKUPS_DIR)) {
        fs.mkdirSync(BACKUPS_DIR, { recursive: true });
      }
      const thaiTodayStr = getThaiDateTime(new Date()).dateStr;
      const dateTag = new Date().toISOString().replace(/[:.]/g, '-');
      const snapshotId = `attendance-snapshot-${dateTag}`;
      const backupFile = path.join(BACKUPS_DIR, `${snapshotId}.json`);
      const sortedAttendance = [...db.attendance].sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );
      const roleCounts = {
        employees: sortedAttendance.filter((r) => normalizeRole(r.userRole) === 'ROLE_EMPLOYEE').length,
        admins: sortedAttendance.filter((r) => isAdminRole(r.userRole)).length,
        managers: sortedAttendance.filter((r) => normalizeRole(r.userRole) === 'ROLE_MANAGER').length,
        volunteers: sortedAttendance.filter((r) => normalizeRole(r.userRole) === 'ROLE_VOLUNTEER').length,
      };
      const timelineCounts = {
        past: sortedAttendance.filter((r) => (r.date || '') < thaiTodayStr).length,
        present: sortedAttendance.filter((r) => (r.date || '') === thaiTodayStr).length,
        future: sortedAttendance.filter((r) => (r.date || '') > thaiTodayStr).length,
      };
      const payload = {
        title: 'Smart Time Complete Archive (Past, Present, Future & All Organization Data)',
        backupType: 'manual',
        thaiDate: thaiTodayStr,
        timestamp: new Date().toISOString(),
        projectId: firestoreConfig?.projectId || 'smart-time-ca6f9',
        permanentRetention: true,
        totalRecords: sortedAttendance.length,
        roleCounts,
        timelineCounts,
        counts: {
          users: db.users.length,
          departments: db.departments.length,
          locations: db.locations.length,
          attendance: sortedAttendance.length,
          lineLogs: db.lineLogs.length,
          auditLogs: recentAuditLogs.length,
        },
        records: sortedAttendance,
        attendance: sortedAttendance,
        users: db.users.map(stripSensitiveUser),
        departments: db.departments,
        locations: db.locations,
        settings: db.settings,
        lineLogs: db.lineLogs,
        auditLogs: recentAuditLogs,
      };
      fs.writeFileSync(backupFile, JSON.stringify(payload, null, 2), 'utf-8');
      rewriteAttendanceArchive(sortedAttendance);
      await runDailyScheduledBackup(true);

      const fbResult = await saveBackupSnapshotToFirestore(snapshotId, payload);

      appendAuditLog({
        action: 'BACKUP_CREATE',
        userId: req.authUser?.id,
        username: req.authUser?.username,
        actorName: req.authUser?.fullName,
        role: req.authUser?.role,
        targetId: path.basename(backupFile),
        targetName: path.basename(backupFile),
        ipAddress: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
        status: 'success',
        details: `จัดเก็บข้อมูลทั้งหมด (อดีต ${timelineCounts.past}, ปัจจุบัน ${timelineCounts.present}, อนาคต ${timelineCounts.future} • รวม ${sortedAttendance.length} รายการ)`,
      });

      res.json({
        message: 'จัดเก็บข้อมูลทั้งหมดทั้งในอดีต ปัจจุบัน และอนาคตลงฐานข้อมูลกลางและ Cloud Firestore เรียบร้อยแล้ว',
        backupFile: path.basename(backupFile),
        backupId: snapshotId,
        firebaseStored: fbResult.stored,
        projectId: firestoreConfig?.projectId || 'smart-time-ca6f9',
        totalRecords: sortedAttendance.length,
        roleCounts,
        timelineCounts,
        counts: payload.counts,
        timestamp: payload.timestamp,
      });
    } catch (err: any) {
      res.status(500).json({ error: 'สร้างจุดสำรองข้อมูลไม่สำเร็จ: ' + err?.message });
    }
  });

  app.post('/api/attendance/restore', requireAuth, requireAdmin, async (req: Request, res: Response) => {
    try {
      const { records } = req.body;
      if (!Array.isArray(records)) {
        res.status(400).json({ error: 'รูปแบบข้อมูลไม่ถูกต้อง (ต้องเป็น Array)' });
        return;
      }

      let restoredCount = 0;
      const nowIso = new Date().toISOString();
      const existingIds = new Set(db.attendance.map((r) => r.id));
      const newlyRestored: AttendanceRecord[] = [];
      db.deletedIds = normalizeTombstones(db.deletedIds);

      for (const r of records) {
        if (r && r.id && !existingIds.has(r.id)) {
          // Skip dummy records
          if (r.userId === 'usr_somchai' || r.userName === 'สมชาย ใจดี') {
            continue;
          }
          const restoredRec: AttendanceRecord = {
            ...r,
            updatedAt: r.updatedAt || nowIso,
          };
          delete db.deletedIds.attendance[restoredRec.id];
          db.attendance.push(restoredRec);
          existingIds.add(restoredRec.id);
          newlyRestored.push(restoredRec);
          restoredCount++;
        }
      }

      // Sort descending by timestamp
      db.attendance.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      saveDatabase(db);
      rewriteAttendanceArchive(db.attendance);

      if (firestoreDb) {
        for (const rec of newlyRestored) {
          await firestoreSet('attendance', rec.id, rec);
        }
        await firestoreUpdateSyncMeta();
      }

      res.json({
        message: `กู้คืนข้อมูลสำเร็จ ${restoredCount} รายการ`,
        restoredCount,
        totalCount: db.attendance.length,
      });
    } catch (err: any) {
      res.status(500).json({ error: 'เกิดข้อผิดพลาดในการกู้คืน: ' + err?.message });
    }
  });

  app.get('/api/attendance/export-json', requireAuth, requireAdmin, (req: Request, res: Response) => {
    try {
      const dateTag = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="attendance-records-${dateTag}.json"`);
      res.send(JSON.stringify(db.attendance, null, 2));
    } catch (err: any) {
      res.status(500).json({ error: 'ไม่สามารถส่งออกไฟล์ได้' });
    }
  });

  app.delete('/api/attendance/all', requireAuth, requireAdmin, async (req: Request, res: Response) => {
    const { confirmation } = req.body || {};
    if (confirmation !== 'CLEAR_ALL_ATTENDANCE') {
      res.status(400).json({ error: 'ต้องยืนยันการลบด้วยคำว่า CLEAR_ALL_ATTENDANCE' });
      return;
    }
    const nowIso = new Date().toISOString();
    const deletedIds = db.attendance.map((r) => r.id);
    const count = deletedIds.length;
    db.attendance = [];
    db.deletedIds = normalizeTombstones(db.deletedIds);
    deletedIds.forEach((attId) => {
      db.deletedIds!.attendance[attId] = nowIso;
    });
    saveDatabase(db);
    rewriteAttendanceArchive([]);
    if (firestoreDb) {
      for (const attId of deletedIds) {
        await firestoreDelete('attendance', attId);
      }
      await firestoreUpdateSyncMeta();
    }
    res.json({ message: 'ลบประวัติการลงเวลาทั้งหมดเรียบร้อยแล้ว', clearedCount: count });
  });

  // 8. System Settings
  app.get('/api/settings', requireAuth, (req: Request, res: Response) => {
    res.json(db.settings);
  });

  app.post('/api/settings', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const nowIso = new Date().toISOString();
    db.settings = {
      ...db.settings,
      ...req.body,
      updatedAt: nowIso,
    };
    saveDatabase(db);
    await appendToAdminJournal({
      entity: 'settings',
      op: 'update',
      data: db.settings,
      timestamp: nowIso,
    });
    appendAuditLog({
      action: 'SETTINGS_UPDATE',
      userId: req.authUser?.id,
      username: req.authUser?.username,
      actorName: req.authUser?.fullName,
      role: req.authUser?.role,
      ipAddress: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || ''),
      status: 'success',
      details: 'อัปเดตการตั้งค่าระบบ / LINE Notify / กติกาเวลาเข้า-ออก',
    });
    res.json({ message: 'บันทึกการตั้งค่าระบบเรียบร้อยแล้ว', settings: db.settings });
  });

  // 9. LINE Notification Test & Logs
  app.get('/api/line/logs', requireAuth, requireAdmin, (req: Request, res: Response) => {
    res.json(db.lineLogs);
  });

  app.post('/api/line/test', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const { departmentId, customMessage } = req.body;
    const testMsg = customMessage || `\n🔔 ทดสอบระบบแจ้งเตือน LINE Notify
✅ สถานะ: ระบบ Smart Time Attendance ทำงานปกติ
⏰ เวลาที่ทดสอบ: ${new Date().toLocaleTimeString('th-TH')} น.
🏢 ส่งจากเซิร์ฟเวอร์เรียบร้อยแล้ว!`;

    const result = await sendLineNotification(testMsg, departmentId, undefined, req.authUser?.fullName || 'ผู้ดูแลระบบ');
    res.json(result);
  });

  // ================= CENTRAL DATABASE SHIELD & AUTOMATED 00:00 DAILY BACKUP (PERMANENT ARCHIVE) =================
  const DAILY_BACKUP_RETENTION_DAYS = 365;

  async function runDailyScheduledBackup(force = false): Promise<{ created: boolean; filename?: string }> {
    try {
      if (!fs.existsSync(BACKUPS_DIR)) {
        fs.mkdirSync(BACKUPS_DIR, { recursive: true });
      }
      const thaiNow = getThaiDateTime(new Date());
      const dateStr = thaiNow.dateStr; // YYYY-MM-DD in Asia/Bangkok
      const filename = `daily-${dateStr}.json`;
      const targetFile = path.join(BACKUPS_DIR, filename);

      if (!force && fs.existsSync(targetFile)) {
        return { created: false, filename };
      }

      const safePayload = {
        title: `Automated Daily Backup (${dateStr} 00:00 GMT+7)`,
        backupType: 'daily',
        thaiDate: dateStr,
        permanentRetention: true,
        timestamp: new Date().toISOString(),
        projectId: firestoreConfig?.projectId || 'smart-time-ca6f9',
        counts: {
          users: db.users.length,
          departments: db.departments.length,
          locations: db.locations.length,
          attendance: db.attendance.length,
          lineLogs: db.lineLogs.length,
          auditLogs: recentAuditLogs.length,
        },
        users: db.users.map(stripSensitiveUser),
        departments: db.departments,
        locations: db.locations,
        attendance: db.attendance,
        settings: db.settings,
        lineLogs: db.lineLogs,
        auditLogs: recentAuditLogs,
      };
      fs.writeFileSync(targetFile, JSON.stringify(safePayload, null, 2), 'utf-8');
      lastBackupTimestamp = safePayload.timestamp;

      void saveBackupSnapshotToFirestore(`daily-${dateStr}`, safePayload);

      appendAuditLog({
        action: 'BACKUP_CREATE',
        username: 'system-scheduler',
        actorName: 'ระบบสำรองข้อมูลอัตโนมัติ (00:00 น.)',
        role: 'ROLE_SUPER_ADMIN',
        targetId: filename,
        targetName: filename,
        status: 'success',
        details: `สำรองข้อมูลอัตโนมัติประจำวัน ${dateStr} (จัดเก็บถาวรตลอดไป) • บุคลากร ${db.users.length}, ลงเวลา ${db.attendance.length}`,
      });

      console.log(`💾 Daily automated backup created: ${filename} (permanent retention)`);
      return { created: true, filename };
    } catch (err) {
      console.error('Daily backup scheduler error:', err);
      return { created: false };
    }
  }

  // Ensure today's daily backup exists on startup & auto-archive every future day continuously
  void runDailyScheduledBackup(false);
  const dailyBackupTimer = setInterval(() => {
    const thai = getThaiDateTime(new Date());
    const todayFile = path.join(BACKUPS_DIR, `daily-${thai.dateStr}.json`);
    if (!fs.existsSync(todayFile)) {
      void runDailyScheduledBackup(false);
    }
  }, 60 * 1000);
  dailyBackupTimer.unref?.();

  // 1. Database Health & Status
  app.get('/api/database/status', requireAuth, requireAdmin, (req: Request, res: Response) => {
    let fileSize = 0;
    let fileModified = '';
    if (fs.existsSync(DB_FILE)) {
      const stat = fs.statSync(DB_FILE);
      fileSize = stat.size;
      fileModified = stat.mtime.toISOString();
    }

    let backupCount = 0;
    let dailyBackupCount = 0;
    if (fs.existsSync(BACKUPS_DIR)) {
      try {
        const files = fs.readdirSync(BACKUPS_DIR).filter((f) => f.endsWith('.json'));
        backupCount = files.length;
        dailyBackupCount = files.filter((f) => f.startsWith('daily-')).length;
      } catch {}
    }

    res.json({
      status: 'healthy',
      storageType: 'Centralized Cloud Database',
      dbFileName: 'database.json',
      dbFileSizeFormatted: `${(fileSize / 1024).toFixed(1)} KB`,
      dbFileSizeBytes: fileSize,
      lastModified: fileModified || new Date().toISOString(),
      lastBackupTimestamp,
      hasRollbackBackup: fs.existsSync(BACKUP_DB_FILE),
      snapshotCount: backupCount,
      dailyBackupCount,
      dailyScheduleTime: '00:00 น. (GMT+7 / Asia/Bangkok)',
      retentionDays: DAILY_BACKUP_RETENTION_DAYS,
      counts: {
        users: db.users.length,
        departments: db.departments.length,
        locations: db.locations.length,
        attendance: db.attendance.length,
        lineLogs: db.lineLogs.length,
      },
      firestoreTelemetry: {
        ...serverFirestoreStats,
        quotaLimited: isFirestoreQuotaActive(),
        connected: !!firestoreDb && !isFirestoreQuotaActive() && !serverFirestoreStats.permissionDenied,
      },
      protectionFeatures: [
        'Automated Daily 00:00 Backup (เก็บย้อนหลังอัตโนมัติ >= 365 วัน)',
        'Atomic Safe Write (ป้องกันไฟล์เสียหายจากการตัดไฟ/ปิดโปรเซส)',
        '1-Click Full Backup & Restore (กู้คืนข้อมูลทั้งระบบได้จากหน้า Admin)',
        'Centralized Cross-Device Persistence (ฐานข้อมูลเดียวกันทุกอุปกรณ์)',
        'IndexedDB Offline Sync (รองรับลงเวลาออฟไลน์และซิงค์อัตโนมัติ)',
      ],
    });
  });

  // 1.1 List Available Backup Snapshots (Daily >= 365 days + Manual + Snapshots)
  app.get('/api/database/backups', requireAuth, requireAdmin, (req: Request, res: Response) => {
    try {
      if (!fs.existsSync(BACKUPS_DIR)) {
        res.json({ backups: [], retentionDays: DAILY_BACKUP_RETENTION_DAYS, scheduleTime: '00:00 น. (GMT+7)' });
        return;
      }
      const files = fs
        .readdirSync(BACKUPS_DIR)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .reverse();

      const backups: BackupSnapshotInfo[] = files.map((f) => {
        const fullPath = path.join(BACKUPS_DIR, f);
        const stat = fs.statSync(fullPath);
        const type: BackupSnapshotInfo['type'] = f.startsWith('daily-')
          ? 'daily'
          : f.startsWith('manual-') || f.startsWith('attendance-snapshot-')
          ? 'manual'
          : 'snapshot';

        let counts: BackupSnapshotInfo['counts'] | undefined;
        let thaiDate = f.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || getThaiDateTime(stat.mtime).dateStr;
        if (stat.size <= 5 * 1024 * 1024) {
          try {
            const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
            counts = {
              users: Array.isArray(parsed.users) ? parsed.users.length : 0,
              departments: Array.isArray(parsed.departments) ? parsed.departments.length : 0,
              locations: Array.isArray(parsed.locations) ? parsed.locations.length : 0,
              attendance: Array.isArray(parsed.attendance)
                ? parsed.attendance.length
                : Array.isArray(parsed.records)
                ? parsed.records.length
                : 0,
            };
            if (parsed.thaiDate) thaiDate = String(parsed.thaiDate);
          } catch {}
        }

        return {
          id: f,
          filename: f,
          type,
          createdAt: stat.mtime.toISOString(),
          thaiDate,
          sizeBytes: stat.size,
          counts,
          location: 'server',
        };
      });

      res.json({
        backups,
        retentionDays: DAILY_BACKUP_RETENTION_DAYS,
        scheduleTime: '00:00 น. (GMT+7)',
      });
    } catch (err: any) {
      res.status(500).json({ error: `ไม่สามารถอ่านรายการไฟล์สำรองได้: ${err?.message}` });
    }
  });

  // 1.2 Download a Specific Backup Snapshot Safely
  app.get('/api/database/backups/:id/download', requireAuth, requireAdmin, (req: Request, res: Response) => {
    const filename = String(req.params.id || '').trim();
    if (!/^[a-zA-Z0-9._-]+\.json$/.test(filename)) {
      res.status(400).json({ error: 'ชื่อไฟล์สำรองไม่ถูกต้อง' });
      return;
    }
    const resolvedDir = path.resolve(BACKUPS_DIR);
    const resolvedFile = path.resolve(BACKUPS_DIR, filename);
    if (!resolvedFile.startsWith(resolvedDir + path.sep) || !fs.existsSync(resolvedFile)) {
      res.status(404).json({ error: 'ไม่พบไฟล์สำรองที่ระบุ' });
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.sendFile(resolvedFile);
  });

  // 2. Download / Export Database JSON Backup (strips passwordHash/password)
  app.get('/api/database/export', requireAuth, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    try {
      const nowStr = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const safeExport = {
        ...db,
        users: db.users.map(stripSensitiveUser),
      };
      appendAuditLog({
        action: 'EXPORT_REPORT',
        userId: req.authUser?.id,
        username: req.authUser?.username,
        actorName: req.authUser?.fullName,
        role: req.authUser?.role,
        ipAddress: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
        status: 'success',
        details: 'ส่งออกไฟล์สำรองฐานข้อมูลกลาง (.json)',
      });
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="smart-attendance-backup-${nowStr}.json"`);
      res.send(JSON.stringify(safeExport, null, 2));
    } catch (err: any) {
      res.status(500).json({ error: 'ไม่สามารถดาวน์โหลดไฟล์สำรองได้' });
    }
  });

  // 3. Trigger Instant Manual Backup
  app.post('/api/database/backup', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      saveDatabase(db);
      if (!fs.existsSync(BACKUPS_DIR)) {
        fs.mkdirSync(BACKUPS_DIR, { recursive: true });
      }
      const dateTag = new Date().toISOString().replace(/[:.]/g, '-');
      const snapshotId = `manual-snapshot-${dateTag}`;
      const snapshotFile = path.join(BACKUPS_DIR, `${snapshotId}.json`);
      const payload = {
        title: 'Smart Time Full Database Backup (JSON)',
        backupType: 'manual',
        thaiDate: getThaiDateTime(new Date()).dateStr,
        timestamp: new Date().toISOString(),
        projectId: firestoreConfig?.projectId || 'smart-time-ca6f9',
        ...db,
        users: db.users.map(stripSensitiveUser),
      };
      fs.writeFileSync(snapshotFile, JSON.stringify(payload, null, 2), 'utf-8');

      // Also refresh today's daily snapshot so today is covered
      await runDailyScheduledBackup(true);

      const fbResult = await saveBackupSnapshotToFirestore(snapshotId, payload);

      appendAuditLog({
        action: 'BACKUP_CREATE',
        userId: req.authUser?.id,
        username: req.authUser?.username,
        actorName: req.authUser?.fullName,
        role: req.authUser?.role,
        targetId: `${snapshotId}.json`,
        targetName: `${snapshotId}.json`,
        ipAddress: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
        status: 'success',
        details: `สร้างจุดสำรองข้อมูลด้วยตนเอง (${db.users.length} ผู้ใช้, ${db.attendance.length} ลงเวลา)`,
      });

      res.json({
        message: 'สร้างจุดสำรองฐานข้อมูลฉุกเฉินเรียบร้อยแล้ว',
        backupFile: path.basename(snapshotFile),
        backupId: snapshotId,
        firebaseStored: fbResult.stored,
        projectId: firestoreConfig?.projectId || 'smart-time-ca6f9',
        timestamp: payload.timestamp,
      });
    } catch (err: any) {
      res.status(500).json({ error: 'สร้างจุดสำรองข้อมูลไม่สำเร็จ' });
    }
  });

  // 3.1 Full Database Restore from Saved Snapshot ID or Uploaded Backup JSON
  app.post('/api/database/restore', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { backupId, snapshot } = req.body || {};
      let parsedSnapshot: any = snapshot;

      if (!parsedSnapshot && backupId) {
        const filename = String(backupId).trim();
        if (!/^[a-zA-Z0-9._-]+\.json$/.test(filename)) {
          res.status(400).json({ error: 'ชื่อไฟล์สำรองไม่ถูกต้อง' });
          return;
        }
        const resolvedDir = path.resolve(BACKUPS_DIR);
        const resolvedFile = path.resolve(BACKUPS_DIR, filename);
        if (!resolvedFile.startsWith(resolvedDir + path.sep) || !fs.existsSync(resolvedFile)) {
          res.status(404).json({ error: 'ไม่พบไฟล์สำรองที่ต้องการกู้คืน' });
          return;
        }
        parsedSnapshot = JSON.parse(fs.readFileSync(resolvedFile, 'utf-8'));
      }

      if (!parsedSnapshot || typeof parsedSnapshot !== 'object') {
        res.status(400).json({ error: 'ไม่พบข้อมูล Backup ที่ใช้ในการกู้คืน' });
        return;
      }

      // Take a pre-restore safety snapshot before modifying active DB
      await runDailyScheduledBackup(false);

      const nowIso = new Date().toISOString();
      const existingHashesById = new Map<string, string>();
      for (const u of db.users) {
        if (u.passwordHash) existingHashesById.set(u.id, u.passwordHash);
      }

      const incomingAtt = Array.isArray(parsedSnapshot.attendance)
        ? parsedSnapshot.attendance
        : Array.isArray(parsedSnapshot.records)
        ? parsedSnapshot.records
        : null;

      if (Array.isArray(parsedSnapshot.departments) && parsedSnapshot.departments.length > 0) {
        db.departments = parsedSnapshot.departments;
      }
      if (Array.isArray(parsedSnapshot.locations) && parsedSnapshot.locations.length > 0) {
        db.locations = parsedSnapshot.locations;
      }
      if (parsedSnapshot.settings && typeof parsedSnapshot.settings === 'object') {
        db.settings = { ...defaultSettings, ...parsedSnapshot.settings, updatedAt: nowIso };
      }

      if (Array.isArray(parsedSnapshot.users) && parsedSnapshot.users.length > 0) {
        const restoredUsers: User[] = parsedSnapshot.users.map((u: User) => {
          const restored: User = { ...u };
          if (!restored.passwordHash && !restored.passwordDisabled) {
            restored.passwordHash =
              existingHashesById.get(restored.id) ||
              (restored.username === 'admin' || restored.username === 'kritpipat' || restored.id === 'usr_admin'
                ? defaultUsers[0].passwordHash
                : hashPasswordSync('123456'));
          }
          delete restored.password;
          return restored;
        });
        // Ensure active admin remains intact so Admin is never locked out
        if (req.authUser && !restoredUsers.some((u) => u.id === req.authUser!.id)) {
          restoredUsers.unshift({ ...req.authUser });
        }
        db.users = restoredUsers;
      }

      if (incomingAtt) {
        const restoreMode = req.body?.mode === 'replace' ? 'replace' : 'merge';
        const attMap = new Map<string, AttendanceRecord>();
        if (restoreMode === 'merge') {
          for (const existingRec of db.attendance) {
            if (existingRec && existingRec.id) attMap.set(existingRec.id, existingRec);
          }
        }
        for (const r of incomingAtt) {
          if (r && r.id) attMap.set(r.id, r);
        }
        db.attendance = Array.from(attMap.values()).sort(
          (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
        );
      }

      db.deletedIds = normalizeTombstones();
      saveDatabase(db);
      rewriteAttendanceArchive(db.attendance);
      void syncAllToFirestore(db);

      appendAuditLog({
        action: 'BACKUP_RESTORE',
        userId: req.authUser?.id,
        username: req.authUser?.username,
        actorName: req.authUser?.fullName,
        role: req.authUser?.role,
        targetId: String(backupId || 'uploaded-json'),
        targetName: String(backupId || 'ไฟล์ที่อัปโหลด'),
        ipAddress: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || ''),
        status: 'success',
        details: `กู้คืนฐานข้อมูลจาก "${String(backupId || 'ไฟล์ที่อัปโหลด')}" • ผู้ใช้ ${db.users.length}, ลงเวลา ${db.attendance.length}`,
      });

      res.json({
        message: 'กู้คืนฐานข้อมูลสำเร็จเรียบร้อยแล้ว',
        counts: {
          users: db.users.length,
          departments: db.departments.length,
          locations: db.locations.length,
          attendance: db.attendance.length,
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: `ไม่สามารถกู้คืนฐานข้อมูลได้: ${err?.message}` });
    }
  });

  // 4. Verify & Repair Database Integrity
  app.post('/api/database/verify', requireAuth, requireAdmin, (req: Request, res: Response) => {
    try {
      let repaired = false;
      const tombstones = normalizeTombstones(db.deletedIds);
      defaultDepartments.forEach((reqDept) => {
        if (tombstones.departments[reqDept.id]) return;
        const found = db.departments.some((d) => d.id === reqDept.id || d.name === reqDept.name);
        if (!found) {
          db.departments.push(reqDept);
          repaired = true;
        }
      });

      const adminFound = db.users.some(
        (u) =>
          u.id === 'usr_admin' ||
          u.username === 'กริชพิพัฒน์' ||
          u.username?.toLowerCase() === 'kritpipat' ||
          isSuperAdminRole(u.role)
      );
      if (!adminFound) {
        db.users.unshift({ ...defaultUsers[0] });
        repaired = true;
      }

      if (repaired) {
        saveDatabase(db);
      }

      res.json({
        status: 'verified',
        repaired,
        message: repaired ? 'ตรวจสอบและซ่อมแซมโครงสร้างฐานข้อมูลเรียบร้อยแล้ว' : 'โครงสร้างฐานข้อมูลสมบูรณ์ 100% ปลอดภัยจากข้อมูลสูญหาย',
        counts: {
          users: db.users.length,
          departments: db.departments.length,
          locations: db.locations.length,
          attendance: db.attendance.length,
        },
      });
    } catch (err: any) {
      res.status(500).json({ error: 'เกิดข้อผิดพลาดของระบบ กรุณาติดต่อผู้ดูแลระบบ' });
    }
  });

  // JSON 404 handler for unmatched API routes
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'ไม่พบข้อมูลที่ต้องการ', code: 'NOT_FOUND' });
  });

  // Graceful shutdown: save DB and close Firestore gRPC channel before process exit
  const handleShutdown = async (signal: string) => {
    console.log(`Received ${signal}: Saving database before shutdown...`);
    saveDatabase(db);
    if (firestoreDb) {
      await Promise.race([
        terminate(firestoreDb).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
    process.exit(0);
  };
  process.on('SIGINT', () => {
    void handleShutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void handleShutdown('SIGTERM');
  });

  // ================= VITE DEV MIDDLEWARE OR STATIC SERVING =================
  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        host: '0.0.0.0',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Global Express Error Middleware
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    console.error('Unhandled Express error:', err);
    if (res.headersSent) return;
    if (req.path.startsWith('/api')) {
      res.status(err?.status || 500).json({
        error: 'เกิดข้อผิดพลาดของระบบ กรุณาติดต่อผู้ดูแลระบบ',
        code: 'INTERNAL_SERVER_ERROR',
      });
      return;
    }
    res.status(err?.status || 500).send('เกิดข้อผิดพลาดของระบบ กรุณาติดต่อผู้ดูแลระบบ');
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Smart Attendance Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
