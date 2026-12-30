import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import nodemailer from 'nodemailer';
import path from 'path';
import { getGeminiClient } from './server/gemini.ts';
import {
  getAllCharacters,
  getCharacterById,
  isValidTimeline,
  mergeWithPartialPatch,
  resetCharacterOverride,
  updateCharacterOverride,
} from './server/store.ts';
import {
  STORY_META,
  buildBlueHopeCanon,
  buildOpenApiSpec,
  compileSystemInstruction,
  getTimelineMeta,
} from './src/shared/storyData.ts';
import type { ChatRequestBody, TimelineId } from './src/shared/types.ts';

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MODEL_NAME = 'gemini-3.5-flash-lite';

app.use(express.json({ limit: '12mb' }));

// CORS headers on /api/* so external apps can consume these endpoints directly
app.use('/api', (req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Author-Mode, X-Dev-Pin');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

function resolveBaseUrl(req: Request): string {
  if (process.env.APP_URL && process.env.APP_URL.startsWith('http')) {
    return process.env.APP_URL.replace(/\/$/, '');
  }
  const proto =
    (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0] ||
    req.protocol ||
    'http';
  const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

app.get('/api/story', (_req: Request, res: Response) => {
  res.json(STORY_META);
});

app.get('/api/openapi.json', (req: Request, res: Response) => {
  res.json(buildOpenApiSpec(resolveBaseUrl(req)));
});

app.get('/api/bluehope/canon', (req: Request, res: Response) => {
  const baseUrl = resolveBaseUrl(req);
  const characters = getAllCharacters();
  res.json(buildBlueHopeCanon(characters, `${baseUrl}/api/bluehope/generate`));
});

type BhBody = {
  systemInstruction?: { parts?: Array<{ text?: string }> };
  contents?: Array<{
    role?: string;
    parts?: Array<{
      text?: string;
      inlineData?: { mimeType?: string; data?: string };
    }>;
  }>;
  generationConfig?: { responseMimeType?: string };
};

function parseBhRequest(body: BhBody) {
  const contents = Array.isArray(body.contents) ? body.contents.slice(-12) : [];
  if (contents.length === 0) return { error: 'Thiếu nội dung tin nhắn.' as const };

  const systemText = (body.systemInstruction?.parts ?? [])
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
    .slice(0, 5000);

  const steps = contents
    .map((turn) => {
      const blocks: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; mime_type: string; data: string }
      > = [];
      for (const p of turn.parts ?? []) {
        if (typeof p?.text === 'string' && p.text.trim()) {
          blocks.push({ type: 'text', text: p.text.slice(0, 2500) });
        } else if (
          p?.inlineData?.data &&
          typeof p.inlineData.mimeType === 'string' &&
          /^image\/(jpeg|png|webp)$/.test(p.inlineData.mimeType)
        ) {
          blocks.push({
            type: 'image',
            mime_type: p.inlineData.mimeType,
            data: p.inlineData.data,
          });
        }
      }
      if (blocks.length === 0) return null;
      return turn.role === 'model'
        ? { type: 'model_output' as const, content: blocks }
        : { type: 'user_input' as const, content: blocks };
    })
    .filter((s): s is NonNullable<typeof s> => Boolean(s));

  if (steps.length === 0) return { error: 'Nội dung gửi lên không hợp lệ.' as const };
  const wantsJson = body.generationConfig?.responseMimeType === 'application/json';
  return { systemText, steps, wantsJson };
}

/**
 * Compatible server-side Gemini proxy for the Blue Hope Locket HTML app.
 * Accepts { systemInstruction, contents, generationConfig } and responds in
 * Gemini generateContent-compatible JSON shape while keeping GEMINI_API_KEY server-side.
 */
app.post('/api/bluehope/generate', async (req: Request, res: Response) => {
  try {
    const parsed = parseBhRequest((req.body ?? {}) as BhBody);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const { systemText, steps, wantsJson } = parsed;

    const ai = getGeminiClient();
    const requestPayload = {
      model: MODEL_NAME,
      input: steps,
      ...(systemText ? { system_instruction: systemText } : {}),
      generation_config: {
        thinking_level: 'minimal' as const,
        max_output_tokens: wantsJson ? 220 : 320,
      },
      ...(wantsJson
        ? {
            response_format: {
              type: 'text' as const,
              mime_type: 'application/json' as const,
              schema: {
                type: 'array' as const,
                items: { type: 'string' as const },
              },
            },
          }
        : {}),
      store: false,
    };

    let interaction;
    try {
      interaction = await ai.interactions.create(requestPayload);
    } catch (firstErr: unknown) {
      const fe = firstErr as { status?: number };
      if (wantsJson && fe?.status === 400) {
        // Retry without strict schema if caller expects an object JSON shape
        interaction = await ai.interactions.create({
          ...requestPayload,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
          },
        });
      } else {
        throw firstErr;
      }
    }

    const text = (interaction.output_text ?? '').trim();
    if (!text) {
      res.status(502).json({ error: 'Mô hình chưa trả về nội dung.' });
      return;
    }

    res.json({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text }],
          },
        },
      ],
      model: MODEL_NAME,
    });
  } catch (err: unknown) {
    const e = err as { status?: number; message?: string };
    const status =
      typeof e?.status === 'number' && e.status >= 400 && e.status < 600
        ? e.status
        : 500;
    const msg =
      e?.message || 'Không thể kết nối đến Gemini. Vui lòng thử lại sau.';
    console.error('[POST /api/bluehope/generate] error:', msg);
    res.status(status).json({ error: msg });
  }
});

/**
 * Low-latency SSE streaming endpoint for Blue Hope character chat.
 */
app.post('/api/bluehope/stream', async (req: Request, res: Response) => {
  let closed = false;
  res.on('close', () => {
    if (!res.writableEnded) closed = true;
  });

  try {
    const parsed = parseBhRequest((req.body ?? {}) as BhBody);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const { systemText, steps } = parsed;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const ai = getGeminiClient();
    const stream = await ai.interactions.create({
      model: MODEL_NAME,
      input: steps,
      ...(systemText ? { system_instruction: systemText } : {}),
      generation_config: {
        thinking_level: 'minimal',
        max_output_tokens: 320,
      },
      stream: true,
      store: false,
    });

    for await (const event of stream) {
      if (closed) break;
      if (
        event.event_type === 'step.delta' &&
        event.delta.type === 'text' &&
        event.delta.text
      ) {
        res.write(`data: ${JSON.stringify({ delta: event.delta.text })}\n\n`);
      }
    }

    if (!closed && !res.writableEnded) {
      res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      res.end();
    }
  } catch (err: unknown) {
    const e = err as { message?: string };
    const msg =
      e?.message || 'Không thể kết nối đến Gemini. Vui lòng thử lại sau.';
    console.error('[POST /api/bluehope/stream] error:', msg);
    if (!res.headersSent) {
      res.status(500).json({ error: msg });
    } else if (!closed && !res.writableEnded) {
      res.write(`data: ${JSON.stringify({ error: msg })}\n\n`);
      res.end();
    }
  } finally {
    if (res.headersSent && !res.writableEnded) {
      res.end();
    }
  }
});

app.get('/api/characters', (req: Request, res: Response) => {
  const tlParam = req.query.timeline;
  const timeline: TimelineId | null = isValidTimeline(tlParam) ? tlParam : null;
  const characters = getAllCharacters().map((profile) =>
    timeline
      ? {
          ...profile,
          systemInstruction: compileSystemInstruction(profile, timeline),
        }
      : profile
  );
  res.json({
    storyTitle: STORY_META.title,
    timeline: timeline ?? undefined,
    count: characters.length,
    characters,
  });
});

app.get('/api/characters/:id', (req: Request, res: Response) => {
  const profile = getCharacterById(req.params.id);
  if (!profile) {
    res.status(404).json({ error: 'Không tìm thấy nhân vật trong truyện Blue Hope.' });
    return;
  }
  const tlParam = req.query.timeline;
  const timeline: TimelineId = isValidTimeline(tlParam) ? tlParam : 'jeju';
  const tlMeta = getTimelineMeta(timeline);
  res.json({
    characterId: profile.id,
    characterName: profile.displayName,
    timeline,
    timelineLabel: tlMeta.label,
    systemInstruction: compileSystemInstruction(profile, timeline),
    sampleGreeting: profile.timelineNotes[timeline].sampleGreeting,
    profile,
  });
});

app.put('/api/characters/:id', (req: Request, res: Response) => {
  const updated = updateCharacterOverride(req.params.id, req.body);
  if (!updated) {
    res.status(404).json({ error: 'Không tìm thấy nhân vật để cập nhật.' });
    return;
  }
  const tlParam = req.query.timeline;
  const timeline: TimelineId = isValidTimeline(tlParam) ? tlParam : 'jeju';
  res.json({
    characterId: updated.id,
    characterName: updated.displayName,
    timeline,
    timelineLabel: getTimelineMeta(timeline).label,
    systemInstruction: compileSystemInstruction(updated, timeline),
    sampleGreeting: updated.timelineNotes[timeline].sampleGreeting,
    profile: updated,
  });
});

app.post('/api/characters/:id/reset', (req: Request, res: Response) => {
  const reset = resetCharacterOverride(req.params.id);
  if (!reset) {
    res.status(404).json({ error: 'Không tìm thấy nhân vật để khôi phục.' });
    return;
  }
  const tlParam = req.query.timeline;
  const timeline: TimelineId = isValidTimeline(tlParam) ? tlParam : 'jeju';
  res.json({
    characterId: reset.id,
    characterName: reset.displayName,
    timeline,
    timelineLabel: getTimelineMeta(timeline).label,
    systemInstruction: compileSystemInstruction(reset, timeline),
    sampleGreeting: reset.timelineNotes[timeline].sampleGreeting,
    profile: reset,
  });
});

app.get('/api/export/bundle', (req: Request, res: Response) => {
  const characters = getAllCharacters();
  const baseUrl = resolveBaseUrl(req);
  const bundle = {
    exportedAt: new Date().toISOString(),
    modelRecommendation: MODEL_NAME,
    apiEndpoints: {
      baseUrl,
      story: `${baseUrl}/api/story`,
      blueHopeCanon: `${baseUrl}/api/bluehope/canon`,
      blueHopeGenerate: `${baseUrl}/api/bluehope/generate`,
      characters: `${baseUrl}/api/characters`,
      chat: `${baseUrl}/api/chat`,
      openApi: `${baseUrl}/api/openapi.json`,
    },
    story: STORY_META,
    bhCanon: buildBlueHopeCanon(characters, `${baseUrl}/api/bluehope/generate`),
    characters: characters.map((profile) => ({
      ...profile,
      compiledSystemInstructions: Object.fromEntries(
        STORY_META.timelines.map((tl) => [
          tl.id,
          compileSystemInstruction(profile, tl.id),
        ])
      ),
    })),
  };
  res.setHeader(
    'Content-Disposition',
    'attachment; filename="blue-hope-characters.json"'
  );
  res.json(bundle);
});

app.post('/api/chat', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Partial<ChatRequestBody>;
    const characterId =
      typeof body.characterId === 'string' ? body.characterId.trim() : '';
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    const timeline: TimelineId = isValidTimeline(body.timeline)
      ? body.timeline
      : 'jeju';

    if (!characterId) {
      res.status(400).json({ error: 'Thiếu trường characterId.' });
      return;
    }
    if (!message) {
      res.status(400).json({ error: 'Tin nhắn không được để trống.' });
      return;
    }
    if (message.length > 2000) {
      res.status(400).json({ error: 'Tin nhắn quá dài (tối đa 2000 ký tự).' });
      return;
    }

    const baseProfile = getCharacterById(characterId);
    if (!baseProfile) {
      res.status(404).json({ error: `Không tìm thấy nhân vật: ${characterId}` });
      return;
    }

    const effectiveProfile = body.profileOverride
      ? mergeWithPartialPatch(baseProfile, body.profileOverride)
      : baseProfile;
    const userPersona =
      typeof body.userPersona === 'string'
        ? body.userPersona.trim().slice(0, 300)
        : undefined;
    const systemInstruction = compileSystemInstruction(
      effectiveProfile,
      timeline,
      userPersona
    );

    const safeHistory = Array.isArray(body.history)
      ? body.history
          .filter(
            (m): m is { role: 'user' | 'assistant'; text: string } =>
              Boolean(m) &&
              (m.role === 'user' || m.role === 'assistant') &&
              typeof m.text === 'string' &&
              m.text.trim().length > 0
          )
          .slice(-16)
      : [];

    const ai = getGeminiClient();

    const input =
      safeHistory.length === 0
        ? message
        : [
            ...safeHistory.map((turn) =>
              turn.role === 'user'
                ? {
                    type: 'user_input' as const,
                    content: [
                      { type: 'text' as const, text: turn.text.slice(0, 2000) },
                    ],
                  }
                : {
                    type: 'model_output' as const,
                    content: [
                      { type: 'text' as const, text: turn.text.slice(0, 2000) },
                    ],
                  }
            ),
            {
              type: 'user_input' as const,
              content: [{ type: 'text' as const, text: message }],
            },
          ];

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      input,
      system_instruction: systemInstruction,
      generation_config: { thinking_level: 'minimal' },
      store: false,
    });

    const reply = (interaction.output_text ?? '').trim();
    if (!reply) {
      res.status(502).json({
        error: 'Nhân vật chưa thể phản hồi lúc này. Vui lòng thử gửi lại.',
      });
      return;
    }

    res.json({
      reply,
      characterId: effectiveProfile.id,
      timeline,
      model: MODEL_NAME,
      systemInstructionUsed: systemInstruction,
    });
  } catch (err: unknown) {
    const e = err as { status?: number; message?: string };
    const status =
      typeof e?.status === 'number' && e.status >= 400 && e.status < 600
        ? e.status
        : 500;
    const msg =
      e?.message || 'Không thể kết nối đến dịch vụ Gemini. Vui lòng thử lại sau.';
    console.error('[POST /api/chat] error:', msg);
    res.status(status).json({ error: msg });
  }
});

// ===== MUSIC METADATA PROXY (APPLE MUSIC & SPOTIFY — NO API KEY NEEDED) =====
interface NormalizedMusicTrack {
  provider: 'apple' | 'spotify';
  id: string;
  title: string;
  artist: string;
  album: string;
  artworkUrl: string;
  trackUrl: string;
  previewUrl: string;
}

function safeHttpsUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    return u.toString();
  } catch {
    return '';
  }
}

function upgradeAppleArtwork(raw: unknown): string {
  const safe = safeHttpsUrl(raw);
  if (!safe) return '';
  return safe.replace(/\/\d+x\d+bb\./i, '/300x300bb.');
}

function normalizeAppleItem(item: Record<string, unknown>): NormalizedMusicTrack | null {
  const title = typeof item.trackName === 'string' && item.trackName.trim()
    ? item.trackName.trim()
    : (typeof item.collectionName === 'string' ? item.collectionName.trim() : '');
  if (!title) return null;
  const artist = typeof item.artistName === 'string' ? item.artistName.trim() : '';
  const album = typeof item.collectionName === 'string' ? item.collectionName.trim() : '';
  const idRaw = item.trackId ?? item.collectionId ?? '';
  const id = String(idRaw).replace(/[^\d]/g, '') || title;
  const trackUrl = safeHttpsUrl(item.trackViewUrl) || safeHttpsUrl(item.collectionViewUrl);
  const artworkUrl = upgradeAppleArtwork(item.artworkUrl100 || item.artworkUrl60);
  const previewUrl = safeHttpsUrl(item.previewUrl);
  return {
    provider: 'apple',
    id,
    title,
    artist,
    album,
    artworkUrl,
    trackUrl,
    previewUrl,
  };
}

function extractFirstHttpsUrl(raw: string): string {
  const m = raw.match(/https:\/\/[^\s<>"']+/i);
  return m ? m[0].replace(/[),.;]+$/, '') : raw.trim();
}

async function fetchAppleLookup(id: string, country: string): Promise<Record<string, unknown>[]> {
  const attempts = [
    country ? `https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}&entity=song&country=${encodeURIComponent(country)}` : '',
    `https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}&entity=song`,
    country ? `https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}&country=${encodeURIComponent(country)}` : '',
  ].filter(Boolean);
  for (const url of attempts) {
    try {
      const upstream = await fetch(url, {
        signal: AbortSignal.timeout(7000),
        headers: { Accept: 'application/json' },
      });
      if (!upstream.ok) continue;
      const data = (await upstream.json()) as { results?: Record<string, unknown>[] };
      const results = Array.isArray(data?.results) ? data.results : [];
      if (results.length > 0) return results;
    } catch {
      // Try next storefront fallback
    }
  }
  return [];
}

app.get('/api/music/search', async (req, res) => {
  const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const rawCountry = typeof req.query.country === 'string' ? req.query.country.trim().toLowerCase() : 'vn';
  const country = /^[a-z]{2}$/.test(rawCountry) ? rawCountry : 'vn';
  if (!rawQ || rawQ.length > 120) {
    res.status(400).json({ error: 'Vui lòng nhập tên bài hát hoặc ca sĩ (1–120 ký tự).' });
    return;
  }
  try {
    const urls = [
      `https://itunes.apple.com/search?term=${encodeURIComponent(rawQ)}&entity=song&limit=8&country=${country}`,
      ...(country !== 'us' ? [`https://itunes.apple.com/search?term=${encodeURIComponent(rawQ)}&entity=song&limit=8`] : []),
    ];
    let tracks: NormalizedMusicTrack[] = [];
    for (const apiUrl of urls) {
      const upstream = await fetch(apiUrl, {
        signal: AbortSignal.timeout(7000),
        headers: { Accept: 'application/json' },
      });
      if (!upstream.ok) continue;
      const data = (await upstream.json()) as { results?: Record<string, unknown>[] };
      tracks = (Array.isArray(data?.results) ? data.results : [])
        .map((item) => normalizeAppleItem(item))
        .filter((t): t is NormalizedMusicTrack => t !== null);
      if (tracks.length > 0) break;
    }
    res.json({ tracks });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Music search error';
    console.error('[GET /api/music/search] error:', msg);
    res.status(502).json({ error: 'Kết nối Apple Music tạm gián đoạn. Vui lòng thử lại.' });
  }
});

app.get('/api/music/resolve', async (req, res) => {
  const rawInput = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  const rawUrl = extractFirstHttpsUrl(rawInput);
  if (!rawUrl || rawUrl.length > 500) {
    res.status(400).json({ error: 'Vui lòng dán liên kết Apple Music hoặc Spotify hợp lệ.' });
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    res.status(400).json({ error: 'Liên kết không hợp lệ.' });
    return;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.port !== '' ||
    (parsed.hostname !== 'open.spotify.com' && parsed.hostname !== 'music.apple.com')
  ) {
    res.status(400).json({ error: 'Chỉ hỗ trợ liên kết từ open.spotify.com hoặc music.apple.com.' });
    return;
  }

  try {
    if (parsed.hostname === 'open.spotify.com') {
      const pathMatch = parsed.pathname.match(/^(?:\/intl-[a-z-]+)?\/(track|album|playlist)\/([A-Za-z0-9]+)/i);
      if (!pathMatch) {
        res.status(400).json({ error: 'Hãy dán link bài hát, album hoặc playlist từ Spotify.' });
        return;
      }
      const canonical = `https://open.spotify.com/${pathMatch[1].toLowerCase()}/${pathMatch[2]}`;
      const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(canonical)}`;
      const upstream = await fetch(oembedUrl, {
        signal: AbortSignal.timeout(7000),
        headers: { Accept: 'application/json' },
      });
      if (!upstream.ok) {
        res.status(502).json({ error: 'Không tìm thấy bài hát Spotify từ liên kết này.' });
        return;
      }
      const data = (await upstream.json()) as {
        title?: string;
        author_name?: string;
        thumbnail_url?: string;
      };
      const title = typeof data?.title === 'string' ? data.title.trim() : '';
      if (!title) {
        res.status(502).json({ error: 'Không đọc được thông tin bài hát Spotify.' });
        return;
      }
      const artist = typeof data?.author_name === 'string' ? data.author_name.trim() : '';
      const artworkUrl = safeHttpsUrl(data?.thumbnail_url);
      const track: NormalizedMusicTrack = {
        provider: 'spotify',
        id: pathMatch[2],
        title,
        artist,
        album: '',
        artworkUrl,
        trackUrl: canonical,
        previewUrl: '',
      };
      res.json({ track, tracks: [track] });
      return;
    }

    // music.apple.com (supports regional storefronts like /vn/, /kr/, /us/)
    const ccMatch = parsed.pathname.match(/^\/([a-z]{2})\//i);
    const country = ccMatch ? ccMatch[1].toLowerCase() : '';
    const iParam = parsed.searchParams.get('i') || '';
    const pathIdMatch = parsed.pathname.match(/\/(\d{4,20})(?:\/|$)/);
    const id = /^\d{4,20}$/.test(iParam) ? iParam : (pathIdMatch ? pathIdMatch[1] : '');
    if (!id) {
      res.status(400).json({ error: 'Liên kết Apple Music bị thiếu mã bài hát (số ở cuối link). Hãy sao chép lại link đầy đủ hoặc tìm tên bài ở ô bên trên.' });
      return;
    }
    const results = await fetchAppleLookup(id, country);
    const trackItems = results
      .filter((r) => r.wrapperType === 'track')
      .map((r) => normalizeAppleItem(r))
      .filter((t): t is NormalizedMusicTrack => t !== null);
    const fallbackItem = !trackItems.length && results[0] ? normalizeAppleItem(results[0]) : null;
    const track = trackItems[0] || fallbackItem;
    if (!track) {
      res.status(404).json({ error: 'Không tìm thấy bài hát tương ứng trên Apple Music. Hãy thử tìm trực tiếp tên bài hát ở ô bên trên.' });
      return;
    }
    if (!track.trackUrl) track.trackUrl = `https://music.apple.com/${country ? country + '/' : ''}song/${id}`;
    res.json({ track, tracks: trackItems.length ? trackItems.slice(0, 8) : [track] });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Music resolve error';
    console.error('[GET /api/music/resolve] error:', msg);
    res.status(502).json({ error: 'Kết nối dịch vụ nhạc tạm gián đoạn. Vui lòng thử lại.' });
  }
});

// ===== REAL-TIME LOCKET COMMUNITY ENGINE (PUBLIC REACTIONS, PUBLIC POSTS, 15-MIN MODERATION) =====
const LOCKET_DATA_DIR = path.resolve(process.cwd(), 'data');
const LOCKET_DATA_FILE = path.join(LOCKET_DATA_DIR, 'locket_community.json');
const MODERATION_REMOVAL_MS = 15 * 60 * 1000;
const MODERATION_MESSAGE = 'Bài đăng của bạn không phù hợp tiêu chuẩn cộng đồng, sẽ bị gỡ trong vòng 15 phút kể từ khi bị xóa.';
const ALLOWED_FILTERS = new Set(['filter-original', 'filter-warm', 'filter-jeju', 'filter-bw']);
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{2,80}$/;

interface CommunityReactionEntry {
  devices: string[];
  lastAt: number;
}

interface CommunityPostModeration {
  deletedAt: number;
  deleteAfter: number;
  message: string;
}

interface CommunityPost {
  id: string;
  authorId: string;
  authorName: string;
  authorAvatar: string;
  ownerDeviceId: string;
  ownerEmail: string;
  isPublic: true;
  isAuthorPost: false;
  caption: string;
  captionStyle: Record<string, unknown> | null;
  image: string;
  images: string[];
  filter: string;
  createdAt: number;
  moderation: CommunityPostModeration | null;
}

interface PurgedModerationNotice {
  id: string;
  postId: string;
  ownerDeviceId: string;
  message: string;
  deletedAt: number;
  purgedAt: number;
}

const DEFAULT_PINNED_EMOJIS = ['💙', '😂', '🥰', '✨', '🌊'];

interface CommunityState {
  reactions: Record<string, Record<string, CommunityReactionEntry>>;
  publicPosts: CommunityPost[];
  purgedNotices: PurgedModerationNotice[];
  defaultEmojis: string[];
  homeCoverImage: string;
  homeCoverCaption: string;
}

function sanitizeDefaultEmojis(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length !== 5) return null;
  const cleaned = raw.map((x) => (typeof x === 'string' ? x.trim() : ''));
  if (cleaned.some((em) => !em || em.length > 16)) return null;
  if (new Set(cleaned).size !== 5) return null;
  return cleaned;
}

function loadCommunityState(): CommunityState {
  try {
    if (fs.existsSync(LOCKET_DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(LOCKET_DATA_FILE, 'utf8')) as Partial<CommunityState>;
      const emojis = sanitizeDefaultEmojis(parsed?.defaultEmojis) || [...DEFAULT_PINNED_EMOJIS];
      const homeCoverImage = safeImageSrc(parsed?.homeCoverImage);
      const homeCoverCaption = typeof parsed?.homeCoverCaption === 'string' ? parsed.homeCoverCaption.trim().slice(0, 80) : '';
      return {
        reactions: parsed && typeof parsed.reactions === 'object' && parsed.reactions ? parsed.reactions : {},
        publicPosts: Array.isArray(parsed?.publicPosts) ? parsed.publicPosts : [],
        purgedNotices: Array.isArray(parsed?.purgedNotices) ? parsed.purgedNotices : [],
        defaultEmojis: emojis,
        homeCoverImage,
        homeCoverCaption,
      };
    }
  } catch (err) {
    console.error('[locket] failed to load state:', err);
  }
  return { reactions: {}, publicPosts: [], purgedNotices: [], defaultEmojis: [...DEFAULT_PINNED_EMOJIS], homeCoverImage: '', homeCoverCaption: '' };
}

const communityState: CommunityState = loadCommunityState();
const locketSseClients = new Set<Response>();

function saveCommunityState(): void {
  try {
    if (!fs.existsSync(LOCKET_DATA_DIR)) {
      fs.mkdirSync(LOCKET_DATA_DIR, { recursive: true });
    }
    const tmp = `${LOCKET_DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(communityState), 'utf8');
    fs.renameSync(tmp, LOCKET_DATA_FILE);
  } catch (err) {
    console.error('[locket] failed to persist state:', err);
  }
}

function broadcastLocketEvent(event: string, payload: unknown): void {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of Array.from(locketSseClients)) {
    try {
      client.write(frame);
    } catch {
      locketSseClients.delete(client);
    }
  }
}

function safeImageSrc(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_500_000) return '';
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  return safeHttpsUrl(trimmed);
}

function safeAvatarVal(raw: unknown): string {
  if (typeof raw !== 'string') return '💙';
  const trimmed = raw.trim();
  if (!trimmed) return '💙';
  if (trimmed.length <= 16) return trimmed;
  return safeImageSrc(trimmed) || '💙';
}

function sanitizeCaptionStyle(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type : '';
  if (!['text', 'review', 'location', 'weather', 'time', 'streak', 'season'].includes(type)) {
    return null;
  }
  const clean: Record<string, unknown> = {
    type,
    text: typeof obj.text === 'string' ? obj.text.slice(0, 120) : '',
  };
  if (type === 'review') {
    clean.rating = Math.max(1, Math.min(5, Number(obj.rating) || 5));
  } else if (type === 'season') {
    clean.symbol = typeof obj.symbol === 'string' ? obj.symbol.slice(0, 8) : '♑';
  }
  return clean;
}

function purgeExpiredModerationPosts(): string[] {
  const now = Date.now();
  const removedIds: string[] = [];
  const kept: CommunityPost[] = [];
  for (const post of communityState.publicPosts) {
    if (post.moderation && now >= post.moderation.deleteAfter) {
      removedIds.push(post.id);
      delete communityState.reactions[post.id];
      communityState.purgedNotices.unshift({
        id: `pn_${now}_${post.id}`,
        postId: post.id,
        ownerDeviceId: post.ownerDeviceId,
        message: post.moderation.message || MODERATION_MESSAGE,
        deletedAt: post.moderation.deletedAt,
        purgedAt: now,
      });
    } else {
      kept.push(post);
    }
  }
  if (removedIds.length > 0) {
    communityState.publicPosts = kept;
    communityState.purgedNotices = communityState.purgedNotices.slice(0, 200);
    saveCommunityState();
    for (const postId of removedIds) {
      broadcastLocketEvent('post_removed', { postId, reason: 'moderation_expired', serverTime: now });
    }
  }
  return removedIds;
}

function isAuthorizedModerator(req: Request): boolean {
  const envPin = process.env.AUTHOR_STUDIO_PIN;
  if (envPin && envPin.trim()) {
    const provided = String(req.headers['x-dev-pin'] || req.body?.pin || '').trim();
    return provided === envPin.trim();
  }
  // When AUTHOR_STUDIO_PIN is unset in preview, require explicit Author Studio header
  return String(req.headers['x-author-mode'] || '') === '1';
}

purgeExpiredModerationPosts();
const purgeTimer = setInterval(purgeExpiredModerationPosts, 15_000);
purgeTimer.unref?.();

const sseKeepAliveTimer = setInterval(() => {
  for (const client of Array.from(locketSseClients)) {
    try {
      client.write(': ping\n\n');
    } catch {
      locketSseClients.delete(client);
    }
  }
}, 25_000);
sseKeepAliveTimer.unref?.();

app.get('/api/locket/stream', (_req, res) => {
  purgeExpiredModerationPosts();
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  locketSseClients.add(res);
  res.write(`event: init\ndata: ${JSON.stringify({
    reactions: communityState.reactions,
    publicPosts: communityState.publicPosts,
    defaultEmojis: communityState.defaultEmojis,
    homeCoverImage: communityState.homeCoverImage,
    homeCoverCaption: communityState.homeCoverCaption,
    serverTime: Date.now(),
  })}\n\n`);

  res.on('close', () => {
    locketSseClients.delete(res);
  });
});

app.get('/api/locket/state', (_req, res) => {
  purgeExpiredModerationPosts();
  res.json({
    reactions: communityState.reactions,
    publicPosts: communityState.publicPosts,
    defaultEmojis: communityState.defaultEmojis,
    homeCoverImage: communityState.homeCoverImage,
    homeCoverCaption: communityState.homeCoverCaption,
    serverTime: Date.now(),
  });
});

app.post('/api/locket/default-emojis', (req, res) => {
  if (!isAuthorizedModerator(req)) {
    res.status(403).json({ error: 'Cần mở Chế độ Nhà phát triển để chỉnh sửa icon mặc định.' });
    return;
  }
  const emojis = sanitizeDefaultEmojis(req.body?.emojis);
  if (!emojis) {
    res.status(400).json({ error: 'Cần chọn đúng 5 icon khác nhau.' });
    return;
  }
  communityState.defaultEmojis = emojis;
  saveCommunityState();
  const now = Date.now();
  broadcastLocketEvent('default_emojis_updated', { defaultEmojis: emojis, serverTime: now });
  res.json({ ok: true, defaultEmojis: emojis, serverTime: now });
});

app.post('/api/locket/home-cover', (req, res) => {
  if (!isAuthorizedModerator(req)) {
    res.status(403).json({ error: 'Cần mở Chế độ Nhà phát triển để đổi ảnh khung chờ.' });
    return;
  }
  const rawImage = typeof req.body?.image === 'string' ? req.body.image.trim() : '';
  const image = rawImage ? safeImageSrc(rawImage) : '';
  if (rawImage && !image) {
    res.status(400).json({ error: 'Ảnh khung chờ không hợp lệ hoặc quá lớn.' });
    return;
  }
  const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim().slice(0, 80) : '';
  communityState.homeCoverImage = image;
  communityState.homeCoverCaption = image ? caption : '';
  saveCommunityState();
  const now = Date.now();
  broadcastLocketEvent('home_cover_updated', {
    homeCoverImage: communityState.homeCoverImage,
    homeCoverCaption: communityState.homeCoverCaption,
    serverTime: now,
  });
  res.json({
    ok: true,
    homeCoverImage: communityState.homeCoverImage,
    homeCoverCaption: communityState.homeCoverCaption,
    serverTime: now,
  });
});

app.post('/api/locket/reactions', (req, res) => {
  const postId = typeof req.body?.postId === 'string' ? req.body.postId.trim() : '';
  const emoji = typeof req.body?.emoji === 'string' ? req.body.emoji.trim() : '';
  const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId.trim() : '';

  if (!SAFE_ID_RE.test(postId) || !SAFE_ID_RE.test(deviceId) || !emoji || emoji.length > 16) {
    res.status(400).json({ error: 'Dữ liệu thả cảm xúc không hợp lệ.' });
    return;
  }

  const bucket = (communityState.reactions[postId] ||= {});
  const entry = (bucket[emoji] ||= { devices: [], lastAt: 0 });
  const existingIdx = entry.devices.indexOf(deviceId);
  let active = false;
  if (existingIdx >= 0) {
    entry.devices.splice(existingIdx, 1);
    active = false;
    if (entry.devices.length === 0) {
      delete bucket[emoji];
    }
  } else {
    entry.devices.push(deviceId);
    entry.lastAt = Date.now();
    active = true;
  }
  if (Object.keys(bucket).length === 0) {
    delete communityState.reactions[postId];
  }
  saveCommunityState();
  const nextPostReactions = communityState.reactions[postId] || {};
  broadcastLocketEvent('reaction_updated', { postId, reactions: nextPostReactions, serverTime: Date.now() });
  res.json({ ok: true, postId, emoji, active, reactions: nextPostReactions });
});

app.post('/api/locket/posts', (req, res) => {
  purgeExpiredModerationPosts();
  const rawId = typeof req.body?.id === 'string' ? req.body.id.trim() : `pu_${Date.now()}`;
  const id = SAFE_ID_RE.test(rawId) ? rawId : `pu_${Date.now()}`;
  const ownerDeviceId = typeof req.body?.ownerDeviceId === 'string' ? req.body.ownerDeviceId.trim() : '';
  const authorName = typeof req.body?.authorName === 'string' ? req.body.authorName.trim().slice(0, 40) : 'Bạn đọc';
  const ownerEmail = typeof req.body?.ownerEmail === 'string' ? req.body.ownerEmail.trim().slice(0, 80) : '';
  const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim().slice(0, 200) : '';
  const filterRaw = typeof req.body?.filter === 'string' ? req.body.filter.trim() : 'filter-original';
  const filter = ALLOWED_FILTERS.has(filterRaw) ? filterRaw : 'filter-original';
  const rawImages = Array.isArray(req.body?.images) ? req.body.images : (req.body?.image ? [req.body.image] : []);
  const images = rawImages.map(safeImageSrc).filter(Boolean).slice(0, 6);

  if (!SAFE_ID_RE.test(ownerDeviceId) || !images.length) {
    res.status(400).json({ error: 'Bài đăng công khai cần thiết bị hợp lệ và ít nhất 1 hình ảnh.' });
    return;
  }

  const existing = communityState.publicPosts.find((p) => p.id === id);
  if (existing) {
    res.json({ ok: true, post: existing });
    return;
  }

  const post: CommunityPost = {
    id,
    authorId: 'USER_PUBLIC',
    authorName: authorName || 'Bạn đọc',
    authorAvatar: safeAvatarVal(req.body?.authorAvatar),
    ownerDeviceId,
    ownerEmail,
    isPublic: true,
    isAuthorPost: false,
    caption,
    captionStyle: sanitizeCaptionStyle(req.body?.captionStyle),
    image: images[0],
    images,
    filter,
    createdAt: Date.now(),
    moderation: null,
  };

  communityState.publicPosts.unshift(post);
  if (communityState.publicPosts.length > 200) {
    communityState.publicPosts = communityState.publicPosts.slice(0, 200);
  }
  saveCommunityState();
  broadcastLocketEvent('post_created', { post, serverTime: Date.now() });
  res.status(201).json({ ok: true, post });
});

app.delete('/api/locket/posts/:id', (req, res) => {
  const postId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
  const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId.trim() : (typeof req.body?.deviceId === 'string' ? req.body.deviceId.trim() : '');
  const idx = communityState.publicPosts.findIndex((p) => p.id === postId);
  if (idx < 0) {
    res.status(404).json({ error: 'Không tìm thấy bài đăng.' });
    return;
  }
  if (!isAuthorizedModerator(req) && communityState.publicPosts[idx].ownerDeviceId !== deviceId) {
    res.status(403).json({ error: 'Bạn không có quyền xóa bài đăng này.' });
    return;
  }
  communityState.publicPosts.splice(idx, 1);
  delete communityState.reactions[postId];
  saveCommunityState();
  broadcastLocketEvent('post_removed', { postId, reason: 'owner_deleted', serverTime: Date.now() });
  res.json({ ok: true, postId });
});

app.post('/api/locket/moderation/flag', (req, res) => {
  if (!isAuthorizedModerator(req)) {
    res.status(403).json({ error: 'Chỉ Chế độ Nhà phát triển mới có quyền kiểm duyệt bài đăng.' });
    return;
  }
  const postId = typeof req.body?.postId === 'string' ? req.body.postId.trim() : '';
  const post = communityState.publicPosts.find((p) => p.id === postId);
  if (!post) {
    res.status(404).json({ error: 'Không tìm thấy bài đăng người dùng trên hệ thống.' });
    return;
  }
  const now = Date.now();
  post.moderation = {
    deletedAt: now,
    deleteAfter: now + MODERATION_REMOVAL_MS,
    message: MODERATION_MESSAGE,
  };
  saveCommunityState();
  broadcastLocketEvent('post_flagged', {
    postId: post.id,
    ownerDeviceId: post.ownerDeviceId,
    moderation: post.moderation,
    serverTime: now,
  });
  res.json({ ok: true, post });
});

app.post('/api/locket/moderation/restore', (req, res) => {
  if (!isAuthorizedModerator(req)) {
    res.status(403).json({ error: 'Chỉ Chế độ Nhà phát triển mới có quyền khôi phục bài đăng.' });
    return;
  }
  const postId = typeof req.body?.postId === 'string' ? req.body.postId.trim() : '';
  const post = communityState.publicPosts.find((p) => p.id === postId);
  if (!post) {
    res.status(404).json({ error: 'Không tìm thấy bài đăng.' });
    return;
  }
  post.moderation = null;
  saveCommunityState();
  broadcastLocketEvent('post_restored', { postId: post.id, serverTime: Date.now() });
  res.json({ ok: true, post });
});

// ============================================================
// Local Account Email Verification (Gmail SMTP 6-digit OTP)
// ============================================================
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_WINDOW_MS = 15 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_SENDS_PER_EMAIL = 5;
const OTP_MAX_SENDS_PER_IP = 15;
const OTP_HMAC_SECRET = process.env.OTP_SECRET || crypto.randomBytes(32).toString('hex');

interface OtpRecord {
  hash: string;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}

const emailOtpStore = new Map<string, OtpRecord>();
const emailSendLog = new Map<string, number[]>();
const ipSendLog = new Map<string, number[]>();

function isSmtpConfigured(): boolean {
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  return Boolean(user && pass && !user.startsWith('your_') && !pass.startsWith('your_'));
}

function hashOtpCode(email: string, code: string): string {
  return crypto.createHmac('sha256', OTP_HMAC_SECRET).update(`${email}:${code}`).digest('hex');
}

function escapeEmailHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripHeaderCrlf(input: string): string {
  return input.replace(/[\r\n]+/g, ' ').trim();
}

function recordWithinWindow(map: Map<string, number[]>, key: string, max: number): boolean {
  const now = Date.now();
  const recent = (map.get(key) || []).filter((ts) => now - ts < OTP_WINDOW_MS);
  if (recent.length >= max) {
    map.set(key, recent);
    return false;
  }
  recent.push(now);
  map.set(key, recent);
  return true;
}

function createSmtpTransporter() {
  const host = (process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const port = Number(process.env.SMTP_PORT || 465);
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').replace(/\s+/g, '');
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 12_000,
  });
}

const otpCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of emailOtpStore.entries()) {
    if (now > v.expiresAt) emailOtpStore.delete(k);
  }
  for (const [k, list] of emailSendLog.entries()) {
    const kept = list.filter((ts) => now - ts < OTP_WINDOW_MS);
    if (kept.length) emailSendLog.set(k, kept); else emailSendLog.delete(k);
  }
  for (const [k, list] of ipSendLog.entries()) {
    const kept = list.filter((ts) => now - ts < OTP_WINDOW_MS);
    if (kept.length) ipSendLog.set(k, kept); else ipSendLog.delete(k);
  }
}, 5 * 60_000);
otpCleanupTimer.unref?.();

app.get('/api/auth/email/status', (_req: Request, res: Response) => {
  res.json({ configured: isSmtpConfigured() });
});

app.post('/api/auth/email/send-code', async (req: Request, res: Response) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const nameRaw = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 40) : '';
  if (!EMAIL_RE.test(email)) {
    res.status(400).json({ error: 'Địa chỉ email không hợp lệ.' });
    return;
  }

  if (!isSmtpConfigured()) {
    res.status(503).json({
      code: 'SMTP_NOT_CONFIGURED',
      error: 'Chưa cấu hình SMTP Gmail trên máy chủ. Bạn hãy thêm SMTP_USER và SMTP_PASS (Mật khẩu ứng dụng Gmail) vào mục Secrets, hoặc dùng nút Đăng nhập với Google.',
    });
    return;
  }

  const now = Date.now();
  const prev = emailOtpStore.get(email);
  if (prev && now - prev.lastSentAt < OTP_COOLDOWN_MS) {
    const waitSec = Math.ceil((OTP_COOLDOWN_MS - (now - prev.lastSentAt)) / 1000);
    res.status(429).json({
      error: `Vui lòng chờ ${waitSec} giây trước khi gửi lại mã.`,
      retryAfterSec: waitSec,
    });
    return;
  }

  const clientIp = String(req.headers['x-forwarded-for'] || req.ip || 'unknown').split(',')[0].trim();
  if (!recordWithinWindow(emailSendLog, email, OTP_MAX_SENDS_PER_EMAIL) || !recordWithinWindow(ipSendLog, clientIp, OTP_MAX_SENDS_PER_IP)) {
    res.status(429).json({ error: 'Bạn đã yêu cầu gửi mã quá nhiều lần. Vui lòng thử lại sau 15 phút.' });
    return;
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  const record: OtpRecord = {
    hash: hashOtpCode(email, otp),
    expiresAt: now + OTP_TTL_MS,
    attempts: 0,
    lastSentAt: now,
  };
  emailOtpStore.set(email, record);

  const safeDisplayName = escapeEmailHtml(nameRaw || 'bạn');
  const fromAddr = stripHeaderCrlf(process.env.SMTP_FROM || `Blue Hope <${(process.env.SMTP_USER || '').trim()}>`);

  try {
    const transporter = createSmtpTransporter();
    await transporter.sendMail({
      from: fromAddr,
      to: email,
      subject: stripHeaderCrlf('Mã xác nhận đăng ký tài khoản Blue Hope'),
      text: `Chào ${nameRaw || 'bạn'},\n\nMã xác nhận tạo tài khoản Blue Hope của bạn là: ${otp}\n\nMã có hiệu lực trong 10 phút. Vui lòng không chia sẻ mã này cho bất kỳ ai.\n\nBlue Hope`,
      html: `<div style="font-family:Arial,sans-serif;max-width:440px;margin:0 auto;padding:24px;background:#0d0d0d;color:#f8fafc;border-radius:16px;border:1px solid #262626;">
        <h2 style="margin:0 0 12px;color:#7dd3fc;font-size:18px;">Blue Hope · Xác nhận email</h2>
        <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#e2e8f0;">Chào ${safeDisplayName}, đây là mã xác nhận để hoàn tất tạo tài khoản cục bộ của bạn:</p>
        <div style="text-align:center;margin:20px 0;padding:16px;background:#171717;border-radius:12px;border:1px solid rgba(125,211,252,0.35);">
          <span style="font-size:30px;font-weight:800;letter-spacing:8px;color:#7dd3fc;">${otp}</span>
        </div>
        <p style="margin:0;font-size:12px;line-height:1.5;color:#94a3b8;">Mã có hiệu lực trong <strong>10 phút</strong>. Nếu bạn không yêu cầu đăng ký, hãy bỏ qua email này.</p>
      </div>`,
    });
    res.json({ ok: true, cooldownSec: Math.round(OTP_COOLDOWN_MS / 1000), expiresInSec: Math.round(OTP_TTL_MS / 1000) });
  } catch (err: unknown) {
    emailOtpStore.delete(email);
    const e = err as { code?: string; message?: string };
    console.error('[POST /api/auth/email/send-code] SMTP error:', e?.code || e?.message || 'unknown');
    res.status(502).json({
      error: 'Không gửi được email xác nhận. Hãy kiểm tra lại SMTP_USER và Mật khẩu ứng dụng Gmail (SMTP_PASS).',
    });
  }
});

app.post('/api/auth/email/verify-code', (req: Request, res: Response) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\D/g, '') : '';
  if (!EMAIL_RE.test(email) || code.length !== 6) {
    res.status(400).json({ error: 'Vui lòng nhập đầy đủ mã xác nhận 6 số.' });
    return;
  }

  const record = emailOtpStore.get(email);
  if (!record) {
    res.status(400).json({ error: 'Chưa có mã xác nhận cho email này hoặc mã đã được sử dụng.' });
    return;
  }
  if (Date.now() > record.expiresAt) {
    emailOtpStore.delete(email);
    res.status(400).json({ error: 'Mã xác nhận đã hết hạn. Vui lòng gửi lại mã mới.' });
    return;
  }
  if (record.attempts >= OTP_MAX_ATTEMPTS) {
    emailOtpStore.delete(email);
    res.status(429).json({ error: 'Bạn đã nhập sai quá 5 lần. Vui lòng gửi lại mã mới.' });
    return;
  }

  const expected = Buffer.from(record.hash, 'hex');
  const actual = Buffer.from(hashOtpCode(email, code), 'hex');
  const match = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  if (!match) {
    record.attempts += 1;
    const left = OTP_MAX_ATTEMPTS - record.attempts;
    if (left <= 0) {
      emailOtpStore.delete(email);
      res.status(429).json({ error: 'Bạn đã nhập sai quá 5 lần. Vui lòng gửi lại mã mới.' });
      return;
    }
    res.status(400).json({ error: `Mã xác nhận không đúng (còn ${left} lần thử).` });
    return;
  }

  emailOtpStore.delete(email);
  res.json({ ok: true, email, verified: true });
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Blue Hope Studio running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
