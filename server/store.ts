import fs from 'fs';
import path from 'path';
import {
  DEFAULT_CHARACTERS,
  DEFAULT_CHARACTER_MAP,
  mergeCharacterProfile,
} from '../src/shared/storyData.ts';
import type {
  CharacterEditableFields,
  CharacterProfile,
  TimelineId,
  TimelineProfileNote,
} from '../src/shared/types.ts';

type PartialTimelineNotes = Partial<
  Record<TimelineId, Partial<TimelineProfileNote>>
>;

interface StoredEditablePatch
  extends Omit<Partial<CharacterEditableFields>, 'timelineNotes'> {
  timelineNotes?: PartialTimelineNotes;
}

interface StoredOverrides {
  [characterId: string]: {
    fields: StoredEditablePatch;
    updatedAt: string;
  };
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const OVERRIDES_FILE = path.join(DATA_DIR, 'character-overrides.json');

const VALID_TIMELINES: TimelineId[] = ['jeju', 'seoul', 'reconcile', 'epilogue'];

let memoryOverrides: StoredOverrides = {};

function loadOverrides(): StoredOverrides {
  try {
    if (fs.existsSync(OVERRIDES_FILE)) {
      const raw = fs.readFileSync(OVERRIDES_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        memoryOverrides = parsed as StoredOverrides;
      }
    }
  } catch (err) {
    console.warn('Could not read character overrides file, starting fresh:', err);
  }
  return memoryOverrides;
}

function persistOverrides() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmp = `${OVERRIDES_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(memoryOverrides, null, 2), 'utf-8');
    fs.renameSync(tmp, OVERRIDES_FILE);
  } catch (err) {
    console.warn('Could not persist character overrides to disk:', err);
  }
}

loadOverrides();

function applyPatchToBase(
  base: CharacterProfile,
  patch: StoredEditablePatch
): CharacterProfile {
  const fullNotes: Record<TimelineId, TimelineProfileNote> = {
    jeju: { ...base.timelineNotes.jeju, ...(patch.timelineNotes?.jeju ?? {}) },
    seoul: { ...base.timelineNotes.seoul, ...(patch.timelineNotes?.seoul ?? {}) },
    reconcile: {
      ...base.timelineNotes.reconcile,
      ...(patch.timelineNotes?.reconcile ?? {}),
    },
    epilogue: {
      ...base.timelineNotes.epilogue,
      ...(patch.timelineNotes?.epilogue ?? {}),
    },
  };
  return mergeCharacterProfile(base, {
    ...patch,
    timelineNotes: fullNotes,
  });
}

export function sanitizeEditableFields(input: unknown): StoredEditablePatch {
  if (!input || typeof input !== 'object') {
    return {};
  }
  const src = input as Record<string, unknown>;
  const out: StoredEditablePatch = {};

  const strField = (k: keyof StoredEditablePatch, max = 3000) => {
    if (typeof src[k] === 'string') {
      return (src[k] as string).trim().slice(0, max);
    }
    return undefined;
  };

  const appearanceContext = strField('appearanceContext');
  if (appearanceContext !== undefined) out.appearanceContext = appearanceContext;

  const personalityCore = strField('personalityCore');
  if (personalityCore !== undefined) out.personalityCore = personalityCore;

  const toneStyle = strField('toneStyle');
  if (toneStyle !== undefined) out.toneStyle = toneStyle;

  const addressingRules = strField('addressingRules');
  if (addressingRules !== undefined) out.addressingRules = addressingRules;

  const boundaries = strField('boundaries');
  if (boundaries !== undefined) out.boundaries = boundaries;

  if (Array.isArray(src.catchphrases)) {
    out.catchphrases = src.catchphrases
      .filter((item): item is string => typeof item === 'string')
      .map((s) => s.trim().slice(0, 240))
      .filter(Boolean)
      .slice(0, 20);
  }

  if (src.timelineNotes && typeof src.timelineNotes === 'object') {
    const notesIn = src.timelineNotes as Record<string, unknown>;
    const notesOut: PartialTimelineNotes = {};
    for (const tid of VALID_TIMELINES) {
      const entry = notesIn[tid];
      if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        const clean: Partial<TimelineProfileNote> = {};
        if (typeof rec.location === 'string') {
          clean.location = rec.location.trim().slice(0, 1200);
        }
        if (typeof rec.emotionalState === 'string') {
          clean.emotionalState = rec.emotionalState.trim().slice(0, 1200);
        }
        if (typeof rec.relationshipContext === 'string') {
          clean.relationshipContext = rec.relationshipContext.trim().slice(0, 1200);
        }
        if (typeof rec.memoryAnchor === 'string') {
          clean.memoryAnchor = rec.memoryAnchor.trim().slice(0, 1200);
        }
        if (typeof rec.sampleGreeting === 'string') {
          clean.sampleGreeting = rec.sampleGreeting.trim().slice(0, 1200);
        }
        if (Object.keys(clean).length > 0) {
          notesOut[tid] = clean;
        }
      }
    }
    if (Object.keys(notesOut).length > 0) {
      out.timelineNotes = notesOut;
    }
  }

  return out;
}

export function isValidTimeline(id: unknown): id is TimelineId {
  return typeof id === 'string' && VALID_TIMELINES.includes(id as TimelineId);
}

export function getAllCharacters(): CharacterProfile[] {
  return DEFAULT_CHARACTERS.map((base) => {
    const entry = memoryOverrides[base.id];
    if (!entry) return { ...base, isCustomized: false };
    return {
      ...applyPatchToBase(base, entry.fields),
      isCustomized: true,
      updatedAt: entry.updatedAt,
    };
  });
}

export function getCharacterById(id: string): CharacterProfile | null {
  const base = DEFAULT_CHARACTER_MAP[id];
  if (!base) return null;
  const entry = memoryOverrides[id];
  if (!entry) return { ...base, isCustomized: false };
  return {
    ...applyPatchToBase(base, entry.fields),
    isCustomized: true,
    updatedAt: entry.updatedAt,
  };
}

export function updateCharacterOverride(
  id: string,
  patch: unknown
): CharacterProfile | null {
  const base = DEFAULT_CHARACTER_MAP[id];
  if (!base) return null;
  const clean = sanitizeEditableFields(patch);
  const existing = memoryOverrides[id]?.fields ?? {};
  const mergedTimelineNotes: PartialTimelineNotes = {
    ...(existing.timelineNotes ?? {}),
  };
  if (clean.timelineNotes) {
    for (const tid of VALID_TIMELINES) {
      if (clean.timelineNotes[tid]) {
        mergedTimelineNotes[tid] = {
          ...(existing.timelineNotes?.[tid] ?? {}),
          ...clean.timelineNotes[tid],
        };
      }
    }
  }
  const updatedFields: StoredEditablePatch = {
    ...existing,
    ...clean,
    ...(Object.keys(mergedTimelineNotes).length > 0
      ? { timelineNotes: mergedTimelineNotes }
      : {}),
  };
  const updatedAt = new Date().toISOString();
  memoryOverrides[id] = { fields: updatedFields, updatedAt };
  persistOverrides();
  return {
    ...applyPatchToBase(base, updatedFields),
    isCustomized: true,
    updatedAt,
  };
}

export function resetCharacterOverride(id: string): CharacterProfile | null {
  const base = DEFAULT_CHARACTER_MAP[id];
  if (!base) return null;
  if (memoryOverrides[id]) {
    delete memoryOverrides[id];
    persistOverrides();
  }
  return { ...base, isCustomized: false };
}

export function mergeWithPartialPatch(
  base: CharacterProfile,
  rawPatch: unknown
): CharacterProfile {
  return applyPatchToBase(base, sanitizeEditableFields(rawPatch));
}
