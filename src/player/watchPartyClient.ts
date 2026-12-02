import {
  buildApiUrl,
  StremioEpisodeVideo,
  StremioMediaItem,
} from '../addons/stremioProtocol';

export type WatchPartyControlMode = 'everyone' | 'host-only';
export type WatchPartyViewerStatus = 'playing' | 'paused' | 'buffering';
export type WatchPartySyncAction =
  | 'create'
  | 'join'
  | 'play'
  | 'pause'
  | 'seek'
  | 'episode'
  | 'media'
  | 'buffering'
  | 'ready'
  | 'control-mode'
  | 'leave';

export const WATCH_PARTY_REACTION_EMOJIS = ['😂', '🔥', '😱', '❤️', '👏', '🍿'] as const;
export type WatchPartyReactionEmoji = (typeof WATCH_PARTY_REACTION_EMOJIS)[number];

export interface WatchPartyParticipant {
  viewerId: string;
  userId: number;
  displayName: string;
  avatarColor: string;
  isHost: boolean;
  status: WatchPartyViewerStatus;
  positionSec: number;
  connected: boolean;
  joinedAtMs: number;
  lastSeenAtMs: number;
}

export interface WatchPartyChatMessage {
  id: string;
  viewerId: string;
  displayName: string;
  avatarColor: string;
  text: string;
  kind: 'chat' | 'system';
  createdAtMs: number;
}

export interface WatchPartyReactionEvent {
  id: string;
  code: string;
  viewerId: string;
  displayName: string;
  emoji: WatchPartyReactionEmoji;
  createdAtMs: number;
}

export interface WatchPartyPresenceDelta {
  code: string;
  seq: number;
  serverNowMs: number;
  positionSec: number;
  isPlaying: boolean;
  playbackSpeed: number;
  updatedAtServerMs: number;
  participants: WatchPartyParticipant[];
}

export interface WatchPartyRoomSnapshot {
  code: string;
  hostViewerId: string;
  controlMode: WatchPartyControlMode;
  media: StremioMediaItem;
  episode: StremioEpisodeVideo | null;
  preferredProviderCategory?: string;
  preferredStreamName?: string;
  positionSec: number;
  isPlaying: boolean;
  playbackSpeed: number;
  updatedAtServerMs: number;
  updatedByViewerId: string;
  updatedByName: string;
  lastAction: WatchPartySyncAction;
  seq: number;
  serverNowMs: number;
  participants: WatchPartyParticipant[];
  messages: WatchPartyChatMessage[];
}

export interface ActiveWatchPartySession {
  room: WatchPartyRoomSnapshot;
  viewerId: string;
  sseTicket: string;
  viewerKey: string;
}

const TAB_VIEWER_KEY_STORAGE = 'fablearc_watch_party_tab_key_v1';
let memoryFallbackViewerKey: string | null = null;

export function getOrCreateTabViewerKey(): string {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const existing = sessionStorage.getItem(TAB_VIEWER_KEY_STORAGE);
      if (existing && /^[a-zA-Z0-9_-]{8,36}$/.test(existing)) {
        return existing;
      }
      const generated = createRandomViewerKey();
      sessionStorage.setItem(TAB_VIEWER_KEY_STORAGE, generated);
      return generated;
    }
  } catch {
    // Fallback to in-memory key when sessionStorage is unavailable
  }
  if (!memoryFallbackViewerKey) {
    memoryFallbackViewerKey = createRandomViewerKey();
  }
  return memoryFallbackViewerKey;
}

function createRandomViewerKey(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = 'tab_';
  for (let i = 0; i < bytes.length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function normalizePartyCodeInput(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

export function buildWatchPartyInviteUrl(code: string): string {
  const cleanCode = normalizePartyCodeInput(code);
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}/?party=${encodeURIComponent(cleanCode)}`;
  }
  return `https://fablearc.vercel.app/?party=${encodeURIComponent(cleanCode)}`;
}

export function computeExpectedPartyPlayheadSec(
  snapshot: Pick<
    WatchPartyRoomSnapshot,
    'positionSec' | 'isPlaying' | 'playbackSpeed' | 'updatedAtServerMs'
  >,
  serverClockOffsetMs = 0,
): number {
  if (!snapshot.isPlaying) {
    return Math.max(0, snapshot.positionSec);
  }
  const estimatedServerNowMs = Date.now() + serverClockOffsetMs;
  const elapsedSec = Math.max(0, (estimatedServerNowMs - snapshot.updatedAtServerMs) / 1000);
  return Math.max(0, snapshot.positionSec + elapsedSec * (snapshot.playbackSpeed || 1));
}

function toCompactWireMedia(media: StremioMediaItem): StremioMediaItem {
  return {
    ...media,
    videos: [],
  };
}

async function postWatchPartyAction<T>(
  authToken: string,
  payload: Record<string, unknown>,
  keepalive = false,
): Promise<T> {
  const res = await fetch(buildApiUrl('/api/watch-party'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify(payload),
    keepalive,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const errMsg =
      typeof data.error === 'string' && data.error.trim()
        ? data.error
        : `Watch Party error (HTTP ${res.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

export async function createWatchPartyRoom(params: {
  authToken: string;
  media: StremioMediaItem;
  episode?: StremioEpisodeVideo | null;
  preferredProviderCategory?: string;
  preferredStreamName?: string;
  positionSec: number;
  isPlaying: boolean;
  playbackSpeed?: number;
  viewerKey?: string;
}): Promise<ActiveWatchPartySession> {
  const viewerKey = params.viewerKey || getOrCreateTabViewerKey();
  const result = await postWatchPartyAction<{
    room: WatchPartyRoomSnapshot;
    viewerId: string;
    sseTicket: string;
  }>(params.authToken, {
    action: 'create',
    viewerKey,
    media: toCompactWireMedia(params.media),
    episode: params.episode ?? null,
    preferredProviderCategory: params.preferredProviderCategory,
    preferredStreamName: params.preferredStreamName,
    positionSec: params.positionSec,
    isPlaying: params.isPlaying,
    playbackSpeed: params.playbackSpeed ?? 1,
  });

  return {
    room: result.room,
    viewerId: result.viewerId,
    sseTicket: result.sseTicket,
    viewerKey,
  };
}

export async function joinWatchPartyRoom(params: {
  authToken: string;
  code: string;
  viewerKey?: string;
}): Promise<ActiveWatchPartySession> {
  const viewerKey = params.viewerKey || getOrCreateTabViewerKey();
  const cleanCode = normalizePartyCodeInput(params.code);
  const result = await postWatchPartyAction<{
    room: WatchPartyRoomSnapshot;
    viewerId: string;
    sseTicket: string;
  }>(params.authToken, {
    action: 'join',
    code: cleanCode,
    viewerKey,
  });

  return {
    room: result.room,
    viewerId: result.viewerId,
    sseTicket: result.sseTicket,
    viewerKey,
  };
}

export async function syncWatchPartyState(params: {
  authToken: string;
  code: string;
  viewerKey?: string;
  event:
    | 'play'
    | 'pause'
    | 'seek'
    | 'episode'
    | 'media'
    | 'buffering'
    | 'ready'
    | 'heartbeat';
  positionSec?: number;
  isPlaying?: boolean;
  playbackSpeed?: number;
  episode?: StremioEpisodeVideo | null;
  media?: StremioMediaItem;
  preferredProviderCategory?: string;
  preferredStreamName?: string;
  viewerStatus?: WatchPartyViewerStatus;
}): Promise<WatchPartyRoomSnapshot> {
  const viewerKey = params.viewerKey || getOrCreateTabViewerKey();
  const res = await postWatchPartyAction<{ room: WatchPartyRoomSnapshot }>(
    params.authToken,
    {
      action: 'sync',
      code: params.code,
      viewerKey,
      event: params.event,
      positionSec: params.positionSec,
      isPlaying: params.isPlaying,
      playbackSpeed: params.playbackSpeed,
      episode: params.episode,
      media: params.media ? toCompactWireMedia(params.media) : undefined,
      preferredProviderCategory: params.preferredProviderCategory,
      preferredStreamName: params.preferredStreamName,
      viewerStatus: params.viewerStatus,
    },
  );
  return res.room;
}

export async function updateWatchPartyControlMode(params: {
  authToken: string;
  code: string;
  controlMode: WatchPartyControlMode;
  viewerKey?: string;
}): Promise<WatchPartyRoomSnapshot> {
  const viewerKey = params.viewerKey || getOrCreateTabViewerKey();
  const res = await postWatchPartyAction<{ room: WatchPartyRoomSnapshot }>(
    params.authToken,
    {
      action: 'control-mode',
      code: params.code,
      viewerKey,
      controlMode: params.controlMode,
    },
  );
  return res.room;
}

export async function sendWatchPartyChat(params: {
  authToken: string;
  code: string;
  text: string;
  viewerKey?: string;
}): Promise<WatchPartyChatMessage> {
  const viewerKey = params.viewerKey || getOrCreateTabViewerKey();
  const res = await postWatchPartyAction<{ message: WatchPartyChatMessage }>(
    params.authToken,
    {
      action: 'chat',
      code: params.code,
      viewerKey,
      text: params.text,
    },
  );
  return res.message;
}

export async function sendWatchPartyReaction(params: {
  authToken: string;
  code: string;
  emoji: WatchPartyReactionEmoji;
  viewerKey?: string;
}): Promise<WatchPartyReactionEvent> {
  const viewerKey = params.viewerKey || getOrCreateTabViewerKey();
  const res = await postWatchPartyAction<{ reaction: WatchPartyReactionEvent }>(
    params.authToken,
    {
      action: 'reaction',
      code: params.code,
      viewerKey,
      emoji: params.emoji,
    },
  );
  return res.reaction;
}

export async function leaveWatchPartyRoom(params: {
  authToken: string;
  code: string;
  viewerKey?: string;
}): Promise<void> {
  const viewerKey = params.viewerKey || getOrCreateTabViewerKey();
  await postWatchPartyAction<{ closed: boolean }>(
    params.authToken,
    {
      action: 'leave',
      code: params.code,
      viewerKey,
    },
    true,
  ).catch(() => {});
}

export function subscribeWatchPartyEvents(params: {
  code: string;
  sseTicket: string;
  onSync: (snapshot: WatchPartyRoomSnapshot) => void;
  onPresence: (delta: WatchPartyPresenceDelta) => void;
  onChat: (msg: WatchPartyChatMessage) => void;
  onReaction: (reaction: WatchPartyReactionEvent) => void;
  onRoomEnded?: (reason: string) => void;
}): () => void {
  if (typeof EventSource === 'undefined') {
    return () => {};
  }
  const url = buildApiUrl(
    `/api/watch-party/events?code=${encodeURIComponent(params.code)}&ticket=${encodeURIComponent(params.sseTicket)}`,
  );
  const es = new EventSource(url);
  let consecutiveErrors = 0;

  const handleOpen = () => {
    consecutiveErrors = 0;
  };

  const handleSync = (e: MessageEvent) => {
    consecutiveErrors = 0;
    try {
      const parsed = JSON.parse(e.data) as WatchPartyRoomSnapshot;
      params.onSync(parsed);
    } catch {
      // ignore malformed event
    }
  };

  const handlePresence = (e: MessageEvent) => {
    consecutiveErrors = 0;
    try {
      const parsed = JSON.parse(e.data) as WatchPartyPresenceDelta;
      params.onPresence(parsed);
    } catch {
      // ignore
    }
  };

  const handleChat = (e: MessageEvent) => {
    consecutiveErrors = 0;
    try {
      const parsed = JSON.parse(e.data) as WatchPartyChatMessage;
      params.onChat(parsed);
    } catch {
      // ignore
    }
  };

  const handleReaction = (e: MessageEvent) => {
    consecutiveErrors = 0;
    try {
      const parsed = JSON.parse(e.data) as WatchPartyReactionEvent;
      params.onReaction(parsed);
    } catch {
      // ignore
    }
  };

  const handlePartyError = (e: MessageEvent) => {
    try {
      const parsed = JSON.parse(e.data) as { error?: string };
      es.close();
      params.onRoomEnded?.(parsed?.error || 'Watch Party ended.');
    } catch {
      es.close();
      params.onRoomEnded?.('Watch Party ended.');
    }
  };

  const handleNativeError = () => {
    consecutiveErrors += 1;
    if (es.readyState === EventSource.CLOSED || consecutiveErrors >= 4) {
      es.close();
      params.onRoomEnded?.('Watch Party connection closed or room ended.');
    }
  };

  es.addEventListener('open', handleOpen);
  es.addEventListener('sync', handleSync as EventListener);
  es.addEventListener('presence', handlePresence as EventListener);
  es.addEventListener('chat', handleChat as EventListener);
  es.addEventListener('reaction', handleReaction as EventListener);
  es.addEventListener('party-error', handlePartyError as EventListener);
  es.addEventListener('error', handleNativeError);

  return () => {
    es.removeEventListener('open', handleOpen);
    es.removeEventListener('sync', handleSync as EventListener);
    es.removeEventListener('presence', handlePresence as EventListener);
    es.removeEventListener('chat', handleChat as EventListener);
    es.removeEventListener('reaction', handleReaction as EventListener);
    es.removeEventListener('party-error', handlePartyError as EventListener);
    es.removeEventListener('error', handleNativeError);
    es.close();
  };
}
