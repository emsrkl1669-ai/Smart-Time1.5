export interface BiometricSupportStatus {
  hasCamera: boolean;
  hasWebAuthn: boolean;
  hasPlatformAuthenticator: boolean;
  isSecureContext: boolean;
  isEmbeddedIframe: boolean;
}

export interface FaceExtractionResult {
  descriptor: number[];
  brightness: number;
  contrast: number;
  edgeEnergy: number;
  faceDetected: boolean;
  qualityOk: boolean;
  qualityReason?: string;
}

export interface FaceCaptureSequenceResult {
  descriptor: number[];
  descriptors: number[][];
  livenessScore: number;
  faceDetected: boolean;
}

export function bufferToBase64Url(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlToUint8Array(base64url: string): Uint8Array<ArrayBuffer> {
  const normalized = String(base64url || '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function getFriendlyDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Web Browser';
  const ua = navigator.userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone (Face ID / Touch ID)';
  if (/iPad/i.test(ua)) return 'iPad (Face ID / Touch ID)';
  if (/Android/i.test(ua)) return 'Android (ลายนิ้วมือ / ใบหน้า)';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac (Touch ID)';
  if (/Windows/i.test(ua)) return 'Windows Hello';
  return 'Web Browser';
}

export async function checkBiometricSupport(): Promise<BiometricSupportStatus> {
  const hasCamera = Boolean(typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia);
  const hasWebAuthn = Boolean(typeof window !== 'undefined' && typeof window.PublicKeyCredential !== 'undefined');
  const isSecureContext = Boolean(typeof window !== 'undefined' && window.isSecureContext);
  let isEmbeddedIframe = false;
  try {
    isEmbeddedIframe = typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    isEmbeddedIframe = true;
  }

  let hasPlatformAuthenticator = false;
  if (hasWebAuthn && typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
    try {
      hasPlatformAuthenticator = await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch {
      hasPlatformAuthenticator = false;
    }
  }

  return {
    hasCamera,
    hasWebAuthn,
    hasPlatformAuthenticator,
    isSecureContext,
    isEmbeddedIframe,
  };
}

function normalizeVectorL2(vec: number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq) || 1;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

export async function extractFaceFeatureFromVideo(videoEl: HTMLVideoElement): Promise<FaceExtractionResult> {
  if (!videoEl || videoEl.readyState < 2 || videoEl.videoWidth < 120 || videoEl.videoHeight < 120) {
    throw new Error('กล้องยังไม่พร้อมใช้งาน กรุณารอสักครู่แล้วลองใหม่');
  }

  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;

  // Default centered portrait-friendly crop
  let sx = vw * 0.2;
  let sy = vh * 0.1;
  let sw = vw * 0.6;
  let sh = vh * 0.8;
  let faceDetected = false;

  // Use native Chromium FaceDetector when supported for tight facial bounding box
  try {
    const FaceDetectorCtor = (window as any).FaceDetector;
    if (typeof FaceDetectorCtor === 'function') {
      const detector = new FaceDetectorCtor({ fastMode: true, maxDetectedFaces: 2 });
      const faces = await detector.detect(videoEl);
      if (Array.isArray(faces) && faces.length > 0 && faces[0].boundingBox) {
        const box = faces[0].boundingBox;
        if (box.width >= 40 && box.height >= 40) {
          const padX = box.width * 0.12;
          const padY = box.height * 0.12;
          sx = Math.max(0, box.x - padX);
          sy = Math.max(0, box.y - padY);
          sw = Math.min(vw - sx, box.width + padX * 2);
          sh = Math.min(vh - sy, box.height + padY * 2);
          faceDetected = true;
        }
      }
    }
  } catch {
    // Graceful fallback to centered ROI crop
  }

  const gridN = 64;
  const canvas = document.createElement('canvas');
  canvas.width = gridN;
  canvas.height = gridN;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('เบราว์เซอร์ไม่รองรับการประมวลผลภาพกล้อง');
  }

  // Mirror horizontally to align selfie orientation cleanly
  ctx.save();
  ctx.translate(gridN, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, gridN, gridN);
  ctx.restore();

  const imgData = ctx.getImageData(0, 0, gridN, gridN).data;
  const gray = new Float32Array(gridN * gridN);
  let sum = 0;
  for (let i = 0; i < gridN * gridN; i++) {
    const r = imgData[i * 4];
    const g = imgData[i * 4 + 1];
    const b = imgData[i * 4 + 2];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    gray[i] = y;
    sum += y;
  }

  const mean = sum / (gridN * gridN);
  let varSum = 0;
  for (let i = 0; i < gray.length; i++) {
    const d = gray[i] - mean;
    varSum += d * d;
  }
  const contrast = Math.sqrt(varSum / gray.length);

  // Compute Sobel gradient energy across 64x64 patch
  const sobel = new Float32Array(gridN * gridN);
  let edgeSum = 0;
  for (let y = 1; y < gridN - 1; y++) {
    for (let x = 1; x < gridN - 1; x++) {
      const idx = y * gridN + x;
      const gx =
        -gray[idx - gridN - 1] +
        gray[idx - gridN + 1] -
        2 * gray[idx - 1] +
        2 * gray[idx + 1] -
        gray[idx + gridN - 1] +
        gray[idx + gridN + 1];
      const gy =
        -gray[idx - gridN - 1] -
        2 * gray[idx - gridN] -
        gray[idx - gridN + 1] +
        gray[idx + gridN - 1] +
        2 * gray[idx + gridN] +
        gray[idx + gridN + 1];
      const mag = Math.sqrt(gx * gx + gy * gy);
      sobel[idx] = mag;
      edgeSum += mag;
    }
  }
  const edgeEnergy = edgeSum / ((gridN - 2) * (gridN - 2));

  // Build 128-dim feature vector: 8x8 mean-centered grayscale blocks + 8x8 Sobel gradient contour blocks
  const blockSize = 8;
  const lumBlocks: number[] = [];
  const edgeBlocks: number[] = [];
  const safeContrast = Math.max(contrast, 8);

  for (let by = 0; by < 8; by++) {
    for (let bx = 0; bx < 8; bx++) {
      let lumAcc = 0;
      let edgeAcc = 0;
      for (let py = 0; py < blockSize; py++) {
        for (let px = 0; px < blockSize; px++) {
          const gyIdx = (by * blockSize + py) * gridN + (bx * blockSize + px);
          lumAcc += (gray[gyIdx] - mean) / safeContrast;
          edgeAcc += sobel[gyIdx] / (safeContrast * 3);
        }
      }
      lumBlocks.push(lumAcc / (blockSize * blockSize));
      edgeBlocks.push(edgeAcc / (blockSize * blockSize));
    }
  }

  const descriptor = normalizeVectorL2([...lumBlocks, ...edgeBlocks]);

  let qualityOk = true;
  let qualityReason: string | undefined;
  if (mean < 32) {
    qualityOk = false;
    qualityReason = 'แสงมืดเกินไป กรุณาเปิดไฟหรือหันหน้าเข้าหาแสง';
  } else if (mean > 235) {
    qualityOk = false;
    qualityReason = 'แสงสว่างจ้าเกินไป กรุณาหลีกเลี่ยงการย้อนแสง';
  } else if (contrast < 12 || edgeEnergy < 10) {
    qualityOk = false;
    qualityReason = 'ไม่พบรายละเอียดใบหน้าที่ชัดเจน กรุณาขยับใบหน้าให้อยู่ในกรอบกล้อง';
  }

  return {
    descriptor,
    brightness: Number(mean.toFixed(1)),
    contrast: Number(contrast.toFixed(1)),
    edgeEnergy: Number(edgeEnergy.toFixed(1)),
    faceDetected,
    qualityOk,
    qualityReason,
  };
}

export async function captureLiveFaceFrames(
  videoEl: HTMLVideoElement,
  frameCount = 3,
  delayMs = 180
): Promise<FaceCaptureSequenceResult> {
  const frames: FaceExtractionResult[] = [];
  for (let i = 0; i < frameCount; i++) {
    const frame = await extractFaceFeatureFromVideo(videoEl);
    if (!frame.qualityOk) {
      throw new Error(frame.qualityReason || 'ภาพใบหน้าไม่ชัดเจน กรุณาลองใหม่');
    }
    frames.push(frame);
    if (i < frameCount - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  // Measure micro-variation across consecutive camera frames plus texture richness
  let frameDelta = 0;
  for (let i = 1; i < frames.length; i++) {
    let diff = 0;
    for (let d = 0; d < frames[i].descriptor.length; d++) {
      diff += Math.abs(frames[i].descriptor[d] - frames[i - 1].descriptor[d]);
    }
    frameDelta += diff;
  }
  const avgDelta = frames.length > 1 ? frameDelta / (frames.length - 1) : 0.05;
  const avgTexture = frames.reduce((acc, f) => acc + f.edgeEnergy, 0) / frames.length;
  // Combine live sensor micro-change + natural facial depth texture into [0.15, 0.99]
  const rawLiveness = Math.min(0.99, Math.max(0.18, avgDelta * 0.8 + Math.min(0.45, avgTexture / 120)));

  const descriptors = frames.map((f) => f.descriptor);
  const sum = new Array<number>(descriptors[0].length).fill(0);
  for (const vec of descriptors) {
    for (let i = 0; i < vec.length; i++) {
      sum[i] += vec[i];
    }
  }

  return {
    descriptor: normalizeVectorL2(sum),
    descriptors,
    livenessScore: Number(rawLiveness.toFixed(3)),
    faceDetected: frames.some((f) => f.faceDetected),
  };
}

function mapWebAuthnError(err: any, action: 'register' | 'login'): Error {
  const name = String(err?.name || '');
  const msg = String(err?.message || '');
  if (name === 'SecurityError' || /Permissions-Policy|publickey-credentials|origin|domain/i.test(msg)) {
    return new Error(
      'เบราว์เซอร์จำกัดการเข้าถึงสแกนลายนิ้วมือในกรอบหน้าต่างฝัง (Iframe) กรุณาเปิดแอปในแท็บใหม่ หรือใช้ Face ID / รหัสผ่าน'
    );
  }
  if (name === 'NotAllowedError') {
    return new Error(
      action === 'register'
        ? 'ยกเลิกหรือหมดเวลาลงทะเบียนลายนิ้วมือ / Passkey กรุณาลองใหม่อีกครั้ง'
        : 'ยกเลิกหรือหมดเวลายืนยันลายนิ้วมือ / Passkey กรุณาลองใหม่อีกครั้ง'
    );
  }
  if (name === 'InvalidStateError') {
    return new Error('อุปกรณ์นี้ได้ลงทะเบียนลายนิ้วมือ / Passkey กับบัญชีนี้ไว้แล้ว สามารถใช้เข้าสู่ระบบได้ทันที');
  }
  if (name === 'NotSupportedError') {
    return new Error('อุปกรณ์หรือเบราว์เซอร์นี้ยังไม่รองรับ WebAuthn ลายนิ้วมือ กรุณาใช้ Face ID หรือรหัสผ่าน');
  }
  return new Error(msg || 'ไม่สามารถเชื่อมต่อระบบสแกนลายนิ้วมือของอุปกรณ์ได้');
}

export async function registerPlatformFingerprint(optionsFromServer: any) {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials?.create) {
    throw new Error('เบราว์เซอร์นี้ไม่รองรับการสแกนลายนิ้วมือ / Passkey กรุณาใช้ Chrome, Safari, Edge เวอร์ชันล่าสุด');
  }

  try {
    const publicKey: PublicKeyCredentialCreationOptions = {
      challenge: base64UrlToUint8Array(optionsFromServer.challenge),
      rp: optionsFromServer.rp,
      user: {
        id: base64UrlToUint8Array(optionsFromServer.user.id),
        name: optionsFromServer.user.name,
        displayName: optionsFromServer.user.displayName,
      },
      pubKeyCredParams: optionsFromServer.pubKeyCredParams || [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: optionsFromServer.authenticatorSelection || {
        authenticatorAttachment: 'platform',
        residentKey: 'preferred',
        userVerification: 'required',
      },
      excludeCredentials: Array.isArray(optionsFromServer.excludeCredentials)
        ? optionsFromServer.excludeCredentials.map((c: any) => ({
            id: base64UrlToUint8Array(c.id),
            type: 'public-key' as const,
            transports: c.transports,
          }))
        : [],
      timeout: optionsFromServer.timeout || 60000,
      attestation: 'none',
    };

    const credential = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
    if (!credential) {
      throw new Error('ไม่ได้รับข้อมูลยืนยันจากตัวสแกนลายนิ้วมือ');
    }

    const response = credential.response as AuthenticatorAttestationResponse;
    let publicKeySpkiBase64: string | undefined;
    let publicKeyAlgorithm: number | undefined;
    try {
      const spkiBuf = (response as any).getPublicKey?.();
      if (spkiBuf) {
        publicKeySpkiBase64 = arrayBufferToBase64(spkiBuf);
      }
      publicKeyAlgorithm = (response as any).getPublicKeyAlgorithm?.();
    } catch {}

    let transports: string[] = ['internal'];
    try {
      const t = (response as any).getTransports?.();
      if (Array.isArray(t) && t.length > 0) transports = t;
    } catch {}

    return {
      credentialId: credential.id || bufferToBase64Url(credential.rawId),
      rawId: bufferToBase64Url(credential.rawId),
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      attestationObject: bufferToBase64Url(response.attestationObject),
      publicKeySpkiBase64,
      publicKeyAlgorithm,
      transports,
      deviceLabel: getFriendlyDeviceLabel(),
    };
  } catch (err) {
    throw mapWebAuthnError(err, 'register');
  }
}

export async function authenticatePlatformFingerprint(optionsFromServer: any) {
  if (typeof window === 'undefined' || !window.PublicKeyCredential || !navigator.credentials?.get) {
    throw new Error('เบราว์เซอร์นี้ไม่รองรับการสแกนลายนิ้วมือ / Passkey กรุณาใช้ Chrome, Safari, Edge เวอร์ชันล่าสุด');
  }

  try {
    const publicKey: PublicKeyCredentialRequestOptions = {
      challenge: base64UrlToUint8Array(optionsFromServer.challenge),
      rpId: optionsFromServer.rpId,
      allowCredentials: Array.isArray(optionsFromServer.allowCredentials)
        ? optionsFromServer.allowCredentials.map((c: any) => ({
            id: base64UrlToUint8Array(c.id),
            type: 'public-key' as const,
            transports: c.transports,
          }))
        : [],
      userVerification: optionsFromServer.userVerification || 'required',
      timeout: optionsFromServer.timeout || 60000,
    };

    const assertion = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
    if (!assertion) {
      throw new Error('ไม่ได้รับการยืนยันจากตัวสแกนลายนิ้วมือ');
    }

    const response = assertion.response as AuthenticatorAssertionResponse;
    return {
      credentialId: assertion.id || bufferToBase64Url(assertion.rawId),
      rawId: bufferToBase64Url(assertion.rawId),
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      authenticatorData: bufferToBase64Url(response.authenticatorData),
      signature: bufferToBase64Url(response.signature),
      userHandle: response.userHandle ? bufferToBase64Url(response.userHandle) : undefined,
    };
  } catch (err) {
    throw mapWebAuthnError(err, 'login');
  }
}
