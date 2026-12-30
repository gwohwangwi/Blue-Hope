import { useEffect, useState } from 'react';
import { Check, Copy, Plus, RotateCcw, Save, X } from 'lucide-react';
import {
  compileSystemInstruction,
  getTimelineMeta,
} from '../shared/storyData.ts';
import type {
  CharacterEditableFields,
  CharacterProfile,
  TimelineId,
} from '../shared/types.ts';
import { CharacterAvatar } from './CharacterAvatar.tsx';

interface ProfileDrawerProps {
  character: CharacterProfile;
  timeline: TimelineId;
  userPersona: string;
  onUserPersonaChange: (v: string) => void;
  onSaveProfile: (id: string, patch: CharacterEditableFields) => Promise<void>;
  onResetProfile: (id: string) => Promise<void>;
  onCloseMobile?: () => void;
  saving?: boolean;
  onCopyToast: (msg: string) => void;
}

function pickEditable(p: CharacterProfile): CharacterEditableFields {
  return {
    appearanceContext: p.appearanceContext,
    personalityCore: p.personalityCore,
    toneStyle: p.toneStyle,
    catchphrases: [...p.catchphrases],
    addressingRules: p.addressingRules,
    boundaries: p.boundaries,
    timelineNotes: {
      jeju: { ...p.timelineNotes.jeju },
      seoul: { ...p.timelineNotes.seoul },
      reconcile: { ...p.timelineNotes.reconcile },
      epilogue: { ...p.timelineNotes.epilogue },
    },
  };
}

export function ProfileDrawer({
  character,
  timeline,
  userPersona,
  onUserPersonaChange,
  onSaveProfile,
  onResetProfile,
  onCloseMobile,
  saving = false,
  onCopyToast,
}: ProfileDrawerProps) {
  const [tab, setTab] = useState<'edit' | 'prompt'>('edit');
  const [draft, setDraft] = useState<CharacterEditableFields>(() =>
    pickEditable(character)
  );
  const [newPhrase, setNewPhrase] = useState('');
  const [isDirty, setIsDirty] = useState(false);
  const [copied, setCopied] = useState(false);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    setDraft(pickEditable(character));
    setIsDirty(false);
    setNewPhrase('');
  }, [character]);

  const timelineMeta = getTimelineMeta(timeline);
  const activeNote = draft.timelineNotes[timeline];

  const previewProfile: CharacterProfile = {
    ...character,
    ...draft,
  };
  const compiledPrompt = compileSystemInstruction(
    previewProfile,
    timeline,
    userPersona
  );

  const updateField = <K extends keyof CharacterEditableFields>(
    key: K,
    val: CharacterEditableFields[K]
  ) => {
    setDraft((prev) => ({ ...prev, [key]: val }));
    setIsDirty(true);
  };

  const updateTimelineField = (
    key: keyof CharacterEditableFields['timelineNotes'][TimelineId],
    val: string
  ) => {
    setDraft((prev) => ({
      ...prev,
      timelineNotes: {
        ...prev.timelineNotes,
        [timeline]: {
          ...prev.timelineNotes[timeline],
          [key]: val,
        },
      },
    }));
    setIsDirty(true);
  };

  const handleAddPhrase = () => {
    const trimmed = newPhrase.trim();
    if (!trimmed) return;
    if (draft.catchphrases.includes(trimmed)) {
      setNewPhrase('');
      return;
    }
    updateField('catchphrases', [...draft.catchphrases, trimmed]);
    setNewPhrase('');
  };

  const handleRemovePhrase = (index: number) => {
    updateField(
      'catchphrases',
      draft.catchphrases.filter((_, i) => i !== index)
    );
  };

  const handleSave = async () => {
    if (!draft.toneStyle.trim() || !draft.personalityCore.trim()) {
      onCopyToast('Giọng điệu và tính cách cốt lõi không được để trống.');
      return;
    }
    await onSaveProfile(character.id, draft);
    setIsDirty(false);
  };

  const handleReset = async () => {
    setResetting(true);
    try {
      await onResetProfile(character.id);
      setIsDirty(false);
    } finally {
      setResetting(false);
    }
  };

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(compiledPrompt);
      setCopied(true);
      onCopyToast('Đã sao chép system_instruction cho Gemini.');
      setTimeout(() => setCopied(false), 1800);
    } catch {
      onCopyToast('Không thể sao chép tự động. Vui lòng bôi đen văn bản.');
    }
  };

  return (
    <aside className="flex flex-col h-full bg-[#FFFFFF] border-l border-[#E2E8F0]">
      {/* Drawer Header */}
      <div className="px-5 pt-4 pb-3 border-b border-[#E2E8F0] shrink-0">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <CharacterAvatar character={character} size="md" />
            <div className="min-w-0">
              <h2 className="font-serif text-lg font-semibold text-[#0F172A] leading-tight truncate">
                {character.displayName}
              </h2>
              <p className="text-xs text-[#64748B] truncate mt-0.5">
                {character.povLabel} · {character.chaptersAppeared}
              </p>
            </div>
          </div>
          {onCloseMobile && (
            <button
              type="button"
              onClick={onCloseMobile}
              className="lg:hidden p-1.5 rounded-lg text-[#64748B] hover:text-[#0F172A] hover:bg-[#EFF4F7] transition-colors shrink-0"
              aria-label="Đóng ngăn hồ sơ"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Segmented Tab Control */}
        <div className="flex items-center gap-1 p-1 bg-[#EFF4F7] rounded-lg mt-3">
          <button
            type="button"
            onClick={() => setTab('edit')}
            className={`flex-1 py-1.5 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              tab === 'edit'
                ? 'bg-[#FFFFFF] text-[#0F172A] shadow-xs'
                : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            Hồ sơ & Tùy chỉnh
          </button>
          <button
            type="button"
            onClick={() => setTab('prompt')}
            className={`flex-1 py-1.5 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              tab === 'prompt'
                ? 'bg-[#FFFFFF] text-[#0F172A] shadow-xs'
                : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            System Prompt
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto scroll-quiet px-5 py-4 space-y-5">
        {tab === 'edit' ? (
          <>
            {/* Status note */}
            <div className="flex items-center justify-between text-xs text-[#64748B]">
              <span>
                {character.isCustomized
                  ? 'Đang dùng bản tùy chỉnh của bạn'
                  : 'Bản gốc trích xuất từ truyện Blue Hope'}
              </span>
              {isDirty && (
                <span className="font-medium text-[#1D5B79]">Chưa lưu</span>
              )}
            </div>

            {/* User Persona */}
            <div className="space-y-1.5">
              <label
                htmlFor="user-persona"
                className="block text-xs font-semibold text-[#0F172A]"
              >
                Vai của bạn khi trò chuyện
              </label>
              <input
                id="user-persona"
                type="text"
                value={userPersona}
                onChange={(e) => onUserPersonaChange(e.target.value)}
                placeholder="VD: Đồng nghiệp R&D, Kim Nam Joon, độc giả mới quen..."
                className="w-full px-3 py-2 text-sm bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] placeholder:text-[#94A3B8] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF] transition-colors"
              />
            </div>

            {/* Active Timeline Specific Context */}
            <div className="pt-3 border-t border-[#E2E8F0] space-y-3">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-xs font-semibold text-[#1D5B79]">
                  Mốc đang chọn: {timelineMeta.label}
                </h3>
                <span className="text-[11px] font-mono tabular-nums text-[#64748B] shrink-0">
                  {timelineMeta.chapters}
                </span>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-[#475569]">
                  Địa điểm xuất hiện
                </label>
                <input
                  type="text"
                  value={activeNote.location}
                  onChange={(e) => updateTimelineField('location', e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF]"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-[#475569]">
                  Tâm trạng ở giai đoạn này
                </label>
                <textarea
                  rows={2}
                  value={activeNote.emotionalState}
                  onChange={(e) =>
                    updateTimelineField('emotionalState', e.target.value)
                  }
                  className="w-full px-3 py-2 text-sm bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF] resize-none leading-relaxed"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-[#475569]">
                  Bối cảnh quan hệ & ký ức neo
                </label>
                <textarea
                  rows={2}
                  value={activeNote.relationshipContext}
                  onChange={(e) =>
                    updateTimelineField('relationshipContext', e.target.value)
                  }
                  className="w-full px-3 py-2 text-sm bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF] resize-none leading-relaxed"
                />
              </div>
            </div>

            {/* Core Profile Fields */}
            <div className="pt-3 border-t border-[#E2E8F0] space-y-4">
              <h3 className="text-xs font-semibold text-[#0F172A]">
                Hồ sơ tính cách cố định
              </h3>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-[#475569]">
                  Hoàn cảnh xuất hiện trong truyện
                </label>
                <textarea
                  rows={3}
                  value={draft.appearanceContext}
                  onChange={(e) =>
                    updateField('appearanceContext', e.target.value)
                  }
                  className="w-full px-3 py-2 text-sm bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF] leading-relaxed"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-[#475569]">
                  Tính cách cốt lõi
                </label>
                <textarea
                  rows={3}
                  value={draft.personalityCore}
                  onChange={(e) => updateField('personalityCore', e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF] leading-relaxed"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-[#475569]">
                  Giọng điệu & nhịp câu
                </label>
                <textarea
                  rows={3}
                  value={draft.toneStyle}
                  onChange={(e) => updateField('toneStyle', e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF] leading-relaxed"
                />
              </div>

              {/* Catchphrases Editor */}
              <div className="space-y-2">
                <label className="block text-xs font-medium text-[#475569]">
                  Từ ngữ / câu cửa miệng hay dùng
                </label>
                <div className="divide-y divide-[#E2E8F0] border border-[#E2E8F0] rounded-lg bg-[#F7F9FB]">
                  {draft.catchphrases.length === 0 ? (
                    <p className="px-3 py-2.5 text-xs text-[#94A3B8]">
                      Chưa có câu cửa miệng nào. Thêm phía dưới.
                    </p>
                  ) : (
                    draft.catchphrases.map((phrase, idx) => (
                      <div
                        key={`${phrase}-${idx}`}
                        className="flex items-center justify-between gap-2 px-3 py-2 text-sm text-[#0F172A]"
                      >
                        <span className="min-w-0 break-words">“{phrase}”</span>
                        <button
                          type="button"
                          onClick={() => handleRemovePhrase(idx)}
                          className="p-1 text-[#94A3B8] hover:text-[#DC2626] transition-colors shrink-0"
                          aria-label={`Xóa câu ${phrase}`}
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={newPhrase}
                    onChange={(e) => setNewPhrase(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddPhrase();
                      }
                    }}
                    placeholder="Thêm câu nói đặc trưng..."
                    className="flex-1 min-w-0 px-3 py-2 text-sm bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] placeholder:text-[#94A3B8] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF]"
                  />
                  <button
                    type="button"
                    onClick={handleAddPhrase}
                    className="px-3 py-2 text-xs font-medium text-[#1D5B79] bg-[#EAF2F6] hover:bg-[#DCEAF1] rounded-lg transition-colors inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Thêm
                  </button>
                </div>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-[#475569]">
                  Quy tắc xưng hô
                </label>
                <textarea
                  rows={3}
                  value={draft.addressingRules}
                  onChange={(e) => updateField('addressingRules', e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF] leading-relaxed"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-[#475569]">
                  Giới hạn & lưu ý tránh trệch vai
                </label>
                <textarea
                  rows={3}
                  value={draft.boundaries}
                  onChange={(e) => updateField('boundaries', e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF] leading-relaxed"
                />
              </div>
            </div>
          </>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-[#475569] leading-relaxed">
                Chuỗi <code className="font-mono text-[#1D5B79]">system_instruction</code> được biên soạn trực tiếp từ hồ sơ bên cạnh và mốc <strong>{timelineMeta.label}</strong>.
              </p>
              <button
                type="button"
                onClick={handleCopyPrompt}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#1D5B79] text-white hover:bg-[#16465D] transition-colors whitespace-nowrap shrink-0"
              >
                {copied ? (
                  <Check className="w-3.5 h-3.5" />
                ) : (
                  <Copy className="w-3.5 h-3.5" />
                )}
                {copied ? 'Đã chép' : 'Sao chép'}
              </button>
            </div>
            <pre className="p-3.5 rounded-lg bg-[#F7F9FB] border border-[#E2E8F0] text-[12px] font-mono leading-relaxed text-[#0F172A] whitespace-pre-wrap break-words">
              {compiledPrompt}
            </pre>
            <p className="text-[11px] text-[#64748B] font-mono tabular-nums">
              {compiledPrompt.length} ký tự · GET /api/characters/{character.id}?timeline={timeline}
            </p>
          </div>
        )}
      </div>

      {/* Footer Actions */}
      <div className="px-5 py-3 border-t border-[#E2E8F0] bg-[#FFFFFF] flex items-center justify-between gap-2 shrink-0">
        <button
          type="button"
          onClick={handleReset}
          disabled={resetting || saving || (!character.isCustomized && !isDirty)}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#475569] hover:text-[#0F172A] disabled:opacity-40 disabled:cursor-not-allowed rounded-lg hover:bg-[#EFF4F7] transition-colors whitespace-nowrap shrink-0"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          Khôi phục gốc
        </button>
        <button
          type="button"
          onClick={handleSave}
          disabled={saving || !isDirty}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#1D5B79] hover:bg-[#16465D] disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0"
        >
          <Save className="w-3.5 h-3.5" />
          {saving ? 'Đang lưu...' : 'Lưu thay đổi'}
        </button>
      </div>
    </aside>
  );
}
