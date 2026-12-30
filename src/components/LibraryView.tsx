import { useState } from 'react';
import { Check, Copy, ExternalLink, MessageSquare, Search } from 'lucide-react';
import {
  STORY_COVER_URL,
  STORY_META,
  compileSystemInstruction,
} from '../shared/storyData.ts';
import type { CharacterProfile, TimelineId } from '../shared/types.ts';
import { CharacterAvatar } from './CharacterAvatar.tsx';

interface LibraryViewProps {
  characters: CharacterProfile[];
  timeline: TimelineId;
  onStartChat: (characterId: string) => void;
  onCopyToast: (msg: string) => void;
}

export function LibraryView({
  characters,
  timeline,
  onStartChat,
  onCopyToast,
}: LibraryViewProps) {
  const [filter, setFilter] = useState<'all' | 'main' | 'supporting'>('all');
  const [query, setQuery] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [coverFailed, setCoverFailed] = useState(false);

  const visible = characters.filter((char) => {
    if (filter !== 'all' && char.group !== filter) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      char.displayName.toLowerCase().includes(q) ||
      char.role.toLowerCase().includes(q) ||
      char.toneStyle.toLowerCase().includes(q) ||
      char.appearanceContext.toLowerCase().includes(q)
    );
  });

  const handleCopyPrompt = async (char: CharacterProfile) => {
    const prompt = compileSystemInstruction(char, timeline);
    try {
      await navigator.clipboard.writeText(prompt);
      setCopiedId(char.id);
      onCopyToast(`Đã sao chép prompt của ${char.displayName}.`);
      setTimeout(() => setCopiedId((prev) => (prev === char.id ? null : prev)), 1800);
    } catch {
      onCopyToast('Không thể sao chép tự động.');
    }
  };

  return (
    <main className="max-w-[1200px] mx-auto px-5 sm:px-8 py-10 space-y-12">
      {/* Editorial 2-Column Hero Split */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-stretch">
        <div className="lg:col-span-6 flex flex-col justify-between py-2 space-y-6">
          <div className="space-y-4">
            <p className="text-xs font-medium text-[#1D5B79]">
              Nguyên tác · {STORY_META.author} ({STORY_META.wattpadHandle})
            </p>
            <h1 className="font-serif text-[clamp(2rem,3.6vw,3.1rem)] font-semibold tracking-tight leading-[1.12] text-[#0F172A] text-balance">
              Namjin | Blue Hope? Sắc xanh hy vọng?
            </h1>
            <p className="text-[15px] leading-relaxed text-[#475569] max-w-[58ch]">
              {STORY_META.premise}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-2">
            <button
              type="button"
              onClick={() => onStartChat('jinie')}
              className="px-5 py-2.5 text-sm font-medium text-white bg-[#1D5B79] hover:bg-[#16465D] rounded-lg transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-2"
            >
              <MessageSquare className="w-4 h-4" />
              Trò chuyện với Seok Jin
            </button>
            <a
              href={STORY_META.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm font-medium text-[#475569] hover:text-[#1D5B79] transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              Đọc bản gốc trên Wattpad
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          </div>
        </div>

        <div className="lg:col-span-6">
          <div className="relative h-64 sm:h-80 lg:h-full min-h-[280px] rounded-2xl overflow-hidden border border-[#E2E8F0] bg-gradient-to-br from-[#EAF2F6] to-[#DCE8EE]">
            {!coverFailed ? (
              <img
                src={STORY_COVER_URL}
                alt="Minh họa quán cà phê Blue Latte bên bờ biển Jeju"
                referrerPolicy="no-referrer"
                onError={() => setCoverFailed(true)}
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center text-center px-6">
                <p className="font-serif text-2xl text-[#1D5B79]">Blue Hope?</p>
                <p className="text-sm text-[#475569] mt-1">
                  Sắc xanh hy vọng · Jeju & D.O.W
                </p>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Full-Width 4-Column Unboxed Metrics Strip */}
      <section className="grid grid-cols-2 sm:grid-cols-4 gap-6 py-6 border-y border-[#E2E8F0]">
        <div>
          <p className="font-mono text-2xl font-medium text-[#0F172A] tabular-nums">
            {characters.length}
          </p>
          <p className="text-xs text-[#64748B] mt-1">Hồ sơ nhân vật chi tiết</p>
        </div>
        <div>
          <p className="font-mono text-2xl font-medium text-[#0F172A] tabular-nums">
            {STORY_META.chapterCount}
          </p>
          <p className="text-xs text-[#64748B] mt-1">Chương & ngoại truyện</p>
        </div>
        <div>
          <p className="font-mono text-2xl font-medium text-[#0F172A] tabular-nums">
            {STORY_META.timelines.length}
          </p>
          <p className="text-xs text-[#64748B] mt-1">Mốc thời gian chuyển đổi</p>
        </div>
        <div>
          <p className="font-mono text-2xl font-medium text-[#0F172A] tabular-nums">
            {STORY_META.keyPlaces.length}
          </p>
          <p className="text-xs text-[#64748B] mt-1">Địa điểm & biểu tượng</p>
        </div>
      </section>

      {/* Filter & Search Toolbar */}
      <section className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-1 p-1 bg-[#EFF4F7] rounded-lg w-fit">
            {(
              [
                { id: 'all', label: `Tất cả (${characters.length})` },
                {
                  id: 'main',
                  label: `Nhân vật chính (${characters.filter((c) => c.group === 'main').length})`,
                },
                {
                  id: 'supporting',
                  label: `Nhân vật phụ (${characters.filter((c) => c.group === 'supporting').length})`,
                },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setFilter(item.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  filter === item.id
                    ? 'bg-[#FFFFFF] text-[#0F172A] shadow-xs'
                    : 'text-[#475569] hover:text-[#0F172A]'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Tìm tên, vai trò, giọng điệu..."
              className="w-full pl-8 pr-3 py-2 text-xs bg-[#FFFFFF] border border-[#E2E8F0] rounded-lg text-[#0F172A] placeholder:text-[#94A3B8] focus:outline-none focus:border-[#1D5B79]"
            />
          </div>
        </div>

        {/* 3-Column Character Dossier Grid */}
        {visible.length === 0 ? (
          <div className="py-12 text-center border border-[#E2E8F0] rounded-xl bg-[#FFFFFF]">
            <p className="text-sm text-[#64748B]">
              Không có nhân vật nào khớp với từ khóa “{query}”.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {visible.map((char) => (
              <article
                key={char.id}
                className="flex flex-col justify-between p-5 bg-[#FFFFFF] border border-[#E2E8F0] rounded-xl hover:border-[#C5DAE5] transition-colors space-y-4"
              >
                <div className="space-y-4">
                  <div className="flex items-start gap-3.5">
                    <CharacterAvatar character={char} size="lg" />
                    <div className="min-w-0 flex-1 pt-0.5">
                      <h2 className="font-serif text-lg font-semibold text-[#0F172A] leading-tight">
                        {char.displayName}
                      </h2>
                      <p className="text-xs text-[#64748B] mt-1 leading-snug">
                        {char.role}
                      </p>
                      <p className="text-[11px] font-mono tabular-nums text-[#94A3B8] mt-1">
                        {char.chaptersAppeared}
                      </p>
                    </div>
                  </div>

                  <p className="text-sm italic text-[#1D5B79] leading-relaxed">
                    “{char.featuredQuote}”
                  </p>

                  <div className="space-y-2.5 text-xs text-[#475569] leading-relaxed">
                    <p>
                      <span className="font-semibold text-[#0F172A]">
                        Giọng điệu:{' '}
                      </span>
                      <span className="line-clamp-3">{char.toneStyle}</span>
                    </p>
                    <p>
                      <span className="font-semibold text-[#0F172A]">
                        Từ hay dùng:{' '}
                      </span>
                      <span>
                        {char.catchphrases.slice(0, 3).join(' · ')}
                      </span>
                    </p>
                  </div>
                </div>

                <div className="pt-4 border-t border-[#E2E8F0] flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onStartChat(char.id)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#1D5B79] hover:bg-[#16465D] rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    Nhắn tin
                  </button>
                  <button
                    type="button"
                    onClick={() => handleCopyPrompt(char)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#475569] hover:text-[#0F172A] hover:bg-[#EFF4F7] rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    {copiedId === char.id ? (
                      <Check className="w-3.5 h-3.5 text-[#1D5B79]" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    {copiedId === char.id ? 'Đã chép' : 'Sao chép prompt'}
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* Key Story Locations */}
      <section className="pt-6 border-t border-[#E2E8F0] space-y-5">
        <div className="space-y-1">
          <h2 className="font-serif text-2xl font-semibold text-[#0F172A]">
            Địa điểm & chi tiết neo trong truyện
          </h2>
          <p className="text-sm text-[#64748B]">
            Những bối cảnh được gắn trực tiếp vào trí nhớ nhập vai của từng nhân vật.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-8 gap-y-5">
          {STORY_META.keyPlaces.map((place, idx) => (
            <div key={place.name} className="space-y-1">
              <h3 className="text-sm font-semibold text-[#0F172A]">
                <span className="font-mono text-xs text-[#64748B] mr-1.5 tabular-nums">
                  0{idx + 1}.
                </span>
                {place.name}
              </h3>
              <p className="text-xs text-[#475569] leading-relaxed">
                {place.description}
              </p>
            </div>
          ))}
        </div>
      </section>
    </main>
  );
}
