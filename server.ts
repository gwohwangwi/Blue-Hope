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
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT || 3000);
const MODEL_NAME = 'gemini-3.5-flash-lite';

app.use(express.json({ limit: '12mb' }));

// CORS headers on public /api/* routes (skip wildcard CORS on sensitive /api/dev/* routes)
app.use('/api', (req: Request, res: Response, next: NextFunction) => {
  if (!req.path.startsWith('/dev/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Author-Mode, X-Dev-Token');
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

interface CharacterProfileCustomSection {
  label: string;
  content: string;
}

interface CharacterProfileOverride {
  fullName?: string;
  bio?: string;
  role?: string;
  location?: string;
  relationship?: string;
  connections?: string;
  firstChapter?: string;
  background?: string;
  personality?: string;
  habits?: string;
  tone?: string;
  quotes?: string;
  extraSections?: CharacterProfileCustomSection[];
  updatedAt?: number;
}

interface DevAuthRecord {
  salt: string;
  hash: string;
  updatedAt: number;
}

interface CommunityState {
  reactions: Record<string, Record<string, CommunityReactionEntry>>;
  publicPosts: CommunityPost[];
  purgedNotices: PurgedModerationNotice[];
  defaultEmojis: string[];
  homeCoverImage: string;
  homeCoverCaption: string;
  deletedNotifIds: string[];
  characterProfiles: Record<string, CharacterProfileOverride>;
  devAuth?: DevAuthRecord | null;
}

const VALID_CHAR_PROFILE_IDS = new Set([
  'jinie', 'joonie', 'jiho', 'heehee', 'suga', 'hopi', 'minnie', 'taetae', 'kookie',
]);

function sanitizeProfileText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  return raw.replace(/\r\n/g, '\n').trim().slice(0, maxLen);
}

function sanitizeCharacterProfile(raw: unknown): CharacterProfileOverride | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: CharacterProfileOverride = {};
  const fields: Array<[keyof CharacterProfileOverride, number]> = [
    ['fullName', 80],
    ['bio', 160],
    ['role', 80],
    ['location', 80],
    ['relationship', 100],
    ['connections', 180],
    ['firstChapter', 50],
    ['background', 600],
    ['personality', 500],
    ['habits', 400],
    ['tone', 300],
    ['quotes', 500],
  ];
  for (const [key, maxLen] of fields) {
    const v = sanitizeProfileText(obj[key], maxLen);
    if (v !== undefined) (out as Record<string, unknown>)[key] = v;
  }
  if (Array.isArray(obj.extraSections)) {
    out.extraSections = obj.extraSections
      .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object' && !Array.isArray(s))
      .map((s) => ({
        label: (typeof s.label === 'string' ? s.label.trim().slice(0, 50) : ''),
        content: (typeof s.content === 'string' ? s.content.replace(/\r\n/g, '\n').trim().slice(0, 450) : ''),
      }))
      .filter((s) => s.label && s.content)
      .slice(0, 8);
  }
  out.updatedAt = Date.now();
  return out;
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
      const deletedNotifIds = Array.isArray(parsed?.deletedNotifIds)
        ? parsed.deletedNotifIds.filter((x): x is string => typeof x === 'string' && SAFE_ID_RE.test(x)).slice(-300)
        : [];
      const characterProfiles: Record<string, CharacterProfileOverride> = {};
      if (parsed?.characterProfiles && typeof parsed.characterProfiles === 'object' && !Array.isArray(parsed.characterProfiles)) {
        for (const [cid, val] of Object.entries(parsed.characterProfiles)) {
          if (!VALID_CHAR_PROFILE_IDS.has(cid)) continue;
          const clean = sanitizeCharacterProfile(val);
          if (clean) characterProfiles[cid] = clean;
        }
      }
      const devAuth = parsed?.devAuth
        && typeof parsed.devAuth.salt === 'string'
        && /^[a-f0-9]{16,64}$/i.test(parsed.devAuth.salt)
        && typeof parsed.devAuth.hash === 'string'
        && /^[a-f0-9]{64,256}$/i.test(parsed.devAuth.hash)
        ? {
            salt: parsed.devAuth.salt,
            hash: parsed.devAuth.hash,
            updatedAt: Number(parsed.devAuth.updatedAt) || 0,
          }
        : null;
      return {
        reactions: parsed && typeof parsed.reactions === 'object' && parsed.reactions ? parsed.reactions : {},
        publicPosts: Array.isArray(parsed?.publicPosts) ? parsed.publicPosts : [],
        purgedNotices: Array.isArray(parsed?.purgedNotices) ? parsed.purgedNotices : [],
        defaultEmojis: emojis,
        homeCoverImage,
        homeCoverCaption,
        deletedNotifIds,
        characterProfiles,
        devAuth,
      };
    }
  } catch (err) {
    console.error('[locket] failed to load state:', err);
  }
  return {
    reactions: {},
    publicPosts: [],
    purgedNotices: [],
    defaultEmojis: [...DEFAULT_PINNED_EMOJIS],
    homeCoverImage: '',
    homeCoverCaption: '',
    deletedNotifIds: [],
    characterProfiles: {},
    devAuth: null,
  };
}

const communityState: CommunityState = loadCommunityState();
const locketSseClients = new Set<Response>();

function saveCommunityState(): boolean {
  try {
    if (!fs.existsSync(LOCKET_DATA_DIR)) {
      fs.mkdirSync(LOCKET_DATA_DIR, { recursive: true });
    }
    const tmp = `${LOCKET_DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(communityState), 'utf8');
    fs.renameSync(tmp, LOCKET_DATA_FILE);
    return true;
  } catch (err) {
    console.error('[locket] failed to persist state:', err);
    return false;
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
  if (!trimmed || trimmed.length > 4_500_000) return '';
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
    return trimmed.replace(/\s+/g, '');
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

// Separate salted scrypt digests (no plaintext passwords stored in source):
// - INITIAL_DEV_AUTH_DIGEST: initial login password (overridden when changed via communityState.devAuth)
// - IMMUTABLE_DEV_RECOVERY_DIGEST: fixed recovery code (never changed when login password is updated)
const INITIAL_DEV_AUTH_DIGEST: DevAuthRecord = {
  salt: '8290e85bf1a35ec90c29e540c9d3e534',
  hash: 'f494d6e065394311b52d9680133c33d4af93a15e237e5b34b68c169b8cf088b9320b6af5b1a05e2bb52f60513e511595d744937cc56f39f722ae4991d3958992',
  updatedAt: 0,
};
const IMMUTABLE_DEV_RECOVERY_DIGEST: DevAuthRecord = {
  salt: '801bc9b38eb355e4b71d9c0b3cc42b27',
  hash: '8499acbf14b4909e2d695a3c7432c5138be6ac9a61510618c35a5ba9fe9bb52c87961ce0999dfa2e8555b1e8cf6a1c99883f396d8bc2ddfe5b9eaadc5bb8ec32',
  updatedAt: 0,
};
const DEV_SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const DEV_RESET_TICKET_TTL_MS = 10 * 60 * 1000;
const DEV_FAIL_WINDOW_MS = 60 * 1000;
const DEV_MAX_FAILED_TRIES = 6;

const devSessions = new Map<string, number>();
const devResetTickets = new Map<string, number>();
const devFailAttempts = new Map<string, number[]>();

function getDevClientIp(req: Request): string {
  const xff = req.headers['x-forwarded-for'];
  const first = Array.isArray(xff) ? xff[0] : String(xff || '');
  return (first.split(',')[0].trim() || req.ip || req.socket?.remoteAddress || 'unknown');
}

function scryptHexAsync(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey.toString('hex'));
    });
  });
}

async function hashDevPassword(password: string): Promise<DevAuthRecord> {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scryptHexAsync(password, salt);
  return { salt, hash, updatedAt: Date.now() };
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function verifyAgainstDigest(candidate: unknown, record: DevAuthRecord): Promise<boolean> {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    const derived = await scryptHexAsync(trimmed, record.salt);
    return timingSafeHexEqual(derived, record.hash);
  } catch {
    return false;
  }
}

async function verifyDevLoginPassword(candidate: unknown): Promise<boolean> {
  const activeRecord = communityState.devAuth?.hash && communityState.devAuth?.salt
    ? communityState.devAuth
    : INITIAL_DEV_AUTH_DIGEST;
  return verifyAgainstDigest(candidate, activeRecord);
}

async function verifyDevRecoveryCode(candidate: unknown): Promise<boolean> {
  return verifyAgainstDigest(candidate, IMMUTABLE_DEV_RECOVERY_DIGEST);
}

function checkDevRateLimit(ip: string): { allowed: boolean; waitSec: number } {
  const now = Date.now();
  const recent = (devFailAttempts.get(ip) || []).filter((ts) => now - ts < DEV_FAIL_WINDOW_MS);
  devFailAttempts.set(ip, recent);
  if (recent.length >= DEV_MAX_FAILED_TRIES) {
    const waitSec = Math.max(1, Math.ceil((DEV_FAIL_WINDOW_MS - (now - recent[0])) / 1000));
    return { allowed: false, waitSec };
  }
  return { allowed: true, waitSec: 0 };
}

function recordDevFailure(ip: string): number {
  const now = Date.now();
  const recent = (devFailAttempts.get(ip) || []).filter((ts) => now - ts < DEV_FAIL_WINDOW_MS);
  recent.push(now);
  devFailAttempts.set(ip, recent);
  return Math.max(0, DEV_MAX_FAILED_TRIES - recent.length);
}

function clearDevFailures(ip: string): void {
  devFailAttempts.delete(ip);
}

function extractDevToken(req: Request): string {
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return String(req.headers['x-dev-token'] || '').trim();
}

function createDevSessionToken(): string {
  const now = Date.now();
  for (const [tok, exp] of devSessions.entries()) {
    if (now > exp) devSessions.delete(tok);
  }
  const token = crypto.randomBytes(32).toString('hex');
  devSessions.set(token, now + DEV_SESSION_TTL_MS);
  return token;
}

function hasValidDevSession(req: Request): boolean {
  const tok = extractDevToken(req);
  if (!tok || tok.length < 32) return false;
  const exp = devSessions.get(tok);
  if (!exp) return false;
  if (Date.now() > exp) {
    devSessions.delete(tok);
    return false;
  }
  return true;
}

function isAuthorizedModerator(req: Request): boolean {
  return hasValidDevSession(req);
}

const devAuthCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [tok, exp] of devSessions.entries()) {
    if (now > exp) devSessions.delete(tok);
  }
  for (const [tkt, exp] of devResetTickets.entries()) {
    if (now > exp) devResetTickets.delete(tkt);
  }
  for (const [ip, list] of devFailAttempts.entries()) {
    const kept = list.filter((ts) => now - ts < DEV_FAIL_WINDOW_MS);
    if (kept.length) devFailAttempts.set(ip, kept);
    else devFailAttempts.delete(ip);
  }
}, 5 * 60_000);
devAuthCleanupTimer.unref?.();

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
    deletedNotifIds: communityState.deletedNotifIds,
    characterProfiles: communityState.characterProfiles,
    serverTime: Date.now(),
  })}\n\n`);

  res.on('close', () => {
    locketSseClients.delete(res);
  });
});

app.get('/api/locket/state', (_req, res) => {
  purgeExpiredModerationPosts();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    reactions: communityState.reactions,
    publicPosts: communityState.publicPosts,
    defaultEmojis: communityState.defaultEmojis,
    homeCoverImage: communityState.homeCoverImage,
    homeCoverCaption: communityState.homeCoverCaption,
    deletedNotifIds: communityState.deletedNotifIds,
    characterProfiles: communityState.characterProfiles,
    serverTime: Date.now(),
  });
});

app.post('/api/locket/notifications/delete', (req, res) => {
  if (!isAuthorizedModerator(req)) {
    res.status(403).json({ error: 'Cần mở Chế độ Nhà phát triển để xóa thông báo.' });
    return;
  }
  const notifId = typeof req.body?.notifId === 'string' ? req.body.notifId.trim() : '';
  if (!SAFE_ID_RE.test(notifId)) {
    res.status(400).json({ error: 'Mã thông báo không hợp lệ.' });
    return;
  }
  if (!communityState.deletedNotifIds.includes(notifId)) {
    communityState.deletedNotifIds.push(notifId);
    if (communityState.deletedNotifIds.length > 300) {
      communityState.deletedNotifIds = communityState.deletedNotifIds.slice(-300);
    }
    saveCommunityState();
  }
  const now = Date.now();
  broadcastLocketEvent('notif_deleted', { notifId, serverTime: now });
  res.json({ ok: true, notifId, serverTime: now });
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
  if (!saveCommunityState()) {
    res.status(500).json({ error: 'Không thể ghi icon mặc định lên máy chủ.' });
    return;
  }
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
  if (!saveCommunityState()) {
    res.status(500).json({ error: 'Không thể ghi ảnh khung chờ lên máy chủ.' });
    return;
  }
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

app.post('/api/locket/character-profiles', (req, res) => {
  if (!isAuthorizedModerator(req)) {
    res.status(403).json({ error: 'Cần mở Chế độ Nhà phát triển để chỉnh sửa hồ sơ nhân vật.' });
    return;
  }
  const charId = typeof req.body?.charId === 'string' ? req.body.charId.trim() : '';
  if (!VALID_CHAR_PROFILE_IDS.has(charId)) {
    res.status(400).json({ error: 'Mã nhân vật không hợp lệ.' });
    return;
  }
  const reset = Boolean(req.body?.reset);
  if (reset) {
    delete communityState.characterProfiles[charId];
  } else {
    const profile = sanitizeCharacterProfile(req.body?.profile);
    if (!profile) {
      res.status(400).json({ error: 'Dữ liệu hồ sơ nhân vật không hợp lệ.' });
      return;
    }
    communityState.characterProfiles[charId] = profile;
  }
  if (!saveCommunityState()) {
    res.status(500).json({ error: 'Không thể lưu hồ sơ nhân vật lên máy chủ.' });
    return;
  }
  const now = Date.now();
  const savedProfile = reset ? null : communityState.characterProfiles[charId];
  broadcastLocketEvent('character_profile_updated', {
    charId,
    profile: savedProfile,
    reset,
    serverTime: now,
  });
  res.json({ ok: true, charId, profile: savedProfile, reset, serverTime: now });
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

// ============================================================
// Developer Studio Auth, Fixed Recovery (Mandatory Reset) & Safe Source Export
// ============================================================
const EXPORT_ALLOWED_EXTENSIONS = new Set(['.html', '.ts', '.tsx', '.js', '.jsx', '.css', '.json', '.md', '.example']);
const EXPORT_ALLOW_ROOT_FILES = ['index.html', 'package.json', 'tsconfig.json', 'vite.config.ts', 'server.ts', 'metadata.json', '.env.example'];
const EXPORT_ALLOW_DIRS = ['src', 'server'];
const EXPORT_BLOCKED_SEGMENTS = new Set(['node_modules', 'dist', '.git', 'data', 'assets']);

function collectSafeExportFiles(baseDir: string): Array<{ path: string; content: string }> {
  const resolvedBase = path.resolve(baseDir);
  const files: Array<{ path: string; content: string }> = [];
  const addFile = (relPath: string) => {
    const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const lowerBase = path.basename(cleanRel).toLowerCase();
    // Always protect real runtime secrets (.env, .env.local, credentials), only allow placeholder .env.example
    if (lowerBase !== '.env.example' && (lowerBase.startsWith('.env') || lowerBase.includes('secret') || lowerBase.includes('credential'))) return;
    const abs = path.resolve(resolvedBase, cleanRel);
    if (!abs.startsWith(resolvedBase + path.sep)) return;
    if (!fs.existsSync(abs)) return;
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > 1_200_000) return;
    if (!EXPORT_ALLOWED_EXTENSIONS.has(path.extname(cleanRel).toLowerCase())) return;
    files.push({ path: cleanRel, content: fs.readFileSync(abs, 'utf8') });
  };
  const walkDir = (relDir: string) => {
    const absDir = path.resolve(resolvedBase, relDir);
    if (!absDir.startsWith(resolvedBase + path.sep) || !fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (EXPORT_BLOCKED_SEGMENTS.has(entry.name) || entry.name.startsWith('.')) continue;
      const nextRel = path.posix.join(relDir.replace(/\\/g, '/'), entry.name);
      if (entry.isDirectory()) walkDir(nextRel);
      else if (entry.isFile()) addFile(nextRel);
    }
  };
  for (const rootFile of EXPORT_ALLOW_ROOT_FILES) addFile(rootFile);
  addFile('public/blue_hope_locket.html');
  for (const dir of EXPORT_ALLOW_DIRS) walkDir(dir);
  return files;
}

app.post('/api/dev/auth/login', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const ip = getDevClientIp(req);
  const limit = checkDevRateLimit(ip);
  if (!limit.allowed) {
    res.status(429).json({
      error: `Nhập sai quá nhiều lần. Vui lòng thử lại sau ${limit.waitSec} giây.`,
      retryAfterSec: limit.waitSec,
    });
    return;
  }
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!(await verifyDevLoginPassword(password))) {
    const triesLeft = recordDevFailure(ip);
    res.status(401).json({
      error: triesLeft > 0
        ? `Mật khẩu không đúng (còn ${triesLeft} lần thử).`
        : 'Nhập sai quá nhiều lần. Vui lòng chờ 60 giây rồi thử lại.',
      triesLeft,
    });
    return;
  }
  clearDevFailures(ip);
  const token = createDevSessionToken();
  res.json({
    ok: true,
    token,
    expiresInSec: Math.round(DEV_SESSION_TTL_MS / 1000),
    passwordCustomized: Boolean(communityState.devAuth?.hash),
  });
});

app.post('/api/dev/auth/logout', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const tok = extractDevToken(req);
  if (tok) devSessions.delete(tok);
  res.json({ ok: true });
});

app.post('/api/dev/auth/verify-recovery', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const ip = getDevClientIp(req);
  const limit = checkDevRateLimit(ip);
  if (!limit.allowed) {
    res.status(429).json({
      error: `Nhập sai quá nhiều lần. Vui lòng thử lại sau ${limit.waitSec} giây.`,
      retryAfterSec: limit.waitSec,
    });
    return;
  }
  const recoveryCode = typeof req.body?.recoveryCode === 'string' ? req.body.recoveryCode : '';
  if (!(await verifyDevRecoveryCode(recoveryCode))) {
    const triesLeft = recordDevFailure(ip);
    res.status(401).json({
      error: triesLeft > 0
        ? `Mã khôi phục không đúng (còn ${triesLeft} lần thử).`
        : 'Nhập sai quá nhiều lần. Vui lòng chờ 60 giây rồi thử lại.',
      triesLeft,
    });
    return;
  }
  clearDevFailures(ip);
  const now = Date.now();
  for (const [tkt, exp] of devResetTickets.entries()) {
    if (now > exp) devResetTickets.delete(tkt);
  }
  const resetTicket = crypto.randomBytes(32).toString('hex');
  devResetTickets.set(resetTicket, now + DEV_RESET_TICKET_TTL_MS);
  res.json({ ok: true, resetTicket, expiresInSec: Math.round(DEV_RESET_TICKET_TTL_MS / 1000) });
});

app.post('/api/dev/auth/complete-reset', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const resetTicket = typeof req.body?.resetTicket === 'string' ? req.body.resetTicket.trim() : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword.trim() : '';
  const confirmPassword = typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword.trim() : '';

  if (!resetTicket || resetTicket.length < 32) {
    res.status(401).json({ error: 'Phiên khôi phục không hợp lệ. Vui lòng nhập lại mã khôi phục.' });
    return;
  }
  const exp = devResetTickets.get(resetTicket);
  if (!exp || Date.now() > exp) {
    devResetTickets.delete(resetTicket);
    res.status(401).json({ error: 'Phiên khôi phục đã hết hạn. Vui lòng nhập lại mã khôi phục.' });
    return;
  }
  if (newPassword.length < 4 || newPassword.length > 64) {
    res.status(400).json({ error: 'Mật khẩu mới cần từ 4 đến 64 ký tự.' });
    return;
  }
  if (newPassword !== confirmPassword) {
    res.status(400).json({ error: 'Mật khẩu nhập lại không khớp.' });
    return;
  }

  // Consume single-use ticket, update ONLY login password (recovery digest stays untouched)
  devResetTickets.delete(resetTicket);
  communityState.devAuth = await hashDevPassword(newPassword);
  if (!saveCommunityState()) {
    res.status(500).json({ error: 'Không thể lưu mật khẩu mới lên máy chủ.' });
    return;
  }
  devSessions.clear();
  clearDevFailures(getDevClientIp(req));
  const token = createDevSessionToken();
  res.json({ ok: true, token, expiresInSec: Math.round(DEV_SESSION_TTL_MS / 1000) });
});

app.post('/api/dev/export-source', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!hasValidDevSession(req)) {
    res.status(401).json({ error: 'Vui lòng mở khóa Chế độ Nhà phát triển trước khi xuất mã nguồn.' });
    return;
  }
  const format = req.body?.format === 'html' ? 'html' : 'bundle';
  const baseDir = path.resolve(process.cwd());
  if (format === 'html') {
    const htmlPath = path.resolve(baseDir, 'public', 'blue_hope_locket.html');
    if (!htmlPath.startsWith(baseDir + path.sep) || !fs.existsSync(htmlPath)) {
      res.status(404).json({ error: 'Không tìm thấy tệp giao diện HTML.' });
      return;
    }
    const content = fs.readFileSync(htmlPath, 'utf8');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="blue-hope-locket.html"');
    res.send(content);
    return;
  }

  const files = collectSafeExportFiles(baseDir);
  const bundle = {
    app: 'Blue Hope Studio',
    exportedAt: new Date().toISOString(),
    fileCount: files.length,
    note: 'Đã kèm tệp mẫu .env.example. Vì lý do bảo mật, các khóa bí mật thực tế (.env) và dữ liệu riêng tư (data/) không được xuất ra trình duyệt.',
    files,
  };
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="blue-hope-full-source.json"');
  res.send(JSON.stringify(bundle, null, 2));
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
      app.use(express.static(distDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('blue_hope_locket.html') || filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
          }
        },
      }));
      app.get('*', (_req, res) => {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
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
