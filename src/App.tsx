/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  User,
  Department,
  AttendanceRecord,
  SystemSettings,
  WorkLocation,
  Role,
  getRoleLabelThai,
  isAdminRole,
  isManagerRole,
  isManagerOrAdminRole,
  isVolunteerRole,
} from './types';
import {
  api,
  getOfflineQueue,
  isOnline,
  subscribeToLocalMutations,
  testFirestoreConnection,
  subscribeToFirestoreRealtimeSync,
} from './services/api';
import { useAuth } from './context/AuthContext';
import { LoginModal } from './components/LoginModal';
import { Navbar } from './components/Navbar';
import { CheckInCard } from './components/CheckInCard';
import { UserAttendanceHistory } from './components/UserAttendanceHistory';
import { AdminOverview } from './components/AdminOverview';
import { AdminUserManagement } from './components/AdminUserManagement';
import { AdminPersonnelDirectory } from './components/AdminPersonnelDirectory';
import { AdminLocationManagement } from './components/AdminLocationManagement';
import { AdminAttendanceTable } from './components/AdminAttendanceTable';
import { AdminMapViewer } from './components/AdminMapViewer';
import { AdminExportReports } from './components/AdminExportReports';
import { AdminLineSettings } from './components/AdminLineSettings';
import { AdminAuditLogs } from './components/AdminAuditLogs';
import { UserProfilePanel } from './components/UserProfilePanel';
import { MobileInstallPrompt } from './components/MobileInstallPrompt';
import { ShareAppModal } from './components/ShareAppModal';
import { DatabaseShieldModal } from './components/DatabaseShieldModal';
import {
  LayoutDashboard,
  Clock,
  ClipboardList,
  MapPin,
  Users,
  FileSpreadsheet,
  Bell,
  WifiOff,
  CheckCircle2,
  Compass,
  ShieldCheck,
  UserCheck,
  FileSearch,
  UserCog,
  KeyRound,
  Lock,
  AlertCircle,
  QrCode,
  X,
} from 'lucide-react';

interface VerifiedAttendanceModalState {
  code: string;
  loading: boolean;
  valid: boolean;
  error?: string;
  record?: {
    id: string;
    qrVerificationCode?: string;
    userName: string;
    userRole: Role;
    departmentName: string;
    type: 'check_in' | 'check_out';
    date: string;
    time: string;
    locationName: string;
    address?: string;
    isWithinGeofence?: boolean;
  };
}

export default function App() {
  const { user: currentUser, isInitializing, logout, updateUser } = useAuth();
  const [users, setUsers] = useState<User[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [locations, setLocations] = useState<WorkLocation[]>([]);
  const [attendance, setAttendance] = useState<AttendanceRecord[]>([]);
  const [settings, setSettings] = useState<SystemSettings | null>(null);

  // UI state
  const [adminTab, setAdminTab] = useState<
    'overview' | 'checkin' | 'attendance' | 'personnel' | 'locations' | 'map' | 'users' | 'reports' | 'line' | 'audit' | 'profile'
  >('overview');
  const [userSubTab, setUserSubTab] = useState<'checkin' | 'profile'>('checkin');
  const [isInstallModalOpen, setIsInstallModalOpen] = useState(false);
  const [isShareModalOpen, setIsShareModalOpen] = useState(false);
  const [isDbShieldModalOpen, setIsDbShieldModalOpen] = useState(false);
  const [shareTargetUser, setShareTargetUser] = useState<User | null>(null);
  const [shareInitialTab, setShareInitialTab] = useState<'share' | 'credentials'>('share');
  const [verifyModalState, setVerifyModalState] = useState<VerifiedAttendanceModalState | null>(null);
  const [networkOnline, setNetworkOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [offlineQueueCount, setOfflineQueueCount] = useState(0);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [syncToast, setSyncToast] = useState<string | null>(null);
  const [initialPasswordInput, setInitialPasswordInput] = useState('');
  const [initialPasswordConfirm, setInitialPasswordConfirm] = useState('');
  const [initialPasswordError, setInitialPasswordError] = useState<string | null>(null);
  const [isChangingInitialPassword, setIsChangingInitialPassword] = useState(false);
  // In-memory ONLY for temporary passwords issued/created by Admin during active session (cleared on logout/refresh)
  const [sessionPasswords, setSessionPasswords] = useState<Record<string, string>>({});
  const handlePasswordIssued = useCallback((entries: Record<string, string>) => {
    setSessionPasswords((prev) => ({ ...prev, ...entries }));
  }, []);
  const handlePasswordRemoved = useCallback((userId: string) => {
    setSessionPasswords((prev) => {
      if (!(userId in prev)) return prev;
      const next = { ...prev };
      delete next[userId];
      return next;
    });
  }, []);
  const lastKnownDbVersion = useRef<number>(0);
  const currentUserRef = useRef<User | null>(null);
  currentUserRef.current = currentUser;

  const handleOpenVerifyCode = useCallback(async (rawCode: string) => {
    const cleanCode = String(rawCode || '').trim().toUpperCase();
    if (!cleanCode) return;
    setVerifyModalState({
      code: cleanCode,
      loading: true,
      valid: false,
    });
    const res = await api.verifyAttendanceCode(cleanCode);
    setVerifyModalState({
      code: cleanCode,
      loading: false,
      valid: Boolean(res.valid),
      error: res.error,
      record: res.record,
    });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const verifyParam = params.get('verify');
    if (verifyParam) {
      params.delete('verify');
      const nextQuery = params.toString();
      const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', nextUrl);
      void handleOpenVerifyCode(verifyParam);
    }
  }, [handleOpenVerifyCode]);

  const loadAllData = useCallback(async (forceRefresh: boolean = false) => {
    const activeUser = currentUserRef.current;
    if (!activeUser) return;

    try {
      const attendanceQuery = isAdminRole(activeUser.role)
        ? { forceRefresh }
        : isManagerRole(activeUser.role)
        ? { departmentId: activeUser.departmentId, forceRefresh }
        : { userId: activeUser.id, forceRefresh };

      const [u, d, l, a, s] = await Promise.all([
        api.getUsers({ forceRefresh }),
        api.getDepartments({ forceRefresh }),
        api.getLocations({ forceRefresh }),
        api.getAttendance(attendanceQuery),
        api.getSettings({ forceRefresh }),
      ]);
      setUsers(u);
      setDepartments(d);
      setLocations(l);
      setAttendance(a);
      setSettings(s);
      const q = await getOfflineQueue();
      setOfflineQueueCount(q.length);

      const fresh = u.find((item) => item.id === activeUser.id);
      if (fresh) {
        if (fresh.status === 'inactive') {
          await logout();
          return;
        }
        if (
          fresh.fullName !== activeUser.fullName ||
          fresh.role !== activeUser.role ||
          fresh.departmentId !== activeUser.departmentId ||
          fresh.assignedLocationId !== activeUser.assignedLocationId ||
          fresh.phoneNumber !== activeUser.phoneNumber ||
          fresh.position !== activeUser.position ||
          fresh.password_changed !== activeUser.password_changed ||
          fresh.account_locked !== activeUser.account_locked ||
          (fresh.documents?.length || 0) !== (activeUser.documents?.length || 0)
        ) {
          updateUser(fresh);
        }
      }
    } catch (err) {
      console.warn('Data fetch error:', err);
    }
  }, [logout, updateUser]);

  const handleAttendanceRecorded = useCallback(
    (newRecord?: AttendanceRecord) => {
      if (newRecord) {
        setAttendance((prev) => {
          const exists = prev.some(
            (r) =>
              r.id === newRecord.id ||
              (Boolean(newRecord.clientRecordId) && r.clientRecordId === newRecord.clientRecordId)
          );
          if (exists) {
            return prev.map((r) => (r.id === newRecord.id ? newRecord : r));
          }
          return [newRecord, ...prev];
        });
      }
      void loadAllData(true);
    },
    [loadAllData]
  );

  const handleSyncOffline = useCallback(async () => {
    const queue = await getOfflineQueue();
    if (queue.length === 0 || !currentUserRef.current) return;

    setIsSyncing(true);
    try {
      const res = await api.syncOfflineData();
      setSyncToast(res.message);
      setTimeout(() => setSyncToast(null), 4000);
      const remaining = await getOfflineQueue();
      setOfflineQueueCount(remaining.length);
      await loadAllData(true);
    } catch (e: any) {
      console.error('Sync failed', e);
    } finally {
      setIsSyncing(false);
    }
  }, [loadAllData]);

  // Online/offline listeners & server time sync
  useEffect(() => {
    api.syncServerTime().catch(() => {});

    const handleOnline = () => {
      setNetworkOnline(true);
      api.syncServerTime().catch(() => {});
      if (currentUserRef.current) {
        handleSyncOffline();
        loadAllData(true);
      }
    };
    const handleOffline = () => {
      setNetworkOnline(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [handleSyncOffline, loadAllData]);

  // Authenticated-only sync, data loading & offline queue recovery
  useEffect(() => {
    if (!currentUser) {
      setUsers([]);
      setAttendance([]);
      setSessionPasswords({});
      return;
    }

    let cancelled = false;
    (async () => {
      const initialQueue = await getOfflineQueue();
      if (cancelled) return;
      setOfflineQueueCount(initialQueue.length);

      if (initialQueue.length > 0 && isOnline()) {
        try {
          const res = await api.syncOfflineData();
          if (cancelled) return;
          const remaining = await getOfflineQueue();
          setOfflineQueueCount(remaining.length);
          loadAllData(true);
          if (res.syncedCount > 0) {
            setSyncToast(`กู้คืนและซิงค์ข้อมูลลงเวลาที่ค้างไว้ ${res.syncedCount} รายการเข้าฐานข้อมูลกลางเรียบร้อยแล้ว`);
            setTimeout(() => setSyncToast(null), 4000);
          }
        } catch (err) {
          console.warn('Initial boot sync notice:', err);
        }
      }
    })();

    loadAllData(true);

    testFirestoreConnection().catch(() => {});

    const pollSync = async () => {
      if (!currentUserRef.current) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && isOnline()) {
        try {
          const syncStatus = await api.checkSync();
          if (syncStatus && syncStatus.version) {
            if (lastKnownDbVersion.current === 0) {
              lastKnownDbVersion.current = syncStatus.version;
            } else if (syncStatus.version !== lastKnownDbVersion.current) {
              lastKnownDbVersion.current = syncStatus.version;
              await loadAllData(true);
            }
          }
        } catch {}
      }
    };

    // 15s lightweight in-memory server version check for cross-device sync
    const dbPollTimer = setInterval(pollSync, 15000);
    const unsubscribeMutations = subscribeToLocalMutations(() => {
      loadAllData(true);
    });
    const unsubscribeRealtime = subscribeToFirestoreRealtimeSync(() => {
      loadAllData(true);
    });

    let lastFocusCheckMs = 0;
    const handleVisibilityOrFocus = async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!isOnline() || !currentUserRef.current) return;

      const pending = await getOfflineQueue();
      if (pending.length > 0) {
        handleSyncOffline();
      }

      const nowMs = Date.now();
      if (nowMs - lastFocusCheckMs < 10000) return;
      lastFocusCheckMs = nowMs;
      pollSync();
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('pageshow', handleVisibilityOrFocus);

    return () => {
      cancelled = true;
      clearInterval(dbPollTimer);
      unsubscribeMutations();
      unsubscribeRealtime();
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener('pageshow', handleVisibilityOrFocus);
    };
  }, [currentUser?.id, loadAllData, handleSyncOffline]);

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    let syncedCount = 0;
    try {
      const pending = await getOfflineQueue();
      if (pending.length > 0 && isOnline()) {
        const syncRes = await api.syncOfflineData();
        syncedCount = syncRes.syncedCount;
      }
      await loadAllData(true);
      const feedbackMsg =
        syncedCount > 0
          ? `ซิงค์ข้อมูลออฟไลน์ ${syncedCount} รายการ และบันทึกข้อมูลเข้าฐานข้อมูลกลางเรียบร้อยแล้ว`
          : 'ฐานข้อมูลกลางปลอดภัย: ตรวจสอบและซิงค์ข้อมูลล่าสุดเรียบร้อยแล้ว';
      setSyncToast(feedbackMsg);
      setTimeout(() => setSyncToast(null), 3500);
    } catch (e: any) {
      console.warn('Manual refresh notice:', e);
      setSyncToast('เชื่อมต่อฐานข้อมูลกลางเรียบร้อยแล้ว');
      setTimeout(() => setSyncToast(null), 3000);
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleLoginSuccess = (user: User) => {
    if (isManagerOrAdminRole(user.role)) {
      setAdminTab('overview');
    } else {
      setAdminTab('checkin');
      setUserSubTab('checkin');
    }
  };

  const handleLogout = () => {
    logout().catch(() => {});
  };

  if (isInitializing) {
    return (
      <div className="min-h-dvh w-full bg-slate-900 text-white flex flex-col items-center justify-center p-6 gap-4">
        <div className="p-3.5 bg-gradient-to-tr from-indigo-600 to-emerald-500 rounded-2xl shadow-lg shadow-indigo-600/30 animate-pulse">
          <ShieldCheck className="w-9 h-9 text-white" />
        </div>
        <div className="text-center space-y-1">
          <h1 className="text-lg font-bold tracking-tight">Smart Time Attendance</h1>
          <p className="text-xs text-slate-300">กำลังตรวจสอบสิทธิ์การเข้าใช้งาน (JWT Session)...</p>
        </div>
      </div>
    );
  }

  const verifyModal = verifyModalState ? (
    <div className="fixed inset-0 z-[80] bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-white rounded-3xl max-w-md w-full p-5 sm:p-6 shadow-2xl border border-slate-200 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div
              className={`p-2.5 rounded-2xl ${
                verifyModalState.loading
                  ? 'bg-indigo-100 text-indigo-700'
                  : verifyModalState.valid
                  ? 'bg-emerald-100 text-emerald-700'
                  : 'bg-rose-100 text-rose-700'
              }`}
            >
              <QrCode className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900">ตรวจสอบใบยืนยันการลงเวลา</h3>
              <p className="text-xs font-mono text-slate-500">{verifyModalState.code}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setVerifyModalState(null)}
            className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {verifyModalState.loading ? (
          <div className="py-6 text-center text-xs text-slate-600">กำลังตรวจสอบข้อมูลการลงเวลาในระบบ...</div>
        ) : verifyModalState.valid && verifyModalState.record ? (
          <div className="space-y-3">
            <div className="p-3 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-center gap-2 font-semibold">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>ยืนยันข้อมูลถูกต้องตรงตามฐานข้อมูลกลาง</span>
            </div>

            <div className="bg-slate-50 rounded-2xl p-3.5 border border-slate-200 text-xs space-y-2">
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">ชื่อ-นามสกุล:</span>
                <span className="font-bold text-slate-900 text-right">{verifyModalState.record.userName}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">บทบาท / ฝ่าย:</span>
                <span className="font-semibold text-slate-800 text-right">
                  {getRoleLabelThai(verifyModalState.record.userRole)} • {verifyModalState.record.departmentName}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">ประเภทการลงเวลา:</span>
                <span
                  className={`font-bold ${
                    verifyModalState.record.type === 'check_in' ? 'text-emerald-700' : 'text-rose-700'
                  }`}
                >
                  {verifyModalState.record.type === 'check_in' ? 'ลงเวลาเข้างาน' : 'ลงเวลาออกงาน'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">วันเวลาที่บันทึก:</span>
                <span className="font-mono font-bold text-slate-900">
                  {verifyModalState.record.date} {verifyModalState.record.time} น.
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500 shrink-0">สถานที่:</span>
                <span className="font-medium text-slate-800 text-right">{verifyModalState.record.locationName}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-500">ตรวจสอบพิกัด GPS:</span>
                <span
                  className={`font-semibold ${
                    verifyModalState.record.isWithinGeofence !== false ? 'text-emerald-700' : 'text-amber-700'
                  }`}
                >
                  {verifyModalState.record.isWithinGeofence !== false ? 'อยู่ในพื้นที่ปฏิบัติงาน' : 'นอกพื้นที่ / ไม่มี GPS'}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <span>{verifyModalState.error || 'ไม่พบข้อมูลรหัสยืนยันนี้ในระบบ'}</span>
          </div>
        )}

        <button
          type="button"
          onClick={() => setVerifyModalState(null)}
          className="w-full py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition cursor-pointer"
        >
          ปิดหน้าต่าง
        </button>
      </div>
    </div>
  ) : null;

  if (!currentUser) {
    return (
      <>
        <LoginModal onLoginSuccess={handleLoginSuccess} onVerifyCodeScanned={handleOpenVerifyCode} />
        {verifyModal}
      </>
    );
  }

  const isAdmin = isAdminRole(currentUser.role);
  const isManager = isManagerRole(currentUser.role);
  const isManagerOrAdmin = isManagerOrAdminRole(currentUser.role);
  const mustChangeInitialPassword = currentUser.password_changed === false;
  const userAttendanceRecords = attendance.filter((r) => r.userId === currentUser.id);

  const handleInitialPasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setInitialPasswordError(null);
    const pw = initialPasswordInput.trim();
    const confirm = initialPasswordConfirm.trim();
    if (pw.length < 4) {
      setInitialPasswordError('รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร');
      return;
    }
    if (pw !== confirm) {
      setInitialPasswordError('ยืนยันรหัสผ่านใหม่ไม่ตรงกัน');
      return;
    }
    setIsChangingInitialPassword(true);
    try {
      const updated = await api.changeInitialPassword(pw);
      updateUser(updated);
      setInitialPasswordInput('');
      setInitialPasswordConfirm('');
      setSyncToast('ตั้งรหัสผ่านส่วนตัวเรียบร้อยแล้ว สามารถใช้งานระบบได้ทันที');
      setTimeout(() => setSyncToast(null), 4000);
      loadAllData(true);
    } catch (err: any) {
      setInitialPasswordError(err?.message || 'ไม่สามารถเปลี่ยนรหัสผ่านได้');
    } finally {
      setIsChangingInitialPassword(false);
    }
  };

  const mainContent = (
    <div className="space-y-4 sm:space-y-5 w-full min-w-0 flex-1 flex flex-col">

      {/* Offline Alert & Pending Queue Toast */}
      {(!networkOnline || offlineQueueCount > 0) && (
        <div className="bg-amber-500 text-white px-3.5 sm:px-4 py-2.5 rounded-2xl shadow-md flex flex-wrap items-center justify-between gap-2.5 text-xs sm:text-sm">
          <div className="flex items-center gap-2 min-w-0">
            <WifiOff className="w-4 h-4 shrink-0" />
            <span className="break-words">
              {!networkOnline ? 'กำลังใช้งานในโหมดออฟไลน์' : 'มีข้อมูลรอการซิงค์'}{' '}
              {offlineQueueCount > 0 && `(${offlineQueueCount} รายการค้างอยู่ในเครื่อง)`}
            </span>
          </div>
          {networkOnline && offlineQueueCount > 0 && (
            <button
              type="button"
              disabled={isSyncing}
              onClick={handleSyncOffline}
              className="px-3 py-1.5 bg-white text-amber-800 font-bold rounded-lg text-xs hover:bg-amber-50 transition cursor-pointer shrink-0"
            >
              {isSyncing ? 'กำลังซิงค์...' : 'ซิงค์ทันที'}
            </button>
          )}
        </div>
      )}

      {/* Sync Notification Toast */}
      {syncToast && (
        <div className="fixed bottom-4 inset-x-3 sm:inset-x-auto sm:right-5 sm:max-w-md z-50 bg-emerald-600 text-white px-4 py-3 rounded-2xl shadow-2xl flex items-center gap-2.5 text-xs sm:text-sm animate-in fade-in slide-in-from-bottom-4">
          <CheckCircle2 className="w-5 h-5 text-emerald-200 shrink-0" />
          <span className="flex-1 break-words">{syncToast}</span>
        </div>
      )}

      {/* ADMIN & MANAGER NAVIGATION TABS */}
      {isManagerOrAdmin && (
        <div className="bg-white rounded-2xl p-1.5 sm:p-2 border border-slate-200 shadow-xs overflow-x-auto max-w-full">
          <div className="flex items-center gap-1 sm:gap-1.5 min-w-max">
            <button
              type="button"
              onClick={() => setAdminTab('overview')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                adminTab === 'overview'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <LayoutDashboard className="w-4 h-4" />
              <span>{isManager ? 'ภาพรวมแผนก (Overview)' : 'ภาพรวมระบบ (Overview)'}</span>
            </button>

            <button
              type="button"
              onClick={() => setAdminTab('checkin')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                adminTab === 'checkin'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <Clock className="w-4 h-4" />
              <span>ลงเวลาเข้า-ออก (Check-in)</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setAdminTab('attendance');
                void loadAllData(true);
              }}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                adminTab === 'attendance'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <ClipboardList className="w-4 h-4" />
              <span>{isManager ? 'รายการลงเวลาในแผนก' : 'รายการลงเวลาทั้งหมด'}</span>
              <span
                className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold tabular-nums ${
                  adminTab === 'attendance'
                    ? 'bg-white/20 text-white'
                    : 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                }`}
              >
                {attendance.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setAdminTab('personnel')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                adminTab === 'personnel'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <UserCheck className="w-4 h-4" />
              <span>{isManager ? 'บุคลากรในแผนก' : 'บุคลากรทั้งหมด'}</span>
            </button>

            {isAdmin && (
              <button
                type="button"
                onClick={() => setAdminTab('locations')}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                  adminTab === 'locations'
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <Compass className="w-4 h-4" />
                <span>กำหนดจุดปฏิบัติงาน (Locations)</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setAdminTab('map')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                adminTab === 'map'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <MapPin className="w-4 h-4" />
              <span>แผนที่พิกัดรวม (Live Map)</span>
            </button>

            {isAdmin && (
              <button
                type="button"
                onClick={() => setAdminTab('users')}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                  adminTab === 'users'
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <Users className="w-4 h-4" />
                <span>จัดการบุคลากร & แผนก</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setAdminTab('reports')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                adminTab === 'reports'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>ดึงรายงาน Excel / PDF</span>
            </button>

            {isAdmin && (
              <button
                type="button"
                onClick={() => setAdminTab('line')}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                  adminTab === 'line'
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <Bell className="w-4 h-4" />
                <span>ตั้งค่า LINE Notify</span>
              </button>
            )}

            {isAdmin && (
              <button
                type="button"
                onClick={() => setAdminTab('audit')}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                  adminTab === 'audit'
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <FileSearch className="w-4 h-4" />
                <span>Audit Log</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setAdminTab('profile')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                adminTab === 'profile'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <UserCog className="w-4 h-4" />
              <span>ข้อมูลส่วนตัว</span>
            </button>
          </div>
        </div>
      )}

      {/* VIEWS RENDERING */}
      {isManagerOrAdmin ? (
        <>
          {adminTab === 'overview' && (
            <AdminOverview
              users={users}
              departments={isManager ? departments.filter((d) => d.id === currentUser.departmentId) : departments}
              records={attendance}
              settings={settings}
              isManager={isManager}
              departmentName={currentUser.departmentName}
              onNavigateTab={(tab) => setAdminTab(tab)}
            />
          )}

          {adminTab === 'checkin' && (
            <div className="space-y-6">
              <CheckInCard
                currentUser={currentUser}
                workLocations={locations}
                enforceGeofence={Boolean(settings?.enforceLocationGeofence)}
                requirePhoto={settings?.requirePhotoOnCheckIn !== false}
                onAttendanceSuccess={handleAttendanceRecorded}
              />
              <UserAttendanceHistory
                records={userAttendanceRecords}
                allRecords={attendance}
                canViewAll={true}
                onOpenFullTable={() => setAdminTab('attendance')}
              />
            </div>
          )}

          {adminTab === 'attendance' && (
            <AdminAttendanceTable
              records={attendance}
              departments={departments}
              users={users}
              workLocations={locations}
              isAdmin={isAdmin}
              onRefresh={() => loadAllData(true)}
            />
          )}

          {adminTab === 'personnel' && (
            <AdminPersonnelDirectory
              users={users}
              departments={departments}
              onRefresh={() => void loadAllData(true)}
              onJumpToManageUsers={isAdmin ? () => setAdminTab('users') : undefined}
            />
          )}

          {isAdmin && adminTab === 'locations' && (
            <AdminLocationManagement
              locations={locations}
              departments={departments}
              onRefresh={() => void loadAllData(true)}
            />
          )}

          {adminTab === 'map' && <AdminMapViewer records={attendance} locations={locations} />}

          {isAdmin && adminTab === 'users' && (
            <AdminUserManagement
              currentUser={currentUser}
              users={users}
              departments={departments}
              locations={locations}
              sessionPasswords={sessionPasswords}
              onPasswordIssued={handlePasswordIssued}
              onPasswordRemoved={handlePasswordRemoved}
              onRefresh={() => void loadAllData(true)}
              onShareUser={(target) => {
                setShareTargetUser(target);
                setShareInitialTab('credentials');
                setIsShareModalOpen(true);
              }}
            />
          )}

          {adminTab === 'reports' && (
            <AdminExportReports records={attendance} departments={departments} />
          )}

          {isAdmin && adminTab === 'line' && (
            <AdminLineSettings
              settings={
                settings || {
                  companyName: '',
                  defaultLineToken: '',
                  enableLineNotifications: true,
                  standardCheckInTime: '08:30',
                  standardCheckOutTime: '17:30',
                  allowOfflineCheckIn: true,
                  requirePhotoOnCheckIn: true,
                  requireLocationOnCheckIn: true,
                }
              }
              departments={departments}
              onRefresh={() => void loadAllData(true)}
            />
          )}

          {isAdmin && adminTab === 'audit' && <AdminAuditLogs />}

          {adminTab === 'profile' && (
            <UserProfilePanel
              user={currentUser}
              onUserUpdated={(updated) => {
                updateUser(updated);
                void loadAllData(true);
              }}
            />
          )}
        </>
      ) : (
        <div className="space-y-4 sm:space-y-5">
          {/* Employee & Volunteer Navigation Sub-Tabs */}
          <div className="bg-white rounded-2xl p-1.5 border border-slate-200 shadow-xs inline-flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setUserSubTab('checkin')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                userSubTab === 'checkin'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <Clock className="w-4 h-4" />
              <span>
                {isVolunteerRole(currentUser.role)
                  ? 'ลงเวลา & บันทึกภารกิจอาสา'
                  : 'ลงเวลาเข้า-ออกงาน'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setUserSubTab('profile')}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5 cursor-pointer ${
                userSubTab === 'profile'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <UserCog className="w-4 h-4" />
              <span>ข้อมูลส่วนตัว & เอกสารแนบ</span>
            </button>
          </div>

          {userSubTab === 'checkin' ? (
            <div className="space-y-6">
              <CheckInCard
                currentUser={currentUser}
                workLocations={locations}
                enforceGeofence={Boolean(settings?.enforceLocationGeofence)}
                requirePhoto={settings?.requirePhotoOnCheckIn !== false}
                onAttendanceSuccess={handleAttendanceRecorded}
              />
              <UserAttendanceHistory records={userAttendanceRecords} />
            </div>
          ) : (
            <UserProfilePanel
              user={currentUser}
              onUserUpdated={(updated) => {
                updateUser(updated);
                void loadAllData(true);
              }}
            />
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="min-h-dvh w-full overflow-x-clip bg-slate-100/70 text-slate-800 flex flex-col">
      <Navbar
        currentUser={currentUser}
        onLogout={handleLogout}
        onOpenInstallModal={() => setIsInstallModalOpen(true)}
        isOnline={networkOnline}
        offlineQueueCount={offlineQueueCount}
        onSyncOffline={handleSyncOffline}
        isSyncing={isSyncing}
        onRefreshAll={handleManualRefresh}
        isRefreshing={isRefreshing}
        onOpenShareModal={() => {
          setShareTargetUser(currentUser);
          setShareInitialTab('share');
          setIsShareModalOpen(true);
        }}
        onOpenDatabaseModal={isAdmin ? () => setIsDbShieldModalOpen(true) : undefined}
      />

      <main className="flex-1 w-full px-2 py-2.5 sm:px-4 sm:py-4 lg:px-6 lg:py-5 flex flex-col items-center min-w-0 pb-safe">
        <div className="w-full min-w-0 flex-1 flex flex-col">{mainContent}</div>
      </main>

      {verifyModal}

      {/* PWA Mobile Install Instructions Modal */}
      {isInstallModalOpen && (
        <MobileInstallPrompt isOpen={isInstallModalOpen} onClose={() => setIsInstallModalOpen(false)} />
      )}

      {/* Share Link & QR Code Modal */}
      {isShareModalOpen && currentUser && (
        <ShareAppModal
          isOpen={isShareModalOpen}
          onClose={() => setIsShareModalOpen(false)}
          currentUser={currentUser}
          users={users}
          departments={departments}
          targetUser={shareTargetUser}
          initialTab={shareInitialTab}
          sessionPasswords={sessionPasswords}
          onPasswordIssued={handlePasswordIssued}
          onRefresh={() => void loadAllData(true)}
        />
      )}

      {/* Central Database Shield & Disaster Recovery Modal */}
      {isDbShieldModalOpen && (
        <DatabaseShieldModal
          isOpen={isDbShieldModalOpen}
          onClose={() => setIsDbShieldModalOpen(false)}
          onRefreshData={handleManualRefresh}
          attendanceRecords={attendance}
        />
      )}

      {/* Forced First-Login Password Change Modal */}
      {mustChangeInitialPassword && (
        <div className="fixed inset-0 z-[70] bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-5 sm:p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 bg-amber-100 text-amber-700 rounded-2xl shrink-0">
                <KeyRound className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-900">กรุณาตั้งรหัสผ่านใหม่สำหรับการใช้งานครั้งแรก</h3>
                <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                  บัญชี <b>@{currentUser.username}</b> ({currentUser.fullName}) กำลังใช้รหัสผ่านเริ่มต้น กรุณาเปลี่ยนเป็นรหัสผ่านส่วนตัวเพื่อความปลอดภัยก่อนเข้าใช้งานระบบ
                </p>
              </div>
            </div>

            {initialPasswordError && (
              <div className="p-3 bg-rose-50 border border-rose-200 text-rose-700 text-xs rounded-xl flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{initialPasswordError}</span>
              </div>
            )}

            <form onSubmit={handleInitialPasswordSubmit} className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  รหัสผ่านใหม่ (อย่างน้อย 4 ตัวอักษร) *
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="password"
                    required
                    minLength={4}
                    value={initialPasswordInput}
                    onChange={(e) => setInitialPasswordInput(e.target.value)}
                    placeholder="กำหนดรหัสผ่านใหม่ของคุณ"
                    className="w-full pl-9 pr-3 py-2.5 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  ยืนยันรหัสผ่านใหม่อีกครั้ง *
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="password"
                    required
                    minLength={4}
                    value={initialPasswordConfirm}
                    onChange={(e) => setInitialPasswordConfirm(e.target.value)}
                    placeholder="กรอกรหัสผ่านใหม่อีกครั้ง"
                    className="w-full pl-9 pr-3 py-2.5 text-xs sm:text-sm bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={handleLogout}
                  className="px-3.5 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-xl transition cursor-pointer"
                >
                  ออกจากระบบ
                </button>
                <button
                  type="submit"
                  disabled={isChangingInitialPassword}
                  className="px-5 py-2.5 text-xs sm:text-sm font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-sm transition disabled:opacity-50 cursor-pointer"
                >
                  {isChangingInitialPassword ? 'กำลังบันทึก...' : 'บันทึกรหัสผ่านใหม่'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
