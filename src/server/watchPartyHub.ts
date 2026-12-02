import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { ServerResponse } from 'node:http';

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

export const ALLOWED_PARTY_REACTIONS = ['😂', '🔥', '😱', '❤️', '👏', '🍿'] as const;
export type WatchPartyReactionEmoji = (typeof ALLOWED_PARTY_REACTIONS)[number];

export interface WatchPartyEpisodeItem {
  id: string;
  name: string;
  season: number;
  episode: number;
  released?: string;
  overview?: string;
  thumbnail?: string;
}

export interface WatchPartyMediaSummary {
  id: string;
  imdbId?: string;
  name: string;
  type: 'movie' | 'series' | string;
  poster?: string;
  background?: string;
  imdbRating?: string;
  releaseInfo?: string;
  year?: string;
  description?: string;
  genres: string[];
  director: string[];
  cast: string[];
  videos: WatchPartyEpisodeItem[];
}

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
  media: WatchPartyMediaSummary;
  episode: WatchPartyEpisodeItem | null;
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

interface InternalParticipant extends WatchPartyParticipant {
  sseTicket: string;
  connections: Set<ServerResponse>;
  disconnectCleanupTimer: ReturnType<typeof setTimeout> | null;
}

interface InternalWatchPartyRoom {
  code: string;
  hostViewerId: string;
  hostUserId: number;
  controlMode: WatchPartyControlMode;
  media: WatchPartyMediaSummary;
  episode: WatchPartyEpisodeItem | null;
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
  createdAtMs: number;
  lastActivityAtMs: number;
  participants: Map<string, InternalParticipant>;
  messages: WatchPartyChatMessage[];
  emptyEvictTimer: ReturnType<typeof setTimeout> | null;
}

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_LENGTH = 6;
const MAX_ACTIVE_ROOMS = 200;
const MAX_HOSTED_ROOMS_PER_USER = 3;
const MAX_PARTICIPANTS_PER_ROOM = 12;
const MAX_SSE_CONNECTIONS_PER_PARTICIPANT = 3;
const MAX_SSE_WRITE_BUFFER_BYTES = 256 * 1024;
const MAX_CHAT_HISTORY = 50;
const MAX_CHAT_MESSAGE_CHARS = 280;
const EMPTY_ROOM_TTL_MS = 60_000;
const IDLE_ROOM_TTL_MS = 30 * 60_000;
const PARTICIPANT_DISCONNECT_GRACE_MS = 25_000;

export function normalizeRoomCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, ROOM_CODE_LENGTH);
}

export function isValidRoomCode(code: string): boolean {
  return /^[A-HJ-NP-Z2-9]{6}$/.test(code);
}

function sanitizeShortText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeAvatarColor(raw: unknown, fallback = '#E11D48'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return /^#[0-9a-fA-F]{3,8}$/.test(trimmed) ? trimmed : fallback;
}

function sanitizeSafeImageUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().slice(0, 500);
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function safeEqualStrings(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function sanitizeEpisodeInput(raw: unknown): WatchPartyEpisodeItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const ep = raw as Record<string, unknown>;
  const id = sanitizeShortText(ep.id, 96);
  if (!id) return null;
  const seasonNum = Number(ep.season);
  const episodeNum = Number(ep.episode);
  return {
    id,
    name:
      sanitizeShortText(ep.name, 140) ||
      `Episode ${Number.isFinite(episodeNum) ? episodeNum : 1}`,
    season: Number.isFinite(seasonNum) && seasonNum >= 0 ? Math.floor(seasonNum) : 1,
    episode: Number.isFinite(episodeNum) && episodeNum >= 0 ? Math.floor(episodeNum) : 1,
    released: sanitizeShortText(ep.released, 40) || undefined,
    overview: sanitizeShortText(ep.overview, 240) || undefined,
    thumbnail: sanitizeSafeImageUrl(ep.thumbnail),
  };
}

export function sanitizeMediaInput(raw: unknown): WatchPartyMediaSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const id = sanitizeShortText(m.id, 96);
  const name = sanitizeShortText(m.name, 160);
  if (!id || !name) return null;
  const rawType = sanitizeShortText(m.type, 16).toLowerCase();
  const type = rawType === 'series' ? 'series' : 'movie';

  const genres = Array.isArray(m.genres)
    ? m.genres
        .map((g) => sanitizeShortText(g, 32))
        .filter(Boolean)
        .slice(0, 8)
    : [];
  const director = Array.isArray(m.director)
    ? m.director
        .map((d) => sanitizeShortText(d, 48))
        .filter(Boolean)
        .slice(0, 4)
    : [];
  const cast = Array.isArray(m.cast)
    ? m.cast
        .map((c) => sanitizeShortText(c, 48))
        .filter(Boolean)
        .slice(0, 6)
    : [];

  // Keep room snapshot ultra-compact (~1 KB JSON) to protect Render's 5 GB outbound limit:
  // active episode lives in `room.episode`, and series episode catalogs hydrate directly from Cinemeta in the browser!
  return {
    id,
    imdbId:
      sanitizeShortText(m.imdbId, 32) || (id.startsWith('tt') ? id.split(':')[0] : undefined),
    name,
    type,
    poster: sanitizeSafeImageUrl(m.poster),
    background: sanitizeSafeImageUrl(m.background),
    imdbRating: sanitizeShortText(m.imdbRating, 12) || undefined,
    releaseInfo: sanitizeShortText(m.releaseInfo, 32) || undefined,
    year: sanitizeShortText(m.year, 12) || undefined,
    description: sanitizeShortText(m.description, 320) || undefined,
    genres,
    director,
    cast,
    videos: [],
  };
}

function normalizeViewerId(raw: unknown, fallbackUserId: number): string {
  if (typeof raw === 'string' && /^[a-zA-Z0-9_-]{6,40}$/.test(raw.trim())) {
    return `u${fallbackUserId}_${raw.trim()}`;
  }
  return `u${fallbackUserId}_${randomBytes(6).toString('hex')}`;
}

function clampPositionSec(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(43_200, Math.round(n * 100) / 100);
}

function clampPlaybackSpeed(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0.5, Math.min(2, Math.round(n * 100) / 100));
}

export class WatchPartyHub {
  private readonly rooms = new Map<string, InternalWatchPartyRoom>();
  private readonly idleSweepTimer: ReturnType<typeof setInterval>;

  constructor() {
    this.idleSweepTimer = setInterval(() => {
      this.sweepIdleRooms();
    }, 60_000);
    this.idleSweepTimer.unref?.();
  }

  public dispose(): void {
    clearInterval(this.idleSweepTimer);
    for (const code of this.rooms.keys()) {
      this.destroyRoom(code);
    }
  }

  public getActiveRoomCount(): number {
    return this.rooms.size;
  }

  public removeAllUserSessions(userId: number): void {
    for (const room of Array.from(this.rooms.values())) {
      for (const participant of Array.from(room.participants.values())) {
        if (participant.userId === userId) {
          this.removeParticipantFromRoom(room, participant);
        }
      }
    }
  }

  private generateUniqueRoomCode(): string {
    for (let attempt = 0; attempt < 25; attempt++) {
      const bytes = randomBytes(ROOM_CODE_LENGTH);
      let code = '';
      for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
        code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
      }
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('Unable to allocate Watch Party code right now.');
  }

  private computeLivePlayheadSec(room: InternalWatchPartyRoom, nowMs = Date.now()): number {
    if (!room.isPlaying) return room.positionSec;
    const elapsedSec = Math.max(0, (nowMs - room.updatedAtServerMs) / 1000);
    return clampPositionSec(room.positionSec + elapsedSec * room.playbackSpeed);
  }

  private appendSystemMessage(
    room: InternalWatchPartyRoom,
    viewerId: string,
    displayName: string,
    avatarColor: string,
    text: string,
  ): void {
    room.messages.push({
      id: `${Date.now()}-${randomBytes(3).toString('hex')}`,
      viewerId,
      displayName,
      avatarColor,
      text: sanitizeShortText(text, MAX_CHAT_MESSAGE_CHARS),
      kind: 'system',
      createdAtMs: Date.now(),
    });
    if (room.messages.length > MAX_CHAT_HISTORY) {
      room.messages.splice(0, room.messages.length - MAX_CHAT_HISTORY);
    }
  }

  private serializeParticipants(room: InternalWatchPartyRoom): WatchPartyParticipant[] {
    return Array.from(room.participants.values()).map((p) => ({
      viewerId: p.viewerId,
      userId: p.userId,
      displayName: p.displayName,
      avatarColor: p.avatarColor,
      isHost: p.viewerId === room.hostViewerId,
      status: p.status,
      positionSec: p.positionSec,
      connected: p.connections.size > 0 || p.connected,
      joinedAtMs: p.joinedAtMs,
      lastSeenAtMs: p.lastSeenAtMs,
    }));
  }

  private buildSnapshot(room: InternalWatchPartyRoom): WatchPartyRoomSnapshot {
    const nowMs = Date.now();
    return {
      code: room.code,
      hostViewerId: room.hostViewerId,
      controlMode: room.controlMode,
      media: room.media,
      episode: room.episode,
      preferredProviderCategory: room.preferredProviderCategory,
      preferredStreamName: room.preferredStreamName,
      positionSec: room.positionSec,
      isPlaying: room.isPlaying,
      playbackSpeed: room.playbackSpeed,
      updatedAtServerMs: room.updatedAtServerMs,
      updatedByViewerId: room.updatedByViewerId,
      updatedByName: room.updatedByName,
      lastAction: room.lastAction,
      seq: room.seq,
      serverNowMs: nowMs,
      participants: this.serializeParticipants(room),
      messages: [...room.messages],
    };
  }

  private buildPresenceDelta(room: InternalWatchPartyRoom): WatchPartyPresenceDelta {
    return {
      code: room.code,
      seq: room.seq,
      serverNowMs: Date.now(),
      positionSec: room.positionSec,
      isPlaying: room.isPlaying,
      playbackSpeed: room.playbackSpeed,
      updatedAtServerMs: room.updatedAtServerMs,
      participants: this.serializeParticipants(room),
    };
  }

  private writeSseEvent(res: ServerResponse, eventName: string, data: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    // Protect server memory against slow/stalled readers
    if (res.writableLength > MAX_SSE_WRITE_BUFFER_BYTES) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      return;
    }
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Closed socket cleaned up by req/res close listener
    }
  }

  private broadcastRoomSnapshot(room: InternalWatchPartyRoom): WatchPartyRoomSnapshot {
    const snapshot = this.buildSnapshot(room);
    for (const participant of room.participants.values()) {
      for (const conn of participant.connections) {
        this.writeSseEvent(conn, 'sync', snapshot);
      }
    }
    return snapshot;
  }

  private broadcastPresenceDelta(room: InternalWatchPartyRoom): void {
    const delta = this.buildPresenceDelta(room);
    for (const participant of room.participants.values()) {
      for (const conn of participant.connections) {
        this.writeSseEvent(conn, 'presence', delta);
      }
    }
  }

  private broadcastCustomEvent(
    room: InternalWatchPartyRoom,
    eventName: string,
    payload: unknown,
  ): void {
    for (const participant of room.participants.values()) {
      for (const conn of participant.connections) {
        this.writeSseEvent(conn, eventName, payload);
      }
    }
  }

  private uniqueDisplayName(
    room: InternalWatchPartyRoom,
    baseName: string,
    viewerId: string,
  ): string {
    const cleanBase = sanitizeShortText(baseName, 40) || 'Viewer';
    const existingSameName = Array.from(room.participants.values()).filter(
      (p) =>
        p.viewerId !== viewerId &&
        p.displayName.toLowerCase().startsWith(cleanBase.toLowerCase()),
    );
    if (existingSameName.length === 0) return cleanBase;
    const exactCollision = Array.from(room.participants.values()).some(
      (p) => p.viewerId !== viewerId && p.displayName.toLowerCase() === cleanBase.toLowerCase(),
    );
    if (!exactCollision) return cleanBase;
    return `${cleanBase} (${existingSameName.length + 1})`;
  }

  private scheduleEmptyEvictionIfNeeded(room: InternalWatchPartyRoom): void {
    const anyParticipant = room.participants.size > 0;
    const anyConnected = Array.from(room.participants.values()).some(
      (p) => p.connections.size > 0,
    );
    if (!anyParticipant || !anyConnected) {
      if (!room.emptyEvictTimer) {
        room.emptyEvictTimer = setTimeout(() => {
          this.destroyRoom(room.code);
        }, EMPTY_ROOM_TTL_MS);
        room.emptyEvictTimer.unref?.();
      }
    } else if (room.emptyEvictTimer) {
      clearTimeout(room.emptyEvictTimer);
      room.emptyEvictTimer = null;
    }
  }

  private closeParticipantConnections(p: InternalParticipant, reason?: string): void {
    for (const conn of p.connections) {
      if (!conn.writableEnded && !conn.destroyed) {
        try {
          if (reason) {
            conn.write(`event: party-error\ndata: ${JSON.stringify({ error: reason })}\n\n`);
          }
          conn.end();
        } catch {
          // ignore
        }
      }
    }
    p.connections.clear();
  }

  private destroyRoom(code: string): void {
    const room = this.rooms.get(code);
    if (!room) return;
    if (room.emptyEvictTimer) {
      clearTimeout(room.emptyEvictTimer);
      room.emptyEvictTimer = null;
    }
    for (const p of room.participants.values()) {
      if (p.disconnectCleanupTimer) {
        clearTimeout(p.disconnectCleanupTimer);
        p.disconnectCleanupTimer = null;
      }
      this.closeParticipantConnections(p, 'Watch Party ended.');
    }
    room.participants.clear();
    this.rooms.delete(code);
  }

  private sweepIdleRooms(): void {
    const now = Date.now();
    for (const [code, room] of this.rooms.entries()) {
      if (now - room.lastActivityAtMs > IDLE_ROOM_TTL_MS) {
        this.destroyRoom(code);
      }
    }
  }

  public createRoom(params: {
    userId: number;
    displayName: string;
    avatarColor: string;
    clientViewerKey?: unknown;
    media: unknown;
    episode?: unknown;
    preferredProviderCategory?: unknown;
    preferredStreamName?: unknown;
    positionSec?: unknown;
    isPlaying?: unknown;
    playbackSpeed?: unknown;
  }): { room: WatchPartyRoomSnapshot; viewerId: string; sseTicket: string } {
    this.sweepIdleRooms();

    // 1. Per-user hosted room cap: evict caller's own oldest hosted room if they exceed MAX_HOSTED_ROOMS_PER_USER
    const userHostedRooms = Array.from(this.rooms.values())
      .filter((r) => r.hostUserId === params.userId)
      .sort((a, b) => a.lastActivityAtMs - b.lastActivityAtMs);
    while (userHostedRooms.length >= MAX_HOSTED_ROOMS_PER_USER) {
      const oldestUserRoom = userHostedRooms.shift();
      if (oldestUserRoom) {
        this.destroyRoom(oldestUserRoom.code);
      }
    }

    // 2. Global room cap: ONLY evict disconnected/empty rooms — never evict another user's live room!
    if (this.rooms.size >= MAX_ACTIVE_ROOMS) {
      let oldestDisconnectedCode: string | null = null;
      let oldestTs = Infinity;
      for (const [code, r] of this.rooms.entries()) {
        if (r.emptyEvictTimer !== null && r.lastActivityAtMs < oldestTs) {
          oldestTs = r.lastActivityAtMs;
          oldestDisconnectedCode = code;
        }
      }
      if (oldestDisconnectedCode) {
        this.destroyRoom(oldestDisconnectedCode);
      } else {
        throw new Error('Watch Party server capacity reached. Please try again shortly.');
      }
    }

    const media = sanitizeMediaInput(params.media);
    if (!media) {
      throw new Error('Valid movie or series metadata is required to start a Watch Party.');
    }
    const episode = sanitizeEpisodeInput(params.episode);
    const code = this.generateUniqueRoomCode();
    const nowMs = Date.now();
    const viewerId = normalizeViewerId(params.clientViewerKey, params.userId);
    const cleanName = sanitizeShortText(params.displayName, 40) || 'Host';
    const avatarColor = sanitizeAvatarColor(params.avatarColor, '#E11D48');
    const posSec = clampPositionSec(params.positionSec);
    const isPlaying = Boolean(params.isPlaying);
    const sseTicket = randomBytes(24).toString('base64url');

    const hostParticipant: InternalParticipant = {
      viewerId,
      userId: params.userId,
      displayName: cleanName,
      avatarColor,
      isHost: true,
      status: isPlaying ? 'playing' : 'paused',
      positionSec: posSec,
      connected: true,
      joinedAtMs: nowMs,
      lastSeenAtMs: nowMs,
      sseTicket,
      connections: new Set(),
      disconnectCleanupTimer: null,
    };

    const room: InternalWatchPartyRoom = {
      code,
      hostViewerId: viewerId,
      hostUserId: params.userId,
      controlMode: 'everyone',
      media,
      episode,
      preferredProviderCategory:
        sanitizeShortText(params.preferredProviderCategory, 32) || undefined,
      preferredStreamName: sanitizeShortText(params.preferredStreamName, 80) || undefined,
      positionSec: posSec,
      isPlaying,
      playbackSpeed: clampPlaybackSpeed(params.playbackSpeed),
      updatedAtServerMs: nowMs,
      updatedByViewerId: viewerId,
      updatedByName: cleanName,
      lastAction: 'create',
      seq: 1,
      createdAtMs: nowMs,
      lastActivityAtMs: nowMs,
      participants: new Map([[viewerId, hostParticipant]]),
      messages: [],
      emptyEvictTimer: null,
    };

    this.appendSystemMessage(
      room,
      viewerId,
      cleanName,
      avatarColor,
      `${cleanName} started the Watch Party.`,
    );
    this.scheduleEmptyEvictionIfNeeded(room);
    this.rooms.set(code, room);

    return {
      room: this.buildSnapshot(room),
      viewerId,
      sseTicket,
    };
  }

  public joinRoom(params: {
    code: unknown;
    userId: number;
    displayName: string;
    avatarColor: string;
    clientViewerKey?: unknown;
  }): { room: WatchPartyRoomSnapshot; viewerId: string; sseTicket: string } {
    const code = normalizeRoomCode(params.code);
    if (!isValidRoomCode(code)) {
      throw new Error('Please enter a valid 6-character Watch Party code.');
    }
    const room = this.rooms.get(code);
    if (!room) {
      throw new Error('Watch Party room not found or has already ended.');
    }

    const nowMs = Date.now();
    const viewerId = normalizeViewerId(params.clientViewerKey, params.userId);
    const existing = room.participants.get(viewerId);
    if (!existing && room.participants.size >= MAX_PARTICIPANTS_PER_ROOM) {
      throw new Error(`This Watch Party is full (max ${MAX_PARTICIPANTS_PER_ROOM} viewers).`);
    }

    const livePos = this.computeLivePlayheadSec(room, nowMs);
    room.positionSec = livePos;
    room.updatedAtServerMs = nowMs;
    room.lastActivityAtMs = nowMs;

    if (existing) {
      if (existing.disconnectCleanupTimer) {
        clearTimeout(existing.disconnectCleanupTimer);
        existing.disconnectCleanupTimer = null;
      }
      existing.connected = true;
      existing.lastSeenAtMs = nowMs;
      this.scheduleEmptyEvictionIfNeeded(room);
      return {
        room: this.buildSnapshot(room),
        viewerId,
        sseTicket: existing.sseTicket,
      };
    }

    const displayName = this.uniqueDisplayName(room, params.displayName, viewerId);
    const avatarColor = sanitizeAvatarColor(params.avatarColor, '#38BDF8');
    const sseTicket = randomBytes(24).toString('base64url');

    const participant: InternalParticipant = {
      viewerId,
      userId: params.userId,
      displayName,
      avatarColor,
      isHost: viewerId === room.hostViewerId,
      status: 'buffering',
      positionSec: livePos,
      connected: true,
      joinedAtMs: nowMs,
      lastSeenAtMs: nowMs,
      sseTicket,
      connections: new Set(),
      disconnectCleanupTimer: null,
    };

    room.participants.set(viewerId, participant);
    room.seq += 1;
    room.lastAction = 'join';
    this.appendSystemMessage(
      room,
      viewerId,
      displayName,
      avatarColor,
      `${displayName} joined the Watch Party.`,
    );
    this.scheduleEmptyEvictionIfNeeded(room);
    const snapshot = this.broadcastRoomSnapshot(room);

    return {
      room: snapshot,
      viewerId,
      sseTicket,
    };
  }

  public syncRoomState(params: {
    code: unknown;
    userId: number;
    clientViewerKey?: unknown;
    event?: unknown;
    positionSec?: unknown;
    isPlaying?: unknown;
    playbackSpeed?: unknown;
    episode?: unknown;
    media?: unknown;
    preferredProviderCategory?: unknown;
    preferredStreamName?: unknown;
    viewerStatus?: unknown;
  }): WatchPartyRoomSnapshot {
    const code = normalizeRoomCode(params.code);
    const room = this.rooms.get(code);
    if (!room) {
      throw new Error('Watch Party room not found or has ended.');
    }
    const viewerId = normalizeViewerId(params.clientViewerKey, params.userId);
    const participant = room.participants.get(viewerId);
    if (!participant || participant.userId !== params.userId) {
      throw new Error('Forbidden: You are not a member of this Watch Party room.');
    }

    const rawEvent = sanitizeShortText(params.event, 24).toLowerCase();
    const isStatusOnlyHeartbeat = rawEvent === 'heartbeat' || rawEvent === 'status';

    // Enforce Host-Only Controls BEFORE mutating any participant or room fields
    if (
      !isStatusOnlyHeartbeat &&
      room.controlMode === 'host-only' &&
      viewerId !== room.hostViewerId
    ) {
      throw new Error('Forbidden: Host-only controls are enabled in this Watch Party.');
    }

    const nowMs = Date.now();
    participant.lastSeenAtMs = nowMs;
    room.lastActivityAtMs = nowMs;

    if (params.positionSec !== undefined) {
      participant.positionSec = clampPositionSec(params.positionSec);
    }
    if (
      params.viewerStatus === 'playing' ||
      params.viewerStatus === 'paused' ||
      params.viewerStatus === 'buffering'
    ) {
      participant.status = params.viewerStatus;
    } else if (typeof params.isPlaying === 'boolean') {
      participant.status = params.isPlaying ? 'playing' : 'paused';
    }

    if (isStatusOnlyHeartbeat) {
      if (viewerId === room.hostViewerId && typeof params.positionSec === 'number') {
        room.positionSec = clampPositionSec(params.positionSec);
        if (typeof params.isPlaying === 'boolean') {
          room.isPlaying = params.isPlaying;
        }
        room.updatedAtServerMs = nowMs;
      }
      this.broadcastPresenceDelta(room);
      return this.buildSnapshot(room);
    }

    const allowedActions: Set<WatchPartySyncAction> = new Set([
      'play',
      'pause',
      'seek',
      'episode',
      'media',
      'buffering',
      'ready',
    ]);
    const action: WatchPartySyncAction = allowedActions.has(rawEvent as WatchPartySyncAction)
      ? (rawEvent as WatchPartySyncAction)
      : params.isPlaying
        ? 'play'
        : 'pause';

    if (params.media !== undefined) {
      const nextMedia = sanitizeMediaInput(params.media);
      if (nextMedia) {
        room.media = nextMedia;
      }
    }
    if (params.episode !== undefined) {
      room.episode = params.episode === null ? null : sanitizeEpisodeInput(params.episode);
    }
    if (typeof params.preferredProviderCategory === 'string') {
      room.preferredProviderCategory =
        sanitizeShortText(params.preferredProviderCategory, 32) || undefined;
    }
    if (typeof params.preferredStreamName === 'string') {
      room.preferredStreamName =
        sanitizeShortText(params.preferredStreamName, 80) || undefined;
    }
    if (params.positionSec !== undefined) {
      room.positionSec = clampPositionSec(params.positionSec);
    } else {
      room.positionSec = this.computeLivePlayheadSec(room, nowMs);
    }
    if (typeof params.isPlaying === 'boolean') {
      room.isPlaying = params.isPlaying;
    }
    if (params.playbackSpeed !== undefined) {
      room.playbackSpeed = clampPlaybackSpeed(params.playbackSpeed);
    }

    room.updatedAtServerMs = nowMs;
    room.updatedByViewerId = viewerId;
    room.updatedByName = participant.displayName;
    room.lastAction = action;
    room.seq += 1;

    if (action === 'episode' && room.episode) {
      this.appendSystemMessage(
        room,
        viewerId,
        participant.displayName,
        participant.avatarColor,
        `${participant.displayName} switched to S${room.episode.season}:E${room.episode.episode} — ${room.episode.name}.`,
      );
    }

    return this.broadcastRoomSnapshot(room);
  }

  public setControlMode(params: {
    code: unknown;
    userId: number;
    clientViewerKey?: unknown;
    controlMode: unknown;
  }): WatchPartyRoomSnapshot {
    const code = normalizeRoomCode(params.code);
    const room = this.rooms.get(code);
    if (!room) {
      throw new Error('Watch Party room not found.');
    }
    const viewerId = normalizeViewerId(params.clientViewerKey, params.userId);
    const participant = room.participants.get(viewerId);
    if (!participant || participant.userId !== params.userId || viewerId !== room.hostViewerId) {
      throw new Error('Forbidden: Only the Watch Party host can change control permissions.');
    }

    const nextMode: WatchPartyControlMode =
      params.controlMode === 'host-only' ? 'host-only' : 'everyone';
    room.controlMode = nextMode;
    room.lastActivityAtMs = Date.now();
    room.lastAction = 'control-mode';
    room.updatedByViewerId = viewerId;
    room.updatedByName = participant.displayName;
    room.seq += 1;

    this.appendSystemMessage(
      room,
      viewerId,
      participant.displayName,
      participant.avatarColor,
      nextMode === 'host-only'
        ? `${participant.displayName} locked playback controls to Host Only.`
        : `${participant.displayName} allowed everyone to control playback.`,
    );

    return this.broadcastRoomSnapshot(room);
  }

  public sendChatMessage(params: {
    code: unknown;
    userId: number;
    clientViewerKey?: unknown;
    text: unknown;
  }): WatchPartyChatMessage {
    const code = normalizeRoomCode(params.code);
    const room = this.rooms.get(code);
    if (!room) {
      throw new Error('Watch Party room not found.');
    }
    const viewerId = normalizeViewerId(params.clientViewerKey, params.userId);
    const participant = room.participants.get(viewerId);
    if (!participant || participant.userId !== params.userId) {
      throw new Error('Forbidden: You are not a member of this Watch Party room.');
    }
    const cleanText = sanitizeShortText(params.text, MAX_CHAT_MESSAGE_CHARS);
    if (!cleanText) {
      throw new Error('Message cannot be empty.');
    }

    const msg: WatchPartyChatMessage = {
      id: `${Date.now()}-${randomBytes(3).toString('hex')}`,
      viewerId,
      displayName: participant.displayName,
      avatarColor: participant.avatarColor,
      text: cleanText,
      kind: 'chat',
      createdAtMs: Date.now(),
    };

    room.lastActivityAtMs = msg.createdAtMs;
    participant.lastSeenAtMs = msg.createdAtMs;
    room.messages.push(msg);
    if (room.messages.length > MAX_CHAT_HISTORY) {
      room.messages.splice(0, room.messages.length - MAX_CHAT_HISTORY);
    }

    this.broadcastCustomEvent(room, 'chat', msg);
    return msg;
  }

  public sendReaction(params: {
    code: unknown;
    userId: number;
    clientViewerKey?: unknown;
    emoji: unknown;
  }): WatchPartyReactionEvent {
    const code = normalizeRoomCode(params.code);
    const room = this.rooms.get(code);
    if (!room) {
      throw new Error('Watch Party room not found.');
    }
    const viewerId = normalizeViewerId(params.clientViewerKey, params.userId);
    const participant = room.participants.get(viewerId);
    if (!participant || participant.userId !== params.userId) {
      throw new Error('Forbidden: You are not a member of this Watch Party room.');
    }
    const rawEmoji = typeof params.emoji === 'string' ? params.emoji.trim() : '';
    if (!(ALLOWED_PARTY_REACTIONS as readonly string[]).includes(rawEmoji)) {
      throw new Error('Unsupported reaction emoji.');
    }

    const reaction: WatchPartyReactionEvent = {
      id: `${Date.now()}-${randomBytes(3).toString('hex')}`,
      code,
      viewerId,
      displayName: participant.displayName,
      emoji: rawEmoji as WatchPartyReactionEmoji,
      createdAtMs: Date.now(),
    };
    room.lastActivityAtMs = reaction.createdAtMs;
    this.broadcastCustomEvent(room, 'reaction', reaction);
    return reaction;
  }

  public leaveRoom(params: {
    code: unknown;
    userId: number;
    clientViewerKey?: unknown;
  }): { closed: boolean } {
    const code = normalizeRoomCode(params.code);
    const room = this.rooms.get(code);
    if (!room) return { closed: true };
    const viewerId = normalizeViewerId(params.clientViewerKey, params.userId);
    const participant = room.participants.get(viewerId);
    if (!participant || participant.userId !== params.userId) {
      return { closed: false };
    }

    return this.removeParticipantFromRoom(room, participant);
  }

  private removeParticipantFromRoom(
    room: InternalWatchPartyRoom,
    participant: InternalParticipant,
  ): { closed: boolean } {
    if (participant.disconnectCleanupTimer) {
      clearTimeout(participant.disconnectCleanupTimer);
      participant.disconnectCleanupTimer = null;
    }
    this.closeParticipantConnections(participant);
    room.participants.delete(participant.viewerId);

    if (room.participants.size === 0) {
      this.destroyRoom(room.code);
      return { closed: true };
    }

    if (room.hostViewerId === participant.viewerId) {
      const nextHost = room.participants.values().next().value as InternalParticipant | undefined;
      if (nextHost) {
        room.hostViewerId = nextHost.viewerId;
        room.hostUserId = nextHost.userId;
        nextHost.isHost = true;
        this.appendSystemMessage(
          room,
          nextHost.viewerId,
          nextHost.displayName,
          nextHost.avatarColor,
          `${participant.displayName} left. ${nextHost.displayName} is now the Watch Party host.`,
        );
      }
    } else {
      this.appendSystemMessage(
        room,
        participant.viewerId,
        participant.displayName,
        participant.avatarColor,
        `${participant.displayName} left the Watch Party.`,
      );
    }

    room.seq += 1;
    room.lastAction = 'leave';
    room.lastActivityAtMs = Date.now();
    this.scheduleEmptyEvictionIfNeeded(room);
    this.broadcastRoomSnapshot(room);
    return { closed: false };
  }

  public attachSseClient(params: {
    code: unknown;
    ticket?: string | null;
    res: ServerResponse;
  }): { detach: () => void; snapshot: WatchPartyRoomSnapshot } {
    const code = normalizeRoomCode(params.code);
    const cleanTicket = typeof params.ticket === 'string' ? params.ticket.trim() : '';
    const room = isValidRoomCode(code) ? this.rooms.get(code) : undefined;
    if (!room || !cleanTicket) {
      throw new Error('Unauthorized Watch Party event stream.');
    }

    let matched: InternalParticipant | undefined;
    for (const p of room.participants.values()) {
      if (safeEqualStrings(p.sseTicket, cleanTicket)) {
        matched = p;
        break;
      }
    }

    if (!matched) {
      throw new Error('Unauthorized Watch Party event stream.');
    }

    // Cap concurrent SSE sockets per participant to prevent file-descriptor exhaustion
    while (matched.connections.size >= MAX_SSE_CONNECTIONS_PER_PARTICIPANT) {
      const oldestConn = matched.connections.values().next().value as ServerResponse | undefined;
      if (!oldestConn) break;
      matched.connections.delete(oldestConn);
      if (!oldestConn.writableEnded && !oldestConn.destroyed) {
        try {
          oldestConn.end();
        } catch {
          // ignore
        }
      }
    }

    if (!params.res.headersSent) {
      params.res.statusCode = 200;
      params.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      params.res.setHeader('Cache-Control', 'no-cache, no-transform');
      params.res.setHeader('Connection', 'keep-alive');
      params.res.setHeader('X-Accel-Buffering', 'no');
      params.res.flushHeaders?.();
    }

    if (matched.disconnectCleanupTimer) {
      clearTimeout(matched.disconnectCleanupTimer);
      matched.disconnectCleanupTimer = null;
    }
    matched.connected = true;
    matched.lastSeenAtMs = Date.now();
    matched.connections.add(params.res);
    room.lastActivityAtMs = Date.now();
    this.scheduleEmptyEvictionIfNeeded(room);

    const snapshot = this.buildSnapshot(room);
    this.writeSseEvent(params.res, 'sync', snapshot);
    const delta = this.buildPresenceDelta(room);
    for (const other of room.participants.values()) {
      if (other.viewerId === matched.viewerId) continue;
      for (const conn of other.connections) {
        this.writeSseEvent(conn, 'presence', delta);
      }
    }

    const participantRef = matched;
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      participantRef.connections.delete(params.res);
      if (participantRef.connections.size === 0 && this.rooms.has(code)) {
        participantRef.connected = false;
        this.scheduleEmptyEvictionIfNeeded(room);
        this.broadcastPresenceDelta(room);
        participantRef.disconnectCleanupTimer = setTimeout(() => {
          const activeRoom = this.rooms.get(code);
          const stillThere = activeRoom?.participants.get(participantRef.viewerId);
          if (activeRoom && stillThere && stillThere.connections.size === 0) {
            this.removeParticipantFromRoom(activeRoom, stillThere);
          }
        }, PARTICIPANT_DISCONNECT_GRACE_MS);
        participantRef.disconnectCleanupTimer.unref?.();
      }
    };

    return { detach, snapshot };
  }
}
