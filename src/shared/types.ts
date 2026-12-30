export type TimelineId = 'jeju' | 'seoul' | 'reconcile' | 'epilogue';

export type CharacterGroup = 'main' | 'supporting';

export interface TimelineMeta {
  id: TimelineId;
  label: string;
  shortLabel: string;
  chapters: string;
  setting: string;
  mood: string;
  summary: string;
}

export interface StoryMeta {
  title: string;
  author: string;
  wattpadHandle: string;
  sourceUrl: string;
  chapterCount: number;
  betaCredits: string;
  premise: string;
  keyPlaces: Array<{ name: string; description: string }>;
  timelines: TimelineMeta[];
}

export interface TimelineProfileNote {
  location: string;
  emotionalState: string;
  relationshipContext: string;
  memoryAnchor: string;
  sampleGreeting: string;
}

export interface CharacterEditableFields {
  appearanceContext: string;
  personalityCore: string;
  toneStyle: string;
  catchphrases: string[];
  addressingRules: string;
  boundaries: string;
  timelineNotes: Record<TimelineId, TimelineProfileNote>;
}

export interface CharacterProfile extends CharacterEditableFields {
  id: string;
  name: string;
  displayName: string;
  role: string;
  group: CharacterGroup;
  povLabel: string;
  chaptersAppeared: string;
  featuredQuote: string;
  avatarUrl?: string;
  avatarZoom?: boolean;
  monogram: string;
  accentTint: string;
  starterPrompts: string[];
  isCustomized?: boolean;
  updatedAt?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  timeline: TimelineId;
}

export interface CompiledPromptResponse {
  characterId: string;
  characterName: string;
  timeline: TimelineId;
  timelineLabel: string;
  systemInstruction: string;
  sampleGreeting: string;
  profile: CharacterProfile;
}

export interface ChatRequestBody {
  characterId: string;
  timeline: TimelineId;
  message: string;
  history?: Array<{ role: 'user' | 'assistant'; text: string }>;
  profileOverride?: Partial<CharacterEditableFields>;
  userPersona?: string;
}

export interface ChatResponseBody {
  reply: string;
  characterId: string;
  timeline: TimelineId;
  model: string;
  systemInstructionUsed: string;
}
