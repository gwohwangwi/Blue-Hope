import { useCallback, useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { DEFAULT_CHARACTERS, mergeCharacterProfile } from './shared/storyData.ts';
import type {
  CharacterEditableFields,
  CharacterProfile,
  ChatMessage,
  TimelineId,
} from './shared/types.ts';
import { ApiHubView } from './components/ApiHubView.tsx';
import { ChatWorkspace } from './components/ChatWorkspace.tsx';
import { LibraryView } from './components/LibraryView.tsx';
import {
  clearCachedAccessToken,
  deleteDriveBackup,
  findDriveBackup,
  getCachedAccessToken,
  getDriveStorageQuota,
  googleSignIn,
  googleSignOut,
  googleUserSignIn,
  initAuthListener,
  isDriveAuthError,
  readDriveBackup,
  saveDriveBackup,
  type AuthUserSummary,
} from './services/driveSync.ts';

const DRIVE_LINK_META_KEY = 'bh_drive_link_v1';

interface PersistedDriveLink {
  linked: boolean;
  email: string;
  name: string;
  photoURL: string | null;
  linkedAt: number;
  lastSyncedAt: number | null;
  backupModifiedTime: string | null;
}

function loadDriveLinkMeta(): PersistedDriveLink | null {
  try {
    const raw = localStorage.getItem(DRIVE_LINK_META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedDriveLink>;
    if (!parsed || !parsed.linked || !parsed.email) return null;
    return {
      linked: true,
      email: String(parsed.email),
      name: String(parsed.name || parsed.email),
      photoURL: parsed.photoURL ? String(parsed.photoURL) : null,
      linkedAt: Number(parsed.linkedAt) || Date.now(),
      lastSyncedAt: parsed.lastSyncedAt ? Number(parsed.lastSyncedAt) : null,
      backupModifiedTime: parsed.backupModifiedTime ? String(parsed.backupModifiedTime) : null,
    };
  } catch {
    return null;
  }
}

function saveDriveLinkMeta(meta: PersistedDriveLink | null): void {
  try {
    if (!meta) localStorage.removeItem(DRIVE_LINK_META_KEY);
    else localStorage.setItem(DRIVE_LINK_META_KEY, JSON.stringify(meta));
  } catch {
    // Ignore storage quota errors
  }
}

type ViewMode = 'chat' | 'library' | 'api';

const STORAGE_MESSAGES_KEY = 'bluehope_messages_v1';
const STORAGE_OVERRIDES_KEY = 'bluehope_overrides_v1';
const STORAGE_PERSONA_KEY = 'bluehope_user_persona_v1';

function nowTimeLabel(): string {
  return new Date().toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function makeThreadKey(charId: string, timeline: TimelineId): string {
  return `${charId}::${timeline}`;
}

function buildInitialGreeting(
  char: CharacterProfile,
  timeline: TimelineId
): ChatMessage {
  const greeting =
    char.timelineNotes[timeline]?.sampleGreeting ||
    `Chào cậu, mình là ${char.displayName}.`;
  return {
    id: `greet-${char.id}-${timeline}`,
    role: 'assistant',
    text: greeting,
    timestamp: nowTimeLabel(),
    timeline,
  };
}

function loadLocalOverrides(): Record<string, Partial<CharacterEditableFields>> {
  try {
    const raw = localStorage.getItem(STORAGE_OVERRIDES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveLocalOverrides(
  map: Record<string, Partial<CharacterEditableFields>>
) {
  try {
    localStorage.setItem(STORAGE_OVERRIDES_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

export default function App() {
  const [view, setView] = useState<ViewMode>('chat');
  const [characters, setCharacters] = useState<CharacterProfile[]>(() => {
    const local = loadLocalOverrides();
    return DEFAULT_CHARACTERS.map((base) =>
      local[base.id]
        ? { ...mergeCharacterProfile(base, local[base.id]), isCustomized: true }
        : base
    );
  });
  const [selectedId, setSelectedId] = useState<string>('jinie');
  const [isStudioMode] = useState<boolean>(() => {
    try {
      return new URLSearchParams(window.location.search).get('studio') === '1';
    } catch {
      return false;
    }
  });
  const [timeline, setTimeline] = useState<TimelineId>('jeju');
  const [userPersona, setUserPersona] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_PERSONA_KEY) || '';
    } catch {
      return '';
    }
  });
  const [threads, setThreads] = useState<Record<string, ChatMessage[]>>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_MESSAGES_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {
      // Ignore parse failures
    }
    return {};
  });
  const [sending, setSending] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [lastFailedMessage, setLastFailedMessage] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const authStateRef = useRef<{
    user: AuthUserSummary | null;
    hasToken: boolean;
    linked: boolean;
    linkedUser: AuthUserSummary | null;
    lastSyncedAt: number | null;
    backupModifiedTime: string | null;
  }>((() => {
    const saved = loadDriveLinkMeta();
    return {
      user: saved ? { uid: '', email: saved.email, name: saved.name, photoURL: saved.photoURL } : null,
      hasToken: false,
      linked: Boolean(saved?.linked),
      linkedUser: saved ? { uid: '', email: saved.email, name: saved.name, photoURL: saved.photoURL } : null,
      lastSyncedAt: saved?.lastSyncedAt ?? null,
      backupModifiedTime: saved?.backupModifiedTime ?? null,
    };
  })());

  const postToFrame = useCallback((type: string, payload: Record<string, unknown> = {}) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ type, ...payload }, window.location.origin);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  // Listen to Firebase Auth state & bridge Google Drive backup ops with iframe
  useEffect(() => {
    if (isStudioMode) return;
    const persistLink = () => {
      const ref = authStateRef.current;
      if (ref.linked && (ref.linkedUser || ref.user)) {
        const u = ref.linkedUser || ref.user!;
        saveDriveLinkMeta({
          linked: true,
          email: u.email,
          name: u.name,
          photoURL: u.photoURL || null,
          linkedAt: Date.now(),
          lastSyncedAt: ref.lastSyncedAt,
          backupModifiedTime: ref.backupModifiedTime,
        });
      }
    };

    const emitAuthState = () => {
      const ref = authStateRef.current;
      postToFrame('bh:auth-state', {
        user: ref.user || ref.linkedUser,
        hasToken: ref.hasToken,
        linked: ref.linked,
        linkedUser: ref.linkedUser,
        lastSyncedAt: ref.lastSyncedAt,
        backupModifiedTime: ref.backupModifiedTime,
      });
    };

    const ensureTokenForUserAction = async (allowPopup: boolean): Promise<boolean> => {
      if (getCachedAccessToken()) {
        authStateRef.current.hasToken = true;
        return true;
      }
      if (!allowPopup) return false;
      const { user } = await googleSignIn();
      authStateRef.current.user = user;
      authStateRef.current.linked = true;
      authStateRef.current.linkedUser = user;
      authStateRef.current.hasToken = true;
      persistLink();
      return true;
    };

    const unsub = initAuthListener(({ user, hasToken }) => {
      authStateRef.current.user = user || authStateRef.current.linkedUser;
      authStateRef.current.hasToken = hasToken;
      if (!user && !authStateRef.current.linked) {
        authStateRef.current.lastSyncedAt = null;
        authStateRef.current.backupModifiedTime = null;
      }
      emitAuthState();
    });

    const onMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      const msg = event.data as { type?: string; state?: Record<string, unknown>; silent?: boolean; force?: boolean } | null;
      if (!msg || typeof msg.type !== 'string') return;

      try {
        if (msg.type === 'bh:ready') {
          emitAuthState();
          return;
        }

        if (msg.type === 'bh:google-user-signin') {
          const { user } = await googleUserSignIn();
          authStateRef.current.user = user;
          authStateRef.current.hasToken = false;
          postToFrame('bh:user-auth-success', { user });
          return;
        }

        if (msg.type === 'bh:google-signin') {
          postToFrame('bh:drive-status', { status: 'signing-in' });
          const { user } = await googleSignIn();
          authStateRef.current.user = user;
          authStateRef.current.linked = true;
          authStateRef.current.linkedUser = user;
          authStateRef.current.hasToken = true;
          postToFrame('bh:drive-status', { status: 'checking' });
          const meta = await findDriveBackup();
          let backup = null;
          if (meta) {
            authStateRef.current.backupModifiedTime = meta.modifiedTime || null;
            backup = await readDriveBackup(meta.id);
          } else {
            authStateRef.current.backupModifiedTime = null;
          }
          persistLink();
          let quota = null;
          try {
            quota = await getDriveStorageQuota();
          } catch {
            quota = null;
          }
          postToFrame('bh:auth-success', {
            user,
            hasToken: true,
            linked: true,
            backupMeta: meta,
            backup,
            quota,
          });
          return;
        }

        if (msg.type === 'bh:drive-disconnect') {
          clearCachedAccessToken();
          saveDriveLinkMeta(null);
          authStateRef.current.hasToken = false;
          authStateRef.current.linked = false;
          authStateRef.current.linkedUser = null;
          authStateRef.current.lastSyncedAt = null;
          authStateRef.current.backupModifiedTime = null;
          postToFrame('bh:drive-disconnected', {});
          emitAuthState();
          return;
        }

        if (msg.type === 'bh:google-signout') {
          await googleSignOut();
          authStateRef.current.user = authStateRef.current.linkedUser;
          authStateRef.current.hasToken = Boolean(getCachedAccessToken());
          emitAuthState();
          return;
        }

        if (msg.type === 'bh:drive-save' && msg.state && typeof msg.state === 'object') {
          const hasTok = await ensureTokenForUserAction(!msg.silent);
          if (!hasTok) return;
          postToFrame('bh:drive-status', { status: 'saving', silent: Boolean(msg.silent) });
          const meta = await saveDriveBackup(msg.state);
          const now = Date.now();
          authStateRef.current.lastSyncedAt = now;
          authStateRef.current.backupModifiedTime = meta.modifiedTime || null;
          persistLink();
          postToFrame('bh:drive-status', {
            status: 'saved',
            silent: Boolean(msg.silent),
            linked: true,
            lastSyncedAt: now,
            backupModifiedTime: meta.modifiedTime || null,
          });
          return;
        }

        if (msg.type === 'bh:drive-restore') {
          await ensureTokenForUserAction(true);
          postToFrame('bh:drive-status', { status: 'loading' });
          const meta = await findDriveBackup();
          if (!meta) {
            postToFrame('bh:drive-data', { backup: null, backupMeta: null });
            return;
          }
          const backup = await readDriveBackup(meta.id);
          authStateRef.current.backupModifiedTime = meta.modifiedTime || null;
          persistLink();
          postToFrame('bh:drive-data', { backup, backupMeta: meta });
          return;
        }

        if (msg.type === 'bh:drive-delete') {
          await ensureTokenForUserAction(true);
          postToFrame('bh:drive-status', { status: 'deleting' });
          const deleted = await deleteDriveBackup();
          authStateRef.current.backupModifiedTime = null;
          authStateRef.current.lastSyncedAt = null;
          persistLink();
          postToFrame('bh:drive-deleted', { deleted });
          return;
        }

        if (msg.type === 'bh:drive-quota') {
          await ensureTokenForUserAction(true);
          const quota = await getDriveStorageQuota();
          postToFrame('bh:drive-quota-result', { quota });
        }
      } catch (err) {
        if (isDriveAuthError(err)) {
          clearCachedAccessToken();
          authStateRef.current.hasToken = false;
          postToFrame('bh:drive-status', {
            status: authStateRef.current.linked ? 'idle' : 'reauth-needed',
            linked: authStateRef.current.linked,
            error: 'Phiên tạm đã làm mới. Bấm thao tác Drive để tiếp tục đồng bộ.',
          });
        } else {
          const errMsg =
            err instanceof Error
              ? err.message
              : 'Không thể kết nối Google Drive. Vui lòng thử lại.';
          postToFrame('bh:drive-status', {
            status: 'error',
            error: errMsg,
          });
        }
      }
    };

    window.addEventListener('message', onMessage);
    return () => {
      unsub();
      window.removeEventListener('message', onMessage);
    };
  }, [isStudioMode, postToFrame]);

  // Sync authoritative character profiles from backend API on mount (studio mode only)
  useEffect(() => {
    if (!isStudioMode) return;
    let active = true;
    fetch('/api/characters')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data || !Array.isArray(data.characters)) return;
        const local = loadLocalOverrides();
        const merged = (data.characters as CharacterProfile[]).map((srv) => {
          if (srv.isCustomized) return srv;
          if (local[srv.id]) {
            return { ...mergeCharacterProfile(srv, local[srv.id]), isCustomized: true };
          }
          return srv;
        });
        setCharacters(merged);
      })
      .catch(() => {
        // Keep bundled defaults if server hasn't returned yet
      });
    return () => {
      active = false;
    };
  }, [isStudioMode]);

  // Persist messages locally
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_MESSAGES_KEY, JSON.stringify(threads));
    } catch {
      // Ignore storage quota errors
    }
  }, [threads]);

  // Persist user persona locally
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_PERSONA_KEY, userPersona);
    } catch {
      // Ignore
    }
  }, [userPersona]);

  // Default live preview: render the integrated Blue Hope Locket app full-screen
  // inside a same-origin iframe to avoid Tailwind v3/v4 CSS conflicts while keeping
  // all /api/bluehope/* endpoints on the same origin.
  if (!isStudioMode) {
    return (
      <main className="w-full app-vh-fill bg-black overflow-hidden">
        <iframe
          ref={iframeRef}
          src="/blue_hope_locket.html"
          title="Blue Hope? Sắc xanh hy vọng?"
          allow="camera; microphone; clipboard-write"
          className="block w-full h-full border-0 bg-black"
        />
      </main>
    );
  }

  const activeChar =
    characters.find((c) => c.id === selectedId) ?? characters[0];
  const threadKey = makeThreadKey(activeChar.id, timeline);
  const activeMessages: ChatMessage[] =
    threads[threadKey] && threads[threadKey].length > 0
      ? threads[threadKey]
      : [buildInitialGreeting(activeChar, timeline)];

  const handleSendMessage = async (text: string, isRetry = false) => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;

    const currentKey = makeThreadKey(activeChar.id, timeline);
    const currentHistory =
      threads[currentKey] && threads[currentKey].length > 0
        ? threads[currentKey]
        : [buildInitialGreeting(activeChar, timeline)];

    const historyForApi = currentHistory
      .filter((m) => !(isRetry && m.role === 'user' && m.text === trimmed))
      .slice(-14)
      .map((m) => ({ role: m.role, text: m.text }));

    if (!isRetry) {
      const userMsg: ChatMessage = {
        id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'user',
        text: trimmed,
        timestamp: nowTimeLabel(),
        timeline,
      };
      setThreads((prev) => ({
        ...prev,
        [currentKey]: [...currentHistory, userMsg],
      }));
    }

    setSending(true);
    setChatError(null);
    setLastFailedMessage(null);

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          characterId: activeChar.id,
          timeline,
          message: trimmed,
          history: historyForApi,
          userPersona: userPersona.trim() || undefined,
          profileOverride: {
            appearanceContext: activeChar.appearanceContext,
            personalityCore: activeChar.personalityCore,
            toneStyle: activeChar.toneStyle,
            catchphrases: activeChar.catchphrases,
            addressingRules: activeChar.addressingRules,
            boundaries: activeChar.boundaries,
            timelineNotes: activeChar.timelineNotes,
          },
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          data?.error || `Yêu cầu thất bại (mã ${res.status}). Vui lòng thử lại.`
        );
      }

      const replyMsg: ChatMessage = {
        id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'assistant',
        text: data.reply,
        timestamp: nowTimeLabel(),
        timeline,
      };

      setThreads((prev) => ({
        ...prev,
        [currentKey]: [...(prev[currentKey] ?? currentHistory), replyMsg],
      }));
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Không thể kết nối máy chủ. Vui lòng thử lại.';
      setChatError(msg);
      setLastFailedMessage(trimmed);
    } finally {
      setSending(false);
    }
  };

  const handleClearChat = () => {
    setThreads((prev) => {
      const next = { ...prev };
      delete next[threadKey];
      return next;
    });
    setChatError(null);
    setLastFailedMessage(null);
    showToast(`Đã làm mới cuộc trò chuyện với ${activeChar.displayName}.`);
  };

  const handleSaveProfile = async (
    id: string,
    patch: CharacterEditableFields
  ) => {
    setSavingProfile(true);
    try {
      const res = await fetch(`/api/characters/${id}?timeline=${timeline}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.error || 'Không thể lưu hồ sơ.');
      }
      const data = await res.json();
      const updatedProfile = data.profile as CharacterProfile;
      setCharacters((prev) =>
        prev.map((c) => (c.id === id ? updatedProfile : c))
      );
      const local = loadLocalOverrides();
      local[id] = patch;
      saveLocalOverrides(local);
      showToast(`Đã lưu tùy chỉnh cho ${updatedProfile.displayName} và đồng bộ API.`);
    } catch (err) {
      // Fall back to local persistence if backend write fails
      const local = loadLocalOverrides();
      local[id] = patch;
      saveLocalOverrides(local);
      setCharacters((prev) =>
        prev.map((c) =>
          c.id === id ? { ...mergeCharacterProfile(c, patch), isCustomized: true } : c
        )
      );
      showToast(
        err instanceof Error
          ? `Đã lưu tạm trên trình duyệt: ${err.message}`
          : 'Đã lưu hồ sơ trên trình duyệt.'
      );
    } finally {
      setSavingProfile(false);
    }
  };

  const handleResetProfile = async (id: string) => {
    try {
      const res = await fetch(`/api/characters/${id}/reset?timeline=${timeline}`, {
        method: 'POST',
      });
      const base = DEFAULT_CHARACTERS.find((c) => c.id === id);
      if (res.ok) {
        const data = await res.json();
        setCharacters((prev) =>
          prev.map((c) => (c.id === id ? (data.profile as CharacterProfile) : c))
        );
      } else if (base) {
        setCharacters((prev) => prev.map((c) => (c.id === id ? base : c)));
      }
      const local = loadLocalOverrides();
      delete local[id];
      saveLocalOverrides(local);
      showToast('Đã khôi phục hồ sơ gốc từ truyện.');
    } catch {
      const base = DEFAULT_CHARACTERS.find((c) => c.id === id);
      if (base) {
        setCharacters((prev) => prev.map((c) => (c.id === id ? base : c)));
      }
      showToast('Đã khôi phục hồ sơ gốc.');
    }
  };

  const handleDownloadBundle = async () => {
    try {
      const res = await fetch('/api/export/bundle');
      if (!res.ok) throw new Error('Không thể xuất gói JSON.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'blue-hope-characters.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast('Đã tải gói blue-hope-characters.json.');
    } catch {
      showToast('Tải xuống thất bại. Vui lòng thử lại.');
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#F7F9FB] text-[#0F172A]">
      {/* Strict 3-Zone Top Navigation Bar */}
      <header className="sticky top-0 z-30 h-[57px] bg-[#FFFFFF] border-b border-[#E2E8F0] px-4 sm:px-6 flex items-center justify-between gap-4 sm:gap-8">
        {/* Zone 1: Single text element wordmark */}
        <button
          type="button"
          onClick={() => setView('chat')}
          className="font-serif text-lg font-semibold tracking-tight text-[#0F172A] whitespace-nowrap shrink-0 hover:text-[#1D5B79] transition-colors"
        >
          Blue Hope Studio
        </button>

        {/* Zone 2: Clean single-line text navigation links */}
        <nav
          className="flex items-center gap-4 sm:gap-7 text-sm font-medium overflow-x-auto"
          aria-label="Điều hướng chính"
        >
          {(
            [
              { id: 'chat', label: 'Trò chuyện' },
              { id: 'library', label: 'Thư viện hồ sơ' },
              { id: 'api', label: 'API & Tích hợp' },
            ] as const
          ).map((nav) => {
            const active = view === nav.id;
            return (
              <button
                key={nav.id}
                type="button"
                onClick={() => setView(nav.id)}
                className={`py-1 whitespace-nowrap shrink-0 transition-colors border-b-2 ${
                  active
                    ? 'text-[#1D5B79] border-[#1D5B79]'
                    : 'text-[#475569] border-transparent hover:text-[#0F172A]'
                }`}
              >
                {nav.label}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: 1 primary action */}
        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={handleDownloadBundle}
            className="px-3.5 py-2 text-xs font-medium text-white bg-[#1D5B79] hover:bg-[#16465D] rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Tải gói JSON</span>
            <span className="sm:hidden">JSON</span>
          </button>
        </div>
      </header>

      {/* Active Workspace */}
      <div className="flex-1 min-h-0">
        {view === 'chat' && (
          <ChatWorkspace
            characters={characters}
            selectedId={selectedId}
            onSelectCharacter={(id) => {
              setSelectedId(id);
              setChatError(null);
            }}
            timeline={timeline}
            onSelectTimeline={(tl) => {
              setTimeline(tl);
              setChatError(null);
            }}
            messages={activeMessages}
            onSendMessage={(txt) => handleSendMessage(txt, false)}
            onClearChat={handleClearChat}
            sending={sending}
            error={chatError}
            onRetryLast={() => {
              if (lastFailedMessage) handleSendMessage(lastFailedMessage, true);
            }}
            userPersona={userPersona}
            onUserPersonaChange={setUserPersona}
            onSaveProfile={handleSaveProfile}
            onResetProfile={handleResetProfile}
            savingProfile={savingProfile}
            onCopyToast={showToast}
          />
        )}

        {view === 'library' && (
          <LibraryView
            characters={characters}
            timeline={timeline}
            onStartChat={(id) => {
              setSelectedId(id);
              setChatError(null);
              setView('chat');
            }}
            onCopyToast={showToast}
          />
        )}

        {view === 'api' && (
          <ApiHubView
            characters={characters}
            defaultCharacterId={selectedId}
            defaultTimeline={timeline}
            onDownloadBundle={handleDownloadBundle}
            onCopyToast={showToast}
          />
        )}
      </div>

      {/* Quiet feedback toast */}
      {toast && (
        <div
          role="status"
          className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-lg bg-[#0F172A] text-white text-xs font-medium shadow-md msg-enter max-w-[90vw] text-center"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
