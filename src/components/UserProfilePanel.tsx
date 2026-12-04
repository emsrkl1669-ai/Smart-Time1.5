import React, { useState, useRef, useEffect } from 'react';
import QRCode from 'qrcode';
import { User, UserDocument, getRoleLabelThai } from '../types';
import { api, getPublicAppUrl, copyTextToClipboard } from '../services/api';
import { getThaiDateTime } from '../utils/thaiTime';
import {
  captureLiveFaceFrames,
  checkBiometricSupport,
  getFriendlyDeviceLabel,
  type BiometricSupportStatus,
} from '../utils/biometrics';
import {
  UserCog,
  Save,
  Upload,
  FileText,
  Trash2,
  Eye,
  Download,
  Lock,
  CheckCircle2,
  AlertCircle,
  Calendar,
  Shield,
  Laptop,
  X,
  ScanFace,
  Fingerprint,
  Camera,
  ExternalLink,
  QrCode,
  Copy,
  Check,
  RefreshCw,
} from 'lucide-react';

interface UserProfilePanelProps {
  user: User;
  onUserUpdated: (user: User) => void;
}

const DOC_CATEGORIES: { value: UserDocument['category']; label: string }[] = [
  { value: 'id_card', label: 'สำเนาบัตรประชาชน / บัตรเจ้าหน้าที่' },
  { value: 'certificate', label: 'ใบรับรอง / วุฒิบัตรอบรม' },
  { value: 'license', label: 'ใบอนุญาตขับขี่ / ใบอนุญาตปฏิบัติงาน' },
  { value: 'contract', label: 'เอกสารสัญญา / ใบสมัคร' },
  { value: 'other', label: 'เอกสารอื่นๆ' },
];

export const UserProfilePanel: React.FC<UserProfilePanelProps> = ({ user, onUserUpdated }) => {
  const [fullName, setFullName] = useState(user.fullName || '');
  const [phoneNumber, setPhoneNumber] = useState(user.phoneNumber || '');
  const [position, setPosition] = useState(user.position || '');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [docCategory, setDocCategory] = useState<UserDocument['category']>('other');
  const [uploadingDoc, setUploadingDoc] = useState(false);
  const [deletingDocId, setDeletingDocId] = useState<string | null>(null);
  const [previewDoc, setPreviewDoc] = useState<UserDocument | null>(null);

  // Biometric Management States
  const [bioSupport, setBioSupport] = useState<BiometricSupportStatus>({
    hasCamera: true,
    hasWebAuthn: true,
    hasPlatformAuthenticator: true,
    isSecureContext: true,
    isEmbeddedIframe: false,
  });
  const [showFaceScanner, setShowFaceScanner] = useState(false);
  const [faceCameraReady, setFaceCameraReady] = useState(false);
  const [confirmRemoveFace, setConfirmRemoveFace] = useState(false);
  const [confirmRemoveCredId, setConfirmRemoveCredId] = useState<string | null>(null);
  const [bioBusy, setBioBusy] = useState(false);
  const [deviceLabel, setDeviceLabel] = useState<string>(() => getFriendlyDeviceLabel());
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // Personal Link & QR Access States
  const [personalUrl, setPersonalUrl] = useState<string>('');
  const [personalQrImg, setPersonalQrImg] = useState<string>('');
  const [tokenVersion, setTokenVersion] = useState<number>(Number(user.qrTokenVersion || 1));
  const [copiedPersonalLink, setCopiedPersonalLink] = useState(false);
  const [rotatingLink, setRotatingLink] = useState(false);

  useEffect(() => {
    void checkBiometricSupport().then(setBioSupport);
    let active = true;
    api
      .getMyAccessLink()
      .then((info) => {
        if (!active) return;
        const cleanBase = getPublicAppUrl().replace(/\/+$/, '');
        const resolved = info?.token && cleanBase ? `${cleanBase}/?t=${encodeURIComponent(info.token)}` : info?.url || '';
        setPersonalUrl(resolved);
        setTokenVersion(Number(info?.qrTokenVersion || 1));
        if (resolved) {
          void QRCode.toDataURL(resolved, {
            width: 320,
            margin: 2,
            color: { dark: '#1e1b4b', light: '#ffffff' },
          }).then((qr) => {
            if (active) setPersonalQrImg(qr);
          });
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
    };
  }, [user.id]);

  const handleCopyPersonalUrl = async () => {
    if (!personalUrl) return;
    const ok = await copyTextToClipboard(personalUrl);
    if (ok) {
      setCopiedPersonalLink(true);
      setTimeout(() => setCopiedPersonalLink(false), 2500);
    }
  };

  const handleRotateMyLink = async () => {
    setRotatingLink(true);
    setStatusMsg(null);
    try {
      const info = await api.rotateMyAccessLink();
      const cleanBase = getPublicAppUrl().replace(/\/+$/, '');
      const resolved = info?.token && cleanBase ? `${cleanBase}/?t=${encodeURIComponent(info.token)}` : info?.url || '';
      setPersonalUrl(resolved);
      setTokenVersion(Number(info?.qrTokenVersion || 1));
      if (resolved) {
        const qr = await QRCode.toDataURL(resolved, {
          width: 320,
          margin: 2,
          color: { dark: '#1e1b4b', light: '#ffffff' },
        });
        setPersonalQrImg(qr);
      }
      setStatusMsg({ type: 'success', text: 'ออกลิงก์และ QR Code เข้าสู่ระบบส่วนตัวใหม่แล้ว (ลิงก์เดิมถูกยกเลิก)' });
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'ไม่สามารถออกลิงก์ใหม่ได้' });
    } finally {
      setRotatingLink(false);
    }
  };

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setFaceCameraReady(false);
  };

  const openFaceScanner = async () => {
    setStatusMsg(null);
    setShowFaceScanner(true);
    stopCamera();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 640 } },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
        setFaceCameraReady(true);
      }
    } catch {
      setStatusMsg({ type: 'error', text: 'ไม่สามารถเปิดกล้องหน้าได้ กรุณาอนุญาตสิทธิ์การใช้กล้องในเบราว์เซอร์' });
      setShowFaceScanner(false);
    }
  };

  const handleEnrollFace = async () => {
    if (!videoRef.current || !faceCameraReady) {
      setStatusMsg({ type: 'error', text: 'กล้องยังไม่พร้อม กรุณารอสักครู่' });
      return;
    }
    setBioBusy(true);
    setStatusMsg(null);
    try {
      const capture = await captureLiveFaceFrames(videoRef.current, 3, 200);
      const res = await api.enrollFaceId({
        descriptors: capture.descriptors,
        livenessScore: capture.livenessScore,
        deviceLabel: getFriendlyDeviceLabel(),
      });
      onUserUpdated(res.user);
      stopCamera();
      setShowFaceScanner(false);
      setStatusMsg({ type: 'success', text: res.message || 'บันทึก Face ID สำเร็จ' });
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'ลงทะเบียน Face ID ไม่สำเร็จ' });
    } finally {
      setBioBusy(false);
    }
  };

  const handleRemoveFace = async () => {
    setBioBusy(true);
    setStatusMsg(null);
    try {
      const res = await api.removeFaceId();
      onUserUpdated(res.user);
      setConfirmRemoveFace(false);
      setStatusMsg({ type: 'success', text: res.message || 'ลบข้อมูล Face ID เรียบร้อยแล้ว' });
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'ลบข้อมูล Face ID ไม่สำเร็จ' });
    } finally {
      setBioBusy(false);
    }
  };

  const handleEnrollFingerprint = async () => {
    setBioBusy(true);
    setStatusMsg(null);
    try {
      const res = await api.registerFingerprint({
        deviceLabel: deviceLabel.trim() || getFriendlyDeviceLabel(),
      });
      onUserUpdated(res.user);
      setStatusMsg({ type: 'success', text: res.message || 'ลงทะเบียนลายนิ้วมือ / Passkey สำเร็จ' });
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'ลงทะเบียนลายนิ้วมือไม่สำเร็จ' });
    } finally {
      setBioBusy(false);
    }
  };

  const handleRemoveFingerprint = async (credId: string) => {
    setBioBusy(true);
    setStatusMsg(null);
    try {
      const res = await api.removeFingerprint(credId);
      onUserUpdated(res.user);
      setConfirmRemoveCredId(null);
      setStatusMsg({ type: 'success', text: res.message || 'ลบลายนิ้วมือเรียบร้อยแล้ว' });
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'ลบลายนิ้วมือไม่สำเร็จ' });
    } finally {
      setBioBusy(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    if (!fullName.trim()) {
      setStatusMsg({ type: 'error', text: 'กรุณากรอกชื่อ-นามสกุล' });
      return;
    }
    setSavingProfile(true);
    try {
      const updated = await api.updateMyProfile({
        fullName: fullName.trim(),
        phoneNumber: phoneNumber.trim(),
        position: position.trim(),
        ...(newPassword.trim()
          ? { currentPassword: currentPassword.trim(), newPassword: newPassword.trim() }
          : {}),
      });
      onUserUpdated(updated);
      setCurrentPassword('');
      setNewPassword('');
      setStatusMsg({ type: 'success', text: 'บันทึกข้อมูลส่วนตัวเข้าสู่ Cloud Database เรียบร้อยแล้ว' });
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'ไม่สามารถบันทึกข้อมูลได้' });
    } finally {
      setSavingProfile(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setStatusMsg(null);
    const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowedTypes.includes(file.type.toLowerCase())) {
      setStatusMsg({ type: 'error', text: 'รองรับเฉพาะไฟล์รูปภาพ (.jpg, .png, .webp) หรือ PDF เท่านั้น' });
      return;
    }
    if (file.size > 1.8 * 1024 * 1024) {
      setStatusMsg({ type: 'error', text: 'ขนาดไฟล์ต้องไม่เกิน 1.8 MB ต่อไฟล์' });
      return;
    }

    setUploadingDoc(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('อ่านไฟล์ไม่สำเร็จ'));
        reader.readAsDataURL(file);
      });

      const res = await api.uploadMyDocument({
        name: file.name,
        mimeType: file.type.toLowerCase(),
        dataUrl,
        category: docCategory,
      });
      onUserUpdated(res.user);
      setStatusMsg({ type: 'success', text: `อัปโหลดเอกสาร "${file.name}" เข้าสู่ฐานข้อมูลกลางสำเร็จ` });
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'อัปโหลดเอกสารไม่สำเร็จ' });
    } finally {
      setUploadingDoc(false);
    }
  };

  const handleDeleteDoc = async (docId: string) => {
    setDeletingDocId(docId);
    setStatusMsg(null);
    try {
      const updated = await api.deleteMyDocument(docId);
      onUserUpdated(updated);
      if (previewDoc?.id === docId) setPreviewDoc(null);
      setStatusMsg({ type: 'success', text: 'ลบเอกสารเรียบร้อยแล้ว' });
    } catch (err: any) {
      setStatusMsg({ type: 'error', text: err?.message || 'ลบเอกสารไม่สำเร็จ' });
    } finally {
      setDeletingDocId(null);
    }
  };

  const documents = Array.isArray(user.documents) ? user.documents : [];
  const biometricDevices = Array.isArray(user.biometricDevices) ? user.biometricDevices : [];

  return (
    <div className="space-y-6">
      {statusMsg && (
        <div
          className={`p-3.5 rounded-2xl text-xs font-semibold flex items-center gap-2 border ${
            statusMsg.type === 'success'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : 'bg-rose-50 text-rose-700 border-rose-200'
          }`}
        >
          {statusMsg.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 shrink-0" />
          )}
          <span>{statusMsg.text}</span>
        </div>
      )}

      {/* Biometric Security Card (Face ID & Fingerprint / Passkey) */}
      <div className="bg-white rounded-3xl border border-slate-200 p-5 sm:p-6 shadow-xs space-y-4">
        <div className="flex items-center justify-between gap-3 border-b border-slate-100 pb-3 flex-wrap">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center">
              <Shield className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-bold text-slate-900">
                เข้าสู่ระบบด้วยไบโอเมตริกซ์ (Face ID & ลายนิ้วมือ)
              </h3>
              <p className="text-[11px] text-slate-500">
                ตั้งค่าเพื่อเข้าสู่ระบบอย่างรวดเร็วด้วยใบหน้าหรือลายนิ้วมือ / Passkey ในครั้งถัดไป
              </p>
            </div>
          </div>
          {bioSupport.isEmbeddedIframe && (
            <a
              href={getPublicAppUrl()}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs font-bold text-indigo-700 hover:underline inline-flex items-center gap-1"
            >
              <ExternalLink className="w-3.5 h-3.5" /> เปิดแท็บใหม่สำหรับสแกนลายนิ้วมือ
            </a>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Face ID Card */}
          <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50/70 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-emerald-100 text-emerald-700">
                  <ScanFace className="w-5 h-5" />
                </div>
                <div>
                  <h4 className="text-xs sm:text-sm font-bold text-slate-900">Face ID (สแกนใบหน้า)</h4>
                  <p className="text-[11px] text-slate-500">
                    {user.hasFaceId
                      ? `ลงทะเบียนแล้ว (${user.faceEnrolledAt ? getThaiDateTime(user.faceEnrolledAt).dateStr : 'พร้อมใช้งาน'})`
                      : 'ยังไม่ได้ลงทะเบียนใบหน้า'}
                  </p>
                </div>
              </div>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                  user.hasFaceId
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-white text-slate-500 border-slate-200'
                }`}
              >
                {user.hasFaceId ? 'เปิดใช้งานแล้ว' : 'ยังไม่ตั้งค่า'}
              </span>
            </div>

            {showFaceScanner ? (
              <div className="space-y-2.5">
                <div className="relative rounded-2xl overflow-hidden bg-slate-950 aspect-[4/3] border border-slate-200">
                  <video ref={videoRef} autoPlay playsInline muted className="w-full h-full object-cover scale-x-[-1]" />
                  <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                    <div className="w-32 h-40 rounded-[999px] border-2 border-emerald-400/90" />
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={bioBusy || !faceCameraReady}
                    onClick={() => void handleEnrollFace()}
                    className="flex-1 py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50 flex items-center justify-center gap-1.5"
                  >
                    <Camera className="w-4 h-4" />
                    <span>{bioBusy ? 'กำลังบันทึก...' : 'สแกนบันทึก Face ID'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      stopCamera();
                      setShowFaceScanner(false);
                    }}
                    className="px-3 py-2.5 rounded-xl bg-white border border-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
                  >
                    ยกเลิก
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={bioBusy}
                  onClick={() => void openFaceScanner()}
                  className="flex-1 py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50 flex items-center justify-center gap-1.5"
                >
                  <ScanFace className="w-4 h-4" />
                  <span>{user.hasFaceId ? 'อัปเดตใบหน้า Face ID' : 'สแกนลงทะเบียน Face ID'}</span>
                </button>

                {user.hasFaceId &&
                  (confirmRemoveFace ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={bioBusy}
                        onClick={() => void handleRemoveFace()}
                        className="px-3 py-2.5 rounded-xl bg-rose-600 text-white text-xs font-bold cursor-pointer"
                      >
                        ยืนยันลบ
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRemoveFace(false)}
                        className="px-2.5 py-2.5 rounded-xl bg-white border border-slate-200 text-slate-600 text-xs font-bold cursor-pointer"
                      >
                        ยกเลิก
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmRemoveFace(true)}
                      className="px-3 py-2.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold cursor-pointer"
                    >
                      ลบ Face ID
                    </button>
                  ))}
              </div>
            )}
          </div>

          {/* Fingerprint / Passkey Card */}
          <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50/70 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-sky-100 text-sky-700">
                  <Fingerprint className="w-5 h-5" />
                </div>
                <div>
                  <h4 className="text-xs sm:text-sm font-bold text-slate-900">ลายนิ้วมือ / Passkey (WebAuthn)</h4>
                  <p className="text-[11px] text-slate-500">
                    {biometricDevices.length > 0
                      ? `ลงทะเบียนแล้ว ${biometricDevices.length} อุปกรณ์`
                      : 'ยังไม่ได้ลงทะเบียนอุปกรณ์'}
                  </p>
                </div>
              </div>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                  biometricDevices.length > 0
                    ? 'bg-sky-50 text-sky-700 border-sky-200'
                    : 'bg-white text-slate-500 border-slate-200'
                }`}
              >
                {biometricDevices.length > 0 ? `${biometricDevices.length} อุปกรณ์` : 'ยังไม่ตั้งค่า'}
              </span>
            </div>

            {biometricDevices.length > 0 && (
              <div className="space-y-1.5 max-h-28 overflow-y-auto">
                {biometricDevices.map((dev) => (
                  <div
                    key={dev.id}
                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-white border border-slate-200 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-bold text-slate-800 truncate">{dev.deviceLabel}</div>
                      <div className="text-[10px] text-slate-500">
                        บันทึกเมื่อ {getThaiDateTime(dev.createdAt).dateStr}
                      </div>
                    </div>
                    {confirmRemoveCredId === dev.id ? (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={bioBusy}
                          onClick={() => void handleRemoveFingerprint(dev.id)}
                          className="px-2 py-1 rounded-lg bg-rose-600 text-white text-[10px] font-bold cursor-pointer"
                        >
                          ลบ
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveCredId(null)}
                          className="px-2 py-1 rounded-lg bg-slate-100 text-slate-600 text-[10px] font-bold cursor-pointer"
                        >
                          ยกเลิก
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmRemoveCredId(dev.id)}
                        aria-label={`ลบ ${dev.deviceLabel}`}
                        className="p-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-600 cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={deviceLabel}
                onChange={(e) => setDeviceLabel(e.target.value)}
                placeholder="ชื่ออุปกรณ์"
                className="flex-1 px-3 py-2 text-xs bg-white border border-slate-200 rounded-xl"
              />
              <button
                type="button"
                disabled={bioBusy || !bioSupport.hasWebAuthn}
                onClick={() => void handleEnrollFingerprint()}
                className="py-2.5 px-4 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50 flex items-center justify-center gap-1.5 shrink-0"
              >
                <Fingerprint className="w-4 h-4" />
                <span>{bioBusy ? 'กำลังบันทึก...' : 'เพิ่มลายนิ้วมือเครื่องนี้'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Personal Link & QR Code Quick Access Card */}
      <div className="bg-white rounded-3xl border border-slate-200 p-5 sm:p-6 shadow-xs">
        <div className="flex flex-col sm:flex-row items-center gap-4">
          <div className="p-2.5 bg-slate-50 rounded-2xl border border-slate-200 shrink-0">
            {personalQrImg ? (
              <img src={personalQrImg} alt="Personal Login QR" className="w-28 h-28 rounded-xl block" />
            ) : (
              <div className="w-28 h-28 flex items-center justify-center text-[11px] text-slate-400">
                กำลังสร้าง QR...
              </div>
            )}
          </div>
          <div className="flex-1 min-w-0 space-y-2 text-center sm:text-left">
            <div className="flex flex-wrap items-center justify-center sm:justify-between gap-2">
              <div className="flex items-center gap-2">
                <QrCode className="w-4 h-4 text-indigo-600 shrink-0" />
                <h3 className="text-sm font-bold text-slate-900">
                  ลิงก์ & QR Code เข้าสู่ระบบส่วนตัวของฉัน (v{tokenVersion})
                </h3>
              </div>
            </div>
            <p className="text-xs text-slate-500">
              บันทึกภาพ QR Code หรือคัดลอกลิงก์ส่วนตัวไว้ใช้สแกนเข้าสู่ระบบได้ทันทีทุกเครื่องโดยไม่ต้องพิมพ์รหัสผ่าน
            </p>
            <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 pt-1">
              <button
                type="button"
                disabled={!personalUrl}
                onClick={() => void handleCopyPersonalUrl()}
                className="px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {copiedPersonalLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedPersonalLink ? 'คัดลอกลิงก์แล้ว' : 'คัดลอกลิงก์ส่วนตัว'}</span>
              </button>
              {personalQrImg && (
                <a
                  href={personalQrImg}
                  download={`smarttime-qr-${user.username}.png`}
                  className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>บันทึกรูป QR</span>
                </a>
              )}
              <button
                type="button"
                disabled={rotatingLink}
                onClick={() => void handleRotateMyLink()}
                className="px-3 py-2 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${rotatingLink ? 'animate-spin' : ''}`} />
                <span>{rotatingLink ? 'กำลังสร้างใหม่...' : 'ออกลิงก์/QR ใหม่ (ยกเลิกอันเดิม)'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Profile Edit Form */}
        <form
          onSubmit={handleSaveProfile}
          className="lg:col-span-6 bg-white rounded-3xl border border-slate-200 p-5 sm:p-6 shadow-xs space-y-4"
        >
          <div className="flex items-center gap-2.5 border-b border-slate-100 pb-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center">
              <UserCog className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-bold text-slate-900">แก้ไขข้อมูลส่วนตัว (Cloud Sync)</h3>
              <p className="text-[11px] text-slate-500">ข้อมูลทั้งหมดบันทึกตรงเข้าฐานข้อมูลกลางและแสดงต่อผู้ดูแลระบบทันที</p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 p-3 rounded-2xl bg-slate-50 border border-slate-100 text-xs">
            <div>
              <span className="text-[10px] text-slate-400 block">รหัสบุคลากร / สิทธิ์</span>
              <span className="font-bold text-slate-800 flex items-center gap-1">
                <Shield className="w-3.5 h-3.5 text-indigo-600" />
                {user.employeeCode} ({getRoleLabelThai(user.role)})
              </span>
            </div>
            <div>
              <span className="text-[10px] text-slate-400 block">สังกัด / แผนก</span>
              <span className="font-bold text-slate-800">{user.departmentName}</span>
            </div>
            <div>
              <span className="text-[10px] text-slate-400 block">วันที่เริ่มงาน</span>
              <span className="font-mono text-slate-700 flex items-center gap-1">
                <Calendar className="w-3 h-3 text-slate-400" /> {user.startDate || '-'}
              </span>
            </div>
            <div>
              <span className="text-[10px] text-slate-400 block">วันหมดอายุสมาชิก</span>
              <span className="font-mono text-slate-700">{user.membershipExpiryDate || 'ไม่มีกำหนด'}</span>
            </div>
          </div>

          <div className="space-y-3 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">ชื่อ-นามสกุล *</label>
              <input
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                required
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">เบอร์โทรศัพท์</label>
                <input
                  type="tel"
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                  placeholder="08X-XXX-XXXX"
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">ตำแหน่ง</label>
                <input
                  type="text"
                  value={position}
                  onChange={(e) => setPosition(e.target.value)}
                  className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            </div>

            <div className="pt-2 border-t border-slate-100 space-y-2.5">
              <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-700">
                <Lock className="w-3.5 h-3.5 text-slate-500" />
                เปลี่ยนรหัสผ่าน (เว้นว่างไว้หากไม่ต้องการเปลี่ยน)
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="รหัสผ่านปัจจุบัน"
                  className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <input
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="รหัสผ่านใหม่ (อย่างน้อย 4 ตัว)"
                  className="w-full px-3.5 py-2 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            </div>
          </div>

          {user.lastLoginAt && (
            <div className="text-[11px] text-slate-500 bg-slate-50 rounded-xl p-2.5 flex items-center gap-2">
              <Laptop className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <span>
                เข้าสู่ระบบล่าสุด: {getThaiDateTime(user.lastLoginAt).formattedDateTime} • IP: {user.lastLoginIp || '-'}
              </span>
            </div>
          )}

          <button
            type="submit"
            disabled={savingProfile}
            className="w-full py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-50"
          >
            <Save className="w-4 h-4" />
            {savingProfile ? 'กำลังบันทึกข้อมูลเข้าสู่ระบบกลาง...' : 'บันทึกข้อมูลส่วนตัว'}
          </button>
        </form>

        {/* Right: Document Upload & List */}
        <div className="lg:col-span-6 bg-white rounded-3xl border border-slate-200 p-5 sm:p-6 shadow-xs space-y-4">
          <div className="flex items-center gap-2.5 border-b border-slate-100 pb-3">
            <div className="w-9 h-9 rounded-xl bg-sky-600 text-white flex items-center justify-center">
              <FileText className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-bold text-slate-900">เอกสารส่วนตัว & ใบรับรอง ({documents.length}/12)</h3>
              <p className="text-[11px] text-slate-500">รองรับไฟล์รูปภาพ JPG, PNG, WEBP และเอกสาร PDF (ไม่เกิน 1.8 MB/ไฟล์)</p>
            </div>
          </div>

          <div className="bg-slate-50 border border-dashed border-slate-300 rounded-2xl p-4 space-y-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">หมวดหมู่เอกสาร</label>
              <select
                value={docCategory}
                onChange={(e) => setDocCategory(e.target.value as UserDocument['category'])}
                className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-xl"
              >
                {DOC_CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>

            <label className="w-full py-3 px-4 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition">
              <Upload className="w-4 h-4" />
              {uploadingDoc ? 'กำลังอัปโหลดเอกสาร...' : 'เลือกไฟล์เพื่ออัปโหลดเข้า Cloud Database'}
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                disabled={uploadingDoc}
                onChange={handleFileUpload}
                className="hidden"
              />
            </label>
          </div>

          <div className="space-y-2 max-h-[340px] overflow-y-auto pr-1">
            {documents.length === 0 ? (
              <div className="text-center py-8 text-xs text-slate-400">
                ยังไม่มีเอกสารที่อัปโหลด
              </div>
            ) : (
              documents.map((doc) => (
                <div
                  key={doc.id}
                  className="flex items-center justify-between gap-2.5 p-3 rounded-2xl border border-slate-200 bg-slate-50/70"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-800 truncate">{doc.name}</div>
                    <div className="text-[11px] text-slate-500">
                      {DOC_CATEGORIES.find((c) => c.value === doc.category)?.label || 'เอกสาร'} •{' '}
                      {Math.max(1, Math.round(doc.sizeBytes / 1024))} KB
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => setPreviewDoc(doc)}
                      className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5" /> ดู
                    </button>
                    <a
                      href={doc.dataUrl}
                      download={doc.name}
                      className="px-2.5 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-[11px] font-semibold flex items-center gap-1"
                    >
                      <Download className="w-3.5 h-3.5" />
                    </a>
                    <button
                      type="button"
                      disabled={deletingDocId === doc.id}
                      onClick={() => handleDeleteDoc(doc.id)}
                      className="p-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-600 cursor-pointer disabled:opacity-50"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          {previewDoc && (
            <div className="p-3 rounded-2xl border border-slate-200 bg-slate-50 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-800 truncate">{previewDoc.name}</span>
                <button
                  type="button"
                  onClick={() => setPreviewDoc(null)}
                  className="p-1 rounded-lg hover:bg-slate-200 text-slate-500 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              {previewDoc.mimeType.startsWith('image/') ? (
                <img
                  src={previewDoc.dataUrl}
                  alt={previewDoc.name}
                  className="max-h-64 mx-auto rounded-xl border border-slate-200"
                />
              ) : (
                <iframe
                  title={previewDoc.name}
                  src={previewDoc.dataUrl}
                  className="w-full h-64 rounded-xl border border-slate-200"
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
