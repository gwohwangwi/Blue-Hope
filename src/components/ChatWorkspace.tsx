import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  PanelRightClose,
  PanelRightOpen,
  RotateCcw,
  Search,
  Send,
  Trash2,
  Users,
} from 'lucide-react';
import { STORY_META, getTimelineMeta } from '../shared/storyData.ts';
import type {
  CharacterEditableFields,
  CharacterProfile,
  ChatMessage,
  TimelineId,
} from '../shared/types.ts';
import { CharacterAvatar } from './CharacterAvatar.tsx';
import { ProfileDrawer } from './ProfileDrawer.tsx';

interface ChatWorkspaceProps {
  characters: CharacterProfile[];
  selectedId: string;
  onSelectCharacter: (id: string) => void;
  timeline: TimelineId;
  onSelectTimeline: (tl: TimelineId) => void;
  messages: ChatMessage[];
  onSendMessage: (text: string) => Promise<void>;
  onClearChat: () => void;
  sending: boolean;
  error: string | null;
  onRetryLast: () => void;
  userPersona: string;
  onUserPersonaChange: (v: string) => void;
  onSaveProfile: (id: string, patch: CharacterEditableFields) => Promise<void>;
  onResetProfile: (id: string) => Promise<void>;
  savingProfile: boolean;
  onCopyToast: (msg: string) => void;
}

export function ChatWorkspace({
  characters,
  selectedId,
  onSelectCharacter,
  timeline,
  onSelectTimeline,
  messages,
  onSendMessage,
  onClearChat,
  sending,
  error,
  onRetryLast,
  userPersona,
  onUserPersonaChange,
  onSaveProfile,
  onResetProfile,
  savingProfile,
  onCopyToast,
}: ChatWorkspaceProps) {
  const [search, setSearch] = useState('');
  const [input, setInput] = useState('');
  const [showProfileDesktop, setShowProfileDesktop] = useState(true);
  const [showProfileMobile, setShowProfileMobile] = useState(false);
  const [showCastMobile, setShowCastMobile] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeChar =
    characters.find((c) => c.id === selectedId) ?? characters[0];
  const timelineMeta = getTimelineMeta(timeline);
  const note = activeChar.timelineNotes[timeline];

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, sending, selectedId, timeline]);

  const filtered = characters.filter((c) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      c.displayName.toLowerCase().includes(q) ||
      c.role.toLowerCase().includes(q) ||
      c.povLabel.toLowerCase().includes(q)
    );
  });

  const mainCast = filtered.filter((c) => c.group === 'main');
  const supportingCast = filtered.filter((c) => c.group === 'supporting');

  const submit = async () => {
    const text = input.trim();
    if (!text || sending) return;
    setInput('');
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }
    await onSendMessage(text);
  };

  const renderCastList = () => (
    <div className="flex flex-col h-full">
      <div className="p-4 border-b border-[#E2E8F0] shrink-0">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm nhân vật..."
            className="w-full pl-8 pr-3 py-2 text-xs bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] placeholder:text-[#94A3B8] focus:outline-none focus:border-[#1D5B79] focus:bg-[#FFFFFF] transition-colors"
          />
        </div>
      </div>

      <div className="flex-1 overflow-y-auto scroll-quiet py-3 px-2 space-y-4">
        {mainCast.length > 0 && (
          <div>
            <p className="px-2.5 pb-1.5 text-[11px] font-semibold text-[#64748B]">
              Nhân vật chính
            </p>
            <div className="space-y-0.5">
              {mainCast.map((char) => {
                const isActive = char.id === activeChar.id;
                return (
                  <button
                    key={char.id}
                    type="button"
                    onClick={() => {
                      onSelectCharacter(char.id);
                      setShowCastMobile(false);
                    }}
                    className={`w-full flex items-center gap-3 px-2.5 py-2.5 rounded-lg text-left transition-colors ${
                      isActive
                        ? 'bg-[#EAF2F6] text-[#0F172A]'
                        : 'hover:bg-[#F7F9FB] text-[#0F172A]'
                    }`}
                  >
                    <CharacterAvatar character={char} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className={`text-sm truncate ${
                            isActive ? 'font-semibold text-[#1D5B79]' : 'font-medium'
                          }`}
                        >
                          {char.displayName}
                        </span>
                        {char.isCustomized && (
                          <span className="text-[10px] text-[#1D5B79] shrink-0">
                            Đã sửa
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#64748B] truncate">
                        {char.povLabel}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {supportingCast.length > 0 && (
          <div>
            <p className="px-2.5 pb-1.5 text-[11px] font-semibold text-[#64748B]">
              Nhân vật phụ ({supportingCast.length})
            </p>
            <div className="space-y-0.5">
              {supportingCast.map((char) => {
                const isActive = char.id === activeChar.id;
                return (
                  <button
                    key={char.id}
                    type="button"
                    onClick={() => {
                      onSelectCharacter(char.id);
                      setShowCastMobile(false);
                    }}
                    className={`w-full flex items-center gap-3 px-2.5 py-2 rounded-lg text-left transition-colors ${
                      isActive
                        ? 'bg-[#EAF2F6] text-[#0F172A]'
                        : 'hover:bg-[#F7F9FB] text-[#0F172A]'
                    }`}
                  >
                    <CharacterAvatar character={char} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className={`text-sm truncate ${
                            isActive ? 'font-semibold text-[#1D5B79]' : 'font-medium'
                          }`}
                        >
                          {char.displayName}
                        </span>
                        {char.isCustomized && (
                          <span className="text-[10px] text-[#1D5B79] shrink-0">
                            Đã sửa
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[#64748B] truncate">
                        {char.role}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {filtered.length === 0 && (
          <p className="px-3 py-6 text-xs text-center text-[#94A3B8]">
            Không tìm thấy nhân vật phù hợp.
          </p>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-[calc(100vh-57px)] w-full overflow-hidden bg-[#F7F9FB] relative">
      {/* Desktop Left Cast Sidebar */}
      <aside className="hidden md:block w-[256px] shrink-0 bg-[#FFFFFF] border-r border-[#E2E8F0]">
        {renderCastList()}
      </aside>

      {/* Mobile Cast Drawer */}
      {showCastMobile && (
        <div className="fixed inset-0 z-40 md:hidden flex">
          <div
            className="fixed inset-0 bg-[#0F172A]/25"
            onClick={() => setShowCastMobile(false)}
          />
          <div className="relative z-10 w-[280px] max-w-[85vw] h-full bg-[#FFFFFF] border-r border-[#E2E8F0]">
            {renderCastList()}
          </div>
        </div>
      )}

      {/* Center Chat Pane */}
      <section className="flex-1 min-w-0 flex flex-col bg-[#F7F9FB]">
        {/* Chat Sub-Toolbar */}
        <div className="px-4 sm:px-6 py-3 bg-[#FFFFFF] border-b border-[#E2E8F0] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setShowCastMobile(true)}
              className="md:hidden p-2 rounded-lg text-[#475569] hover:bg-[#EFF4F7] transition-colors shrink-0"
              aria-label="Chọn nhân vật"
            >
              <Users className="w-4 h-4" />
            </button>
            <CharacterAvatar character={activeChar} size="sm" />
            <div className="min-w-0">
              <div className="flex items-baseline gap-2 min-w-0">
                <h1 className="font-serif text-base font-semibold text-[#0F172A] truncate">
                  {activeChar.displayName}
                </h1>
                <span className="hidden sm:inline text-xs text-[#64748B] truncate">
                  {activeChar.role}
                </span>
              </div>
              <p className="text-xs text-[#64748B] truncate">
                {note.location}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Flexible Timeline Switcher */}
            <div
              className="flex items-center gap-0.5 p-1 bg-[#EFF4F7] rounded-lg overflow-x-auto max-w-full"
              role="tablist"
              aria-label="Mốc thời gian câu chuyện"
            >
              {STORY_META.timelines.map((tl) => {
                const active = tl.id === timeline;
                return (
                  <button
                    key={tl.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => onSelectTimeline(tl.id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-[#FFFFFF] text-[#1D5B79] shadow-xs'
                        : 'text-[#475569] hover:text-[#0F172A]'
                    }`}
                  >
                    {tl.shortLabel}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={onClearChat}
              className="p-2 rounded-lg text-[#64748B] hover:text-[#0F172A] hover:bg-[#EFF4F7] transition-colors shrink-0"
              title="Bắt đầu lại cuộc trò chuyện"
              aria-label="Xóa hội thoại"
            >
              <Trash2 className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setShowProfileDesktop((v) => !v)}
              className="hidden lg:inline-flex p-2 rounded-lg text-[#64748B] hover:text-[#0F172A] hover:bg-[#EFF4F7] transition-colors shrink-0"
              title={showProfileDesktop ? 'Thu gọn hồ sơ' : 'Mở ngăn hồ sơ'}
              aria-label="Đóng hoặc mở ngăn hồ sơ"
            >
              {showProfileDesktop ? (
                <PanelRightClose className="w-4 h-4" />
              ) : (
                <PanelRightOpen className="w-4 h-4" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setShowProfileMobile(true)}
              className="lg:hidden inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#1D5B79] bg-[#EAF2F6] rounded-lg hover:bg-[#DCEAF1] transition-colors whitespace-nowrap shrink-0"
            >
              Hồ sơ
            </button>
          </div>
        </div>

        {/* Messages Stream */}
        <div className="flex-1 overflow-y-auto scroll-quiet px-4 sm:px-8 py-6">
          <div className="max-w-2xl mx-auto space-y-5">
            {/* Quiet Context Header for Active Timeline */}
            <div className="pb-4 border-b border-[#E2E8F0] text-center space-y-1">
              <p className="text-xs font-medium text-[#1D5B79]">
                {timelineMeta.label} · {timelineMeta.chapters}
              </p>
              <p className="text-xs text-[#64748B] max-w-lg mx-auto leading-relaxed">
                {note.emotionalState}
              </p>
            </div>

            {messages.map((msg) => {
              const isUser = msg.role === 'user';
              return (
                <div
                  key={msg.id}
                  className={`flex gap-3 msg-enter ${
                    isUser ? 'justify-end' : 'justify-start items-start'
                  }`}
                >
                  {!isUser && <CharacterAvatar character={activeChar} size="sm" />}
                  <div
                    className={`max-w-[82%] sm:max-w-[75%] space-y-1 ${
                      isUser ? 'items-end flex flex-col' : ''
                    }`}
                  >
                    <div
                      className={`px-4 py-3 text-[15px] leading-relaxed whitespace-pre-wrap break-words ${
                        isUser
                          ? 'bg-[#EAF2F6] text-[#0F172A] rounded-2xl rounded-tr-sm border border-[#D4E4ED]'
                          : 'bg-[#FFFFFF] text-[#0F172A] rounded-2xl rounded-tl-sm border border-[#E2E8F0]'
                      }`}
                    >
                      {msg.text}
                    </div>
                    <span className="text-[11px] font-mono tabular-nums text-[#94A3B8] px-1">
                      {msg.timestamp}
                    </span>
                  </div>
                </div>
              );
            })}

            {sending && (
              <div className="flex gap-3 items-start msg-enter">
                <CharacterAvatar character={activeChar} size="sm" />
                <div className="px-4 py-3 bg-[#FFFFFF] border border-[#E2E8F0] rounded-2xl rounded-tl-sm text-sm text-[#64748B]">
                  {activeChar.displayName} đang soạn tin nhắn...
                </div>
              </div>
            )}

            {error && (
              <div className="flex items-start justify-between gap-3 px-4 py-3 rounded-xl bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] text-sm">
                <div className="flex items-start gap-2 min-w-0">
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  <p className="leading-snug">{error}</p>
                </div>
                <button
                  type="button"
                  onClick={onRetryLast}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[#991B1B] hover:bg-[#FEE2E2] rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="w-3 h-3" />
                  Thử lại
                </button>
              </div>
            )}

            <div ref={endRef} />
          </div>
        </div>

        {/* Starter Prompts + Composer */}
        <div className="px-4 sm:px-8 pt-2 pb-4 bg-[#F7F9FB] border-t border-[#E2E8F0] shrink-0">
          <div className="max-w-2xl mx-auto space-y-2.5">
            {messages.length <= 1 && (
              <div className="flex flex-wrap gap-2">
                {activeChar.starterPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => onSendMessage(prompt)}
                    disabled={sending}
                    className="px-3 py-1.5 text-xs text-[#475569] bg-[#FFFFFF] border border-[#E2E8F0] rounded-lg hover:border-[#1D5B79] hover:text-[#1D5B79] transition-colors disabled:opacity-50 text-left"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            )}

            <div className="flex items-end gap-2 bg-[#FFFFFF] border border-[#CBD5E1] focus-within:border-[#1D5B79] rounded-xl px-3 py-2 transition-colors">
              <textarea
                ref={textareaRef}
                rows={1}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  e.target.style.height = 'auto';
                  e.target.style.height = `${Math.min(e.target.scrollHeight, 130)}px`;
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    submit();
                  }
                }}
                placeholder={`Nhắn tin cho ${activeChar.displayName}...`}
                className="flex-1 min-w-0 bg-transparent text-[15px] text-[#0F172A] placeholder:text-[#94A3B8] focus:outline-none resize-none leading-relaxed py-1 max-h-[130px]"
              />
              <button
                type="button"
                onClick={submit}
                disabled={sending || !input.trim()}
                className="px-3.5 py-2 rounded-lg bg-[#1D5B79] text-white hover:bg-[#16465D] disabled:opacity-40 disabled:cursor-not-allowed transition-colors inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                Gửi
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Desktop Right Profile Drawer */}
      {showProfileDesktop && (
        <div className="hidden lg:block w-[380px] xl:w-[400px] shrink-0 h-full">
          <ProfileDrawer
            character={activeChar}
            timeline={timeline}
            userPersona={userPersona}
            onUserPersonaChange={onUserPersonaChange}
            onSaveProfile={onSaveProfile}
            onResetProfile={onResetProfile}
            saving={savingProfile}
            onCopyToast={onCopyToast}
          />
        </div>
      )}

      {/* Mobile/Tablet Right Profile Drawer */}
      {showProfileMobile && (
        <div className="fixed inset-0 z-40 lg:hidden flex justify-end">
          <div
            className="fixed inset-0 bg-[#0F172A]/25"
            onClick={() => setShowProfileMobile(false)}
          />
          <div className="relative z-10 w-[360px] max-w-[92vw] h-full">
            <ProfileDrawer
              character={activeChar}
              timeline={timeline}
              userPersona={userPersona}
              onUserPersonaChange={onUserPersonaChange}
              onSaveProfile={onSaveProfile}
              onResetProfile={onResetProfile}
              onCloseMobile={() => setShowProfileMobile(false)}
              saving={savingProfile}
              onCopyToast={onCopyToast}
            />
          </div>
        </div>
      )}
    </div>
  );
}
