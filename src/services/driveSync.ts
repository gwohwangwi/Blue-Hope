import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const BACKUP_FILE_NAME = 'blue-hope-progress.json';

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

const driveProvider = new GoogleAuthProvider();
driveProvider.addScope(DRIVE_SCOPE);
driveProvider.setCustomParameters({ prompt: 'select_account' });

const userIdentityProvider = new GoogleAuthProvider();
userIdentityProvider.setCustomParameters({ prompt: 'select_account' });

let isSigningIn = false;
// Keep the OAuth access token strictly in memory (never in localStorage/sessionStorage).
let cachedAccessToken: string | null = null;
let cachedBackupFileId: string | null = null;

export interface AuthUserSummary {
  uid: string;
  email: string;
  name: string;
  photoURL: string | null;
}

export interface DriveBackupMeta {
  id: string;
  name: string;
  modifiedTime?: string;
  size?: string;
}

export interface DriveBackupEnvelope {
  app: 'blue-hope-locket';
  version: 1;
  savedAt: number;
  state: Record<string, unknown>;
}

export function summarizeUser(user: User | null): AuthUserSummary | null {
  if (!user || !user.email) return null;
  return {
    uid: user.uid,
    email: user.email,
    name: user.displayName || user.email.split('@')[0] || 'Bạn',
    photoURL: user.photoURL || null,
  };
}

export function getCachedAccessToken(): string | null {
  return cachedAccessToken;
}

export function clearCachedAccessToken(): void {
  cachedAccessToken = null;
}

export function getCachedBackupFileId(): string | null {
  return cachedBackupFileId;
}

export function initAuthListener(
  onUpdate: (info: { user: AuthUserSummary | null; hasToken: boolean }) => void
): () => void {
  return onAuthStateChanged(auth, (user) => {
    if (user) {
      if (!cachedAccessToken && !isSigningIn) {
        onUpdate({ user: summarizeUser(user), hasToken: false });
      } else if (cachedAccessToken) {
        onUpdate({ user: summarizeUser(user), hasToken: true });
      }
    } else {
      cachedAccessToken = null;
      cachedBackupFileId = null;
      onUpdate({ user: null, hasToken: false });
    }
  });
}

// Identity-only Google Sign-In for regular users (never requests access to user's Google Drive).
export async function googleUserSignIn(): Promise<{ user: AuthUserSummary }> {
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, userIdentityProvider);
    const summary = summarizeUser(result.user);
    if (!summary) {
      throw new Error('Tài khoản Google không có địa chỉ email hợp lệ.');
    }
    cachedAccessToken = null;
    cachedBackupFileId = null;
    return { user: summary };
  } finally {
    isSigningIn = false;
  }
}

// Developer-only Google Drive connection (requests drive.file only for the owner's Drive).
export async function googleSignIn(): Promise<{
  user: AuthUserSummary;
  accessToken: string;
}> {
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, driveProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Không lấy được quyền truy cập Google Drive.');
    }
    cachedAccessToken = credential.accessToken;
    const summary = summarizeUser(result.user);
    if (!summary) {
      throw new Error('Tài khoản Google không có địa chỉ email hợp lệ.');
    }
    return { user: summary, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export async function googleSignOut(): Promise<void> {
  cachedAccessToken = null;
  cachedBackupFileId = null;
  await signOut(auth);
}

class DriveAuthError extends Error {
  status = 401;
  constructor(message = 'Phiên kết nối Google Drive đã hết hạn. Vui lòng kết nối lại.') {
    super(message);
    this.name = 'DriveAuthError';
  }
}

export function isDriveAuthError(err: unknown): boolean {
  return err instanceof DriveAuthError || (err as { status?: number })?.status === 401;
}

async function driveFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (!cachedAccessToken) {
    throw new DriveAuthError('Chưa kết nối Google Drive.');
  }
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${cachedAccessToken}`);
  const res = await fetch(url, { ...init, headers });
  if (res.status === 401) {
    cachedAccessToken = null;
    throw new DriveAuthError();
  }
  return res;
}

export async function findDriveBackup(): Promise<DriveBackupMeta | null> {
  const q = encodeURIComponent(
    `name = '${BACKUP_FILE_NAME}' and trashed = false`
  );
  const fields = encodeURIComponent('files(id,name,modifiedTime,size)');
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=5&orderBy=modifiedTime%20desc&fields=${fields}`
  );
  if (!res.ok) {
    throw new Error(`Không thể tìm bản sao lưu trên Drive (${res.status}).`);
  }
  const data = (await res.json()) as { files?: DriveBackupMeta[] };
  const file = Array.isArray(data.files) && data.files.length > 0 ? data.files[0] : null;
  cachedBackupFileId = file?.id ?? null;
  return file;
}

export async function readDriveBackup(fileId: string): Promise<DriveBackupEnvelope> {
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`
  );
  if (!res.ok) {
    throw new Error(`Không thể tải bản sao lưu từ Drive (${res.status}).`);
  }
  const raw = (await res.json()) as DriveBackupEnvelope;
  if (!raw || typeof raw !== 'object' || !raw.state) {
    throw new Error('Tệp sao lưu trên Drive không đúng định dạng.');
  }
  return raw;
}

export async function saveDriveBackup(
  stateData: Record<string, unknown>
): Promise<DriveBackupMeta> {
  if (!cachedBackupFileId) {
    const existing = await findDriveBackup();
    cachedBackupFileId = existing?.id ?? null;
  }

  const envelope: DriveBackupEnvelope = {
    app: 'blue-hope-locket',
    version: 1,
    savedAt: Date.now(),
    state: stateData,
  };

  const metadata: Record<string, unknown> = cachedBackupFileId
    ? { name: BACKUP_FILE_NAME, mimeType: 'application/json' }
    : { name: BACKUP_FILE_NAME, mimeType: 'application/json' };

  const boundary = `bh_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(envelope)}\r\n` +
    `--${boundary}--`;

  const url = cachedBackupFileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(cachedBackupFileId)}?uploadType=multipart&fields=id,name,modifiedTime,size`
    : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime,size`;

  const method = cachedBackupFileId ? 'PATCH' : 'POST';

  const res = await driveFetch(url, {
    method,
    headers: {
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (res.status === 404 && cachedBackupFileId) {
      // File was deleted externally on Drive; recreate once
      cachedBackupFileId = null;
      return saveDriveBackup(stateData);
    }
    throw new Error(`Không thể lưu lên Google Drive (${res.status}): ${errText.slice(0, 120)}`);
  }

  const saved = (await res.json()) as DriveBackupMeta;
  cachedBackupFileId = saved.id;
  return saved;
}

export async function deleteDriveBackup(): Promise<boolean> {
  let fileId = cachedBackupFileId;
  if (!fileId) {
    const found = await findDriveBackup();
    fileId = found?.id ?? null;
  }
  if (!fileId) return false;
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
    { method: 'DELETE' }
  );
  if (!res.ok && res.status !== 404) {
    throw new Error(`Không thể xóa bản sao lưu trên Drive (${res.status}).`);
  }
  cachedBackupFileId = null;
  return true;
}

export interface DriveStorageQuota {
  limitBytes: number | null;
  usageBytes: number;
  usageInDriveBytes: number;
}

export async function getDriveStorageQuota(): Promise<DriveStorageQuota> {
  const res = await driveFetch(
    'https://www.googleapis.com/drive/v3/about?fields=storageQuota'
  );
  if (!res.ok) {
    throw new Error(`Không thể kiểm tra dung lượng Google Drive (${res.status}).`);
  }
  const data = (await res.json()) as {
    storageQuota?: {
      limit?: string;
      usage?: string;
      usageInDrive?: string;
    };
  };
  const sq = data.storageQuota || {};
  return {
    limitBytes: sq.limit ? Number(sq.limit) : null,
    usageBytes: Number(sq.usage || 0),
    usageInDriveBytes: Number(sq.usageInDrive || 0),
  };
}
