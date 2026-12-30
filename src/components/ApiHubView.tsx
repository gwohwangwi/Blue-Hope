import { useState } from 'react';
import { Check, Copy, Download, Play, X } from 'lucide-react';
import {
  STORY_META,
  compileSystemInstruction,
} from '../shared/storyData.ts';
import type { CharacterProfile, TimelineId } from '../shared/types.ts';

interface ApiHubViewProps {
  characters: CharacterProfile[];
  defaultCharacterId: string;
  defaultTimeline: TimelineId;
  onDownloadBundle: () => void;
  onCopyToast: (msg: string) => void;
}

type SnippetKind = 'gemini' | 'fetch' | 'curl' | 'json';

export function ApiHubView({
  characters,
  defaultCharacterId,
  defaultTimeline,
  onDownloadBundle,
  onCopyToast,
}: ApiHubViewProps) {
  const [charId, setCharId] = useState(defaultCharacterId);
  const [timeline, setTimeline] = useState<TimelineId>(defaultTimeline);
  const [snippetKind, setSnippetKind] = useState<SnippetKind>('gemini');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [liveResult, setLiveResult] = useState<{
    endpoint: string;
    status: number;
    body: string;
  } | null>(null);
  const [testing, setTesting] = useState(false);

  const baseUrl =
    typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
  const activeChar = characters.find((c) => c.id === charId) ?? characters[0];
  const systemInstruction = compileSystemInstruction(activeChar, timeline);
  const greeting = activeChar.timelineNotes[timeline].sampleGreeting;

  const endpoints = [
    {
      method: 'GET',
      path: '/api/story',
      desc: 'Metadata truyện và 4 mốc thời gian chuẩn.',
      samplePath: '/api/story',
    },
    {
      method: 'GET',
      path: `/api/characters?timeline=${timeline}`,
      desc: 'Danh sách 10 nhân vật kèm systemInstruction theo mốc.',
      samplePath: `/api/characters?timeline=${timeline}`,
    },
    {
      method: 'GET',
      path: `/api/characters/${activeChar.id}?timeline=${timeline}`,
      desc: 'Hồ sơ chi tiết và prompt biên soạn sẵn cho một nhân vật.',
      samplePath: `/api/characters/${activeChar.id}?timeline=${timeline}`,
    },
    {
      method: 'PUT',
      path: `/api/characters/${activeChar.id}`,
      desc: 'Cập nhật tùy chỉnh giọng điệu, từ hay dùng, hoàn cảnh trên server.',
      samplePath: null,
    },
    {
      method: 'POST',
      path: `/api/characters/${activeChar.id}/reset`,
      desc: 'Khôi phục hồ sơ nhân vật về bản gốc từ truyện.',
      samplePath: null,
    },
    {
      method: 'POST',
      path: '/api/chat',
      desc: 'Nhắn tin nhập vai trực tiếp qua Gemini (hỗ trợ profileOverride & CORS).',
      samplePath: null,
    },
    {
      method: 'GET',
      path: '/api/openapi.json',
      desc: 'Đặc tả OpenAPI 3.1 chuẩn để kết nối vào ứng dụng Gemini khác.',
      samplePath: '/api/openapi.json',
    },
    {
      method: 'GET',
      path: '/api/export/bundle',
      desc: 'Trọn bộ JSON gồm 10 hồ sơ + prompt cho tất cả 4 mốc thời gian.',
      samplePath: '/api/export/bundle',
    },
  ];

  const getSnippet = (): string => {
    if (snippetKind === 'gemini') {
      const escaped = systemInstruction.replace(/`/g, '\\`').replace(/\$/g, '\\$');
      return `import { GoogleGenAI } from "@google/genai";

// Chạy ở server-side trong ứng dụng tạo bởi Gemini của bạn
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const systemInstruction = \`${escaped}\`;

export async function chatWithCharacter(userMessage: string) {
  const interaction = await ai.interactions.create({
    model: "gemini-helium",
    input: userMessage,
    system_instruction: systemInstruction,
    generation_config: { thinking_level: "minimal" },
    store: false,
  });

  return interaction.output_text;
}`;
    }

    if (snippetKind === 'fetch') {
      return `// Gọi trực tiếp API của Blue Hope Studio từ ứng dụng Gemini khác
const response = await fetch("${baseUrl}/api/chat", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    characterId: "${activeChar.id}",
    timeline: "${timeline}",
    message: "${activeChar.starterPrompts[0]}",
    history: [
      { role: "assistant", text: ${JSON.stringify(greeting)} }
    ],
    // Tùy chọn: ghi đè nhanh giọng điệu nếu muốn tùy biến phía client
    // profileOverride: { toneStyle: "Ấm áp hơn một chút" }
  }),
});

const data = await response.json();
console.log(data.reply);`;
    }

    if (snippetKind === 'curl') {
      return `curl -X POST "${baseUrl}/api/chat" \\
  -H "Content-Type: application/json" \\
  -d '{
    "characterId": "${activeChar.id}",
    "timeline": "${timeline}",
    "message": "${activeChar.starterPrompts[0]}"
  }'`;
    }

    return JSON.stringify(
      {
        characterId: activeChar.id,
        characterName: activeChar.displayName,
        timeline,
        sampleGreeting: greeting,
        systemInstruction,
        profile: {
          role: activeChar.role,
          appearanceContext: activeChar.appearanceContext,
          personalityCore: activeChar.personalityCore,
          toneStyle: activeChar.toneStyle,
          catchphrases: activeChar.catchphrases,
          addressingRules: activeChar.addressingRules,
          boundaries: activeChar.boundaries,
        },
      },
      null,
      2
    );
  };

  const snippetText = getSnippet();

  const handleCopy = async (key: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      onCopyToast(`Đã sao chép ${label}.`);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      onCopyToast('Không thể sao chép tự động.');
    }
  };

  const handleTryGet = async (path: string) => {
    setTesting(true);
    try {
      const res = await fetch(path);
      const data = await res.json();
      setLiveResult({
        endpoint: `GET ${path}`,
        status: res.status,
        body: JSON.stringify(data, null, 2).slice(0, 12000),
      });
    } catch (err) {
      setLiveResult({
        endpoint: `GET ${path}`,
        status: 0,
        body: err instanceof Error ? err.message : 'Lỗi kết nối API.',
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <main className="max-w-[1200px] mx-auto px-5 sm:px-8 py-10 space-y-10">
      {/* Header */}
      <section className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 pb-6 border-b border-[#E2E8F0]">
        <div className="space-y-2 max-w-2xl">
          <p className="text-xs font-medium text-[#1D5B79]">
            Tích hợp ứng dụng Gemini
          </p>
          <h1 className="font-serif text-[clamp(1.8rem,3vw,2.5rem)] font-semibold tracking-tight text-[#0F172A] leading-tight text-balance">
            API & Gói hồ sơ nhân vật Blue Hope
          </h1>
          <p className="text-[15px] text-[#475569] leading-relaxed">
            Mọi chỉnh sửa trong ngăn hồ sơ đều được cập nhật ngay trên REST API, OpenAPI 3.1 và mã tích hợp dưới đây. Bạn có thể gọi API trực tiếp hoặc dán thẳng <code className="font-mono text-[#1D5B79] text-sm">system_instruction</code> vào app tạo bởi Gemini.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => handleTryGet('/api/openapi.json')}
            className="px-4 py-2 text-xs font-medium text-[#0F172A] bg-[#FFFFFF] border border-[#CBD5E1] hover:border-[#1D5B79] rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            Xem OpenAPI 3.1
          </button>
          <button
            type="button"
            onClick={onDownloadBundle}
            className="px-4 py-2 text-xs font-medium text-white bg-[#1D5B79] hover:bg-[#16465D] rounded-lg transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            Tải gói JSON
          </button>
        </div>
      </section>

      {/* Base URL Row */}
      <section className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 bg-[#FFFFFF] border border-[#E2E8F0] rounded-xl">
        <div className="flex items-center gap-3 min-w-0">
          <span className="text-xs font-medium text-[#64748B] whitespace-nowrap shrink-0">
            Base URL
          </span>
          <code className="font-mono text-xs sm:text-sm text-[#0F172A] truncate">
            {baseUrl}
          </code>
        </div>
        <button
          type="button"
          onClick={() => handleCopy('base', baseUrl, 'Base URL')}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#1D5B79] bg-[#EAF2F6] hover:bg-[#DCEAF1] rounded-lg transition-colors whitespace-nowrap shrink-0 w-fit"
        >
          {copiedKey === 'base' ? (
            <Check className="w-3.5 h-3.5" />
          ) : (
            <Copy className="w-3.5 h-3.5" />
          )}
          {copiedKey === 'base' ? 'Đã chép' : 'Sao chép'}
        </button>
      </section>

      {/* Code Generator Studio */}
      <section className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-xl overflow-hidden">
        <div className="p-5 border-b border-[#E2E8F0] flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-[#475569]">
              <span className="font-medium text-[#0F172A]">Nhân vật</span>
              <select
                value={charId}
                onChange={(e) => setCharId(e.target.value)}
                className="px-3 py-1.5 text-xs bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D5B79]"
              >
                {characters.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.displayName}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-2 text-xs text-[#475569]">
              <span className="font-medium text-[#0F172A]">Mốc truyện</span>
              <select
                value={timeline}
                onChange={(e) => setTimeline(e.target.value as TimelineId)}
                className="px-3 py-1.5 text-xs bg-[#F7F9FB] border border-[#E2E8F0] rounded-lg text-[#0F172A] focus:outline-none focus:border-[#1D5B79]"
              >
                {STORY_META.timelines.map((tl) => (
                  <option key={tl.id} value={tl.id}>
                    {tl.label} ({tl.chapters})
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-0.5 p-1 bg-[#EFF4F7] rounded-lg overflow-x-auto max-w-full">
              {(
                [
                  { id: 'gemini', label: 'Gemini SDK' },
                  { id: 'fetch', label: 'JS fetch' },
                  { id: 'curl', label: 'cURL' },
                  { id: 'json', label: 'JSON' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSnippetKind(tab.id)}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    snippetKind === tab.id
                      ? 'bg-[#FFFFFF] text-[#1D5B79] shadow-xs'
                      : 'text-[#475569] hover:text-[#0F172A]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() =>
                handleCopy('snippet', snippetText, `mã ${snippetKind.toUpperCase()}`)
              }
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#1D5B79] hover:bg-[#16465D] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              {copiedKey === 'snippet' ? (
                <Check className="w-3.5 h-3.5" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copiedKey === 'snippet' ? 'Đã chép' : 'Sao chép mã'}
            </button>
          </div>
        </div>

        <pre className="p-5 bg-[#0F172A] text-[#E2E8F0] text-xs font-mono leading-relaxed overflow-x-auto max-h-[420px] scroll-quiet">
          {snippetText}
        </pre>
      </section>

      {/* Endpoints Reference Table */}
      <section className="space-y-4">
        <h2 className="font-serif text-xl font-semibold text-[#0F172A]">
          Danh sách REST API đang hoạt động
        </h2>

        <div className="bg-[#FFFFFF] border border-[#E2E8F0] rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F7F9FB] text-xs font-medium text-[#64748B]">
                  <th className="px-4 py-3 whitespace-nowrap">Phương thức</th>
                  <th className="px-4 py-3 whitespace-nowrap">Đường dẫn</th>
                  <th className="px-4 py-3">Mô tả</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">Thử nghiệm</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0] text-sm">
                {endpoints.map((ep) => (
                  <tr
                    key={`${ep.method}-${ep.path}`}
                    className="hover:bg-[#F7F9FB] transition-colors"
                  >
                    <td className="px-4 py-3 font-mono text-xs font-medium text-[#1D5B79] whitespace-nowrap">
                      {ep.method}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-[#0F172A] whitespace-nowrap">
                      {ep.path}
                    </td>
                    <td className="px-4 py-3 text-xs text-[#475569]">
                      {ep.desc}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      {ep.samplePath ? (
                        <button
                          type="button"
                          disabled={testing}
                          onClick={() => handleTryGet(ep.samplePath!)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[#1D5B79] hover:bg-[#EAF2F6] rounded-md transition-colors disabled:opacity-50"
                        >
                          <Play className="w-3 h-3" />
                          Gọi thử
                        </button>
                      ) : (
                        <span className="text-[11px] text-[#94A3B8]">
                          Gọi qua POST / PUT
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Live API Response Preview Modal/Inline Box */}
      {liveResult && (
        <section className="bg-[#FFFFFF] border border-[#C5DAE5] rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[#E2E8F0] flex items-center justify-between gap-3 bg-[#EAF2F6]">
            <div className="flex items-center gap-3 min-w-0">
              <span className="font-mono text-xs font-medium text-[#1D5B79] shrink-0 tabular-nums">
                HTTP {liveResult.status || 'ERR'}
              </span>
              <code className="font-mono text-xs text-[#0F172A] truncate">
                {liveResult.endpoint}
              </code>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() =>
                  handleCopy('live', liveResult.body, 'kết quả JSON')
                }
                className="px-2.5 py-1 text-xs font-medium text-[#1D5B79] hover:bg-[#DCEAF1] rounded-md transition-colors inline-flex items-center gap-1"
              >
                <Copy className="w-3 h-3" />
                Sao chép
              </button>
              <button
                type="button"
                onClick={() => setLiveResult(null)}
                className="p-1 text-[#475569] hover:text-[#0F172A] rounded-md"
                aria-label="Đóng kết quả API"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
          <pre className="p-4 text-xs font-mono leading-relaxed text-[#0F172A] bg-[#F7F9FB] overflow-x-auto max-h-[380px] scroll-quiet">
            {liveResult.body}
          </pre>
        </section>
      )}
    </main>
  );
}
