import React, { useState, useEffect, useRef, useMemo } from 'react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import {
  LogIn,
  Key,
  User as UserIcon,
  Eye,
  EyeOff,
  ShieldCheck,
  AlertCircle,
  WifiOff,
  Smartphone,
  QrCode,
  Copy,
  Check,
  MapPin,
  Sparkles,
  CheckCircle,
  Lock,
  Crown,
  UserCog,
  ScanFace,
  Fingerprint,
  Camera,
  RefreshCw,
  Users,
  Search,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  CheckCircle2,
  UserPlus,
  Link2,
  Upload,
} from 'lucide-react';
import {
  api,
  isOnline,
  getRememberedUsername,
  getRememberMePreference,
  getPublicAppUrl,
  copyTextToClipboard,
  normalizeIdentifier,
  normalizePassword,
} from '../services/api';
import { useAuth } from '../context/AuthContext';
import {
  User,
  AdminDirectoryAccount,
  AccountDirectoryEntry,
  isSuperAdminRole,
  isAdminRole,
  isVolunteerRole,
  getRoleLabelThai,
} from '../types';
import {
  checkBiometricSupport,
  captureLiveFaceFrames,
  getFriendlyDeviceLabel,
  type BiometricSupportStatus,
} from '../utils/biometrics';

interface LoginModalProps {
  onLoginSuccess?: (user: User) => void;
  onVerifyCodeScanned?: (code: string) => void;
}

type AuthMode = 'password' | 'qr_link' | 'face' | 'fingerprint';
type DirectoryFilter = 'all' | 'admin' | 'employee' | 'volunteer';

export const LoginModal: React.FC<LoginModalProps> = ({ onLoginSuccess, onVerifyCodeScanned }) => {
  const { login, loginWithFaceId, loginWithFingerprint, loginWithLinkToken, sessionError, clearSessionError } = useAuth();

  const [authMode, setAuthMode] = useState<AuthMode>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [linkInput, setLinkInput] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);
  const [rememberMe, setRememberMe] = useState<boolean>(() => getRememberMePreference());
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [welcomeUserPrompt, setWelcomeUserPrompt] = useState<string | null>(null);
  const [localQrUrl, setLocalQrUrl] = useState<string>('');
  const [showQrModal, setShowQrModal] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [dbStatus, setDbStatus] = useState<{
    connected: boolean;
    userCount: number;
    deptCount: number;
  }>({
    connected: true,
    userCount: 0,
    deptCount: 0,
  });

  const [adminAccounts, setAdminAccounts] = useState<AdminDirectoryAccount[]>([]);
  const [allAccounts, setAllAccounts] = useState<AccountDirectoryEntry[]>([]);
  const [showStaffDirectory, setShowStaffDirectory] = useState(false);
  const [directorySearch, setDirectorySearch] = useState('');
  const [directoryFilter, setDirectoryFilter] = useState<DirectoryFilter>('all');

  // Biometric support & states
  const [bioSupport, setBioSupport] = useState<BiometricSupportStatus>({
    hasCamera: true,
    hasWebAuthn: true,
    hasPlatformAuthenticator: true,
    isSecureContext: true,
    isEmbeddedIframe: false,
  });

  // Face ID state
  const [faceAutoIdentify, setFaceAutoIdentify] = useState(false);
  const [faceEnrollMode, setFaceEnrollMode] = useState(false);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);

  // QR Scanner state
  const [qrScanning, setQrScanning] = useState(false);
  const [qrScannerError, setQrScannerError] = useState<string | null>(null);
  const qrVideoRef = useRef<HTMLVideoElement | null>(null);
  const qrCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const qrStreamRef = useRef<MediaStream | null>(null);
  const qrScanLoopRef = useRef<number | null>(null);
  const qrFileInputRef = useRef<HTMLInputElement | null>(null);
  const qrHandlingLockRef = useRef<boolean>(false);

  // Fingerprint state
  const [fingerprintAutoDetect, setFingerprintAutoDetect] = useState(false);
  const [fingerprintEnrollMode, setFingerprintEnrollMode] = useState(false);
  const [deviceLabel, setDeviceLabel] = useState<string>(() => getFriendlyDeviceLabel());

  const passwordInputRef = useRef<HTMLInputElement | null>(null);

  const stopFaceCamera = () => {
    if (cameraStreamRef.current) {
      cameraStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {}
      });
      cameraStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraReady(false);
    setCameraStarting(false);
  };

  const startFaceCamera = async () => {
    stopFaceCamera();
    setCameraError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError('เบราว์เซอร์นี้ไม่รองรับการเปิดกล้อง กรุณาใช้ Chrome หรือ Safari เวอร์ชันล่าสุด');
      return;
    }
    setCameraStarting(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 640 },
          height: { ideal: 640 },
        },
        audio: false,
      });
      cameraStreamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
        setCameraReady(true);
      }
    } catch (err: any) {
      const name = String(err?.name || '');
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setCameraError('กรุณาอนุญาตสิทธิ์การใช้กล้องในเบราว์เซอร์เพื่อสแกน Face ID');
      } else if (name === 'NotFoundError') {
        setCameraError('ไม่พบกล้องหน้าบนอุปกรณ์นี้ กรุณาใช้ลายนิ้วมือหรือรหัสผ่าน');
      } else {
        setCameraError('ไม่สามารถเปิดกล้องได้ กรุณาตรวจสอบสิทธิ์หรือเปิดในหน้าต่างเบราว์เซอร์หลัก');
      }
    } finally {
      setCameraStarting(false);
    }
  };

  const stopQrScanner = () => {
    if (qrScanLoopRef.current !== null) {
      window.clearInterval(qrScanLoopRef.current);
      qrScanLoopRef.current = null;
    }
    if (qrStreamRef.current) {
      qrStreamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {}
      });
      qrStreamRef.current = null;
    }
    if (qrVideoRef.current) {
      qrVideoRef.current.srcObject = null;
    }
    setQrScanning(false);
    qrHandlingLockRef.current = false;
  };

  // Start/stop camera automatically based on active mode
  useEffect(() => {
    if (authMode === 'face') {
      stopQrScanner();
      void startFaceCamera();
    } else {
      stopFaceCamera();
      if (authMode !== 'qr_link') {
        stopQrScanner();
      }
    }
    return () => {
      stopFaceCamera();
      stopQrScanner();
    };
  }, [authMode]);

  const handleDecodedQrOrLink = async (rawValue: string) => {
    const clean = String(rawValue || '').trim();
    if (!clean || qrHandlingLockRef.current) return;

    let parsedUrl: URL | null = null;
    if (clean.includes('://') || clean.startsWith('/?') || clean.includes('?')) {
      try {
        parsedUrl = new URL(
          clean.startsWith('http://') || clean.startsWith('https://')
            ? clean
            : `https://local.app/${clean.replace(/^\/+/, '')}`
        );
      } catch {}
    }

    const tokenParam = parsedUrl?.searchParams.get('t') || parsedUrl?.searchParams.get('token');
    const verifyParam = parsedUrl?.searchParams.get('verify');
    const userParam = parsedUrl?.searchParams.get('u') || parsedUrl?.searchParams.get('username');

    if (verifyParam) {
      stopQrScanner();
      if (onVerifyCodeScanned) {
        onVerifyCodeScanned(verifyParam);
      }
      return;
    }

    if (clean.startsWith('ST-') && clean.length >= 10) {
      stopQrScanner();
      if (onVerifyCodeScanned) {
        onVerifyCodeScanned(clean);
      }
      return;
    }

    if (tokenParam || clean.startsWith('st1.')) {
      qrHandlingLockRef.current = true;
      setIsLoading(true);
      setErrorMsg(null);
      setSuccessMsg('ตรวจพบลิงก์ / QR เข้าสู่ระบบส่วนตัว กำลังยืนยันตัวตน...');
      try {
        const res = await loginWithLinkToken(tokenParam || clean, rememberMe);
        stopQrScanner();
        onLoginSuccess?.(res.user);
      } catch (err: any) {
        setSuccessMsg(null);
        setErrorMsg(err?.message || 'ไม่สามารถเข้าสู่ระบบด้วยลิงก์หรือ QR Code นี้ได้');
      } finally {
        setIsLoading(false);
        qrHandlingLockRef.current = false;
      }
      return;
    }

    if (userParam) {
      const cleanedU = normalizeIdentifier(userParam);
      stopQrScanner();
      setUsername(cleanedU);
      setAuthMode('password');
      setWelcomeUserPrompt(`ตรวจพบ QR บัญชี @${cleanedU} กรุณากรอกรหัสผ่านหรือสแกน Face ID / ลายนิ้วมือ`);
      setTimeout(() => passwordInputRef.current?.focus(), 60);
      return;
    }

    const matchedAcct = allAccounts.find(
      (a) =>
        a.username.toLowerCase() === clean.toLowerCase() ||
        a.employeeCode.toLowerCase() === clean.toLowerCase() ||
        a.id.toLowerCase() === clean.toLowerCase()
    );
    if (matchedAcct) {
      stopQrScanner();
      handleSelectAccount(matchedAcct);
      setAuthMode('password');
      return;
    }

    setQrScannerError('QR Code นี้ไม่ใช่ลิงก์เข้าสู่ระบบ Smart Time กรุณาสแกน QR ประจำตัวพนักงานหรือสแกนลิงก์ที่ได้รับ');
  };

  const startQrCameraScanner = async () => {
    stopQrScanner();
    setQrScannerError(null);
    setErrorMsg(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setQrScannerError('เบราว์เซอร์นี้ไม่รองรับการเปิดกล้อง กรุณาเลือกไฟล์รูปภาพ QR Code หรือวางลิงก์แทน');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 720 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      qrStreamRef.current = stream;
      setQrScanning(true);

      setTimeout(async () => {
        if (!qrVideoRef.current) return;
        qrVideoRef.current.srcObject = stream;
        await qrVideoRef.current.play().catch(() => {});

        const BarcodeDetectorCtor = (window as any).BarcodeDetector;
        const detector = BarcodeDetectorCtor ? new BarcodeDetectorCtor({ formats: ['qr_code'] }) : null;

        qrScanLoopRef.current = window.setInterval(async () => {
          const video = qrVideoRef.current;
          const canvas = qrCanvasRef.current;
          if (!video || !canvas || video.readyState < 2 || qrHandlingLockRef.current) return;
          const w = video.videoWidth || 480;
          const h = video.videoHeight || 480;
          if (!w || !h) return;

          try {
            if (detector) {
              const detected = await detector.detect(video);
              if (Array.isArray(detected) && detected.length > 0 && detected[0]?.rawValue) {
                void handleDecodedQrOrLink(detected[0].rawValue);
                return;
              }
            }
          } catch {}

          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) return;
          canvas.width = w;
          canvas.height = h;
          ctx.drawImage(video, 0, 0, w, h);
          const imageData = ctx.getImageData(0, 0, w, h);
          const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
            inversionAttempts: 'attemptBoth',
          });
          if (decoded?.data) {
            void handleDecodedQrOrLink(decoded.data);
          }
        }, 200);
      }, 60);
    } catch (err: any) {
      stopQrScanner();
      const name = String(err?.name || '');
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setQrScannerError('กรุณาอนุญาตสิทธิ์กล้องเพื่อสแกน QR Code หรืออัปโหลดภาพ QR Code แทน');
      } else {
        setQrScannerError('ไม่สามารถเปิดกล้องสแกนได้ กรุณาอัปโหลดรูปภาพ QR Code หรือวางลิงก์เข้าสู่ระบบ');
      }
    }
  };

  const handleQrImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setQrScannerError(null);
    setErrorMsg(null);

    const img = new Image();
    const objUrl = URL.createObjectURL(file);
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const maxDim = 1024;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          setQrScannerError('ไม่สามารถอ่านรูปภาพ QR Code ได้');
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
          inversionAttempts: 'attemptBoth',
        });
        if (decoded?.data) {
          void handleDecodedQrOrLink(decoded.data);
        } else {
          setQrScannerError('ไม่พบ QR Code ในภาพที่เลือก กรุณาลองเลือกภาพที่คมชัดขึ้น');
        }
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      setQrScannerError('ไฟล์ภาพไม่ถูกต้อง กรุณาเลือกไฟล์รูปภาพ QR Code');
    };
    img.src = objUrl;
  };

  // Initial URL params (?t= auto-login, ?u= pre-fill), QR code, and biometric support check
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const tokenParam = params.get('t') || params.get('token');
      const urlUser = params.get('u') || params.get('username');

      if (tokenParam) {
        // Strip token from browser address bar immediately
        window.history.replaceState({}, document.title, window.location.pathname);
        setLinkInput(tokenParam);
        setIsLoading(true);
        setSuccessMsg('ตรวจพบลิงก์เข้าสู่ระบบส่วนตัว กำลังเข้าสู่ระบบ...');
        void loginWithLinkToken(tokenParam, rememberMe)
          .then((res) => {
            onLoginSuccess?.(res.user);
          })
          .catch((err: any) => {
            setSuccessMsg(null);
            setErrorMsg(err?.message || 'ลิงก์หรือ QR Code นี้ไม่ถูกต้องหรือถูกยกเลิกแล้ว');
          })
          .finally(() => {
            setIsLoading(false);
          });
      } else {
        const cleanedUrlUser = urlUser ? normalizeIdentifier(urlUser) : '';
        if (cleanedUrlUser) {
          setUsername(cleanedUrlUser);
          setWelcomeUserPrompt(`ยินดีต้อนรับ @${cleanedUrlUser} กรุณายืนยันตัวตนเพื่อเข้าใช้งาน`);
        } else {
          const remembered = getRememberedUsername();
          if (remembered) {
            setUsername(normalizeIdentifier(remembered) || remembered);
          }
        }
      }

      const publicOrigin = getPublicAppUrl();
      QRCode.toDataURL(publicOrigin, {
        width: 320,
        margin: 2,
        color: { dark: '#0f172a', light: '#ffffff' },
      })
        .then((url) => setLocalQrUrl(url))
        .catch(() => {});

      void checkBiometricSupport().then((support) => {
        setBioSupport(support);
      });
    }
  }, []);

  const refreshDirectories = async () => {
    const [statusRes, adminsRes, dirRes] = await Promise.allSettled([
      api.getAuthStatus(),
      api.getAdminAccounts(),
      api.getAccountsDirectory(),
    ]);

    if (statusRes.status === 'fulfilled') {
      setDbStatus({
        connected: true,
        userCount: statusRes.value.userCount,
        deptCount: statusRes.value.deptCount,
      });
    } else {
      setDbStatus((prev) => ({ ...prev, connected: false }));
    }

    if (adminsRes.status === 'fulfilled' && Array.isArray(adminsRes.value)) {
      setAdminAccounts(adminsRes.value);
    }
    if (dirRes.status === 'fulfilled' && Array.isArray(dirRes.value)) {
      setAllAccounts(dirRes.value);
    }
    return {
      admins: adminsRes.status === 'fulfilled' ? adminsRes.value : [],
    };
  };

  // Load non-PII system status, admin accounts, and full staff directory
  useEffect(() => {
    let active = true;
    void refreshDirectories().then(({ admins }) => {
      if (!active || typeof window === 'undefined') return;
      const params = new URLSearchParams(window.location.search);
      const wantAdmin = params.get('admin') === '1' || params.get('role') === 'admin';
      if (wantAdmin && admins.length > 0) {
        const primary = admins[0];
        setUsername(primary.username);
        setWelcomeUserPrompt(`เลือกบัญชีผู้ดูแลระบบ @${primary.username} พร้อมเข้าสู่ระบบ`);
        setTimeout(() => passwordInputRef.current?.focus(), 60);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const selectedAccountMeta = useMemo(() => {
    const clean = normalizeIdentifier(username).toLowerCase();
    if (!clean) return null;
    return (
      allAccounts.find(
        (a) =>
          a.username.toLowerCase() === clean ||
          a.employeeCode.toLowerCase() === clean ||
          a.id.toLowerCase() === clean ||
          a.fullName.toLowerCase() === clean
      ) || null
    );
  }, [allAccounts, username]);

  const filteredDirectory = useMemo(() => {
    const q = directorySearch.trim().toLowerCase();
    return allAccounts.filter((acct) => {
      if (directoryFilter === 'admin' && !isAdminRole(acct.role)) return false;
      if (directoryFilter === 'employee' && (isAdminRole(acct.role) || isVolunteerRole(acct.role))) return false;
      if (directoryFilter === 'volunteer' && !isVolunteerRole(acct.role)) return false;
      if (!q) return true;
      return (
        acct.fullName.toLowerCase().includes(q) ||
        acct.username.toLowerCase().includes(q) ||
        acct.employeeCode.toLowerCase().includes(q) ||
        acct.position.toLowerCase().includes(q) ||
        acct.departmentName.toLowerCase().includes(q)
      );
    });
  }, [allAccounts, directorySearch, directoryFilter]);

  const directoryCounts = useMemo(() => {
    let admin = 0;
    let employee = 0;
    let volunteer = 0;
    for (const a of allAccounts) {
      if (isAdminRole(a.role)) admin++;
      else if (isVolunteerRole(a.role)) volunteer++;
      else employee++;
    }
    return { all: allAccounts.length, admin, employee, volunteer };
  }, [allAccounts]);

  const handleSelectAccount = (acct: { username: string; fullName: string; role: string }) => {
    const clean = normalizeIdentifier(acct.username);
    if (normalizeIdentifier(username).toLowerCase() !== clean.toLowerCase()) {
      setPassword('');
    }
    setUsername(clean);
    setFaceAutoIdentify(false);
    setFingerprintAutoDetect(false);
    setErrorMsg(null);
    setSuccessMsg(null);
    clearSessionError();
    const roleLabel = getRoleLabelThai(acct.role);
    setWelcomeUserPrompt(`เลือกบัญชี ${roleLabel}: ${acct.fullName} (@${clean})`);
    setShowStaffDirectory(false);
    if (authMode === 'password') {
      setTimeout(() => passwordInputRef.current?.focus(), 30);
    }
  };

  const handleSwitchMode = (mode: AuthMode) => {
    setAuthMode(mode);
    setErrorMsg(null);
    setSuccessMsg(null);
    clearSessionError();
  };

  const displayedError = errorMsg || sessionError;

  const handlePasswordSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const formData = new FormData(e.currentTarget);
    const rawUsername = username || String(formData.get('username') ?? '');
    const rawPassword = password || String(formData.get('password') ?? '');
    const cleanedUsername = normalizeIdentifier(rawUsername);
    const cleanedPassword = normalizePassword(rawPassword);

    if (!cleanedUsername || !cleanedPassword) {
      setErrorMsg('กรุณากรอก Username และ Password');
      return;
    }

    setIsLoading(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    clearSessionError();

    try {
      const res = await login(cleanedUsername, cleanedPassword, rememberMe);
      onLoginSuccess?.(res.user);
    } catch (err: any) {
      setErrorMsg(err?.message || 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้');
    } finally {
      setIsLoading(false);
    }
  };

  const handleFaceScanLogin = async () => {
    if (!videoRef.current || !cameraReady) {
      setErrorMsg('กรุณาเปิดกล้องและจัดใบหน้าให้อยู่ในกรอบก่อนสแกน');
      return;
    }
    const cleanUsername = normalizeIdentifier(username);
    if (!faceAutoIdentify && !cleanUsername) {
      setErrorMsg('กรุณาระบุชื่อผู้ใช้งาน หรือเปิดโหมดสแกนใบหน้าอัตโนมัติ');
      return;
    }

    setIsLoading(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    clearSessionError();

    try {
      const capture = await captureLiveFaceFrames(videoRef.current, 3, 180);
      const res = await loginWithFaceId({
        identifier: faceAutoIdentify ? undefined : cleanUsername,
        descriptor: capture.descriptor,
        livenessScore: capture.livenessScore,
        rememberMe,
      });
      stopFaceCamera();
      onLoginSuccess?.(res.user);
    } catch (err: any) {
      const msg = String(err?.message || 'ไม่สามารถสแกนใบหน้าเข้าสู่ระบบได้');
      setErrorMsg(msg);
      if (msg.includes('ยังไม่ได้ลงทะเบียน Face ID')) {
        setFaceEnrollMode(true);
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleFaceEnroll = async () => {
    if (!videoRef.current || !cameraReady) {
      setErrorMsg('กรุณาเปิดกล้องและมองตรงเข้าหากล้องก่อนลงทะเบียน Face ID');
      return;
    }
    const cleanUsername = normalizeIdentifier(username);
    const cleanPassword = normalizePassword(password);
    if (!cleanUsername || !cleanPassword) {
      setErrorMsg('กรุณากรอก Username และรหัสผ่านเพื่อยืนยันตัวตนก่อนลงทะเบียน Face ID');
      return;
    }

    setIsLoading(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const capture = await captureLiveFaceFrames(videoRef.current, 3, 200);
      const enrollRes = await api.enrollFaceId({
        identifier: cleanUsername,
        password: cleanPassword,
        descriptors: capture.descriptors,
        livenessScore: capture.livenessScore,
        deviceLabel: getFriendlyDeviceLabel(),
      });
      setFaceEnrollMode(false);
      setSuccessMsg(enrollRes.message || 'ลงทะเบียน Face ID สำเร็จ! กดปุ่มสแกนใบหน้าเพื่อเข้าสู่ระบบได้ทันที');
      void refreshDirectories();
    } catch (err: any) {
      setErrorMsg(err?.message || 'ลงทะเบียน Face ID ไม่สำเร็จ');
    } finally {
      setIsLoading(false);
    }
  };

  const handleFingerprintLogin = async () => {
    const cleanUsername = normalizeIdentifier(username);
    if (!fingerprintAutoDetect && !cleanUsername) {
      setErrorMsg('กรุณาเลือกบัญชีผู้ใช้งาน หรือเลือกโหมดค้นหา Passkey อัตโนมัติ');
      return;
    }

    setIsLoading(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    clearSessionError();

    try {
      const res = await loginWithFingerprint({
        identifier: fingerprintAutoDetect ? undefined : cleanUsername,
        rememberMe,
      });
      stopFaceCamera();
      onLoginSuccess?.(res.user);
    } catch (err: any) {
      const msg = String(err?.message || 'ไม่สามารถยืนยันลายนิ้วมือเข้าสู่ระบบได้');
      setErrorMsg(msg);
      if (msg.includes('ยังไม่ได้ลงทะเบียนลายนิ้วมือ')) {
        setFingerprintEnrollMode(true);
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleFingerprintEnroll = async () => {
    const cleanUsername = normalizeIdentifier(username);
    const cleanPassword = normalizePassword(password);
    if (!cleanUsername || !cleanPassword) {
      setErrorMsg('กรุณากรอก Username และรหัสผ่านเพื่อยืนยันตัวตนก่อนลงทะเบียนลายนิ้วมือ');
      return;
    }

    setIsLoading(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const res = await api.registerFingerprint({
        identifier: cleanUsername,
        password: cleanPassword,
        deviceLabel: deviceLabel.trim() || getFriendlyDeviceLabel(),
      });
      setFingerprintEnrollMode(false);
      setSuccessMsg(res.message || 'ลงทะเบียนลายนิ้วมือ / Passkey สำเร็จ! สามารถกดเข้าสู่ระบบได้ทันที');
      void refreshDirectories();
    } catch (err: any) {
      setErrorMsg(err?.message || 'ลงทะเบียนลายนิ้วมือไม่สำเร็จ');
    } finally {
      setIsLoading(false);
    }
  };

  const copyAppUrl = async () => {
    const appUrl = getPublicAppUrl();
    const copied = await copyTextToClipboard(appUrl);
    if (copied) {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2500);
    }
  };

  return (
    <div className="min-h-dvh w-full overflow-x-clip bg-white lg:bg-slate-900 grid grid-cols-1 lg:grid-cols-12 relative">
      {/* Left Brand & Cloud DB Hero Panel (Desktop/Large Tablet Split) */}
      <div className="hidden lg:flex lg:col-span-6 xl:col-span-7 bg-slate-900 text-white flex-col justify-between p-8 xl:p-12 relative overflow-hidden min-h-dvh">
        <div className="absolute top-0 -left-24 w-96 h-96 bg-indigo-600/20 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute bottom-0 -right-24 w-96 h-96 bg-emerald-600/20 rounded-full blur-3xl pointer-events-none" />

        {/* Brand Header */}
        <div className="relative z-10 flex items-center gap-3.5">
          <div className="p-3 bg-gradient-to-tr from-indigo-600 to-emerald-500 rounded-2xl text-white shadow-lg shadow-indigo-600/30">
            <ShieldCheck className="w-8 h-8" />
          </div>
          <div>
            <h1 className="text-2xl xl:text-3xl font-black tracking-tight text-white">
              Smart Time Attendance
            </h1>
            <p className="text-xs xl:text-sm text-slate-300">
              ระบบลงเวลาปฏิบัติงาน & ยืนยันตัวตน 3 ระบบ (รหัสผ่าน • Face ID • ลายนิ้วมือ)
            </p>
          </div>
        </div>

        {/* Center Highlight Cards */}
        <div className="relative z-10 space-y-5 my-auto py-8 max-w-2xl">
          <div className="p-5 xl:p-6 rounded-3xl bg-white/5 border border-white/10 backdrop-blur-md space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2.5">
                <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                <span className="text-sm xl:text-base font-bold text-white">
                  รองรับผู้ดูแลระบบ พนักงาน และอาสาสมัครทุกคน
                </span>
              </div>
              {dbStatus.userCount > 0 && (
                <span className="text-xs font-semibold px-2.5 py-1 rounded-lg bg-emerald-500/20 text-emerald-300 border border-emerald-400/30">
                  พร้อมใช้งาน {dbStatus.userCount} บัญชี
                </span>
              )}
            </div>
            <p className="text-xs xl:text-sm text-slate-300 leading-relaxed">
              • เข้าสู่ระบบได้ครบทุกรูปแบบ: <strong>ลิงก์ส่วนตัว</strong>, <strong>สแกน QR Code</strong>, <strong>รหัสผ่าน</strong>, <strong>Face ID</strong> และ <strong>ลายนิ้วมือ / Passkey</strong><br />
              • บันทึกข้อมูลลงเวลาซ้ำซ้อนหลายชั้น รองรับโหมดออฟไลน์และซิงค์เข้าฐานข้อมูลกลางอัตโนมัติ
            </p>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            <div className="p-4 rounded-2xl bg-white/5 border border-white/10 flex items-start gap-3">
              <div className="p-2.5 rounded-xl bg-sky-500/20 text-sky-300 shrink-0">
                <MapPin className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h3 className="text-xs font-bold text-white">มูลนิธิร่วมกุศล สมุทรปราการ</h3>
                <p className="text-[11px] text-slate-300 mt-1 leading-relaxed">
                  ศูนย์วิทยุบัวหลวง กู้ชีพ-กู้ภัย 1669 และจุดปฏิบัติงานทั่วจังหวัด
                </p>
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-xs font-bold text-white">เปิดบนมือถือด้วย QR Code</h3>
                <p className="text-[11px] text-slate-300 mt-1">
                  สแกนเข้าใช้งาน Face ID / ลายนิ้วมือจากมือถือ
                </p>
                <button
                  type="button"
                  onClick={() => setShowQrModal(true)}
                  className="mt-2 text-[11px] text-emerald-300 hover:text-emerald-200 font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <QrCode className="w-3.5 h-3.5" /> ขยาย QR Code
                </button>
              </div>
              {localQrUrl && (
                <img
                  src={localQrUrl}
                  alt="App QR Code"
                  onClick={() => setShowQrModal(true)}
                  className="w-16 h-16 rounded-xl bg-white p-1 shrink-0 cursor-pointer hover:scale-105 transition"
                />
              )}
            </div>
          </div>
        </div>

        {/* Left Footer */}
        <div className="relative z-10 flex items-center justify-between text-xs text-slate-400 border-t border-white/10 pt-4">
          <span>รองรับ iOS Face ID • Android Fingerprint • Web Camera</span>
          <span>เวลาไทยมาตรฐาน GMT+7</span>
        </div>
      </div>

      {/* Right Sign-In Panel */}
      <div className="lg:col-span-6 xl:col-span-5 bg-white w-full min-h-dvh flex flex-col justify-center px-3.5 py-5 sm:px-8 sm:py-7 lg:px-8 xl:px-10 relative z-10 py-safe overflow-y-auto">
        <div className="w-full max-w-md lg:max-w-lg mx-auto">
          {/* App Title & Status */}
          <div className="text-center mb-4">
            <div className="inline-flex lg:hidden p-2.5 bg-gradient-to-tr from-indigo-600 to-emerald-500 rounded-2xl text-white shadow-md shadow-indigo-600/30 mb-2">
              <ShieldCheck className="w-7 h-7" />
            </div>
            <h2 className="text-lg sm:text-2xl font-black text-slate-900 tracking-tight">
              <span className="lg:hidden">Smart Time Attendance</span>
              <span className="hidden lg:inline">เข้าสู่ระบบลงเวลาปฏิบัติงาน</span>
            </h2>
            <p className="text-[11px] sm:text-xs text-slate-500 mt-0.5">
              รองรับผู้ดูแลระบบ พนักงาน และอาสาสมัคร ({dbStatus.userCount > 0 ? `${dbStatus.userCount} บัญชีพร้อมใช้งาน` : 'ฐานข้อมูลกลาง'})
            </p>

            {/* Mobile Notice */}
            <div className="lg:hidden mt-2.5 p-2.5 bg-slate-50 border border-slate-200 rounded-2xl text-left flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span className="text-[11px] font-bold text-slate-800 truncate">
                  รหัสผ่าน • Face ID • ลายนิ้วมือ (JWT)
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowQrModal(true)}
                className="text-[10px] text-indigo-700 bg-white hover:bg-indigo-50 px-2.5 py-1.5 rounded-lg border border-indigo-200 font-semibold flex items-center gap-1 transition cursor-pointer shrink-0"
              >
                <QrCode className="w-3 h-3 text-indigo-600" />
                <span>เปิดบนมือถือ</span>
              </button>
            </div>

            {!isOnline() && (
              <div className="mt-2.5 py-1.5 px-3 bg-amber-50 text-amber-800 text-[11px] rounded-xl border border-amber-200 inline-flex items-center gap-1.5 font-medium">
                <WifiOff className="w-3.5 h-3.5 text-amber-600" />
                <span>ไม่มีการเชื่อมต่ออินเทอร์เน็ต กรุณาเชื่อมต่อเน็ตเพื่อเข้าสู่ระบบ</span>
              </div>
            )}
          </div>

          {/* Authentication Mode Tabs (Password / Face ID / Fingerprint) */}
          <div
            role="tablist"
            aria-label="เลือกรูปแบบการเข้าสู่ระบบ"
            className="grid grid-cols-3 gap-1.5 p-1.5 rounded-2xl bg-slate-100 border border-slate-200/80 mb-4"
          >
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'password'}
              onClick={() => handleSwitchMode('password')}
              className={`min-h-[42px] px-2 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 whitespace-nowrap transition cursor-pointer ${
                authMode === 'password'
                  ? 'bg-white text-indigo-700 shadow-xs border border-indigo-200/70'
                  : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'
              }`}
            >
              <Key className="w-3.5 h-3.5 shrink-0" />
              <span>รหัสผ่าน</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'face'}
              onClick={() => handleSwitchMode('face')}
              className={`min-h-[42px] px-2 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 whitespace-nowrap transition cursor-pointer ${
                authMode === 'face'
                  ? 'bg-white text-emerald-700 shadow-xs border border-emerald-200/70'
                  : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'
              }`}
            >
              <ScanFace className="w-3.5 h-3.5 shrink-0" />
              <span>Face ID</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authMode === 'fingerprint'}
              onClick={() => handleSwitchMode('fingerprint')}
              className={`min-h-[42px] px-2 py-2 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 whitespace-nowrap transition cursor-pointer ${
                authMode === 'fingerprint'
                  ? 'bg-white text-sky-700 shadow-xs border border-sky-200/70'
                  : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'
              }`}
            >
              <Fingerprint className="w-3.5 h-3.5 shrink-0" />
              <span>ลายนิ้วมือ</span>
            </button>
          </div>

          {welcomeUserPrompt && (
            <div className="mb-3 p-2.5 bg-indigo-50 border border-indigo-200 text-indigo-900 text-xs rounded-xl flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Sparkles className="w-4 h-4 text-indigo-600 shrink-0" />
                <div className="min-w-0">
                  <span className="font-medium block truncate">{welcomeUserPrompt}</span>
                  {selectedAccountMeta && (
                    <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[10px]">
                      <span className="px-1.5 py-0.5 rounded bg-white text-slate-700 border border-indigo-200/80 font-semibold">
                        รหัสผ่านพร้อมใช้
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded font-semibold border ${
                          selectedAccountMeta.hasFaceId
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : 'bg-slate-100 text-slate-500 border-slate-200'
                        }`}
                      >
                        {selectedAccountMeta.hasFaceId ? 'Face ID พร้อมใช้' : 'Face ID ยังไม่ลงทะเบียน'}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded font-semibold border ${
                          selectedAccountMeta.hasFingerprint
                            ? 'bg-sky-50 text-sky-700 border-sky-200'
                            : 'bg-slate-100 text-slate-500 border-slate-200'
                        }`}
                      >
                        {selectedAccountMeta.hasFingerprint ? 'ลายนิ้วมือพร้อมใช้' : 'ลายนิ้วมือยังไม่ลงทะเบียน'}
                      </span>
                    </div>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setWelcomeUserPrompt(null)}
                aria-label="ปิดข้อความแจ้งเตือนบัญชี"
                className="text-indigo-400 hover:text-indigo-600 text-xs p-1 cursor-pointer shrink-0"
              >
                ✕
              </button>
            </div>
          )}

          {successMsg && (
            <div
              role="status"
              className="mb-3 p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs rounded-xl flex items-start gap-2"
            >
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <span className="font-semibold">{successMsg}</span>
            </div>
          )}

          {displayedError && (
            <div
              role="alert"
              className="mb-3 p-3 bg-rose-50 border border-rose-200 text-rose-700 text-xs rounded-xl flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="font-semibold">{displayedError}</p>
                {displayedError.includes('Iframe') && (
                  <a
                    href={getPublicAppUrl()}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-bold text-indigo-700 hover:underline"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    เปิดหน้าต่างเต็มเพื่อสแกนลายนิ้วมือ
                  </a>
                )}
              </div>
            </div>
          )}

          {/* Quick Admin Account Selector */}
          {adminAccounts.length > 0 && (
            <div className="mb-3 p-2.5 rounded-2xl bg-indigo-50/70 border border-indigo-200/80">
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="flex items-center gap-1.5 text-xs font-bold text-indigo-900">
                  <Crown className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                  <span>ผู้ดูแลระบบ ({adminAccounts.length})</span>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                {adminAccounts.map((acct) => {
                  const isSelected = normalizeIdentifier(username).toLowerCase() === acct.username.toLowerCase();
                  const isSuper = isSuperAdminRole(acct.role);
                  return (
                    <button
                      key={acct.id}
                      type="button"
                      onClick={() => handleSelectAccount(acct)}
                      className={`text-left p-2 min-h-[44px] rounded-xl border transition cursor-pointer flex items-center gap-2 ${
                        isSelected
                          ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                          : 'bg-white text-slate-800 border-indigo-200/80 hover:border-indigo-400'
                      }`}
                    >
                      <div
                        className={`p-1.5 rounded-lg shrink-0 ${
                          isSelected
                            ? 'bg-white/20 text-white'
                            : isSuper
                            ? 'bg-amber-100 text-amber-700'
                            : 'bg-indigo-100 text-indigo-700'
                        }`}
                      >
                        {isSuper ? <Crown className="w-3.5 h-3.5" /> : <UserCog className="w-3.5 h-3.5" />}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className={`text-[11px] font-bold truncate ${isSelected ? 'text-white' : 'text-slate-900'}`}>
                            @{acct.username}
                          </span>
                          <div className="flex items-center gap-0.5 shrink-0">
                            {acct.hasFaceId && <ScanFace className={`w-3 h-3 ${isSelected ? 'text-emerald-200' : 'text-emerald-600'}`} />}
                            {acct.hasFingerprint && <Fingerprint className={`w-3 h-3 ${isSelected ? 'text-sky-200' : 'text-sky-600'}`} />}
                          </div>
                        </div>
                        <p className={`text-[10px] truncate ${isSelected ? 'text-indigo-100' : 'text-slate-500'}`}>
                          {acct.fullName}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Searchable All-Accounts Directory Picker (Admins + Employees + Volunteers) */}
          {showStaffDirectory && (
            <div className="mb-3 p-3 rounded-2xl bg-slate-50 border border-slate-200 space-y-2.5">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={directorySearch}
                  onChange={(e) => setDirectorySearch(e.target.value)}
                  placeholder="ค้นหาชื่อ, @username, รหัสพนักงาน, ตำแหน่ง..."
                  className="w-full pl-9 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div className="grid grid-cols-4 gap-1 text-[10px] font-bold">
                {(
                  [
                    { id: 'all', label: `ทั้งหมด (${directoryCounts.all})` },
                    { id: 'admin', label: `แอดมิน (${directoryCounts.admin})` },
                    { id: 'employee', label: `พนักงาน (${directoryCounts.employee})` },
                    { id: 'volunteer', label: `อาสา (${directoryCounts.volunteer})` },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setDirectoryFilter(tab.id)}
                    className={`py-1.5 px-1.5 rounded-lg border transition cursor-pointer truncate ${
                      directoryFilter === tab.id
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <div className="max-h-48 overflow-y-auto space-y-1 pr-0.5">
                {filteredDirectory.length === 0 ? (
                  <p className="text-center text-xs text-slate-400 py-4">ไม่พบบัญชีที่ตรงกับการค้นหา</p>
                ) : (
                  filteredDirectory.map((acct) => {
                    const isSelected = normalizeIdentifier(username).toLowerCase() === acct.username.toLowerCase();
                    return (
                      <button
                        key={acct.id}
                        type="button"
                        onClick={() => handleSelectAccount(acct)}
                        className={`w-full text-left px-2.5 py-2 rounded-xl border transition cursor-pointer flex items-center justify-between gap-2 ${
                          isSelected
                            ? 'bg-indigo-600 text-white border-indigo-600'
                            : 'bg-white text-slate-800 border-slate-200 hover:border-indigo-300'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-bold truncate">{acct.fullName}</div>
                          <div className={`text-[10px] truncate ${isSelected ? 'text-indigo-100' : 'text-slate-500'}`}>
                            @{acct.username} • {acct.employeeCode || '-'} • {acct.position}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          {acct.hasFaceId && <ScanFace className={`w-3.5 h-3.5 ${isSelected ? 'text-emerald-200' : 'text-emerald-600'}`} />}
                          {acct.hasFingerprint && <Fingerprint className={`w-3.5 h-3.5 ${isSelected ? 'text-sky-200' : 'text-sky-600'}`} />}
                          <span
                            className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${
                              isSelected ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {isAdminRole(acct.role) ? 'Admin' : isVolunteerRole(acct.role) ? 'อาสา' : 'พนักงาน'}
                          </span>
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* Quick toggle for Staff Directory if admins list was empty */}
          {adminAccounts.length === 0 && allAccounts.length > 0 && (
            <div className="mb-3 flex justify-end">
              <button
                type="button"
                onClick={() => setShowStaffDirectory((v) => !v)}
                className="text-xs font-bold text-indigo-700 hover:text-indigo-900 inline-flex items-center gap-1 cursor-pointer"
              >
                <Users className="w-3.5 h-3.5" />
                <span>เลือกบัญชีผู้ใช้งาน ({allAccounts.length})</span>
              </button>
            </div>
          )}

          {/* ================= MODE 1: PASSWORD LOGIN ================= */}
          {authMode === 'password' && (
            <form onSubmit={handlePasswordSubmit} className="space-y-3.5">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  ชื่อผู้ใช้งาน (Username / รหัสพนักงาน / ชื่อ-นามสกุล)
                </label>
                <div className="relative">
                  <UserIcon className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    name="username"
                    required
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="username"
                    enterKeyHint="next"
                    value={username}
                    onChange={(e) => {
                      setUsername(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                      if (sessionError) clearSessionError();
                    }}
                    placeholder="กรอก Username หรือรหัสพนักงาน..."
                    className="w-full min-h-[44px] pl-10 pr-4 py-2.5 text-xs sm:text-sm bg-slate-50 rounded-xl border border-slate-200 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 transition"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  รหัสผ่าน (Password)
                </label>
                <div className="relative">
                  <Key className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    ref={passwordInputRef}
                    type={showPassword ? 'text' : 'password'}
                    name="password"
                    required
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="current-password"
                    enterKeyHint="done"
                    value={password}
                    onKeyUp={(e) => setCapsLockOn(e.getModifierState('CapsLock'))}
                    onKeyDown={(e) => setCapsLockOn(e.getModifierState('CapsLock'))}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                      if (sessionError) clearSessionError();
                    }}
                    placeholder="กรอกรหัสผ่านของคุณ"
                    className="w-full min-h-[44px] pl-10 pr-11 py-2.5 text-xs sm:text-sm bg-slate-50 rounded-xl border border-slate-200 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500 transition"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    aria-label={showPassword ? 'ซ่อนรหัสผ่าน' : 'แสดงรหัสผ่าน'}
                    className="p-2 text-slate-400 hover:text-slate-600 absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
                {capsLockOn && (
                  <p className="mt-1 text-[11px] font-semibold text-amber-700">
                    เปิดใช้งาน Caps Lock อยู่ — กรุณาตรวจสอบตัวพิมพ์ใหญ่/เล็กของรหัสผ่าน
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 py-2 px-2.5 bg-slate-50/80 rounded-xl border border-slate-200/70">
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 border-slate-300 cursor-pointer accent-indigo-600"
                  />
                  <span className="text-[11px] font-semibold text-slate-700">
                    จดจำการเข้าสู่ระบบ (Remember Me)
                  </span>
                </label>
                <span className="text-[10px] text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200/80 font-medium flex items-center gap-1">
                  <CheckCircle className="w-3 h-3 text-emerald-600 shrink-0" />
                  <span>JWT Auth</span>
                </span>
              </div>

              <button
                type="submit"
                disabled={isLoading}
                className="w-full min-h-[46px] py-3 px-4 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs sm:text-sm rounded-xl transition shadow-md shadow-indigo-600/20 active:scale-[0.98] disabled:opacity-50 cursor-pointer flex items-center justify-center gap-2"
              >
                <LogIn className="w-4 h-4" />
                <span>{isLoading ? 'กำลังตรวจสอบและเข้าสู่ระบบ...' : 'เข้าสู่ระบบด้วยรหัสผ่าน'}</span>
              </button>
            </form>
          )}

          {/* ================= MODE 2: PERSONAL LINK / QR CODE LOGIN ================= */}
          {authMode === 'qr_link' && (
            <div className="space-y-3">
              <div className="p-3 rounded-2xl bg-violet-50/70 border border-violet-200 space-y-2.5">
                <div className="flex items-start gap-2.5">
                  <div className="p-2 rounded-xl bg-violet-100 text-violet-700 shrink-0">
                    <QrCode className="w-4 h-4" />
                  </div>
                  <div className="text-xs leading-relaxed">
                    <p className="font-bold text-violet-950">สแกน QR Code ประจำตัว หรือวางลิงก์เข้าสู่ระบบ</p>
                    <p className="text-[11px] text-violet-800/80 mt-0.5">
                      กดเปิดกล้องสแกนบัตร QR Code พนักงาน หรือเลือกรูปภาพ QR Code จากเครื่องเพื่อเข้าใช้งานทันทีโดยไม่ต้องพิมพ์รหัสผ่าน
                    </p>
                  </div>
                </div>

                {/* Live Camera QR Scanner Frame */}
                {qrScanning ? (
                  <div className="space-y-2">
                    <div className="relative rounded-2xl overflow-hidden bg-slate-950 aspect-square max-h-[260px] mx-auto border border-violet-300">
                      <video
                        ref={qrVideoRef}
                        autoPlay
                        playsInline
                        muted
                        className="w-full h-full object-cover"
                      />
                      <canvas ref={qrCanvasRef} className="hidden" />
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                        <div className="w-44 h-44 rounded-2xl border-2 border-violet-400 shadow-[0_0_0_9999px_rgba(15,23,42,0.4)]" />
                      </div>
                      <div className="absolute bottom-2 inset-x-2 text-center">
                        <span className="inline-block px-2.5 py-1 rounded-lg bg-black/70 text-white text-[11px] font-medium">
                          วาง QR Code ให้อยู่ในกรอบสีม่วง
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={stopQrScanner}
                      className="w-full py-2 px-3 bg-white hover:bg-slate-100 text-slate-700 font-semibold text-xs rounded-xl border border-slate-200 cursor-pointer"
                    >
                      ปิดกล้องสแกน
                    </button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={isLoading}
                      onClick={() => void startQrCameraScanner()}
                      className="min-h-[44px] py-2.5 px-3 bg-violet-600 hover:bg-violet-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <Camera className="w-4 h-4 shrink-0" />
                      <span>เปิดกล้องสแกน QR</span>
                    </button>
                    <button
                      type="button"
                      disabled={isLoading}
                      onClick={() => qrFileInputRef.current?.click()}
                      className="min-h-[44px] py-2.5 px-3 bg-white hover:bg-violet-100/60 text-violet-800 font-bold text-xs rounded-xl border border-violet-200 flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <Upload className="w-4 h-4 shrink-0" />
                      <span>อัปโหลดรูปภาพ QR</span>
                    </button>
                    <input
                      ref={qrFileInputRef}
                      type="file"
                      accept="image/*"
                      onChange={handleQrImageUpload}
                      className="hidden"
                    />
                  </div>
                )}

                {qrScannerError && (
                  <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-[11px] font-medium flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{qrScannerError}</span>
                  </div>
                )}
              </div>

              {/* Paste Link or Access Code */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleDecodedQrOrLink(linkInput);
                }}
                className="space-y-2.5 pt-1"
              >
                <label className="block text-xs font-semibold text-slate-700">
                  หรือวางลิงก์เข้าสู่ระบบส่วนตัวที่ได้รับ (จาก LINE / แอดมิน)
                </label>
                <div className="relative">
                  <Link2 className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={linkInput}
                    onChange={(e) => {
                      setLinkInput(e.target.value);
                      if (errorMsg) setErrorMsg(null);
                      if (qrScannerError) setQrScannerError(null);
                    }}
                    placeholder="วาง URL ที่มี ?t=... หรือรหัส st1...."
                    className="w-full min-h-[44px] pl-10 pr-3 py-2 text-xs bg-slate-50 rounded-xl border border-slate-200 focus:bg-white focus:outline-none focus:ring-2 focus:ring-violet-500"
                  />
                </div>
                <button
                  type="submit"
                  disabled={isLoading || !linkInput.trim()}
                  className="w-full min-h-[46px] py-3 px-4 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs sm:text-sm rounded-xl transition active:scale-[0.98] disabled:opacity-50 cursor-pointer flex items-center justify-center gap-2"
                >
                  <LogIn className="w-4 h-4" />
                  <span>{isLoading ? 'กำลังเข้าสู่ระบบ...' : 'เข้าสู่ระบบด้วยลิงก์นี้'}</span>
                </button>
              </form>
            </div>
          )}

          {/* ================= MODE 2: FACE ID RECOGNITION ================= */}
          {authMode === 'face' && (
            <div className="space-y-3">
              {/* Target Account / 1:N Mode Toggle */}
              <div className="p-2.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-[11px] font-bold text-slate-700">บัญชีสำหรับ Face ID</label>
                  <button
                    type="button"
                    onClick={() => {
                      setFaceAutoIdentify((v) => !v);
                      setErrorMsg(null);
                    }}
                    className={`text-[10px] font-bold px-2 py-1 rounded-lg border cursor-pointer transition ${
                      faceAutoIdentify
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    {faceAutoIdentify ? 'กำลังใช้โหมดตรวจจับอัตโนมัติ (1:N)' : 'เปลี่ยนเป็นสแกนอัตโนมัติทุกบัญชี'}
                  </button>
                </div>

                {!faceAutoIdentify && (
                  <div className="relative">
                    <UserIcon className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="เลือกหรือพิมพ์ Username / รหัสพนักงาน..."
                      className="w-full min-h-[40px] pl-9 pr-3 py-2 text-xs bg-white rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                )}
              </div>

              {/* Live Camera Viewport */}
              <div className="relative rounded-2xl overflow-hidden bg-slate-950 aspect-[4/3] border border-slate-200 flex items-center justify-center">
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  className="w-full h-full object-cover scale-x-[-1]"
                />
                {/* Face Alignment Overlay */}
                <div className="absolute inset-0 pointer-events-none flex flex-col items-center justify-center p-4">
                  <div
                    className={`w-40 h-48 sm:w-44 sm:h-52 rounded-[999px] border-2 transition ${
                      cameraReady ? 'border-emerald-400/90 shadow-[0_0_0_9999px_rgba(15,23,42,0.35)]' : 'border-slate-500/60'
                    }`}
                  />
                  <span className="mt-2 px-2.5 py-1 rounded-lg bg-slate-900/80 text-white text-[10px] font-semibold">
                    {cameraStarting
                      ? 'กำลังเปิดกล้องหน้า...'
                      : cameraReady
                      ? 'จัดใบหน้าให้อยู่ในวงรีในที่มีแสงสว่างชัดเจน'
                      : 'กล้องยังไม่พร้อม'}
                  </span>
                </div>

                {cameraError && (
                  <div className="absolute inset-0 bg-slate-900/95 text-white p-4 flex flex-col items-center justify-center text-center gap-2">
                    <Camera className="w-7 h-7 text-rose-400" />
                    <p className="text-xs font-semibold">{cameraError}</p>
                    <button
                      type="button"
                      onClick={() => void startFaceCamera()}
                      className="px-3 py-1.5 rounded-lg bg-white text-slate-900 text-xs font-bold flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" /> เปิดกล้องใหม่
                    </button>
                  </div>
                )}
              </div>

              {!faceEnrollMode ? (
                <div className="space-y-2">
                  <button
                    type="button"
                    disabled={isLoading || !cameraReady}
                    onClick={() => void handleFaceScanLogin()}
                    className="w-full min-h-[46px] py-3 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs sm:text-sm rounded-xl transition shadow-md shadow-emerald-600/20 disabled:opacity-50 cursor-pointer flex items-center justify-center gap-2"
                  >
                    <ScanFace className="w-4 h-4" />
                    <span>{isLoading ? 'กำลังสแกนและตรวจสอบใบหน้า...' : 'สแกนใบหน้าเข้าสู่ระบบ (Face ID)'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setFaceEnrollMode(true);
                      setErrorMsg(null);
                    }}
                    className="w-full py-2 text-xs font-bold text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 rounded-xl border border-emerald-200 flex items-center justify-center gap-1.5 cursor-pointer transition"
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>ยังไม่เคยลงทะเบียน? ลงทะเบียน Face ID ครั้งแรกที่นี่</span>
                  </button>
                </div>
              ) : (
                <div className="p-3 rounded-2xl bg-emerald-50/70 border border-emerald-200 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-emerald-900">ลงทะเบียน Face ID ครั้งแรก</span>
                    <button
                      type="button"
                      onClick={() => setFaceEnrollMode(false)}
                      className="text-[11px] font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
                    >
                      ยกเลิก
                    </button>
                  </div>
                  <p className="text-[11px] text-emerald-800">
                    ยืนยัน Username และรหัสผ่านของคุณ แล้วมองตรงเข้ากล้องเพื่อบันทึก Face ID
                  </p>
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="Username หรือรหัสพนักงาน"
                    className="w-full px-3 py-2 text-xs bg-white border border-emerald-200 rounded-xl"
                  />
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="รหัสผ่านปัจจุบันของบัญชีนี้"
                    className="w-full px-3 py-2 text-xs bg-white border border-emerald-200 rounded-xl"
                  />
                  <button
                    type="button"
                    disabled={isLoading || !cameraReady}
                    onClick={() => void handleFaceEnroll()}
                    className="w-full min-h-[44px] py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <ScanFace className="w-4 h-4" />
                    <span>{isLoading ? 'กำลังบันทึกข้อมูลใบหน้า...' : 'ยืนยันรหัสผ่านและบันทึก Face ID'}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ================= MODE 3: FINGERPRINT / PASSKEY (WEBAUTHN) ================= */}
          {authMode === 'fingerprint' && (
            <div className="space-y-3">
              <div className="p-2.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-[11px] font-bold text-slate-700">บัญชีสำหรับลายนิ้วมือ / Passkey</label>
                  <button
                    type="button"
                    onClick={() => {
                      setFingerprintAutoDetect((v) => !v);
                      setErrorMsg(null);
                    }}
                    className={`text-[10px] font-bold px-2 py-1 rounded-lg border cursor-pointer transition ${
                      fingerprintAutoDetect
                        ? 'bg-sky-600 text-white border-sky-600'
                        : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    {fingerprintAutoDetect ? 'กำลังใช้ Passkey อัตโนมัติ' : 'เปลี่ยนเป็นค้นหา Passkey อัตโนมัติ'}
                  </button>
                </div>

                {!fingerprintAutoDetect && (
                  <div className="relative">
                    <UserIcon className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="เลือกหรือพิมพ์ Username / รหัสพนักงาน..."
                      className="w-full min-h-[40px] pl-9 pr-3 py-2 text-xs bg-white rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-sky-500"
                    />
                  </div>
                )}
              </div>

              <div className="p-4 rounded-2xl bg-sky-50/70 border border-sky-200 text-center space-y-2">
                <div className="w-14 h-14 mx-auto rounded-2xl bg-sky-600 text-white flex items-center justify-center shadow-md shadow-sky-600/20">
                  <Fingerprint className="w-8 h-8" />
                </div>
                <h3 className="text-sm font-bold text-slate-900">
                  ยืนยันตัวตนด้วยลายนิ้วมือ / Touch ID / Windows Hello
                </h3>
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  ระบบใช้มาตรฐานความปลอดภัย FIDO2 WebAuthn ลายนิ้วมือจะถูกตรวจสอบโดยชิปความปลอดภัยในอุปกรณ์ของคุณโดยตรง
                </p>

                {bioSupport.isEmbeddedIframe && (
                  <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-800 space-y-1.5">
                    <p className="font-semibold">
                      หากเบราว์เซอร์บล็อกการสแกนลายนิ้วมือภายในหน้าต่าง Preview ให้เปิดในแท็บใหม่
                    </p>
                    <a
                      href={getPublicAppUrl()}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-bold text-indigo-700 hover:underline"
                    >
                      <ExternalLink className="w-3.5 h-3.5" /> เปิดแอปในแท็บใหม่เต็มหน้าจอ
                    </a>
                  </div>
                )}
              </div>

              {!fingerprintEnrollMode ? (
                <div className="space-y-2">
                  <button
                    type="button"
                    disabled={isLoading || !bioSupport.hasWebAuthn}
                    onClick={() => void handleFingerprintLogin()}
                    className="w-full min-h-[46px] py-3 px-4 bg-sky-600 hover:bg-sky-700 text-white font-bold text-xs sm:text-sm rounded-xl transition shadow-md shadow-sky-600/20 disabled:opacity-50 cursor-pointer flex items-center justify-center gap-2"
                  >
                    <Fingerprint className="w-4 h-4" />
                    <span>{isLoading ? 'กำลังรอการแตะลายนิ้วมือ...' : 'แตะลายนิ้วมือ / Passkey เข้าสู่ระบบ'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setFingerprintEnrollMode(true);
                      setErrorMsg(null);
                    }}
                    className="w-full py-2 text-xs font-bold text-sky-700 hover:text-sky-900 bg-sky-50 hover:bg-sky-100 rounded-xl border border-sky-200 flex items-center justify-center gap-1.5 cursor-pointer transition"
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>ยังไม่เคยลงทะเบียน? เพิ่มลายนิ้วมือเครื่องนี้ครั้งแรก</span>
                  </button>
                </div>
              ) : (
                <div className="p-3 rounded-2xl bg-sky-50/70 border border-sky-200 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-sky-900">ลงทะเบียนลายนิ้วมือ / Passkey ครั้งแรก</span>
                    <button
                      type="button"
                      onClick={() => setFingerprintEnrollMode(false)}
                      className="text-[11px] font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
                    >
                      ยกเลิก
                    </button>
                  </div>
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="Username หรือรหัสพนักงาน"
                    className="w-full px-3 py-2 text-xs bg-white border border-sky-200 rounded-xl"
                  />
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="รหัสผ่านปัจจุบันของบัญชีนี้"
                    className="w-full px-3 py-2 text-xs bg-white border border-sky-200 rounded-xl"
                  />
                  <input
                    type="text"
                    value={deviceLabel}
                    onChange={(e) => setDeviceLabel(e.target.value)}
                    placeholder="ชื่ออุปกรณ์ (เช่น มือถือส่วนตัว)"
                    className="w-full px-3 py-2 text-xs bg-white border border-sky-200 rounded-xl"
                  />
                  <button
                    type="button"
                    disabled={isLoading || !bioSupport.hasWebAuthn}
                    onClick={() => void handleFingerprintEnroll()}
                    className="w-full min-h-[44px] py-2.5 px-4 bg-sky-600 hover:bg-sky-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Fingerprint className="w-4 h-4" />
                    <span>{isLoading ? 'กำลังลงทะเบียน...' : 'ยืนยันรหัสผ่านและแตะลายนิ้วมือเพื่อบันทึก'}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Security Info Note */}
          <div className="mt-4 p-3 rounded-2xl bg-slate-50 border border-slate-200/80 flex items-start gap-2.5 text-[11px] text-slate-600">
            <Lock className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
            <div className="leading-relaxed">
              <p className="font-semibold text-slate-800">เข้าใช้งานได้ครบทุกสิทธิ์และทุกรูปแบบ</p>
              <p className="text-[10px] text-slate-500 mt-0.5">
                ผู้ดูแลระบบ พนักงาน และอาสาสมัครทุกคนสามารถเข้าสู่ระบบด้วยลิงก์ส่วนตัว QR Code รหัสผ่าน Face ID หรือสแกนลายนิ้วมือได้ทุกอุปกรณ์
              </p>
            </div>
          </div>

          {/* Footer info & device sync */}
          <div className="mt-3 pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400">
            <span>รองรับ iOS • Android • แท็บเล็ต • คอมพิวเตอร์</span>
            <button
              type="button"
              onClick={copyAppUrl}
              className="text-indigo-600 hover:text-indigo-800 flex items-center gap-1 font-medium cursor-pointer"
            >
              {copiedLink ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
              <span>{copiedLink ? 'คัดลอกลิงก์แล้ว' : 'คัดลอกลิงก์แอป'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* QR Code Modal for Accessing from Mobile Phones */}
      {showQrModal && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 z-50 overflow-y-auto">
          <div className="bg-white rounded-3xl max-w-sm w-full p-5 sm:p-6 text-center shadow-2xl border border-slate-100 max-h-[92dvh] overflow-y-auto my-auto">
            <div className="inline-flex p-3 bg-indigo-50 text-indigo-600 rounded-2xl mb-3">
              <Smartphone className="w-7 h-7" />
            </div>
            <h3 className="text-base font-bold text-slate-900">
              ลงชื่อเข้าใช้ได้จากทุกเครื่องและมือถือ
            </h3>
            <p className="text-xs text-slate-500 mt-1">
              สแกน QR Code ด้วยกล้องโทรศัพท์มือถือ iPhone หรือ Android เพื่อใช้งาน Face ID และสแกนลายนิ้วมือ
            </p>

            <div className="my-3 p-3 bg-slate-50 rounded-2xl border border-slate-200 inline-block shadow-inner">
              {localQrUrl ? (
                <img
                  src={localQrUrl}
                  alt="App QR Code"
                  className="w-44 h-44 rounded-xl mx-auto block"
                />
              ) : (
                <img
                  src={`https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(
                    getPublicAppUrl()
                  )}`}
                  alt="App QR Code"
                  className="w-44 h-44 rounded-xl mx-auto block"
                />
              )}
            </div>

            <div className="mb-3 p-2 bg-slate-50 rounded-xl border border-slate-200 text-left">
              <span className="text-[10px] text-slate-500 font-medium block mb-0.5">ลิงก์เข้าใช้งานระบบ:</span>
              <p className="text-[11px] font-mono text-indigo-700 font-semibold break-all select-all">
                {getPublicAppUrl()}
              </p>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                onClick={copyAppUrl}
                className="w-full py-2.5 px-4 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs rounded-xl flex items-center justify-center gap-1.5 transition cursor-pointer shadow-md shadow-indigo-600/20"
              >
                {copiedLink ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copiedLink ? 'คัดลอกลิงก์เรียบร้อยแล้ว!' : 'คัดลอกลิงก์สำหรับส่งต่อ'}</span>
              </button>

              <button
                type="button"
                onClick={() => setShowQrModal(false)}
                className="w-full py-2 text-xs text-slate-500 hover:text-slate-700 font-medium cursor-pointer"
              >
                ปิดหน้าต่าง
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
