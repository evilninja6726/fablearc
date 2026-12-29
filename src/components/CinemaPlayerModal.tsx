import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  Bookmark,
  Camera,
  Captions,
  Check,
  ChevronUp,
  Copy,
  Crop,
  ExternalLink,
  FastForward,
  Gauge,
  Headphones,
  Layers,
  Link2,
  Lock,
  LogOut,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  Rewind,
  Send,
  Shield,
  SkipBack,
  SkipForward,
  Sparkles,
  Sun,
  Trash2,
  Tv,
  Unlock,
  Users,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import {
  applyCachedServerHealth,
  buildTranscodedStreamUrl,
  canBrowserPlayAudioCodecNatively,
  doesResolvedUrlExplicitlyMismatchMedia,
  fetchStreamsFromAddons,
  fetchSubtitlesFromAddons,
  formatUserFriendlyAudioSpec,
  formatUserFriendlyQualityBadge,
  formatUserFriendlyServerStatus,
  getAudioTrackLanguagePriority,
  getCachedMediaProbe,
  getStreamProviderCategory,
  InstalledAddon,
  isIpBoundStreamUrl,
  isMobileOrCellularNetwork,
  isNoSeekStream,
  isOfflineStream,
  markStreamNoSeekInCache,
  markStreamOfflineInCache,
  MediaProbeResponse,
  pingStreamBatch,
  ProbedAudioTrack,
  probeMediaStream,
  rankStreamsByResponsiveness,
  resetStreamAndServerHealthCaches,
  sortAudioTracksByLanguagePriority,
  sortStreamsByDecreasingQuality,
  StremioEpisodeVideo,
  StremioMediaItem,
  StremioStreamItem,
  StremioSubtitleTrack,
  warmBrowserCdnConnection,
} from '../addons/stremioProtocol';
import {
  computeAutoSyncDelayMs,
  DEFAULT_SUBTITLE_STYLE,
  findActiveCue,
  parseSubtitles,
  SubtitleStyleConfig,
} from '../player/subtitleEngine';
import {
  buildSafeExternalPlayerCommand,
  ExternalPlayerKind,
} from '../security/securityGuards';
import {
  ActiveWatchPartySession,
  buildWatchPartyInviteUrl,
  computeExpectedPartyPlayheadSec,
  createWatchPartyRoom,
  joinWatchPartyRoom,
  leaveWatchPartyRoom,
  normalizePartyCodeInput,
  sendWatchPartyChat,
  sendWatchPartyReaction,
  subscribeWatchPartyEvents,
  syncWatchPartyState,
  updateWatchPartyControlMode,
  WATCH_PARTY_REACTION_EMOJIS,
  WatchPartyChatMessage,
  WatchPartyPresenceDelta,
  WatchPartyReactionEmoji,
  WatchPartyReactionEvent,
  WatchPartyRoomSnapshot,
} from '../player/watchPartyClient';

export interface WatchProgressEntry {
  mediaId: string;
  mediaName: string;
  mediaType: string;
  poster?: string;
  background?: string;
  episodeId?: string;
  episodeLabel?: string;
  positionSec: number;
  durationSec: number;
  updatedAtIso: string;
}

interface CinemaPlayerModalProps {
  media: StremioMediaItem;
  addons: InstalledAddon[];
  authToken?: string | null;
  initialPartySession?: ActiveWatchPartySession | null;
  onPartySessionChange?: (session: ActiveWatchPartySession | null) => void;
  onJoinExternalPartyRoom?: (session: ActiveWatchPartySession) => void;
  initialEpisode?: StremioEpisodeVideo;
  initialStream?: StremioStreamItem;
  initialStreams?: StremioStreamItem[];
  initialPositionSec?: number;
  onClose: () => void;
  onProgressUpdate: (entry: WatchProgressEntry, flushToDb?: boolean) => void;
  onServerCheckComplete?: () => void;
}

export interface SceneBookmarkItem {
  id: string;
  timeSec: number;
  label: string;
  createdAtIso: string;
}

type BottomPopoverType =
  | null
  | 'quality'
  | 'audio'
  | 'subtitles'
  | 'speed'
  | 'crop'
  | 'episodes'
  | 'bookmarks';

type AspectCropMode =
  | 'contain'
  | 'cover'
  | 'fill'
  | 'ratio-16-9'
  | 'ratio-16-10'
  | 'ratio-21-9'
  | 'ratio-239-1'
  | 'ratio-185-1'
  | 'ratio-190-1'
  | 'ratio-4-3'
  | 'zoom-115'
  | 'zoom-125'
  | 'zoom-135';

function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function getBufferedAheadSec(el: HTMLMediaElement | null): number {
  if (!el || !el.buffered || el.buffered.length === 0) return 0;
  const ct = Number.isFinite(el.currentTime) ? el.currentTime : 0;
  for (let i = 0; i < el.buffered.length; i += 1) {
    try {
      const start = el.buffered.start(i);
      const end = el.buffered.end(i);
      if (ct >= start - 0.5 && ct <= end + 0.35) {
        return Math.max(0, end - ct);
      }
    } catch {
      // Ignore transient TimeRanges index error
    }
  }
  return 0;
}

const SUBTITLE_SWATCHES = [
  { label: 'Silver Nitrate', hex: '#EAE6DF' },
  { label: 'Cinema Gold', hex: '#F5B041' },
  { label: 'Cyan Broadcast', hex: '#63D2FF' },
  { label: 'Emerald Mint', hex: '#6EE7B7' },
];

const SPEED_OPTIONS = [
  { value: 0.5, label: '0.5x Slow' },
  { value: 0.75, label: '0.75x' },
  { value: 1, label: '1.0x Normal' },
  { value: 1.25, label: '1.25x' },
  { value: 1.5, label: '1.5x Fast' },
  { value: 1.75, label: '1.75x' },
  { value: 2, label: '2.0x Double' },
];

const CROP_OPTIONS: Array<{
  mode: AspectCropMode;
  shortLabel: string;
  label: string;
  desc: string;
}> = [
  {
    mode: 'contain',
    shortLabel: 'Fit',
    label: 'Auto Fit (Original)',
    desc: 'Fits full frame inside screen without cropping',
  },
  {
    mode: 'cover',
    shortLabel: 'Cover',
    label: 'Full Screen Fill (Cover)',
    desc: 'Fills 100% of screen edge-to-edge (no black bars)',
  },
  {
    mode: 'fill',
    shortLabel: 'Stretch',
    label: 'Full Screen Stretch (100% W×H)',
    desc: 'Stretches video to exact full viewport width & height',
  },
  {
    mode: 'ratio-16-9',
    shortLabel: '16:9',
    label: '16:9 UHD / 1080p (3840×2160 / 1920×1080)',
    desc: 'Standard 4K UHD & Full HD widescreen aspect ratio',
  },
  {
    mode: 'ratio-16-10',
    shortLabel: '16:10',
    label: '16:10 WUXGA / MacBook Full (2560×1600)',
    desc: 'Full 16:10 display ratio for MacBook & tall monitors',
  },
  {
    mode: 'ratio-21-9',
    shortLabel: '21:9',
    label: '21:9 UltraWide (3440×1440 / 2560×1080)',
    desc: 'Ultrawide curved cinema monitor aspect ratio',
  },
  {
    mode: 'ratio-239-1',
    shortLabel: '2.39:1',
    label: '2.39:1 Anamorphic CinemaScope',
    desc: 'Theatrical Panavision / CinemaScope widescreen',
  },
  {
    mode: 'ratio-190-1',
    shortLabel: '1.90:1',
    label: '1.90:1 Digital IMAX Expanded',
    desc: 'IMAX Laser / Digital expanded theatrical frame',
  },
  {
    mode: 'ratio-185-1',
    shortLabel: '1.85:1',
    label: '1.85:1 Theatrical Flat',
    desc: 'Academy standard theatrical widescreen ratio',
  },
  {
    mode: 'ratio-4-3',
    shortLabel: '4:3',
    label: '4:3 Classic / IMAX 70mm (1440×1080)',
    desc: 'Classic television & 1.33:1 archival cinema frame',
  },
  {
    mode: 'zoom-115',
    shortLabel: '115%',
    label: '115% Overscan Crop',
    desc: 'Crops thin baked-in letterbox bars inside video files',
  },
  {
    mode: 'zoom-125',
    shortLabel: '125%',
    label: '125% Letterbox Remover',
    desc: 'Removes hardcoded 21:9 black bars on 16:9 displays',
  },
  {
    mode: 'zoom-135',
    shortLabel: '135%',
    label: '135% Deep Cinema Zoom',
    desc: 'Maximum zoom crop for ultra-letterboxed transfers',
  },
];

// 44-byte silent PCM WAV used to bless/unlock HTMLAudioElement on initial mount gesture
const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

// Auto-failover timeout (seconds) when a direct stream stays stuck buffering without advancing frames
export const STREAM_FAILOVER_TIMEOUT_SEC = 30;

/**
 * Checks whether an HTMLVideoElement has loaded metadata AND exposes a `seekable` byte/time range
 * covering `targetSec`. On large 4K MKV files during initial buffering (`readyState === 1`), `seekable`
 * is often `[0, 0]` until MKV Cues finish loading — assigning `video.currentTime = targetSec` too early
 * causes browsers to silently clamp `currentTime` back to `0.00s` without throwing!
 */
export function canVideoSeekImmediatelyTo(
  mediaEl:
    | {
        readyState: number;
        seekable?: {
          length: number;
          start: (index: number) => number;
          end: (index: number) => number;
        };
      }
    | null
    | undefined,
  targetSec: number,
): boolean {
  if (!mediaEl || mediaEl.readyState < 1) return false;
  if (targetSec <= 0) return true;
  const ranges = mediaEl.seekable;
  if (!ranges || ranges.length === 0) return false;
  for (let i = 0; i < ranges.length; i++) {
    try {
      const start = ranges.start(i);
      const end = ranges.end(i);
      if (targetSec >= start - 0.5 && targetSec <= end + 0.5) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Checks whether a deferred seek has landed close enough to `targetSec` (accounting for 4K HEVC/MKV
 * GOP keyframe intervals up to ~12s on deep seeks while keeping tight 1.5s accuracy near 00:00).
 */
function isDeferredSeekSatisfied(actualSec: number, targetSec: number): boolean {
  if (targetSec <= 0) return Math.abs(actualSec) <= 1.5;
  const tol = Math.min(12, Math.max(1.5, targetSec * 0.45));
  return Math.abs(actualSec - targetSec) <= tol;
}

export const CinemaPlayerModal: React.FC<CinemaPlayerModalProps> = ({
  media,
  addons,
  authToken,
  initialPartySession = null,
  onPartySessionChange,
  onJoinExternalPartyRoom,
  initialEpisode,
  initialStream,
  initialStreams,
  initialPositionSec = 0,
  onClose,
  onProgressUpdate,
  onServerCheckComplete,
}) => {
  const onServerCheckCompleteRef = useRef(onServerCheckComplete);
  onServerCheckCompleteRef.current = onServerCheckComplete;
  const onPartySessionChangeRef = useRef(onPartySessionChange);
  onPartySessionChangeRef.current = onPartySessionChange;
  const onJoinExternalPartyRoomRef = useRef(onJoinExternalPartyRoom);
  onJoinExternalPartyRoomRef.current = onJoinExternalPartyRoom;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [copiedMagnet, setCopiedMagnet] = useState(false);
  const directVideoLoadedUrlRef = useRef<string | null>(null);
  const userPausedRef = useRef<boolean>(
    initialPartySession ? !initialPartySession.room.isPlaying : false,
  );
  const audioUnlockedRef = useRef<boolean>(false);
  const freezeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onProgressRef = useRef(onProgressUpdate);
  onProgressRef.current = onProgressUpdate;
  const scrubCommitTimerRef = useRef<number | null>(null);

  // Watch Together (Watch Party) synchronized session state
  const [partySession, setPartySession] = useState<ActiveWatchPartySession | null>(
    initialPartySession,
  );
  const partySessionRef = useRef<ActiveWatchPartySession | null>(initialPartySession);
  partySessionRef.current = partySession;
  const [partyDrawerOpen, setPartyDrawerOpen] = useState<boolean>(
    Boolean(initialPartySession),
  );
  const partyDrawerOpenRef = useRef<boolean>(Boolean(initialPartySession));
  partyDrawerOpenRef.current = partyDrawerOpen;
  const [partyUnreadCount, setPartyUnreadCount] = useState<number>(0);
  const [partyJoinCodeInput, setPartyJoinCodeInput] = useState<string>('');
  const [partyBusy, setPartyBusy] = useState<boolean>(false);
  const [partyError, setPartyError] = useState<string>('');
  const [partyCopiedKind, setPartyCopiedKind] = useState<'link' | 'code' | null>(null);
  const [partyChatInput, setPartyChatInput] = useState<string>('');
  const [floatingReactions, setFloatingReactions] = useState<
    Array<WatchPartyReactionEvent & { offsetPct: number }>
  >([]);
  const partyChatEndRef = useRef<HTMLDivElement | null>(null);
  const partyCopyTimerRef = useRef<number | null>(null);
  const reactionTimersRef = useRef<Set<number>>(new Set());
  const serverClockOffsetMsRef = useRef<number>(
    initialPartySession ? initialPartySession.room.serverNowMs - Date.now() : 0,
  );
  const lastAppliedPartySeqRef = useRef<number>(
    initialPartySession ? initialPartySession.room.seq : 0,
  );

  const [selectedEpisode, setSelectedEpisode] = useState<StremioEpisodeVideo | undefined>(
    initialEpisode ?? media.videos[0],
  );
  const [episodeSeasonFilter, setEpisodeSeasonFilter] = useState<number>(
    initialEpisode?.season ?? media.videos[0]?.season ?? 1,
  );

  const activeVideoId = useMemo(() => {
    if (media.type === 'series' && selectedEpisode?.id) {
      return selectedEpisode.id;
    }
    return media.imdbId || media.id;
  }, [media.id, media.imdbId, media.type, selectedEpisode]);

  const initialTargetId = useMemo(
    () =>
      media.type === 'series' && (initialEpisode ?? media.videos[0])?.id
        ? (initialEpisode ?? media.videos[0])!.id
        : media.imdbId || media.id,
    [initialEpisode, media.id, media.imdbId, media.type, media.videos],
  );
  const lastLoadedVideoIdRef = useRef<string>(initialTargetId);
  const preferredEpisodeProviderRef = useRef<string | null>(
    initialPartySession?.room.preferredProviderCategory ?? null,
  );

  const [streams, setStreams] = useState<StremioStreamItem[]>(() => {
    if (!initialStreams) return [];
    return applyCachedServerHealth(sortStreamsByDecreasingQuality(initialStreams));
  });

  useEffect(() => {
    if (!initialStreams || initialStreams.length === 0 || activeVideoId !== initialTargetId) {
      return;
    }
    setStreams((prev) => {
      const cleanIncoming = initialStreams.filter((s) => s.kind !== 'youtube');
      const incomingByUrl = new Map(
        cleanIncoming.filter((s) => Boolean(s.url)).map((s) => [s.url!, s]),
      );
      const prevUrls = new Set(prev.map((p) => p.url).filter(Boolean));
      const mergedExisting =
        prev.length > 0
          ? prev.map((p) => {
              const updated = p.url ? incomingByUrl.get(p.url) : undefined;
              return updated && (updated.serverStatusBadge || updated.ttfbMs !== undefined)
                ? {
                    ...p,
                    ttfbMs: updated.ttfbMs ?? p.ttfbMs,
                    speedMbps: updated.speedMbps ?? p.speedMbps,
                    responsivenessScore: updated.responsivenessScore ?? p.responsivenessScore,
                    serverStatusBadge:
                      p.supportsByteRange === false
                        ? p.serverStatusBadge || 'No Seek · 200'
                        : updated.serverStatusBadge ?? p.serverStatusBadge,
                    isTopResponsive: updated.isTopResponsive ?? p.isTopResponsive,
                    unreachable: updated.unreachable ?? p.unreachable,
                    supportsByteRange:
                      p.supportsByteRange === false || updated.supportsByteRange === false
                        ? false
                        : updated.supportsByteRange ?? p.supportsByteRange,
                    resolvedDirectUrl: updated.resolvedDirectUrl ?? p.resolvedDirectUrl,
                  }
                : p;
            })
          : cleanIncoming;
      const newIncoming =
        prev.length > 0
          ? cleanIncoming.filter((s) => !s.url || !prevUrls.has(s.url))
          : [];
      return applyCachedServerHealth([...mergedExisting, ...newIncoming]).filter(
        (s) => !isOfflineStream(s),
      );
    });
  }, [activeVideoId, initialStreams, initialTargetId]);
  const [loadingStreams, setLoadingStreams] = useState(false);
  const [loadingMoreProviders, setLoadingMoreProviders] = useState(false);
  const [serverRecheckNonce, setServerRecheckNonce] = useState(0);
  const forceFreshServerRecheckRef = useRef(false);
  const [activeStream, setActiveStream] = useState<StremioStreamItem | null>(() => {
    if (initialStream) return initialStream;
    const preRanked = initialStreams?.find((s) => s.isTopResponsive && !s.unreachable);
    return preRanked ?? null;
  });
  const [selectedProviderCategory, setSelectedProviderCategory] = useState<string>('all');

  const providerCategories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of streams) {
      const cat = getStreamProviderCategory(s);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    const list: Array<{ id: string; label: string; count: number }> = [
      { id: 'all', label: 'All', count: streams.length },
    ];
    counts.forEach((count, cat) => {
      list.push({ id: cat, label: cat, count });
    });
    return list;
  }, [streams]);

  const effectiveProviderCategory = useMemo(() => {
    if (selectedProviderCategory === 'all') return 'all';
    return providerCategories.some((c) => c.id === selectedProviderCategory)
      ? selectedProviderCategory
      : 'all';
  }, [providerCategories, selectedProviderCategory]);

  const filteredStreamsByProvider = useMemo(() => {
    if (effectiveProviderCategory === 'all') return streams;
    return streams.filter(
      (s) => getStreamProviderCategory(s) === effectiveProviderCategory,
    );
  }, [effectiveProviderCategory, streams]);

  // Audio Track / Multi-Language state (probed via FFmpeg or HLS audioTracks)
  const [probedAudioTracks, setProbedAudioTracks] = useState<ProbedAudioTrack[]>([]);
  const [selectedAudioTrackIndex, setSelectedAudioTrackIndex] = useState<number>(0);
  const [probingAudio, setProbingAudio] = useState(false);
  const [useFfmpegAudioEngine, setUseFfmpegAudioEngine] = useState<boolean>(false);
  const [audioBlockedByBrowser, setAudioBlockedByBrowser] = useState<boolean>(false);
  const [resolvedDirectUrl, setResolvedDirectUrl] = useState<string | null>(null);
  const [probedStreamUrl, setProbedStreamUrl] = useState<string | null>(null);
  const effectiveInitialStartSec =
    initialStream && isNoSeekStream(initialStream)
      ? 0
      : Math.max(0, Math.floor(initialPositionSec));

  const [streamStartOffsetSec, setStreamStartOffsetSec] = useState<number>(
    effectiveInitialStartSec,
  );
  const streamStartOffsetRef = useRef<number>(effectiveInitialStartSec);
  const selectedAudioTrackIndexRef = useRef<number>(0);
  selectedAudioTrackIndexRef.current = selectedAudioTrackIndex;
  const lastAutoAudioStreamIdRef = useRef<string>('');
  const intendedPositionSecRef = useRef<number>(effectiveInitialStartSec);
  const pendingDeferredSeekRef = useRef<number | null>(
    effectiveInitialStartSec > 0 ? effectiveInitialStartSec : null,
  );
  const pendingDeferredSeekSetAtMsRef = useRef<number>(
    effectiveInitialStartSec > 0 ? Date.now() : 0,
  );
  const lastDeferredSeekAttemptMsRef = useRef<number>(0);
  const deferredSeekAssignedRef = useRef<boolean>(false);
  const streamSupportsByteRangeRef = useRef<boolean>(
    !(initialStream && isNoSeekStream(initialStream)),
  );
  const tryApplyPendingDeferredSeekRef = useRef<(video: HTMLVideoElement | null) => void>(
    () => {},
  );
  const isSourceTransitioningRef = useRef<boolean>(true);
  const isRecoveringFromStallRef = useRef<boolean>(false);
  const stallStartedAtMsRef = useRef<number>(0);
  const videoWaitingTimerRef = useRef<number | null>(null);
  const audioWaitingTimerRef = useRef<number | null>(null);
  const lastHardDriftSyncMsRef = useRef<number>(0);
  const recentStallEventsRef = useRef<Array<{ atMs: number; posSec: number }>>([]);
  const isAudioHotSwappingRef = useRef<boolean>(false);
  const selectedStreamRowRef = useRef<HTMLButtonElement | null>(null);
  const [streamRefreshNonce, setStreamRefreshNonce] = useState<number>(0);
  const isSeekingSplitRef = useRef<boolean>(false);
  const lastSeekStartedAtMsRef = useRef<number>(0);
  const zoneSeekCommitTimerRef = useRef<number | null>(null);
  const pendingSeekTargetRef = useRef<number | null>(null);

  const clearPendingTransitionTimers = useCallback(() => {
    if (videoWaitingTimerRef.current) {
      window.clearTimeout(videoWaitingTimerRef.current);
      videoWaitingTimerRef.current = null;
    }
    if (audioWaitingTimerRef.current) {
      window.clearTimeout(audioWaitingTimerRef.current);
      audioWaitingTimerRef.current = null;
    }
    if (zoneSeekCommitTimerRef.current) {
      window.clearTimeout(zoneSeekCommitTimerRef.current);
      zoneSeekCommitTimerRef.current = null;
    }
    if (scrubCommitTimerRef.current) {
      window.clearTimeout(scrubCommitTimerRef.current);
      scrubCommitTimerRef.current = null;
    }
    pendingSeekTargetRef.current = null;
    setScrubPreviewSec(null);
  }, []);
  const [seekNonce, setSeekNonce] = useState<number>(0);
  const [probedDurationSec, setProbedDurationSec] = useState<number>(0);

  // Live subtitle tracks fetched from OpenSubtitles v3 Pro & OpenSubtitles v3
  const [subtitleTracks, setSubtitleTracks] = useState<StremioSubtitleTrack[]>([]);
  const [selectedSubtitleTrackId, setSelectedSubtitleTrackId] = useState<string>('');
  const [rawSubtitleContent, setRawSubtitleContent] = useState<string>('');
  const [loadingSubtitleTrack, setLoadingSubtitleTrack] = useState(false);

  // Player transport & HUD state
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(true);
  const [hasStartedPlayback, setHasStartedPlayback] = useState(false);
  const hasStartedPlaybackRef = useRef<boolean>(false);
  hasStartedPlaybackRef.current = hasStartedPlayback;
  const userManuallySelectedStreamRef = useRef<boolean>(Boolean(initialStream));
  const userClickedQualityRowRef = useRef<boolean>(Boolean(initialStream));
  const activeStreamRef = useRef<StremioStreamItem | null>(activeStream);
  activeStreamRef.current = activeStream;
  const [hasFreezeFrame, setHasFreezeFrame] = useState(false);
  const [scrubPreviewSec, setScrubPreviewSec] = useState<number | null>(null);
  const [failoverCountdownSec, setFailoverCountdownSec] = useState<number>(
    STREAM_FAILOVER_TIMEOUT_SEC,
  );
  const failoverRemainingRef = useRef<number>(STREAM_FAILOVER_TIMEOUT_SEC);
  const resetFailoverCountdown = useCallback(() => {
    failoverRemainingRef.current = STREAM_FAILOVER_TIMEOUT_SEC;
    setFailoverCountdownSec(STREAM_FAILOVER_TIMEOUT_SEC);
  }, []);

  /**
   * Captures the exact current decoded video frame onto the overlay canvas before seeking or switching streams.
   * Ensures the player never flashes a black screen while buffering after +10s / -10s or timeline scrubbing.
   */
  const captureVideoFrameSnapshot = useCallback(() => {
    const video = videoRef.current;
    const canvas = freezeCanvasRef.current;
    if (!video || !canvas) return;
    if (video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2) {
      try {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          setHasFreezeFrame(true);
        }
      } catch {
        // Cross-origin frame security fallback handled via video poster & backdrop
      }
    }
  }, []);
  const [failoverToast, setFailoverToast] = useState<string | null>(() =>
    initialStream && isNoSeekStream(initialStream) && initialPositionSec > 15
      ? 'Playing from 00:00 (this stream does not support seeking)'
      : null,
  );
  const failedStreamIdsRef = useRef<Set<string>>(new Set());
  const [currentTimeSec, setCurrentTimeSec] = useState(effectiveInitialStartSec);
  const currentTimeRef = useRef<number>(effectiveInitialStartSec);
  currentTimeRef.current = currentTimeSec;
  const [nativeDurationSec, setNativeDurationSec] = useState(0);
  const [volume, setVolume] = useState(1);
  const volumeRef = useRef<number>(1);
  volumeRef.current = volume;
  const [isMuted, setIsMuted] = useState(false);
  const isMutedRef = useRef<boolean>(false);
  isMutedRef.current = isMuted;
  const [brightness, setBrightness] = useState(1);
  const [gestureHud, setGestureHud] = useState<{
    kind: 'brightness' | 'volume';
    valuePct: number;
  } | null>(null);
  const gestureHudTimerRef = useRef<number | null>(null);
  const [seekRipple, setSeekRipple] = useState<{
    side: 'left' | 'right';
    deltaSec: number;
    key: number;
  } | null>(null);
  const seekRippleTimerRef = useRef<number | null>(null);
  const singleTapTimerRef = useRef<number | null>(null);
  const lastTapInfoRef = useRef<{ timeMs: number; zone: 'left' | 'center' | 'right' }>({
    timeMs: 0,
    zone: 'center',
  });
  const stageGestureRef = useRef<{
    active: boolean;
    pointerId: number;
    side: 'left' | 'right';
    startX: number;
    startY: number;
    startValue: number;
    isDragging: boolean;
  } | null>(null);
  const suppressNextClickRef = useRef(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const playbackSpeedRef = useRef<number>(1);
  playbackSpeedRef.current = playbackSpeed;
  const [aspectMode, setAspectMode] = useState<AspectCropMode>('contain');
  const [activePopover, setActivePopover] = useState<BottomPopoverType>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [hudVisible, setHudVisible] = useState(true);
  const hudTimerRef = useRef<number | null>(null);

  // Auto-hide HUD on mouse/touch inactivity while playing when no dropdown is open
  const resetHudTimer = useCallback(() => {
    setHudVisible(true);
    if (hudTimerRef.current) {
      window.clearTimeout(hudTimerRef.current);
    }
    hudTimerRef.current = window.setTimeout(() => {
      setHudVisible(false);
    }, 4200);
  }, []);

  useEffect(() => {
    resetHudTimer();
    return () => {
      if (hudTimerRef.current) window.clearTimeout(hudTimerRef.current);
    };
  }, [resetHudTimer]);

  // Keep HUD visible whenever paused, buffering, or a bottom dropdown popover is open
  const showControlsHud = hudVisible || !isPlaying || isBuffering || activePopover !== null;

  // Automatically switch to the IMMEDIATE NEXT available stream after the failed stream (never jumping back to #1 unless wrapping at end)
  const switchToNextStream = useCallback(
    (reason: string, opts?: { keepCurrentInList?: boolean }) => {
      if (!activeStream) return;
      failedStreamIdsRef.current.add(activeStream.id);
      if (!opts?.keepCurrentInList) {
        markStreamOfflineInCache(activeStream.url);
      }

      // Compute candidate search order starting right AFTER activeStream in the user's active list
      const activeVisualList =
        effectiveProviderCategory === 'all' ? streams : filteredStreamsByProvider;
      const idxInVisual = activeVisualList.findIndex((s) => s.id === activeStream.id);
      const idxInAll = streams.findIndex((s) => s.id === activeStream.id);

      const orderedAfterCurrent: StremioStreamItem[] = [];
      const seenIds = new Set<string>([activeStream.id]);
      const pushUnique = (list: StremioStreamItem[]) => {
        for (const item of list) {
          if (!seenIds.has(item.id) && !isOfflineStream(item)) {
            seenIds.add(item.id);
            orderedAfterCurrent.push(item);
          }
        }
      };

      if (idxInVisual >= 0) {
        pushUnique(activeVisualList.slice(idxInVisual + 1));
      }
      if (idxInAll >= 0) {
        pushUnique(streams.slice(idxInAll + 1));
        pushUnique(streams.slice(0, idxInAll));
      } else {
        pushUnique(streams);
      }

      const seekableDirectCandidates = opts?.keepCurrentInList
        ? orderedAfterCurrent.filter(
            (s) =>
              s.kind === 'direct' &&
              !s.isPromo &&
              !s.unreachable &&
              !isNoSeekStream(s),
          )
        : [];
      const playableCandidates = orderedAfterCurrent.filter(
        (s) => (s.kind === 'direct' || s.kind === 'youtube') && !s.isPromo,
      );
      const pool =
        seekableDirectCandidates.length > 0
          ? seekableDirectCandidates
          : playableCandidates.length > 0
            ? playableCandidates
            : orderedAfterCurrent;
      if (pool.length === 0) {
        setIsBuffering(false);
        setIsPlaying(false);
        setFailoverToast('No alternative stream available to switch to.');
        return;
      }

      if (!opts?.keepCurrentInList) {
        const remainingStreams = streams.filter(
          (s) => s.id !== activeStream.id && !isOfflineStream(s),
        );
        setStreams(remainingStreams);
      }

      const nextStream =
        pool.find((s) => !failedStreamIdsRef.current.has(s.id)) ?? pool[0];

      if (nextStream && nextStream.id !== activeStream.id) {
        userClickedQualityRowRef.current = false;
        clearPendingTransitionTimers();
        captureVideoFrameSnapshot();
        const resumeAtSec = Math.max(
          0,
          Math.floor(Math.max(intendedPositionSecRef.current, currentTimeRef.current)),
        );
        intendedPositionSecRef.current = resumeAtSec;
        pendingDeferredSeekRef.current = resumeAtSec > 0 ? resumeAtSec : null;
        pendingDeferredSeekSetAtMsRef.current = resumeAtSec > 0 ? Date.now() : 0;
        deferredSeekAssignedRef.current = false;
        isSeekingSplitRef.current = false;
        isSourceTransitioningRef.current = true;
        isRecoveringFromStallRef.current = false;
        isAudioHotSwappingRef.current = false;
        recentStallEventsRef.current = [];
        streamStartOffsetRef.current = resumeAtSec;
        currentTimeRef.current = resumeAtSec;
        setFailoverToast(
          `${reason} — Switched to ${formatUserFriendlyQualityBadge(nextStream.qualityBadge, nextStream.kind)} (${nextStream.addonName} · ${nextStream.name}) at ${formatTimecode(resumeAtSec)}`,
        );
        setStreamStartOffsetSec(resumeAtSec);
        setCurrentTimeSec(resumeAtSec);
        setHasStartedPlayback(false);
        setIsBuffering(true);
        resetFailoverCountdown();
        setActiveStream(nextStream);
      }
    },
    [
      activeStream,
      captureVideoFrameSnapshot,
      clearPendingTransitionTimers,
      effectiveProviderCategory,
      filteredStreamsByProvider,
      resetFailoverCountdown,
      streams,
    ],
  );
  const switchToNextStreamRef = useRef(switchToNextStream);
  switchToNextStreamRef.current = switchToNextStream;

  // Clear failover toast after 6 seconds
  useEffect(() => {
    if (!failoverToast) return;
    const t = window.setTimeout(() => setFailoverToast(null), 6000);
    return () => window.clearTimeout(t);
  }, [failoverToast]);

  // 30-Second Stream Watchdog: if a direct stream stays stuck buffering or hasn't started playing within 30s, auto-switch to next stream
  const activeWatchdogStreamId = activeStream?.id ?? '';
  const activeWatchdogStreamKind = activeStream?.kind ?? '';
  const hasFallbackStreamAvailable = streams.length > 1;
  const hasSeekableDirectFallback = streams.some(
    (s) =>
      s.id !== activeWatchdogStreamId &&
      s.kind === 'direct' &&
      !s.isPromo &&
      !s.unreachable &&
      !isNoSeekStream(s),
  );
  const hasSeekableDirectFallbackRef = useRef<boolean>(hasSeekableDirectFallback);
  hasSeekableDirectFallbackRef.current = hasSeekableDirectFallback;
  useEffect(() => {
    if (
      !activeWatchdogStreamId ||
      activeWatchdogStreamKind !== 'direct' ||
      !hasFallbackStreamAvailable
    ) {
      if (!activeWatchdogStreamId || activeWatchdogStreamKind !== 'direct') {
        setIsBuffering(false);
      }
      resetFailoverCountdown();
      return;
    }

    // Only count down when waiting for initial playback or stuck buffering (and NOT paused by user!)
    const waitingForFrames = isBuffering || !hasStartedPlayback;
    if (!waitingForFrames) {
      resetFailoverCountdown();
      return;
    }

    resetFailoverCountdown();
    const interval = window.setInterval(() => {
      if (userPausedRef.current) {
        return;
      }
      failoverRemainingRef.current -= 1;
      if (failoverRemainingRef.current <= 0) {
        failoverRemainingRef.current = STREAM_FAILOVER_TIMEOUT_SEC;
        setFailoverCountdownSec(STREAM_FAILOVER_TIMEOUT_SEC);
        switchToNextStreamRef.current(
          `Stream unresponsive for ${STREAM_FAILOVER_TIMEOUT_SEC}s`,
        );
      } else {
        setFailoverCountdownSec(failoverRemainingRef.current);
      }
    }, 1000);

    return () => window.clearInterval(interval);
  }, [
    activeWatchdogStreamId,
    activeWatchdogStreamKind,
    hasFallbackStreamAvailable,
    hasStartedPlayback,
    isBuffering,
    resetFailoverCountdown,
  ]);

  // Fullscreen listener & toggle (supports standard Fullscreen API + WebKit/iOS Safari fallback)
  useEffect(() => {
    const docAny = document as Document & { webkitFullscreenElement?: Element | null };
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement || docAny.webkitFullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, []);

  const toggleFullscreen = useCallback(async () => {
    try {
      const docAny = document as Document & {
        webkitFullscreenElement?: Element | null;
        webkitExitFullscreen?: () => Promise<void> | void;
      };
      const target = (containerRef.current ?? document.documentElement) as HTMLElement & {
        webkitRequestFullscreen?: () => Promise<void> | void;
      };
      const videoAny = videoRef.current as
        | (HTMLVideoElement & {
            webkitEnterFullscreen?: () => void;
            webkitExitFullscreen?: () => void;
            webkitDisplayingFullscreen?: boolean;
          })
        | null;

      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (docAny.webkitFullscreenElement && docAny.webkitExitFullscreen) {
        await docAny.webkitExitFullscreen();
      } else if (videoAny?.webkitDisplayingFullscreen && videoAny.webkitExitFullscreen) {
        videoAny.webkitExitFullscreen();
        setIsFullscreen(false);
      } else if (typeof target.requestFullscreen === 'function') {
        await target.requestFullscreen();
      } else if (typeof target.webkitRequestFullscreen === 'function') {
        await target.webkitRequestFullscreen();
      } else if (typeof videoAny?.webkitEnterFullscreen === 'function') {
        videoAny.webkitEnterFullscreen();
        setIsFullscreen(true);
      }
    } catch {
      // Fallback if fullscreen API is restricted by environment
    }
  }, []);

  // Fetch streams (sorted in decreasing order of quality) & subtitles when activeVideoId changes
  useEffect(() => {
    let cancelled = false;
    const isManualFreshRecheck = forceFreshServerRecheckRef.current;
    forceFreshServerRecheckRef.current = false;
    const isInitialTargetEpisode = activeVideoId === initialTargetId && !isManualFreshRecheck;
    const effectiveInitialStream = isInitialTargetEpisode ? initialStream : undefined;

    if (lastLoadedVideoIdRef.current !== activeVideoId) {
      lastLoadedVideoIdRef.current = activeVideoId;
      setStreams([]);
      setActiveStream(null);
      setLoadingStreams(true);
    }

    // Ping at most the top 18 un-pinged direct streams after a 2s startup delay so background pings never compete with <video> startup
    const pingRemainingServersInPlace = async (
      baseList: StremioStreamItem[],
      forceFresh = false,
    ) => {
      await new Promise<void>((resolve) =>
        window.setTimeout(resolve, forceFresh ? 400 : 2000),
      );
      if (cancelled) return;
      const topUnpinged = baseList
        .filter(
          (s) =>
            s.kind === 'direct' &&
            !s.isPromo &&
            Boolean(s.url) &&
            (forceFresh || !s.serverStatusBadge),
        )
        .slice(0, 8);
      if (topUnpinged.length === 0) return;
      const metricsMap = await pingStreamBatch(topUnpinged, undefined, { forceFresh });
      if (cancelled) return;
      if (metricsMap.size > 0) {
        setStreams((prev) =>
          sortStreamsByDecreasingQuality(
            prev
              .map((s) => {
                const m = metricsMap.get(s.id);
                if (!m) return s;
                if (
                  doesResolvedUrlExplicitlyMismatchMedia(
                    m.resolvedUrl,
                    media.type,
                    activeVideoId,
                    media,
                  )
                ) {
                  markStreamOfflineInCache(s.url);
                  return {
                    ...s,
                    unreachable: true,
                    serverStatusBadge: 'Offline',
                  };
                }
                const isSlowTimeout = /^Slow\s*\/\s*Timeout$/i.test(
                  (m.statusBadge || '').trim(),
                );
                const ipBound = isIpBoundStreamUrl(s.url);
                if (ipBound && m.unreachable) {
                  return { ...s, resolvedDirectUrl: s.url };
                }
                return {
                  ...s,
                  ttfbMs: m.ttfbMs,
                  speedMbps: m.speedMbps || s.speedMbps,
                  responsivenessScore: m.responsivenessScore || s.responsivenessScore,
                  serverStatusBadge: m.statusBadge,
                  unreachable: isSlowTimeout ? false : Boolean(m.unreachable),
                  supportsByteRange: m.supportsByteRange ?? s.supportsByteRange,
                  resolvedDirectUrl: ipBound
                    ? s.url
                    : m.resolvedUrl || s.resolvedDirectUrl || s.url,
                };
              })
              .filter((s) => !isOfflineStream(s)),
          ),
        );
      }
      onServerCheckCompleteRef.current?.();
    };

    const rankWithTimeout = async (
      candidateList: StremioStreamItem[],
      timeoutMs = 4500,
      forceFresh = false,
    ): Promise<StremioStreamItem[]> => {
      try {
        return await Promise.race([
          rankStreamsByResponsiveness(candidateList, undefined, {
            forceFresh,
            mediaType: media.type,
            videoId: activeVideoId,
            mediaItem: media,
          }),
          new Promise<StremioStreamItem[]>((resolve) =>
            window.setTimeout(() => resolve(candidateList), timeoutMs),
          ),
        ]);
      } catch {
        return candidateList;
      }
    };

    const mergeWithMeasuredMetrics = (
      prevList: StremioStreamItem[],
      incomingList: StremioStreamItem[],
    ): StremioStreamItem[] => {
      const cleanIncoming = incomingList.filter((s) => s.kind !== 'youtube');
      if (prevList.length === 0) return applyCachedServerHealth(cleanIncoming);
      // Match strictly by stream URL so measured metrics NEVER overwrite a different episode's `url` or `title`!
      const measuredByUrl = new Map<string, StremioStreamItem>();
      for (const p of prevList) {
        if (
          p.url &&
          (p.serverStatusBadge ||
            p.isTopResponsive ||
            p.ttfbMs !== undefined ||
            p.supportsByteRange === false)
        ) {
          measuredByUrl.set(p.url, p);
        }
      }
      if (measuredByUrl.size === 0) return applyCachedServerHealth(cleanIncoming);
      const merged = cleanIncoming
        .map((itemStream) => {
          const measured = itemStream.url ? measuredByUrl.get(itemStream.url) : undefined;
          if (!measured) return itemStream;
          const forceNoSeek =
            measured.supportsByteRange === false || itemStream.supportsByteRange === false;
          return {
            ...itemStream,
            ttfbMs: measured.ttfbMs ?? itemStream.ttfbMs,
            speedMbps: measured.speedMbps ?? itemStream.speedMbps,
            responsivenessScore:
              measured.responsivenessScore ?? itemStream.responsivenessScore,
            serverStatusBadge: forceNoSeek
              ? measured.serverStatusBadge && /no\s*seek/i.test(measured.serverStatusBadge)
                ? measured.serverStatusBadge
                : itemStream.serverStatusBadge && /no\s*seek/i.test(itemStream.serverStatusBadge)
                  ? itemStream.serverStatusBadge
                  : 'No Seek · 200'
              : measured.serverStatusBadge ?? itemStream.serverStatusBadge,
            isTopResponsive: measured.isTopResponsive ?? itemStream.isTopResponsive,
            unreachable: measured.unreachable ?? itemStream.unreachable,
            supportsByteRange: forceNoSeek
              ? false
              : measured.supportsByteRange ?? itemStream.supportsByteRange,
            resolvedDirectUrl: measured.resolvedDirectUrl ?? itemStream.resolvedDirectUrl,
          };
        })
        .filter((s) => !isOfflineStream(s));
      return applyCachedServerHealth(sortStreamsByDecreasingQuality(merged));
    };

    const pickBestPlayableStream = (
      list: StremioStreamItem[],
    ): StremioStreamItem | null => {
      const mobileMode = isMobileOrCellularNetwork();
      const isHealthyCandidateBadge = (s: StremioStreamItem): boolean =>
        !/^(Slow|HTTP\s*Only|Not\s*Compatible|Offline|Blocked|Unavailable)/i.test(
          (s.serverStatusBadge || '').trim(),
        );
      const isFastHealthyBadge = (s: StremioStreamItem): boolean =>
        Boolean(s.serverStatusBadge) && isHealthyCandidateBadge(s);
      const isMobileFriendlyStream = (s: StremioStreamItem): boolean => {
        if (s.isHls) return true;
        const q = s.qualityScore ?? 720;
        const gb = (s.sizeBytes ?? 0) / (1024 * 1024 * 1024);
        const meta = `${s.name} ${s.title} ${s.url || ''}`.toLowerCase();
        if (/\b(dv|dolby\s*vision|dovi|remux)\b/i.test(meta)) return false;
        if (gb > 4.5) return false;
        return q <= 1080;
      };

      const preferredCat = preferredEpisodeProviderRef.current;
      if (preferredCat) {
        const sameProviderPick =
          list.find(
            (s) =>
              s.kind === 'direct' &&
              !s.isPromo &&
              !s.unreachable &&
              !isNoSeekStream(s) &&
              getStreamProviderCategory(s) === preferredCat &&
              (!mobileMode || isMobileFriendlyStream(s)) &&
              (s.isTopResponsive || isFastHealthyBadge(s)),
          ) ??
          list.find(
            (s) =>
              s.kind === 'direct' &&
              !s.isPromo &&
              !s.unreachable &&
              !isNoSeekStream(s) &&
              getStreamProviderCategory(s) === preferredCat &&
              (!mobileMode || isMobileFriendlyStream(s)),
          ) ??
          list.find(
            (s) =>
              s.kind === 'direct' &&
              !s.isPromo &&
              !s.unreachable &&
              !isNoSeekStream(s) &&
              getStreamProviderCategory(s) === preferredCat,
          );
        if (sameProviderPick) return sameProviderPick;
      }

      // 1. Honor pre-benchmarked zero-buffer winner first!
      const topWinner = list.find(
        (s) =>
          s.kind === 'direct' &&
          !s.isPromo &&
          !s.unreachable &&
          !isNoSeekStream(s) &&
          s.isTopResponsive,
      );
      if (topWinner) return topWinner;

      // 2. On mobile/cellular networks, pick fast 1080p/720p H.264/MP4 or HLS before heavy 4K HEVC files
      if (mobileMode) {
        const mobilePick =
          list.find(
            (s) =>
              s.kind === 'direct' &&
              !s.isPromo &&
              !s.unreachable &&
              !isNoSeekStream(s) &&
              isMobileFriendlyStream(s) &&
              isFastHealthyBadge(s),
          ) ??
          list.find(
            (s) =>
              s.kind === 'direct' &&
              !s.isPromo &&
              !s.unreachable &&
              !isNoSeekStream(s) &&
              isMobileFriendlyStream(s) &&
              isHealthyCandidateBadge(s),
          );
        if (mobilePick) return mobilePick;
      }

      return (
        list.find(
          (s) =>
            s.kind === 'direct' &&
            !s.isPromo &&
            !s.unreachable &&
            !isNoSeekStream(s) &&
            isFastHealthyBadge(s),
        ) ??
        list.find(
          (s) =>
            s.kind === 'direct' &&
            !s.isPromo &&
            !s.unreachable &&
            !isNoSeekStream(s) &&
            isHealthyCandidateBadge(s),
        ) ??
        list.find(
          (s) =>
            s.kind === 'direct' &&
            !s.isPromo &&
            !s.unreachable &&
            !isNoSeekStream(s),
        ) ??
        list.find((s) => s.kind === 'direct' && !s.isPromo && !s.unreachable) ??
        list.find((s) => s.kind === 'direct' && !s.isPromo) ??
        list.find((s) => s.kind === 'magnet' && !s.isPromo) ??
        list.find((s) => s.kind !== 'youtube') ??
        null
      );
    };

    const loadStreams = async () => {
      if (
        !isManualFreshRecheck &&
        initialStreams &&
        initialStreams.length > 0 &&
        activeVideoId === initialTargetId
      ) {
        const nonTrailerInitial = initialStreams.filter((s) => s.kind !== 'youtube');
        const hydratedInitial = applyCachedServerHealth(nonTrailerInitial);
        const hasRankedWinner = hydratedInitial.some((s) => s.isTopResponsive);
        const orderedInitial = hasRankedWinner
          ? hydratedInitial
          : applyCachedServerHealth(sortStreamsByDecreasingQuality(hydratedInitial));

        setStreams(orderedInitial);
        setLoadingMoreProviders(true);

        // Continue receiving any background provider waves that were still in-flight when user clicked Play
        fetchStreamsFromAddons(
          addons,
          media.type,
          activeVideoId,
          media,
          (partialWave) => {
            if (cancelled) return;
            const cleanedWave = applyCachedServerHealth(
              sortStreamsByDecreasingQuality(partialWave),
            );
            setStreams((prev) => mergeWithMeasuredMetrics(prev, cleanedWave));
          },
        )
          .then((fullList) => {
            if (cancelled) return;
            setLoadingMoreProviders(false);
            const cleanedFull = applyCachedServerHealth(
              sortStreamsByDecreasingQuality(fullList),
            );
            setStreams((prev) => {
              const merged = mergeWithMeasuredMetrics(prev, cleanedFull);
              void pingRemainingServersInPlace(merged);
              return merged;
            });
          })
          .catch(() => {
            if (!cancelled) setLoadingMoreProviders(false);
          });

        // Instant Play (0ms pre-play benchmark gate, matching Nuvio Android):
        // Start playing the top sorted / selected stream immediately while benchmarking runs non-blocking in the background
        setLoadingStreams(false);
        setActiveStream(
          (prev) => prev ?? effectiveInitialStream ?? pickBestPlayableStream(orderedInitial),
        );
        if (!hasRankedWinner) {
          rankStreamsByResponsiveness(orderedInitial, undefined, {
            mediaType: media.type,
            videoId: activeVideoId,
            mediaItem: media,
          })
            .then((ranked) => {
              if (cancelled || ranked.length === 0) return;
              setStreams((prev) =>
                mergeWithMeasuredMetrics(ranked, prev.length > ranked.length ? prev : ranked),
              );
              void pingRemainingServersInPlace(ranked);
            })
            .catch(() => {});
        } else {
          void pingRemainingServersInPlace(orderedInitial);
        }
        return;
      }

      setLoadingStreams(true);
      setLoadingMoreProviders(true);
      let firstWaveStarted = false;

      const handleFirstWavePlayback = (waveList: StremioStreamItem[]) => {
        if (firstWaveStarted || cancelled) return;
        const hasDirect = waveList.some(
          (s) => s.kind === 'direct' && !s.isPromo && !s.unreachable,
        );
        if (!hasDirect) return;
        firstWaveStarted = true;
        setLoadingStreams(false);
        setActiveStream(
          (prev) => prev ?? effectiveInitialStream ?? pickBestPlayableStream(waveList),
        );

        // Benchmark first wave non-blocking in the background to annotate ping badges
        rankWithTimeout(waveList, 2500, isManualFreshRecheck)
          .then((rankedWave) => {
            if (cancelled || rankedWave.length === 0) return;
            setStreams((prev) =>
              mergeWithMeasuredMetrics(
                rankedWave,
                prev.length > rankedWave.length ? prev : rankedWave,
              ),
            );
          })
          .catch(() => {});
      };

      try {
        const resolved = await fetchStreamsFromAddons(
          addons,
          media.type,
          activeVideoId,
          media,
          (partialWave) => {
            if (cancelled) return;
            const sortedPartial = applyCachedServerHealth(
              sortStreamsByDecreasingQuality(partialWave),
            );
            if (sortedPartial.length === 0) return;
            setLoadingStreams(false);
            setStreams((prev) => mergeWithMeasuredMetrics(prev, sortedPartial));
            void handleFirstWavePlayback(sortedPartial);
          },
          { forceFresh: isManualFreshRecheck },
        );
        if (cancelled) return;
        const sorted = applyCachedServerHealth(sortStreamsByDecreasingQuality(resolved));
        if (sorted.length === 0) {
          setStreams([]);
          return;
        }

        setStreams((prev) => mergeWithMeasuredMetrics(prev, sorted));
        setActiveStream((prev) => {
          const prevInCurrentEpisode = prev ? sorted.some((s) => s.id === prev.id) : false;
          if (
            prev &&
            prevInCurrentEpisode &&
            (userManuallySelectedStreamRef.current || hasStartedPlaybackRef.current || !prev.unreachable)
          ) {
            return prev;
          }
          return effectiveInitialStream ?? pickBestPlayableStream(sorted);
        });

        rankStreamsByResponsiveness(sorted, undefined, {
          forceFresh: isManualFreshRecheck,
          mediaType: media.type,
          videoId: activeVideoId,
          mediaItem: media,
        })
          .then((ranked) => {
            if (cancelled || ranked.length === 0) return;
            setStreams((prev) => mergeWithMeasuredMetrics(ranked, prev));
            void pingRemainingServersInPlace(ranked, isManualFreshRecheck);
          })
          .catch(() => {});
      } finally {
        if (!cancelled) {
          setLoadingStreams(false);
          setLoadingMoreProviders(false);
        }
      }
    };

    loadStreams();
    setSelectedProviderCategory('all');
    setSubStyle((s) => ({ ...s, enabled: false }));

    fetchSubtitlesFromAddons(addons, media.type, activeVideoId).then((tracks) => {
      if (cancelled) return;
      setSubtitleTracks(tracks);
      setSelectedSubtitleTrackId('');
      setRawSubtitleContent('');
    });

    return () => {
      cancelled = true;
    };
  }, [activeVideoId, serverRecheckNonce]);

  // Bless/unlock HTMLAudioElement on initial mount gesture so async audio.play() after /api/media-probe is never blocked by Autoplay Policy
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || audioUnlockedRef.current) return;
    try {
      audio.src = SILENT_WAV_DATA_URI;
      audio.muted = false;
      audio.volume = 0.01;
      const playPromise = audio.play();
      if (playPromise !== undefined) {
        playPromise
          .then(() => {
            audioUnlockedRef.current = true;
            if (audio.src === SILENT_WAV_DATA_URI) {
              audio.pause();
            }
          })
          .catch(() => {});
      }
    } catch {
      // Ignore if environment does not support data URI audio preview
    }
  }, []);

  const isSplitAudioMode = Boolean(
    useFfmpegAudioEngine &&
      activeStream?.kind === 'direct' &&
      !activeStream.isHls &&
      !activeStream.url?.toLowerCase().includes('.m3u8'),
  );

  // Automatic one-tap/key recovery if browser blocked unmuted <audio> or <video> autoplay (e.g. direct `?party=CODE` entry)
  useEffect(() => {
    if (!audioBlockedByBrowser) return;
    const resumeBlockedAudio = () => {
      const audio = audioRef.current;
      const video = videoRef.current;
      if (isSplitAudioMode && audio) {
        audio.muted = isMuted;
        audio.volume = volume;
        audio
          .play()
          .then(() => {
            audioUnlockedRef.current = true;
            setAudioBlockedByBrowser(false);
            if (video && video.paused && !userPausedRef.current) {
              video.play().catch(() => {});
            }
          })
          .catch(() => {});
      } else if (video) {
        video.muted = false;
        video.volume = volume > 0 ? volume : 1;
        setIsMuted(false);
        setAudioBlockedByBrowser(false);
        if (video.paused && !userPausedRef.current) {
          video.play().catch(() => {});
        }
      }
    };
    window.addEventListener('pointerdown', resumeBlockedAudio, { capture: true });
    window.addEventListener('keydown', resumeBlockedAudio, { capture: true });
    window.addEventListener('touchstart', resumeBlockedAudio, { capture: true });
    return () => {
      window.removeEventListener('pointerdown', resumeBlockedAudio, { capture: true });
      window.removeEventListener('keydown', resumeBlockedAudio, { capture: true });
      window.removeEventListener('touchstart', resumeBlockedAudio, { capture: true });
    };
  }, [audioBlockedByBrowser, isMuted, isSplitAudioMode, volume]);

  const [isHold2xActive, setIsHold2xActive] = useState(false);

  // Master-Slave Lockstep Synchronizer: keeps <video> (direct CDN, 0 MB on Render) locked to <audio> (48k Opus / 64k MP3 from Render)
  // Uses buffer-headroom hysteresis (>= 1.8s) to prevent 100ms play/buffer loops and smooth `playbackRate` nudging (0.96x-1.04x)
  // so small A/V drift NEVER triggers destructive `video.currentTime` byte-range flushes!
  const syncSplitPlayback = useCallback(() => {
    if (!isSplitAudioMode || userPausedRef.current) return;
    if (isAudioHotSwappingRef.current) return;
    const video = videoRef.current;
    const audio = audioRef.current;
    if (!video || !audio) return;

    const targetSpeed = isHold2xActive ? 2 : playbackSpeed;
    const pendingTarget = pendingDeferredSeekRef.current;
    const waitingOnDeferredVideoSeek =
      pendingTarget !== null &&
      pendingTarget > 0 &&
      !isDeferredSeekSatisfied(video.currentTime, pendingTarget);
    const videoReady =
      video.readyState >= 2 && !video.seeking && !waitingOnDeferredVideoSeek;
    const audioReady = audio.readyState >= 2 && !audio.seeking;

    if (videoReady && audioReady) {
      // Hysteresis cushion gate: if recovering from a mid-movie buffer stall, wait until >= 1.8s of video
      // and >= 1.4s of audio are buffered (or readyState === 4 or 3.0s max wait) so playback NEVER loops at 100ms!
      if (isRecoveringFromStallRef.current) {
        const vAhead = getBufferedAheadSec(video);
        const aAhead = getBufferedAheadSec(audio);
        const waitedMs = Date.now() - stallStartedAtMsRef.current;
        const hasEnoughVideo = vAhead >= 1.8 || video.readyState >= 4 || waitedMs >= 3000;
        const hasEnoughAudio = aAhead >= 1.4 || audio.readyState >= 4 || waitedMs >= 3000;
        if (!hasEnoughVideo || !hasEnoughAudio) {
          return;
        }
        isRecoveringFromStallRef.current = false;
      }

      isSeekingSplitRef.current = false;
      const expectedVideoSec = streamStartOffsetRef.current + audio.currentTime;
      const signedDrift = video.currentTime - expectedVideoSec;
      const absDrift = Math.abs(signedDrift);
      const msSinceLastSeek = Date.now() - lastSeekStartedAtMsRef.current;

      if (!video.seeking && Number.isFinite(expectedVideoSec) && expectedVideoSec >= 0) {
        if (absDrift <= 0.12) {
          if (Math.abs(video.playbackRate - targetSpeed) > 0.005) {
            video.playbackRate = targetSpeed;
          }
        } else if (absDrift <= 2.4 || msSinceLastSeek < 1800) {
          // Gentle rate catch-up: zero HTTP Range reconnects, zero frame drops, zero buffer flushes!
          const nudgedRate =
            signedDrift > 0
              ? Number((targetSpeed * 0.96).toFixed(3))
              : Number((targetSpeed * 1.04).toFixed(3));
          if (Math.abs(video.playbackRate - nudgedRate) > 0.005) {
            video.playbackRate = nudgedRate;
          }
        } else if (Date.now() - lastHardDriftSyncMsRef.current > 6000) {
          // Large drift (> 2.4s) with 6s cooldown: single deterministic resync
          lastHardDriftSyncMsRef.current = Date.now();
          video.playbackRate = targetSpeed;
          try {
            video.currentTime = expectedVideoSec;
          } catch {
            // Ignore if video metadata is still settling
          }
        }
      }

      if (audio.paused) {
        audio.muted = isMuted;
        audio.volume = volume;
        audio.playbackRate = targetSpeed;
        audio
          .play()
          .then(() => {
            audioUnlockedRef.current = true;
            setAudioBlockedByBrowser(false);
          })
          .catch((err) => {
            if (
              err &&
              (err.name === 'NotAllowedError' ||
                /interact|gesture|permission/i.test(String(err.message || '')))
            ) {
              setAudioBlockedByBrowser(true);
            }
          });
      }

      if (video.paused) {
        video.muted = true;
        video.play().catch(() => {});
      }

      setIsBuffering(false);
      setHasStartedPlayback(true);
      setHasFreezeFrame(false);
    } else {
      setIsBuffering(true);
      if (!videoReady && !audio.paused) {
        audio.pause();
      }
      // CRITICAL: Never call video.pause() while video.seeking is true!
      if (!audioReady && !video.paused && !video.seeking) {
        video.pause();
      }
    }
  }, [isHold2xActive, isMuted, isSplitAudioMode, playbackSpeed, volume]);
  const syncSplitPlaybackRef = useRef(syncSplitPlayback);
  syncSplitPlaybackRef.current = syncSplitPlayback;

  // Helper to record mid-movie stalls and automatically self-heal a throttled/stuck CDN byte-range socket
  // if >= 4 stalls occur within 14s without advancing > 2.5s (eliminating manual stream re-clicking!)
  const recordMidMovieStallAndMaybeSelfHeal = useCallback(() => {
    if (!hasStartedPlaybackRef.current || userPausedRef.current) return;
    const now = Date.now();
    const pos = Math.max(0, Math.floor(intendedPositionSecRef.current));
    isRecoveringFromStallRef.current = true;
    stallStartedAtMsRef.current = now;

    const recent = recentStallEventsRef.current.filter((e) => now - e.atMs <= 14000);
    recent.push({ atMs: now, posSec: pos });
    recentStallEventsRef.current = recent;

    if (recent.length >= 4 && Math.abs(pos - recent[0]!.posSec) < 2.5) {
      recentStallEventsRef.current = [];
      isAudioHotSwappingRef.current = false;
      isSourceTransitioningRef.current = true;
      pendingDeferredSeekRef.current = pos > 0 ? pos : null;
      pendingDeferredSeekSetAtMsRef.current = pos > 0 ? Date.now() : 0;
      deferredSeekAssignedRef.current = false;
      streamStartOffsetRef.current = pos;
      setStreamStartOffsetSec(pos);
      directVideoLoadedUrlRef.current = null;
      setStreamRefreshNonce((n) => n + 1);
    }
  }, []);

  // Active Lockstep & Seek Stall Recovery Poll:
  // 1. Every 250ms while buffering in split mode, re-checks syncSplitPlayback() so if an event was missed
  //    while the other element was seeking, playback resumes immediately with zero deadlock.
  // 2. If <video> stays completely unbuffered for > 16s after a forward seek, re-opens a fresh
  //    HTTP Range connection on <video> without interrupting normal 4K CDN keyframe fetches!
  useEffect(() => {
    if (!isSplitAudioMode || userPausedRef.current || !isBuffering) return;
    let cancelled = false;
    let cleanupMetaListener: (() => void) | null = null;

    const timer = window.setInterval(() => {
      const video = videoRef.current;
      const audio = audioRef.current;
      if (!video || !audio || userPausedRef.current) return;

      if (pendingDeferredSeekRef.current !== null) {
        tryApplyPendingDeferredSeekRef.current(video);
      }

      if (video.readyState >= 2 && !video.seeking && audio.readyState >= 2) {
        syncSplitPlaybackRef.current();
        return;
      }

      const msSinceSeek = Date.now() - lastSeekStartedAtMsRef.current;
      const effectiveCdnUrl = resolvedDirectUrl || activeStream?.url;
      // Allow full 16s for large 4K MKV HTTP Range keyframe fetches (e.g. PixelDrain ~5-9s per Range)
      // so we NEVER prematurely call `video.load()` and abort an active in-flight seek!
      if (
        isSeekingSplitRef.current &&
        msSinceSeek > 16000 &&
        effectiveCdnUrl &&
        video.readyState < 2
      ) {
        lastSeekStartedAtMsRef.current = Date.now();
        const targetSec = Math.max(
          0,
          Math.floor(pendingDeferredSeekRef.current ?? intendedPositionSecRef.current),
        );
        if (targetSec > 0) {
          pendingDeferredSeekRef.current = targetSec;
          lastDeferredSeekAttemptMsRef.current = 0;
          deferredSeekAssignedRef.current = false;
        }
        if (Math.abs(streamStartOffsetRef.current - targetSec) > 1.5) {
          streamStartOffsetRef.current = targetSec;
          setStreamStartOffsetSec(targetSec);
          setSeekNonce((n) => n + 1);
        }
        try {
          cleanupMetaListener?.();
          video.src = effectiveCdnUrl;
          video.muted = true;
          video.playbackRate = playbackSpeedRef.current;
          video.load();
          const onMeta = () => {
            cleanupMetaListener = null;
            if (cancelled || userPausedRef.current) return;
            tryApplyPendingDeferredSeekRef.current(video);
            if (
              pendingDeferredSeekRef.current === null ||
              isDeferredSeekSatisfied(video.currentTime, pendingDeferredSeekRef.current)
            ) {
              video.play().catch(() => {});
            }
            syncSplitPlaybackRef.current();
          };
          video.addEventListener('loadedmetadata', onMeta, { once: true });
          cleanupMetaListener = () => video.removeEventListener('loadedmetadata', onMeta);
        } catch {
          // ignore
        }
      }
    }, 250);

    return () => {
      cancelled = true;
      cleanupMetaListener?.();
      window.clearInterval(timer);
    };
  }, [
    activeStream?.url,
    isBuffering,
    isSplitAudioMode,
    resolvedDirectUrl,
  ]);

  // Probe embedded multi-language audio tracks and container duration whenever the selected stream URL/ID actually changes.
  // Depend on primitive stream identifiers (id, url, kind) rather than `streams` or `switchToNextStream` so background
  // server health/ping updates NEVER reset directVideoLoadedUrlRef or restart <video>/<audio> buffering!
  const activeStreamId = activeStream?.id ?? '';
  const activeStreamUrl = activeStream?.url ?? '';
  const activeStreamKind = activeStream?.kind ?? '';
  const activeStreamIsHls = Boolean(activeStream?.isHls);
  const attachVideoRef = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    if (el && el.getAttribute('referrerpolicy') !== 'no-referrer') {
      el.setAttribute('referrerpolicy', 'no-referrer');
    }
  }, []);
  const latestMediaContextRef = useRef({ media, activeVideoId });
  latestMediaContextRef.current = { media, activeVideoId };

  useEffect(() => {
    const currentStream = activeStreamRef.current;
    directVideoLoadedUrlRef.current = null;
    streamSupportsByteRangeRef.current = !(currentStream && isNoSeekStream(currentStream));
    userPausedRef.current = partySessionRef.current
      ? !partySessionRef.current.room.isPlaying
      : false;
    setAudioBlockedByBrowser(false);
    if (!currentStream || currentStream.kind !== 'direct' || !currentStream.url) {
      setProbedAudioTracks([]);
      setProbedDurationSec(0);
      setResolvedDirectUrl(null);
      setProbedStreamUrl(null);
      return;
    }

    const streamUrl = currentStream.url;
    const ipBoundStream = isIpBoundStreamUrl(streamUrl);
    const preResolvedCdn =
      !ipBoundStream &&
      currentStream.resolvedDirectUrl &&
      /^https?:\/\//i.test(currentStream.resolvedDirectUrl)
        ? currentStream.resolvedDirectUrl
        : streamUrl;

    // Immediately skip plain HTTP streams on HTTPS pages so 0.00 MB of video bytes ever flow through Render
    if (
      typeof window !== 'undefined' &&
      window.location?.protocol === 'https:' &&
      preResolvedCdn.toLowerCase().startsWith('http://')
    ) {
      setProbingAudio(false);
      setProbedStreamUrl(null);
      switchToNextStreamRef.current('Skipped incompatible HTTP server');
      return;
    }

    setResolvedDirectUrl(preResolvedCdn);

    const isM3u8 =
      currentStream.isHls ||
      /\.m3u8(\?|$)/i.test(streamUrl) ||
      /\.m3u8(\?|$)/i.test(preResolvedCdn);
    if (isM3u8) {
      setUseFfmpegAudioEngine(false);
      setProbedAudioTracks([]);
      setProbedDurationSec(0);
      setSelectedAudioTrackIndex(0);
      setProbingAudio(false);
      setResolvedDirectUrl(
        /\.m3u8(\?|$)/i.test(preResolvedCdn) ? preResolvedCdn : streamUrl,
      );
      setProbedStreamUrl(streamUrl);
      return;
    }

    const applyProbeDecision = (probe: MediaProbeResponse | null) => {
      const { media: liveMedia, activeVideoId: liveVideoId } =
        latestMediaContextRef.current;
      const rawProbeResolved =
        probe?.resolvedUrl && /^https?:\/\//i.test(probe.resolvedUrl)
          ? probe.resolvedUrl
          : preResolvedCdn;

      // Drop upstream 302 redirects whose filename explicitly identifies a different movie/year (e.g. Ray.Gunn.2026 for It Chapter Two 2019)
      if (
        doesResolvedUrlExplicitlyMismatchMedia(
          rawProbeResolved,
          liveMedia.type,
          liveVideoId,
          liveMedia,
        )
      ) {
        markStreamOfflineInCache(streamUrl);
        switchToNextStreamRef.current('Switched server (wrong title file detected)');
        return;
      }

      const alreadyPlayingLocally =
        currentStream.kind === 'direct' &&
        (hasStartedPlaybackRef.current ||
          Boolean(
            videoRef.current &&
              videoRef.current.currentSrc &&
              videoRef.current.currentTime > 0.15 &&
              !videoRef.current.error,
          ));

      // Never overwrite client-IP-bound URLs or reload an actively playing <video> element with Render's US datacenter resolvedUrl
      const targetCdnUrl =
        ipBoundStream || alreadyPlayingLocally ? preResolvedCdn : rawProbeResolved;

      // 1. Auto-skip dead (404 / 451 / signin.mp4) upstream servers ONLY if <video> has NOT already started playing from the viewer's own IP!
      if (
        /\/signin\.mp4(\?|$)/i.test(rawProbeResolved) ||
        (!alreadyPlayingLocally &&
          !ipBoundStream &&
          (probe?.unreachable ||
            (!userClickedQualityRowRef.current &&
              probe &&
              probe.durationSec === 0 &&
              probe.audioTracks.length === 0)))
      ) {
        switchToNextStreamRef.current('Server offline or file removed');
        return;
      }

      // 2. Auto-skip plain HTTP servers (e.g. http://usa7-as04.shegu.net) on HTTPS pages so we never proxy video through Render
      const isInsecureHttpCdn =
        typeof window !== 'undefined' &&
        window.location?.protocol === 'https:' &&
        rawProbeResolved.startsWith('http://');
      if (isInsecureHttpCdn && !alreadyPlayingLocally) {
        switchToNextStreamRef.current('Skipped incompatible HTTP server');
        return;
      }

      // 3. Non-Range HTTP 200 mirrors (`supportsByteRange === false`, e.g. `video-downloads.googleusercontent.com`):
      // - Persist `No Seek · 200` in `clientServerHealthCache` and move it to the very end of the server list.
      // - Auto-skip ONLY when auto-selected and a seekable 206 alternative exists.
      // - Whenever the user explicitly clicked this stream (Details Page OR Player Quality menu), NEVER skip it — play it from 00:00!
      const rangeSupported =
        probe?.supportsByteRange !== false && !isNoSeekStream(currentStream);
      streamSupportsByteRangeRef.current = rangeSupported;
      const requestedPos = pendingDeferredSeekRef.current ?? intendedPositionSecRef.current;
      if (!rangeSupported) {
        markStreamNoSeekInCache(streamUrl, targetCdnUrl);
        setStreams((prev) =>
          sortStreamsByDecreasingQuality(
            prev.map((s) =>
              s.id === activeStreamId
                ? {
                    ...s,
                    supportsByteRange: false,
                    serverStatusBadge:
                      s.serverStatusBadge && /no\s*seek/i.test(s.serverStatusBadge)
                        ? s.serverStatusBadge
                        : 'No Seek · 200',
                  }
                : s,
            ),
          ),
        );
        if (!userClickedQualityRowRef.current && hasSeekableDirectFallbackRef.current && !alreadyPlayingLocally) {
          switchToNextStreamRef.current('Switched to seekable server', {
            keepCurrentInList: true,
          });
          return;
        }
      }

      warmBrowserCdnConnection(targetCdnUrl);
      if (!alreadyPlayingLocally) {
        setResolvedDirectUrl(targetCdnUrl);
      }

      let shouldUseFfmpeg = false;
      if (probe) {
        if (probe.durationSec > 0) {
          setProbedDurationSec(probe.durationSec);
        }
        if (probe.audioTracks.length > 0) {
          // Sort tracks with Hindi first (#1), then English (#2), then any other language
          const sortedTracks = sortAudioTracksByLanguagePriority(probe.audioTracks);
          setProbedAudioTracks(sortedTracks);
          // Preserve manually chosen audio track when refreshing/self-healing the SAME stream;
          // otherwise automatically prefer the top-priority language track (Hindi -> English -> first track)
          const isSameStreamRefresh = lastAutoAudioStreamIdRef.current === activeStreamId;
          lastAutoAudioStreamIdRef.current = activeStreamId;
          const preservedTrack = isSameStreamRefresh
            ? sortedTracks.find((t) => t.audioIndex === selectedAudioTrackIndexRef.current)
            : undefined;
          const chosenTrack = preservedTrack ?? sortedTracks[0];
          const targetAudioIndex = chosenTrack ? chosenTrack.audioIndex : 0;
          setSelectedAudioTrackIndex(targetAudioIndex);

          // Direct-play from source CDN (0 MB Render bandwidth & 0ms lockstep delay) whenever Track 0 is playable natively by the browser
          const isBrowserNativeAudio = Boolean(
            chosenTrack && canBrowserPlayAudioCodecNatively(chosenTrack.codec),
          );
          shouldUseFfmpeg = !(targetAudioIndex === 0 && isBrowserNativeAudio);
        }
      }
      if (!rangeSupported) {
        pendingDeferredSeekRef.current = null;
        pendingDeferredSeekSetAtMsRef.current = 0;
        deferredSeekAssignedRef.current = false;
        isSourceTransitioningRef.current = false;
        intendedPositionSecRef.current = 0;
        streamStartOffsetRef.current = 0;
        currentTimeRef.current = 0;
        setStreamStartOffsetSec(0);
        setCurrentTimeSec(0);
        if (requestedPos > 15) {
          setFailoverToast('Playing from 00:00 (this stream plays from the beginning)');
        }
        if (videoRef.current && videoRef.current.paused && !userPausedRef.current) {
          videoRef.current.play().catch(() => {});
        }
      } else if (shouldUseFfmpeg) {
        const video = videoRef.current;
        const liveSec = Math.max(
          0,
          Math.floor(
            Math.max(
              video && video.currentTime > 0.25 ? video.currentTime : 0,
              intendedPositionSecRef.current,
              streamStartOffsetRef.current,
            ),
          ),
        );
        if (liveSec > 0) {
          streamStartOffsetRef.current = liveSec;
          setStreamStartOffsetSec(liveSec);
        }
        if (alreadyPlayingLocally && video && !video.paused) {
          const track0 = probe?.audioTracks.find((t) => t.audioIndex === 0);
          if (track0 && canBrowserPlayAudioCodecNatively(track0.codec)) {
            isAudioHotSwappingRef.current = true;
          } else {
            video.pause();
          }
        }
      }
      setUseFfmpegAudioEngine(shouldUseFfmpeg);
      setProbingAudio(false);
      setProbedStreamUrl(streamUrl);
    };

    // Layer 3 (Synchronous Probe Fast-Path):
    const cachedProbe =
      getCachedMediaProbe(streamUrl) ??
      (!ipBoundStream ? getCachedMediaProbe(preResolvedCdn) : null);
    if (cachedProbe) {
      applyProbeDecision(cachedProbe);
      return;
    }

    // Nuvio-Style 0ms Direct Client-IP Mount:
    // Mount <video referrerPolicy="no-referrer"> immediately in 0ms for ALL HTTPS direct streams
    // so mobile/cellular playback never stalls waiting on a Render backend round-trip or cold start!
    const isHttpsReady = preResolvedCdn.toLowerCase().startsWith('https://');
    const isSameStreamRefreshInit = lastAutoAudioStreamIdRef.current === activeStreamId;
    setUseFfmpegAudioEngine(false);
    setProbedStreamUrl(isHttpsReady ? streamUrl : null);
    let cancelled = false;
    setProbingAudio(true);
    setProbedAudioTracks([]);
    if (!isSameStreamRefreshInit) {
      setSelectedAudioTrackIndex(0);
    }

    // Clear the UI probing indicator after 6.5s so a sleeping Render instance never stalls the audio badge,
    // while keeping the probe promise alive to populate audio tracks / EAC3 split-audio if it finishes later!
    const probeUiTimeoutId = window.setTimeout(() => {
      if (!cancelled) {
        setProbingAudio(false);
      }
    }, 6500);

    probeMediaStream(streamUrl)
      .then((probe) => {
        window.clearTimeout(probeUiTimeoutId);
        if (cancelled) return;
        applyProbeDecision(probe);
      })
      .catch(() => {
        window.clearTimeout(probeUiTimeoutId);
        if (!cancelled) {
          setProbingAudio(false);
          setProbedStreamUrl(streamUrl);
        }
      });

    return () => {
      cancelled = true;
      window.clearTimeout(probeUiTimeoutId);
    };
  }, [activeStreamId, activeStreamKind, activeStreamUrl, streamRefreshNonce]);

  // Torrentio P2P (`kind === 'magnet'`) Client-Side Playback Bridge (0.00 Bytes on Render):
  // Probes local P2P streaming engine (`http://127.0.0.1:11470/<infoHash>/<fileIdx>`) and promotes to native <video> if active.
  useEffect(() => {
    const currentStream = activeStreamRef.current;
    setCopiedMagnet(false);
    if (!currentStream || currentStream.kind !== 'magnet') return;

    let cancelled = false;
    let abortCtrl: AbortController | null = null;
    let timeoutId: number | null = null;
    setIsBuffering(false);
    setHasStartedPlayback(true);

    if (currentStream.infoHash) {
      const localEngineUrl = `http://127.0.0.1:11470/${currentStream.infoHash}/${currentStream.fileIdx ?? 0}`;
      abortCtrl = new AbortController();
      timeoutId = window.setTimeout(() => abortCtrl?.abort(), 450);

      fetch(localEngineUrl, {
        method: 'HEAD',
        signal: abortCtrl.signal,
      })
        .then((resp) => {
          if (timeoutId !== null) window.clearTimeout(timeoutId);
          if (!cancelled && (resp.ok || resp.status === 206)) {
            setActiveStream((prev) =>
              prev && prev.id === currentStream.id
                ? {
                    ...prev,
                    kind: 'direct',
                    url: localEngineUrl,
                    resolvedDirectUrl: localEngineUrl,
                  }
                : prev,
            );
          }
        })
        .catch(() => {
          if (timeoutId !== null) window.clearTimeout(timeoutId);
        });
    }

    return () => {
      cancelled = true;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      abortCtrl?.abort();
    };
  }, [activeStreamId, activeStreamKind, activeStreamUrl, streamRefreshNonce]);

  // Download live SRT/VTT content when a subtitle track is selected
  useEffect(() => {
    const track = subtitleTracks.find((t) => t.id === selectedSubtitleTrackId);
    if (!track) {
      setRawSubtitleContent('');
      return;
    }

    let cancelled = false;
    setLoadingSubtitleTrack(true);
    fetch(track.url)
      .then((r) => (r.ok ? r.text() : ''))
      .then((txt) => {
        if (!cancelled) {
          setRawSubtitleContent(txt);
        }
      })
      .catch(() => {
        if (!cancelled) setRawSubtitleContent('');
      })
      .finally(() => {
        if (!cancelled) setLoadingSubtitleTrack(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedSubtitleTrackId, subtitleTracks]);

  const effectiveDurationSec = useMemo(() => {
    if (probedDurationSec > 0) return probedDurationSec;
    if (Number.isFinite(nativeDurationSec) && nativeDurationSec > 0) {
      return nativeDurationSec;
    }
    return 0;
  }, [probedDurationSec, nativeDurationSec]);

  const activeAudioTrackObj = useMemo(
    () =>
      probedAudioTracks.find((t) => t.audioIndex === selectedAudioTrackIndex) ??
      probedAudioTracks[0] ??
      null,
    [probedAudioTracks, selectedAudioTrackIndex],
  );

  const [subStyle, setSubStyle] = useState<SubtitleStyleConfig>(DEFAULT_SUBTITLE_STYLE);
  const parsedCues = useMemo(
    () => (rawSubtitleContent ? parseSubtitles(rawSubtitleContent) : []),
    [rawSubtitleContent],
  );

  const activeSubtitleText = useMemo(() => {
    if (!subStyle.enabled || parsedCues.length === 0) return null;
    return findActiveCue(
      parsedCues,
      currentTimeSec * 1000,
      subStyle.delayMs,
      subStyle.stripSdh,
    );
  }, [parsedCues, currentTimeSec, subStyle.enabled, subStyle.delayMs, subStyle.stripSdh]);

  // External player safe hand-off state
  const [externalPlayer, setExternalPlayer] = useState<ExternalPlayerKind>('mpv');
  const [copiedExternalCmd, setCopiedExternalCmd] = useState(false);

  const externalLaunch = useMemo(
    () =>
      buildSafeExternalPlayerCommand(
        externalPlayer,
        activeStream?.url || activeStream?.externalUrl || '',
        media.name,
      ),
    [externalPlayer, activeStream, media.name],
  );

  // Auto-scroll Quality / Streams popover list to center the currently playing stream on open (#7)
  useEffect(() => {
    if (activePopover !== 'quality') return;
    const rafId = window.requestAnimationFrame(() => {
      if (selectedStreamRowRef.current) {
        selectedStreamRowRef.current.scrollIntoView({
          block: 'center',
          behavior: 'instant' as ScrollBehavior,
        });
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [activePopover, effectiveProviderCategory]);

  // Load direct stream via Split Direct-Video + Audio-Only Opus/MP3 FFmpeg Pipeline, HLS.js, or native HTML5 video
  // Note: <video> NEVER streams from /api/media-stream, guaranteeing 0 MB of video bandwidth on Render!
  useEffect(() => {
    const video = videoRef.current;
    const audio = audioRef.current;
    if (!video || !activeStream || activeStream.kind !== 'direct' || !activeStream.url) {
      return;
    }

    const isProbeSyncedForCurrentStream = probedStreamUrl === activeStream.url;
    const effectivePreviewUrl =
      (isProbeSyncedForCurrentStream ? resolvedDirectUrl : null) ||
      activeStream.resolvedDirectUrl ||
      activeStream.url;
    const isM3u8Playlist =
      activeStream.isHls ||
      /\.m3u8(\?|$)/i.test(activeStream.url) ||
      /\.m3u8(\?|$)/i.test(effectivePreviewUrl);

    // Wait for initial stream probe gate (0ms for HTTPS direct streams) before opening <video>
    if (probedStreamUrl !== activeStream.url && !isM3u8Playlist) {
      setIsBuffering(true);
      resetFailoverCountdown();
      return;
    }

    let effectCancelled = false;
    let cleanupHotSwap: (() => void) | null = null;
    let cleanupLoadedMeta: (() => void) | null = null;
    const effectiveCdnUrl =
      (isProbeSyncedForCurrentStream ? resolvedDirectUrl : null) ||
      activeStream.resolvedDirectUrl ||
      activeStream.url;
    const targetInitialSec = Math.max(
      0,
      Math.floor(
        pendingDeferredSeekRef.current ??
          Math.max(intendedPositionSecRef.current, streamStartOffsetRef.current),
      ),
    );

    if (isM3u8Playlist && Hls.isSupported() && !useFfmpegAudioEngine) {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      if (audio) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
      setIsBuffering(true);
      resetFailoverCountdown();
      isSourceTransitioningRef.current = true;
      directVideoLoadedUrlRef.current = null;
      const hls = new Hls({
        enableWorker: true,
        startFragPrefetch: true,
        lowLatencyMode: false,
        startPosition: targetInitialSec > 0 ? targetInitialSec : -1,
        backBufferLength: 30,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        fragLoadingMaxRetry: 2,
        manifestLoadingMaxRetry: 1,
        levelLoadingMaxRetry: 1,
      });
      hlsRef.current = hls;
      hls.loadSource(
        /\.m3u8(\?|$)/i.test(effectiveCdnUrl) ? effectiveCdnUrl : activeStream.url,
      );
      hls.attachMedia(video);

      const syncHlsAudioTracks = (autoPickDefault: boolean) => {
        if (effectCancelled || !Array.isArray(hls.audioTracks) || hls.audioTracks.length === 0) {
          return;
        }
        const mapped: ProbedAudioTrack[] = hls.audioTracks.map((ht, idx) => ({
          audioIndex: idx,
          streamIndex: idx,
          langCode: ht.lang || 'und',
          langName: ht.name || ht.lang || `Audio ${idx + 1}`,
          codec: 'AAC/HLS',
          channels: 'Stereo',
          title: ht.name,
          label: ht.name || `Audio ${idx + 1}`,
        }));
        const sortedHlsTracks = sortAudioTracksByLanguagePriority(mapped);
        setProbedAudioTracks(sortedHlsTracks);
        if (autoPickDefault && sortedHlsTracks[0]) {
          const bestIdx = sortedHlsTracks[0].audioIndex;
          setSelectedAudioTrackIndex(bestIdx);
          if (hls.audioTrack !== bestIdx) {
            hls.audioTrack = bestIdx;
          }
        }
      };

      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
        syncHlsAudioTracks(false);
      });

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (effectCancelled) return;
        syncHlsAudioTracks(true);
        const desiredSec = Math.max(
          0,
          Math.floor(pendingDeferredSeekRef.current ?? targetInitialSec),
        );
        if (
          desiredSec > 0 &&
          !isDeferredSeekSatisfied(video.currentTime, desiredSec) &&
          canVideoSeekImmediatelyTo(video, desiredSec)
        ) {
          deferredSeekAssignedRef.current = true;
          try {
            video.currentTime = desiredSec;
          } catch {
            // Applied via pendingDeferredSeekRef once seekable
          }
        }
        video.muted = isMutedRef.current;
        video.volume = volumeRef.current;
        video.playbackRate = playbackSpeedRef.current;
        if (!userPausedRef.current) {
          video.play().catch((err) => {
            if (
              err &&
              (err.name === 'NotAllowedError' ||
                /interact|gesture|permission/i.test(String(err.message || '')))
            ) {
              video.muted = true;
              setIsMuted(true);
              setAudioBlockedByBrowser(true);
              video.play().catch(() => setIsPlaying(false));
            } else {
              setIsPlaying(false);
            }
          });
        }
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (effectCancelled) return;
        const statusCode = data?.response?.code;
        if (data.fatal || statusCode === 403 || statusCode === 404 || statusCode === 410) {
          hls.destroy();
          if (hlsRef.current === hls) {
            hlsRef.current = null;
          }
          switchToNextStreamRef.current('HLS stream unavailable or forbidden');
        }
      });
    } else if (isSplitAudioMode) {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      // Split Direct-Video + Real-Time Paced Opus/MP3 Audio-Only Transcode:
      // 1. <video> streams 4K/1080p video directly from the unwrapped CDN URL (0 MB Render bandwidth!)
      // 2. <audio> streams 48 kbps VBR Opus (-vn) from Render (~42 MB per full 2-hour movie!)
      // 3. If `isAudioHotSwappingRef.current` is active, <video> keeps playing uninterrupted with ZERO spinner!
      video.muted = true;
      video.playbackRate = playbackSpeedRef.current;
      if (directVideoLoadedUrlRef.current !== effectiveCdnUrl) {
        setIsBuffering(true);
        resetFailoverCountdown();
        isSourceTransitioningRef.current = true;
        directVideoLoadedUrlRef.current = effectiveCdnUrl;
        pendingDeferredSeekSetAtMsRef.current = targetInitialSec > 0 ? Date.now() : 0;
        deferredSeekAssignedRef.current = false;
        video.src = effectiveCdnUrl;
        video.load();
        const onSplitMeta = () => {
          cleanupLoadedMeta = null;
          if (effectCancelled) return;
          const desiredSec = Math.max(
            0,
            Math.floor(
              pendingDeferredSeekRef.current ??
                Math.max(intendedPositionSecRef.current, streamStartOffsetRef.current),
            ),
          );
          if (desiredSec > 0 && !isDeferredSeekSatisfied(video.currentTime, desiredSec)) {
            pendingDeferredSeekRef.current = desiredSec;
            tryApplyPendingDeferredSeekRef.current(video);
          }
          syncSplitPlaybackRef.current();
        };
        video.addEventListener('loadedmetadata', onSplitMeta, { once: true });
        cleanupLoadedMeta = () => video.removeEventListener('loadedmetadata', onSplitMeta);
      } else if (!isAudioHotSwappingRef.current) {
        setIsBuffering(true);
        const desiredSec = streamStartOffsetRef.current;
        if (!video.seeking && Math.abs(video.currentTime - desiredSec) > 1.2) {
          if (desiredSec === 0 && video.readyState >= 1) {
            try {
              video.currentTime = 0;
            } catch {
              // Ignore
            }
          } else if (desiredSec > 0) {
            pendingDeferredSeekRef.current = desiredSec;
            tryApplyPendingDeferredSeekRef.current(video);
          }
        }
        if (
          video.paused &&
          !userPausedRef.current &&
          !video.seeking &&
          (pendingDeferredSeekRef.current === null ||
            isDeferredSeekSatisfied(video.currentTime, pendingDeferredSeekRef.current))
        ) {
          video.muted = true;
          video.play().catch(() => {});
        }
      }

      if (audio) {
        const audioStartSec = isAudioHotSwappingRef.current
          ? Math.max(0, Math.floor((video.currentTime || intendedPositionSecRef.current) + 0.35))
          : streamStartOffsetRef.current;
        streamStartOffsetRef.current = audioStartSec;
        const audioOnlyUrl = buildTranscodedStreamUrl(
          effectiveCdnUrl,
          selectedAudioTrackIndexRef.current,
          audioStartSec,
          undefined,
          'audio',
        );
        audio.src = seekNonce > 0 ? `${audioOnlyUrl}&_sn=${seekNonce}` : audioOnlyUrl;
        audio.muted = isMutedRef.current;
        audio.volume = volumeRef.current;
        audio.playbackRate = playbackSpeedRef.current;
        audio.load();
        if (isAudioHotSwappingRef.current) {
          const onHotSwapReady = () => {
            cleanupHotSwap = null;
            audio.removeEventListener('canplay', onHotSwapReady);
            if (effectCancelled) return;
            const liveVidSec = videoRef.current?.currentTime ?? audioStartSec;
            const alignedOffset = Math.max(0, liveVidSec - audio.currentTime);
            streamStartOffsetRef.current = alignedOffset;
            setStreamStartOffsetSec(Math.floor(alignedOffset));
            isAudioHotSwappingRef.current = false;
            if (userPausedRef.current) return;
            audio
              .play()
              .then(() => {
                if (effectCancelled) return;
                audioUnlockedRef.current = true;
                setAudioBlockedByBrowser(false);
                syncSplitPlaybackRef.current();
              })
              .catch(() => {
                isAudioHotSwappingRef.current = false;
              });
          };
          audio.addEventListener('canplay', onHotSwapReady, { once: true });
          cleanupHotSwap = () => {
            audio.removeEventListener('canplay', onHotSwapReady);
            isAudioHotSwappingRef.current = false;
          };
        } else if (!userPausedRef.current) {
          audio
            .play()
            .then(() => {
              if (effectCancelled) return;
              audioUnlockedRef.current = true;
              setAudioBlockedByBrowser(false);
            })
            .catch((err) => {
              if (effectCancelled) return;
              if (
                err &&
                (err.name === 'NotAllowedError' ||
                  /interact|gesture|permission/i.test(String(err.message || '')))
              ) {
                setAudioBlockedByBrowser(true);
              }
            });
        }
      }
    } else {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      isAudioHotSwappingRef.current = false;
      if (audio) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
      video.muted = isMutedRef.current;
      video.volume = volumeRef.current;
      video.playbackRate = playbackSpeedRef.current;
      if (directVideoLoadedUrlRef.current !== effectiveCdnUrl) {
        setIsBuffering(true);
        resetFailoverCountdown();
        isSourceTransitioningRef.current = true;
        directVideoLoadedUrlRef.current = effectiveCdnUrl;
        pendingDeferredSeekSetAtMsRef.current = targetInitialSec > 0 ? Date.now() : 0;
        deferredSeekAssignedRef.current = false;
        video.src = effectiveCdnUrl;
        video.load();
        const onDirectMeta = () => {
          cleanupLoadedMeta = null;
          if (effectCancelled) return;
          const desiredSec = Math.max(
            0,
            Math.floor(
              pendingDeferredSeekRef.current ??
                Math.max(intendedPositionSecRef.current, streamStartOffsetRef.current),
            ),
          );
          if (desiredSec > 0 && !isDeferredSeekSatisfied(video.currentTime, desiredSec)) {
            pendingDeferredSeekRef.current = desiredSec;
            tryApplyPendingDeferredSeekRef.current(video);
          }
          if (
            !userPausedRef.current &&
            (pendingDeferredSeekRef.current === null ||
              isDeferredSeekSatisfied(video.currentTime, pendingDeferredSeekRef.current))
          ) {
            video.play().catch((err) => {
              if (
                err &&
                (err.name === 'NotAllowedError' ||
                  /interact|gesture|permission/i.test(String(err.message || '')))
              ) {
                video.muted = true;
                setIsMuted(true);
                setAudioBlockedByBrowser(true);
                video.play().catch(() => setIsPlaying(false));
              } else {
                setIsPlaying(false);
              }
            });
          }
        };
        video.addEventListener('loadedmetadata', onDirectMeta, { once: true });
        cleanupLoadedMeta = () => video.removeEventListener('loadedmetadata', onDirectMeta);
      } else if (
        video.paused &&
        !userPausedRef.current &&
        pendingDeferredSeekRef.current === null
      ) {
        video.play().catch(() => {});
      }
    }

    return () => {
      effectCancelled = true;
      cleanupHotSwap?.();
      cleanupLoadedMeta?.();
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [
    activeStreamId,
    activeStreamIsHls,
    activeStreamKind,
    activeStreamUrl,
    isSplitAudioMode,
    probedStreamUrl,
    resolvedDirectUrl,
    seekNonce,
    streamRefreshNonce,
    useFfmpegAudioEngine,
  ]);

  // Switch audio track / language seamlessly WITHOUT pausing <video> or triggering a buffer spinner (#6)
  const handleSelectAudioTrack = (trackIndex: number) => {
    if (trackIndex === selectedAudioTrackIndex) return;
    userPausedRef.current = false;

    const isM3u8 =
      activeStreamIsHls || Boolean(activeStream?.url?.toLowerCase().includes('.m3u8'));
    if (isM3u8 || hlsRef.current) {
      setSelectedAudioTrackIndex(trackIndex);
      if (hlsRef.current) {
        hlsRef.current.audioTrack = trackIndex;
      }
      return;
    }

    const livePos = Math.max(
      0,
      Math.floor(
        Math.max(videoRef.current?.currentTime ?? 0, intendedPositionSecRef.current),
      ),
    );
    intendedPositionSecRef.current = livePos;
    streamStartOffsetRef.current = livePos;
    setStreamStartOffsetSec(livePos);

    const chosenTrack = probedAudioTracks.find((t) => t.audioIndex === trackIndex);
    const canPlayChosenTrackNatively = Boolean(
      trackIndex === 0 &&
        chosenTrack &&
        canBrowserPlayAudioCodecNatively(chosenTrack.codec),
    );

    if (canPlayChosenTrackNatively) {
      isAudioHotSwappingRef.current = false;
      setSelectedAudioTrackIndex(trackIndex);
      setUseFfmpegAudioEngine(false);
      if (videoRef.current) {
        videoRef.current.muted = isMuted;
        videoRef.current.volume = volume;
      }
    } else {
      // Seamless background audio hot-swap: keep <video> playing uninterrupted while new <audio> pre-buffers ~128KB burst!
      isAudioHotSwappingRef.current = Boolean(hasStartedPlaybackRef.current && !videoRef.current?.paused);
      setSelectedAudioTrackIndex(trackIndex);
      setUseFfmpegAudioEngine(true);
      setSeekNonce((n) => n + 1);
    }
  };

  const isBufferingRef = useRef(isBuffering);
  isBufferingRef.current = isBuffering;
  const mediaVideosRef = useRef(media.videos);
  mediaVideosRef.current = media.videos;

  const canLocalUserControlParty = useCallback((): boolean => {
    const sess = partySessionRef.current;
    if (!sess) return true;
    if (sess.room.controlMode === 'everyone') return true;
    return sess.viewerId === sess.room.hostViewerId;
  }, []);

  const emitPartyPlaybackSync = useCallback(
    (params: {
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
    }) => {
      const sess = partySessionRef.current;
      if (!sess || !authToken) return;
      const providerCat = activeStreamRef.current
        ? getStreamProviderCategory(activeStreamRef.current)
        : undefined;
      const effectivePlaying = params.isPlaying ?? !userPausedRef.current;
      syncWatchPartyState({
        authToken,
        code: sess.room.code,
        viewerKey: sess.viewerKey,
        event: params.event,
        positionSec: params.positionSec,
        isPlaying: params.isPlaying,
        playbackSpeed: params.playbackSpeed,
        episode: params.episode,
        preferredProviderCategory: providerCat,
        preferredStreamName: activeStreamRef.current?.name,
        viewerStatus: isBufferingRef.current
          ? 'buffering'
          : effectivePlaying
            ? 'playing'
            : 'paused',
      })
        .then((updatedRoom) => {
          serverClockOffsetMsRef.current = updatedRoom.serverNowMs - Date.now();
          if (updatedRoom.seq > lastAppliedPartySeqRef.current) {
            lastAppliedPartySeqRef.current = updatedRoom.seq;
          }
          setPartySession((prev) =>
            prev &&
            prev.room.code === updatedRoom.code &&
            updatedRoom.seq >= prev.room.seq
              ? { ...prev, room: updatedRoom }
              : prev,
          );
        })
        .catch(() => {});
    },
    [authToken],
  );

  const togglePlayPause = useCallback(() => {
    const video = videoRef.current;
    const audio = audioRef.current;
    if (!video || activeStream?.kind !== 'direct') return;
    if (!canLocalUserControlParty()) {
      setFailoverToast('Host-only controls are active in this Watch Party.');
      return;
    }
    const livePos = Math.max(
      0,
      Math.round(
        (video.currentTime > 0 ? video.currentTime : intendedPositionSecRef.current) * 100,
      ) / 100,
    );
    if (video.paused && (!isSplitAudioMode || !audio || audio.paused)) {
      userPausedRef.current = false;
      if (isSplitAudioMode && audio) {
        audio.muted = isMuted;
        audio.volume = volume;
        audio
          .play()
          .then(() => {
            audioUnlockedRef.current = true;
            setAudioBlockedByBrowser(false);
          })
          .catch(() => {});
        video.muted = true;
        video.play().catch(() => {});
      } else {
        video.play().catch(() => {});
      }
      emitPartyPlaybackSync({
        event: 'play',
        positionSec: livePos,
        isPlaying: true,
      });
    } else {
      userPausedRef.current = true;
      video.pause();
      if (isSplitAudioMode && audio) {
        audio.pause();
      }
      emitPartyPlaybackSync({
        event: 'pause',
        positionSec: livePos,
        isPlaying: false,
      });
    }
  }, [
    activeStream?.kind,
    canLocalUserControlParty,
    emitPartyPlaybackSync,
    isMuted,
    isSplitAudioMode,
    volume,
  ]);

  /**
   * Non-destructively applies any deferred forward/backward seek (`pendingDeferredSeekRef`) as soon as
   * `video.seekable` covers the target timestamp, preventing HTML5 `<video>` from silently clamping
   * `video.currentTime` back to `0.00s` when MKV `Cues` are still loading during `readyState === 1`.
   * Never calls `video.load()` (which would abort active 4K HTTP Range transfers) and never resets
   * `intendedPositionSecRef` or `streamStartOffsetSec` back to `00:00`!
   */
  const tryApplyPendingDeferredSeek = useCallback(
    (video: HTMLVideoElement | null) => {
      const target = pendingDeferredSeekRef.current;
      if (!video || target === null) return;
      if (target <= 0) {
        pendingDeferredSeekRef.current = null;
        deferredSeekAssignedRef.current = false;
        return;
      }
      if (isDeferredSeekSatisfied(video.currentTime, target)) {
        pendingDeferredSeekRef.current = null;
        deferredSeekAssignedRef.current = false;
        isSourceTransitioningRef.current = false;
        if (!isSplitAudioMode) {
          if (video.paused && !userPausedRef.current) {
            video.play().catch(() => {});
          }
          if (video.readyState >= 3 && !video.seeking) {
            setIsBuffering(false);
            setHasFreezeFrame(false);
          }
        }
        return;
      }

      const now = Date.now();
      if (!video.seeking && canVideoSeekImmediatelyTo(video, target)) {
        if (now - lastDeferredSeekAttemptMsRef.current >= 400) {
          lastDeferredSeekAttemptMsRef.current = now;
          deferredSeekAssignedRef.current = true;
          try {
            video.currentTime = target;
            if (!isSplitAudioMode && video.paused && !userPausedRef.current) {
              video.play().catch(() => {});
            }
          } catch {
            // Will retry on next progress / canplay / heartbeat tick
          }
        }
        return;
      }

      // Non-destructive HLS / end-of-container boundary guards:
      // 1. If `target` exceeds a finite container's `seekable.end` (e.g. shorter fallback mirror), clamp `target` into `seekable`!
      if (!video.seeking && video.readyState >= 1 && video.seekable && video.seekable.length > 0) {
        const lastIdx = video.seekable.length - 1;
        const maxEnd = video.seekable.end(lastIdx);
        if (
          maxEnd > 5 &&
          target > maxEnd + 0.5 &&
          Number.isFinite(video.duration) &&
          video.duration > 5 &&
          maxEnd >= video.duration - 2
        ) {
          const clampedEnd = Math.max(0, Math.floor(maxEnd - 1));
          pendingDeferredSeekRef.current = clampedEnd;
          intendedPositionSecRef.current = clampedEnd;
          lastDeferredSeekAttemptMsRef.current = now;
          deferredSeekAssignedRef.current = true;
          try {
            video.currentTime = clampedEnd;
          } catch {
            // ignore
          }
          return;
        }
      }

      // 2. On HLS `.m3u8` streams where `hls.js` already sought via `startPosition` to a segment boundary > 12s away,
      // release the latch once frames are ready at `currentTime > 1.5s` so HLS playback never waits behind the spinner!
      const isM3u8 =
        activeStreamIsHls || activeStreamUrl.toLowerCase().includes('.m3u8');
      if (
        isM3u8 &&
        video.readyState >= 2 &&
        !video.seeking &&
        video.currentTime > 1.5 &&
        pendingDeferredSeekSetAtMsRef.current > 0 &&
        now - pendingDeferredSeekSetAtMsRef.current >= 3500
      ) {
        pendingDeferredSeekRef.current = null;
        deferredSeekAssignedRef.current = false;
        isSourceTransitioningRef.current = false;
        if (!isSplitAudioMode && video.paused && !userPausedRef.current) {
          video.play().catch(() => {});
        }
      }
    },
    [activeStreamIsHls, activeStreamUrl, isSplitAudioMode],
  );
  tryApplyPendingDeferredSeekRef.current = tryApplyPendingDeferredSeek;

  // Lightweight 400ms Deferred-Seek Heartbeat: ensures `tryApplyPendingDeferredSeek` fires reliably
  // even when `<video>` is paused during a non-split buffered seek and stops emitting DOM progress events!
  useEffect(() => {
    if (!isBuffering || activeStreamKind !== 'direct') return;
    const timer = window.setInterval(() => {
      if (!userPausedRef.current && pendingDeferredSeekRef.current !== null) {
        tryApplyPendingDeferredSeekRef.current(videoRef.current);
      }
    }, 400);
    return () => window.clearInterval(timer);
  }, [activeStreamKind, isBuffering]);

  const seekTo = useCallback(
    (nextSec: number, opts?: { preservePaused?: boolean; fromPartyRemote?: boolean }) => {
      if (!opts?.fromPartyRemote && !canLocalUserControlParty()) {
        setScrubPreviewSec(null);
        setFailoverToast('Host-only controls are active in this Watch Party.');
        return;
      }
      const maxDur = effectiveDurationSec > 0 ? effectiveDurationSec : 14400;
      const clamped = Math.max(0, Math.min(maxDur, Math.floor(nextSec)));
      const video = videoRef.current;
      const audio = audioRef.current;

      if (!video || activeStream?.kind !== 'direct') {
        if (opts?.fromPartyRemote) {
          userPausedRef.current = Boolean(opts.preservePaused);
          intendedPositionSecRef.current = clamped;
          currentTimeRef.current = clamped;
          streamStartOffsetRef.current = clamped;
          pendingDeferredSeekRef.current = clamped > 0 ? clamped : null;
          pendingDeferredSeekSetAtMsRef.current = clamped > 0 ? Date.now() : 0;
          setCurrentTimeSec(clamped);
        }
        setScrubPreviewSec(null);
        return;
      }
      clearPendingTransitionTimers();
      captureVideoFrameSnapshot();
      if (opts?.preservePaused) {
        userPausedRef.current = true;
      } else {
        userPausedRef.current = false;
      }
      isAudioHotSwappingRef.current = false;
      intendedPositionSecRef.current = clamped;
      currentTimeRef.current = clamped;
      streamStartOffsetRef.current = clamped;
      isSourceTransitioningRef.current = clamped > 0;
      pendingDeferredSeekRef.current = clamped > 0 ? clamped : null;
      pendingDeferredSeekSetAtMsRef.current = clamped > 0 ? Date.now() : 0;
      lastDeferredSeekAttemptMsRef.current = 0;
      deferredSeekAssignedRef.current = false;
      setCurrentTimeSec(clamped);
      setScrubPreviewSec(null);
      resetFailoverCountdown();

      if (!opts?.fromPartyRemote) {
        emitPartyPlaybackSync({
          event: 'seek',
          positionSec: clamped,
          isPlaying: !userPausedRef.current,
        });
      }

      // If the user seeks on an HTTP 200 non-Range mirror (`supportsByteRange === false`):
      // - Allow seeks ONLY if `clamped` is already inside the browser's locally buffered range (`video.buffered`).
      // - Otherwise: if explicitly clicked by the user, keep playing smoothly and show a clear toast; if auto-selected, switch to a seekable 206 server!
      if (!streamSupportsByteRangeRef.current && clamped > 0) {
        let isAlreadyBuffered = false;
        if (video.buffered && video.buffered.length > 0) {
          for (let i = 0; i < video.buffered.length; i++) {
            if (
              clamped >= video.buffered.start(i) &&
              clamped + 0.5 <= video.buffered.end(i)
            ) {
              isAlreadyBuffered = true;
              break;
            }
          }
        }
        if (!isAlreadyBuffered) {
          if (!userClickedQualityRowRef.current && hasSeekableDirectFallbackRef.current) {
            switchToNextStream('Switched to seekable server', { keepCurrentInList: true });
            return;
          }
          const safeLive = Math.max(0, Math.floor(video.currentTime));
          pendingDeferredSeekRef.current = null;
          pendingDeferredSeekSetAtMsRef.current = 0;
          deferredSeekAssignedRef.current = false;
          isSourceTransitioningRef.current = false;
          intendedPositionSecRef.current = safeLive;
          currentTimeRef.current = safeLive;
          streamStartOffsetRef.current = 0;
          setCurrentTimeSec(safeLive);
          setFailoverToast('This server does not support forward seeking.');
          if (video.paused && !userPausedRef.current) {
            video.play().catch(() => {});
          }
          return;
        }
      }

      if (isSplitAudioMode) {
        setIsBuffering(!userPausedRef.current);
        isSeekingSplitRef.current = true;
        lastSeekStartedAtMsRef.current = Date.now();
        const targetRelativeSec = clamped - streamStartOffsetSec;
        let isAudioBuffered = false;
        if (audio && targetRelativeSec >= 0 && audio.buffered && audio.buffered.length > 0) {
          for (let i = 0; i < audio.buffered.length; i++) {
            const bStart = audio.buffered.start(i);
            const bEnd = audio.buffered.end(i);
            if (targetRelativeSec >= bStart && targetRelativeSec + 0.5 <= bEnd) {
              isAudioBuffered = true;
              break;
            }
          }
        }
        const canSeekVideoNow =
          clamped === 0 ? video.readyState >= 1 : canVideoSeekImmediatelyTo(video, clamped);
        if (clamped === 0 && (video.currentSrc || video.src || '').includes('#t=')) {
          const cleanUrl = (resolvedDirectUrl || activeStream.url || '').split('#')[0];
          if (cleanUrl) {
            video.src = cleanUrl;
            video.muted = true;
            video.load();
          }
        }
        if (audio && isAudioBuffered && canSeekVideoNow) {
          streamStartOffsetRef.current = streamStartOffsetSec;
          lastDeferredSeekAttemptMsRef.current = Date.now();
          deferredSeekAssignedRef.current = clamped > 0;
          try {
            video.currentTime = clamped;
            audio.currentTime = targetRelativeSec;
          } catch {
            // Retried via pendingDeferredSeekRef if needed
          }
          if (!userPausedRef.current) {
            syncSplitPlayback();
          }
        } else {
          // Immediately update streamStartOffsetRef synchronously & pause old <audio> BEFORE mutating video.currentTime
          streamStartOffsetRef.current = clamped;
          if (audio && !audio.paused) {
            audio.pause();
          }
          if (canSeekVideoNow) {
            lastDeferredSeekAttemptMsRef.current = Date.now();
            deferredSeekAssignedRef.current = clamped > 0;
            try {
              video.currentTime = clamped;
            } catch {
              // Retried via pendingDeferredSeekRef if needed
            }
          }
          setStreamStartOffsetSec(clamped);
          setSeekNonce((prev) => prev + 1);
        }
      } else {
        // Unified Seek Latch for Non-Split Direct & HLS Streams (CNCVerse / PlavioHD / MP4 / MKV / M3U8):
        // Never assign `video.currentTime = clamped` when `video.seekable` is still `[0, 0]` (e.g. MKV Cues still loading),
        // because HTML5 `<video>` silently clamps `currentTime` to `0.00s` without throwing!
        // Keep `pendingDeferredSeekRef` latched until `onSeeked` / `onTimeUpdate` confirms `currentTime` actually reached `clamped`.
        setStreamStartOffsetSec(clamped);
        setIsBuffering(!userPausedRef.current);
        if (clamped === 0) {
          if ((video.currentSrc || video.src || '').includes('#t=')) {
            const cleanUrl = (resolvedDirectUrl || activeStream.url || '').split('#')[0];
            if (cleanUrl) {
              video.src = cleanUrl;
              video.load();
            }
          } else if (video.readyState >= 1) {
            try {
              video.currentTime = 0;
            } catch {
              // ignore
            }
          }
          if (video.paused && !userPausedRef.current) {
            video.play().catch(() => {});
          }
          if (Math.abs(video.currentTime) <= 0.2 && video.readyState >= 3 && !video.seeking) {
            setIsBuffering(false);
            setHasFreezeFrame(false);
          }
        } else if (canVideoSeekImmediatelyTo(video, clamped)) {
          lastDeferredSeekAttemptMsRef.current = Date.now();
          deferredSeekAssignedRef.current = true;
          try {
            video.currentTime = clamped;
            if (video.paused && !userPausedRef.current) {
              video.play().catch(() => {});
            }
          } catch {
            // Kept in pendingDeferredSeekRef
          }
        } else if (!video.paused) {
          // Pause old 00:00 audio while waiting for `seekable` ranges to arrive so pre-seek audio never plays behind the spinner!
          video.pause();
        }
      }
    },
    [
      activeStream?.kind,
      activeStream?.url,
      canLocalUserControlParty,
      captureVideoFrameSnapshot,
      clearPendingTransitionTimers,
      effectiveDurationSec,
      emitPartyPlaybackSync,
      isSplitAudioMode,
      resetFailoverCountdown,
      resolvedDirectUrl,
      streamStartOffsetSec,
      switchToNextStream,
      syncSplitPlayback,
    ],
  );

  // Quick Resolution / Aspect Ratio Cycle Button: cycles to the next aspect/resolution preset on each click
  const cycleNextAspectRatio = useCallback(() => {
    setAspectMode((prev) => {
      const currentIndex = CROP_OPTIONS.findIndex((c) => c.mode === prev);
      const nextIndex = (currentIndex + 1) % CROP_OPTIONS.length;
      const nextOption = CROP_OPTIONS[nextIndex] ?? CROP_OPTIONS[0];
      setFailoverToast(`Resolution / Aspect Ratio: ${nextOption.label}`);
      return nextOption.mode;
    });
  }, []);

  const handleTimelineSliderChange = useCallback(
    (nextVal: number) => {
      if (!canLocalUserControlParty()) {
        setFailoverToast('Host-only controls are active in this Watch Party.');
        return;
      }
      if (scrubPreviewSec === null) {
        captureVideoFrameSnapshot();
      }
      const clampedVal = Math.max(0, Math.floor(nextVal));
      intendedPositionSecRef.current = clampedVal;
      currentTimeRef.current = clampedVal;
      setScrubPreviewSec(clampedVal);
      setCurrentTimeSec(clampedVal);
      resetFailoverCountdown();
      if (scrubCommitTimerRef.current) {
        window.clearTimeout(scrubCommitTimerRef.current);
      }
      scrubCommitTimerRef.current = window.setTimeout(() => {
        seekTo(clampedVal);
      }, 180);
    },
    [
      canLocalUserControlParty,
      captureVideoFrameSnapshot,
      resetFailoverCountdown,
      scrubPreviewSec,
      seekTo,
    ],
  );

  const showGestureHudBanner = useCallback(
    (kind: 'brightness' | 'volume', valuePct: number) => {
      setGestureHud({ kind, valuePct: Math.round(valuePct) });
      if (gestureHudTimerRef.current) {
        window.clearTimeout(gestureHudTimerRef.current);
      }
      gestureHudTimerRef.current = window.setTimeout(() => {
        setGestureHud(null);
      }, 1350);
    },
    [],
  );

  const applyVolumeLevel = useCallback(
    (rawVolume: number, showHudIndicator = true) => {
      const clamped = Math.max(0, Math.min(1, Number(rawVolume.toFixed(2))));
      setVolume(clamped);
      const nextMuted = clamped === 0;
      setIsMuted(nextMuted);
      if (isSplitAudioMode) {
        if (videoRef.current) videoRef.current.muted = true;
        if (audioRef.current) {
          audioRef.current.volume = clamped;
          audioRef.current.muted = nextMuted;
        }
      } else if (videoRef.current) {
        videoRef.current.volume = clamped;
        videoRef.current.muted = nextMuted;
      }
      if (showHudIndicator) {
        showGestureHudBanner('volume', clamped * 100);
      }
    },
    [isSplitAudioMode, showGestureHudBanner],
  );

  const applyBrightnessLevel = useCallback(
    (rawBrightness: number, showHudIndicator = true) => {
      const clamped = Math.max(0.2, Math.min(1.5, Number(rawBrightness.toFixed(2))));
      setBrightness(clamped);
      if (showHudIndicator) {
        showGestureHudBanner('brightness', clamped * 100);
      }
    },
    [showGestureHudBanner],
  );

  const triggerZoneSeek = useCallback(
    (side: 'left' | 'right') => {
      if (!canLocalUserControlParty()) {
        setFailoverToast('Host-only controls are active in this Watch Party.');
        return;
      }
      const stepSec = side === 'left' ? -10 : 10;
      if (pendingSeekTargetRef.current === null) {
        captureVideoFrameSnapshot();
      }
      const baseSec =
        pendingSeekTargetRef.current !== null
          ? pendingSeekTargetRef.current
          : currentTimeRef.current;
      const maxDur = effectiveDurationSec > 0 ? effectiveDurationSec : 14400;
      const targetSec = Math.max(0, Math.min(maxDur, Math.floor(baseSec + stepSec)));
      pendingSeekTargetRef.current = targetSec;
      intendedPositionSecRef.current = targetSec;
      currentTimeRef.current = targetSec;
      setCurrentTimeSec(targetSec);
      setScrubPreviewSec(targetSec);
      resetFailoverCountdown();

      if (zoneSeekCommitTimerRef.current) {
        window.clearTimeout(zoneSeekCommitTimerRef.current);
      }
      zoneSeekCommitTimerRef.current = window.setTimeout(() => {
        zoneSeekCommitTimerRef.current = null;
        const commitSec = pendingSeekTargetRef.current;
        pendingSeekTargetRef.current = null;
        if (commitSec !== null) {
          seekTo(commitSec);
        }
      }, 220);

      setSeekRipple((prev) => {
        const nextDelta =
          prev && prev.side === side ? prev.deltaSec + stepSec : stepSec;
        return {
          side,
          deltaSec: nextDelta,
          key: Date.now(),
        };
      });
      if (seekRippleTimerRef.current) {
        window.clearTimeout(seekRippleTimerRef.current);
      }
      seekRippleTimerRef.current = window.setTimeout(() => {
        setSeekRipple(null);
      }, 850);
    },
    [
      canLocalUserControlParty,
      captureVideoFrameSnapshot,
      effectiveDurationSec,
      resetFailoverCountdown,
      seekTo,
    ],
  );

  const [isScreenLocked, setIsScreenLocked] = useState(false);
  const [isMiniPlayer, setIsMiniPlayer] = useState(false);
  const [isPiPActive, setIsPiPActive] = useState(false);
  const hold2xTimerRef = useRef<number | null>(null);
  const preHoldSpeedRef = useRef<number>(1);
  const [ambilightEnabled, setAmbilightEnabled] = useState(false);
  const [ambilightColor, setAmbilightColor] = useState<string>('56, 189, 248');
  const [audioBoostPct, setAudioBoostPct] = useState<100 | 150 | 200>(100);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const connectedMediaElRef = useRef<HTMLMediaElement | null>(null);
  const [shutterFlashActive, setShutterFlashActive] = useState(false);
  const [bookmarkNoteInput, setBookmarkNoteInput] = useState('');
  const [sceneBookmarks, setSceneBookmarks] = useState<SceneBookmarkItem[]>(() => {
    try {
      const raw = localStorage.getItem(`fablearc_scene_bookmarks_v1_${media.id}`);
      return raw ? (JSON.parse(raw) as SceneBookmarkItem[]) : [];
    } catch {
      return [];
    }
  });
  const [nextEpisodeDismissed, setNextEpisodeDismissed] = useState(false);

  // Sync Scene Bookmarks when media.id changes
  useEffect(() => {
    try {
      const raw = localStorage.getItem(`fablearc_scene_bookmarks_v1_${media.id}`);
      setSceneBookmarks(raw ? (JSON.parse(raw) as SceneBookmarkItem[]) : []);
    } catch {
      setSceneBookmarks([]);
    }
  }, [media.id]);

  const persistSceneBookmarks = useCallback(
    (nextList: SceneBookmarkItem[]) => {
      setSceneBookmarks(nextList);
      try {
        localStorage.setItem(
          `fablearc_scene_bookmarks_v1_${media.id}`,
          JSON.stringify(nextList),
        );
      } catch {}
    },
    [media.id],
  );

  const addSceneBookmark = useCallback(
    (customLabel?: string) => {
      const tSec = Math.max(0, Math.floor(currentTimeRef.current));
      const cleanLabel =
        (customLabel ?? bookmarkNoteInput).trim() ||
        (selectedEpisode
          ? `S${selectedEpisode.season}:E${selectedEpisode.episode} @ ${formatTimecode(tSec)}`
          : `Scene @ ${formatTimecode(tSec)}`);
      const newEntry: SceneBookmarkItem = {
        id: `${Date.now()}-${tSec}`,
        timeSec: tSec,
        label: cleanLabel,
        createdAtIso: new Date().toISOString(),
      };
      const updated = [...sceneBookmarks, newEntry].sort((a, b) => a.timeSec - b.timeSec);
      persistSceneBookmarks(updated);
      setBookmarkNoteInput('');
      setFailoverToast(`Saved bookmark "${cleanLabel}" (${formatTimecode(tSec)})`);
    },
    [bookmarkNoteInput, persistSceneBookmarks, sceneBookmarks, selectedEpisode],
  );

  const removeSceneBookmark = useCallback(
    (id: string) => {
      persistSceneBookmarks(sceneBookmarks.filter((b) => b.id !== id));
    },
    [persistSceneBookmarks, sceneBookmarks],
  );

  // Video Frame Screenshot Capture (Downloads PNG)
  const captureScreenshotFrame = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) {
      setFailoverToast('Wait for video frame to load before capturing screenshot.');
      return;
    }
    setShutterFlashActive(true);
    window.setTimeout(() => setShutterFlashActive(false), 260);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/png');
      const link = document.createElement('a');
      const safeTitle = media.name.replace(/[^a-z0-9_-]+/gi, '_');
      const timeStr = formatTimecode(currentTimeRef.current).replace(/:/g, '-');
      link.download = `${safeTitle}_${timeStr}.png`;
      link.href = dataUrl;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setFailoverToast(`Screenshot saved (${formatTimecode(currentTimeRef.current)})`);
    } catch {
      // If cross-origin video frame prevents canvas export, bookmark the exact timestamp automatically
      addSceneBookmark(`Captured Moment @ ${formatTimecode(currentTimeRef.current)}`);
      setFailoverToast(
        `Bookmarked frame at ${formatTimecode(currentTimeRef.current)} (Cross-Origin stream protected)`,
      );
    }
  }, [addSceneBookmark, media.name]);

  // Picture-in-Picture (PiP) Toggle
  const togglePiP = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        setIsPiPActive(false);
      } else if (typeof video.requestPictureInPicture === 'function') {
        await video.requestPictureInPicture();
        setIsPiPActive(true);
      } else {
        setIsMiniPlayer((prev) => !prev);
      }
    } catch {
      // Fallback to in-app floating Mini Player
      setIsMiniPlayer((prev) => !prev);
    }
  }, []);

  // Hold-to-2x Speed helpers
  const startHold2xSpeed = useCallback(() => {
    if (isScreenLocked || activeStream?.kind !== 'direct') return;
    preHoldSpeedRef.current = playbackSpeed;
    setIsHold2xActive(true);
    if (videoRef.current) videoRef.current.playbackRate = 2;
    if (audioRef.current) audioRef.current.playbackRate = 2;
  }, [activeStream?.kind, isScreenLocked, playbackSpeed]);

  const stopHold2xSpeed = useCallback(() => {
    if (hold2xTimerRef.current) {
      window.clearTimeout(hold2xTimerRef.current);
      hold2xTimerRef.current = null;
    }
    setIsHold2xActive((wasActive) => {
      if (wasActive) {
        const restoreRate = preHoldSpeedRef.current || 1;
        if (videoRef.current) videoRef.current.playbackRate = restoreRate;
        if (audioRef.current) audioRef.current.playbackRate = restoreRate;
      }
      return false;
    });
  }, []);

  // Night Mode / Dialogue Audio Boost (100% -> 150% -> 200%) via Web Audio API Compressor + Gain
  const cycleAudioBoost = useCallback(() => {
    setAudioBoostPct((prev) => {
      const next: 100 | 150 | 200 = prev === 100 ? 150 : prev === 150 ? 200 : 100;
      const targetEl = isSplitAudioMode ? audioRef.current : videoRef.current;
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext })
            .webkitAudioContext;
        if (AudioCtx && targetEl && connectedMediaElRef.current !== targetEl) {
          const ctx = audioCtxRef.current ?? new AudioCtx();
          audioCtxRef.current = ctx;
          const source = ctx.createMediaElementSource(targetEl);
          const compressor = ctx.createDynamicsCompressor();
          compressor.threshold.value = -28;
          compressor.knee.value = 24;
          compressor.ratio.value = 6;
          compressor.attack.value = 0.005;
          compressor.release.value = 0.2;
          const gain = ctx.createGain();
          gainNodeRef.current = gain;
          source.connect(compressor);
          compressor.connect(gain);
          gain.connect(ctx.destination);
          connectedMediaElRef.current = targetEl;
        }
        if (gainNodeRef.current) {
          gainNodeRef.current.gain.value = next / 100;
        }
        if (audioCtxRef.current && audioCtxRef.current.state === 'suspended') {
          audioCtxRef.current.resume().catch(() => {});
        }
      } catch {
        // Safe fallback if browser blocks MediaElementSource on cross-origin stream
      }
      setFailoverToast(
        next === 100
          ? 'Audio Boost: 100% (Standard)'
          : `Night Dialogue Audio Boost: ${next}%`,
      );
      return next;
    });
  }, [isSplitAudioMode]);

  // Dynamic Cinema Ambilight color sampler
  useEffect(() => {
    if (!ambilightEnabled || !isPlaying) return;
    const sampleColor = () => {
      const video = videoRef.current;
      if (!video || video.videoWidth <= 0 || video.videoHeight <= 0) return;
      try {
        const c = document.createElement('canvas');
        c.width = 16;
        c.height = 16;
        const ctx = c.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(video, 0, 0, 16, 16);
        const data = ctx.getImageData(0, 0, 16, 16).data;
        let r = 0;
        let g = 0;
        let b = 0;
        let count = 0;
        for (let i = 0; i < data.length; i += 16) {
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
          count++;
        }
        if (count > 0) {
          setAmbilightColor(
            `${Math.min(255, Math.round(r / count) + 25)}, ${Math.min(255, Math.round(g / count) + 25)}, ${Math.min(255, Math.round(b / count) + 25)}`,
          );
        }
      } catch {
        // Cross-origin video fallback keeps dynamic cinema aura
      }
    };
    const id = window.setInterval(sampleColor, 1800);
    return () => window.clearInterval(id);
  }, [ambilightEnabled, isPlaying]);

  // Compute Sorted Episodes, Previous Episode, and Next Episode for TV Series Navigation & Binge Auto-Play
  const sortedSeriesEpisodes = useMemo<StremioEpisodeVideo[]>(() => {
    if (media.type !== 'series' || media.videos.length <= 1) {
      return [];
    }
    return [...media.videos].sort((a, b) =>
      a.season !== b.season ? a.season - b.season : a.episode - b.episode,
    );
  }, [media.type, media.videos]);

  const prevEpisode = useMemo<StremioEpisodeVideo | null>(() => {
    if (!selectedEpisode || sortedSeriesEpisodes.length <= 1) return null;
    const idx = sortedSeriesEpisodes.findIndex((ep) => ep.id === selectedEpisode.id);
    if (idx > 0) {
      return sortedSeriesEpisodes[idx - 1] ?? null;
    }
    return null;
  }, [selectedEpisode, sortedSeriesEpisodes]);

  const nextEpisode = useMemo<StremioEpisodeVideo | null>(() => {
    if (!selectedEpisode || sortedSeriesEpisodes.length <= 1) return null;
    const idx = sortedSeriesEpisodes.findIndex((ep) => ep.id === selectedEpisode.id);
    if (idx !== -1 && idx + 1 < sortedSeriesEpisodes.length) {
      return sortedSeriesEpisodes[idx + 1] ?? null;
    }
    return null;
  }, [selectedEpisode, sortedSeriesEpisodes]);

  useEffect(() => {
    setNextEpisodeDismissed(false);
  }, [selectedEpisode?.id]);

  const switchToEpisode = useCallback(
    (
      targetEp: StremioEpisodeVideo,
      toastPrefix: string,
      opts?: { fromPartyRemote?: boolean; remoteIsPlaying?: boolean },
    ) => {
      if (!opts?.fromPartyRemote && !canLocalUserControlParty()) {
        setFailoverToast('Host-only controls are active in this Watch Party.');
        return;
      }
      if (selectedEpisode?.id === targetEp.id) {
        setActivePopover(null);
        return;
      }

      if (!opts?.fromPartyRemote) {
        emitPartyPlaybackSync({
          event: 'episode',
          episode: targetEp,
          positionSec: 0,
          isPlaying: true,
        });
      }

      // Persist final watch progress of the outgoing episode before tearing down playback
      const outgoingPos = Math.max(
        videoRef.current?.currentTime ?? 0,
        intendedPositionSecRef.current,
        currentTimeRef.current,
      );
      if (selectedEpisode && outgoingPos > 2) {
        onProgressRef.current(
          {
            mediaId: media.id,
            mediaName: media.name,
            mediaType: media.type,
            poster: media.poster,
            background: media.background,
            episodeId: selectedEpisode.id,
            episodeLabel: `S${selectedEpisode.season}:E${selectedEpisode.episode} ${selectedEpisode.name}`,
            positionSec: outgoingPos,
            durationSec: effectiveDurationSec || videoRef.current?.duration || 0,
            updatedAtIso: new Date().toISOString(),
          },
          true,
        );
      }

      // Remember the currently working provider (e.g. CNCVerse / PenguPlay / PlavioHD) for the new episode
      if (activeStreamRef.current) {
        preferredEpisodeProviderRef.current = getStreamProviderCategory(
          activeStreamRef.current,
        );
      }

      clearPendingTransitionTimers();
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      if (videoRef.current) {
        videoRef.current.pause();
        videoRef.current.removeAttribute('src');
        videoRef.current.load();
      }
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
        audioRef.current.load();
      }

      directVideoLoadedUrlRef.current = null;
      failedStreamIdsRef.current.clear();
      userManuallySelectedStreamRef.current = false;
      userClickedQualityRowRef.current = false;
      lastAutoAudioStreamIdRef.current = '';
      userPausedRef.current = opts?.remoteIsPlaying === false;
      intendedPositionSecRef.current = 0;
      pendingDeferredSeekRef.current = null;
      pendingDeferredSeekSetAtMsRef.current = 0;
      lastDeferredSeekAttemptMsRef.current = 0;
      deferredSeekAssignedRef.current = false;
      isSeekingSplitRef.current = false;
      isSourceTransitioningRef.current = true;
      isRecoveringFromStallRef.current = false;
      isAudioHotSwappingRef.current = false;
      recentStallEventsRef.current = [];
      streamStartOffsetRef.current = 0;
      currentTimeRef.current = 0;

      lastLoadedVideoIdRef.current = targetEp.id;
      setStreams([]);
      setActiveStream(null);
      setLoadingStreams(true);
      setProbedAudioTracks([]);
      setProbedDurationSec(0);
      setNativeDurationSec(0);
      setResolvedDirectUrl(null);
      setProbedStreamUrl(null);
      setUseFfmpegAudioEngine(false);
      setHasFreezeFrame(false);
      setIsPlaying(false);
      setIsBuffering(true);
      setHasStartedPlayback(false);
      setStreamStartOffsetSec(0);
      setCurrentTimeSec(0);
      resetFailoverCountdown();
      setSelectedEpisode(targetEp);
      setEpisodeSeasonFilter(targetEp.season);
      setNextEpisodeDismissed(false);
      setActivePopover(null);
      setFailoverToast(
        `${toastPrefix}: S${targetEp.season}:E${targetEp.episode} — ${targetEp.name}`,
      );
    },
    [
      canLocalUserControlParty,
      clearPendingTransitionTimers,
      effectiveDurationSec,
      emitPartyPlaybackSync,
      media.background,
      media.id,
      media.name,
      media.poster,
      media.type,
      resetFailoverCountdown,
      selectedEpisode,
    ],
  );

  const goToPreviousEpisode = useCallback(() => {
    if (!prevEpisode) return;
    switchToEpisode(prevEpisode, 'Playing Previous Episode');
  }, [prevEpisode, switchToEpisode]);

  const advanceToNextEpisode = useCallback(() => {
    if (!nextEpisode) return;
    switchToEpisode(nextEpisode, 'Playing Next Episode');
  }, [nextEpisode, switchToEpisode]);

  // Keep refs updated for Watch Party SSE handlers so SSE socket never churns on render
  const seekToRef = useRef(seekTo);
  seekToRef.current = seekTo;
  const switchToEpisodeRef = useRef(switchToEpisode);
  switchToEpisodeRef.current = switchToEpisode;
  const selectedEpisodeRef = useRef(selectedEpisode);
  selectedEpisodeRef.current = selectedEpisode;
  const isSplitAudioModeRef = useRef(isSplitAudioMode);
  isSplitAudioModeRef.current = isSplitAudioMode;
  const isMiniPlayerRef = useRef(isMiniPlayer);
  isMiniPlayerRef.current = isMiniPlayer;
  const isScreenLockedRef = useRef(isScreenLocked);
  isScreenLockedRef.current = isScreenLocked;

  // Notify parent App ONLY when structural Watch Party membership/media/episode changes (0 App re-renders on 6s heartbeats or chat!)
  const structuralPartyKey = partySession
    ? `${partySession.room.code}:${partySession.viewerId}:${partySession.sseTicket}:${partySession.room.media.id}:${partySession.room.episode?.id || ''}`
    : 'none';
  useEffect(() => {
    onPartySessionChangeRef.current?.(partySessionRef.current);
  }, [structuralPartyKey]);

  // Auto-scroll Watch Party chat to newest message (even after 50-message ring buffer cap)
  const latestPartyMessageId =
    partySession?.room.messages[partySession.room.messages.length - 1]?.id ?? '';
  useEffect(() => {
    if (partyDrawerOpen && !isMiniPlayer && !isScreenLocked) {
      setPartyUnreadCount(0);
      partyChatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [isMiniPlayer, isScreenLocked, latestPartyMessageId, partyDrawerOpen]);

  const pushFloatingReaction = useCallback((reaction: WatchPartyReactionEvent) => {
    const offsetPct = 14 + Math.floor(Math.random() * 68);
    setFloatingReactions((prev) => [...prev.slice(-14), { ...reaction, offsetPct }]);
    const tid = window.setTimeout(() => {
      reactionTimersRef.current.delete(tid);
      setFloatingReactions((prev) => prev.filter((r) => r.id !== reaction.id));
    }, 2900);
    reactionTimersRef.current.add(tid);
  }, []);

  // Subscribe to real-time SSE Watch Party events (`sync`, `presence`, `chat`, `reaction`)
  const activePartyCode = partySession?.room.code ?? '';
  const activePartyTicket = partySession?.sseTicket ?? '';
  const activePartyViewerId = partySession?.viewerId ?? '';

  useEffect(() => {
    if (!activePartyCode || !activePartyTicket) return;

    const applyIncomingSnapshot = (snapshot: WatchPartyRoomSnapshot) => {
      serverClockOffsetMsRef.current = snapshot.serverNowMs - Date.now();
      setPartySession((prev) =>
        prev && prev.room.code === snapshot.code && snapshot.seq >= prev.room.seq
          ? { ...prev, room: snapshot }
          : prev,
      );

      if (snapshot.seq <= lastAppliedPartySeqRef.current) return;
      lastAppliedPartySeqRef.current = snapshot.seq;

      if (snapshot.preferredProviderCategory) {
        preferredEpisodeProviderRef.current = snapshot.preferredProviderCategory;
      }

      if (snapshot.updatedByViewerId === activePartyViewerId) {
        return;
      }

      if (snapshot.lastAction === 'control-mode') {
        setFailoverToast(
          snapshot.controlMode === 'host-only'
            ? `${snapshot.updatedByName} enabled Host-Only controls`
            : `${snapshot.updatedByName} allowed everyone to control playback`,
        );
        return;
      }
      if (snapshot.lastAction === 'join' || snapshot.lastAction === 'leave') {
        return;
      }

      // 1. If room switched to a completely different movie/series, notify App to switch session
      if (snapshot.media.id !== media.id) {
        const currentSess = partySessionRef.current;
        if (currentSess) {
          onJoinExternalPartyRoomRef.current?.({
            ...currentSess,
            room: snapshot,
          });
        }
        return;
      }

      // 2. If room switched TV episode, switch episode in lockstep
      if (
        snapshot.episode &&
        snapshot.episode.id !== selectedEpisodeRef.current?.id
      ) {
        const enrichedEp =
          mediaVideosRef.current.find((v) => v.id === snapshot.episode?.id) ??
          snapshot.episode;
        switchToEpisodeRef.current(
          enrichedEp,
          `${snapshot.updatedByName} switched episode`,
          {
            fromPartyRemote: true,
            remoteIsPlaying: snapshot.isPlaying,
          },
        );
        return;
      }

      // 3. Synchronize playback speed if changed
      if (
        snapshot.playbackSpeed &&
        Math.abs(snapshot.playbackSpeed - playbackSpeedRef.current) > 0.02
      ) {
        setPlaybackSpeed(snapshot.playbackSpeed);
        if (videoRef.current) videoRef.current.playbackRate = snapshot.playbackSpeed;
        if (audioRef.current) audioRef.current.playbackRate = snapshot.playbackSpeed;
      }

      // 4. Synchronize Play / Pause + Playhead Timestamp
      const expectedPos = computeExpectedPartyPlayheadSec(
        snapshot,
        serverClockOffsetMsRef.current,
      );
      const video = videoRef.current;
      const audio = audioRef.current;
      const localLivePos =
        pendingDeferredSeekRef.current ??
        (video && video.currentTime > 0 ? video.currentTime : intendedPositionSecRef.current);
      const drift = Math.abs(localLivePos - expectedPos);

      if (!snapshot.isPlaying) {
        userPausedRef.current = true;
        if (video && !video.paused) {
          video.pause();
        }
        if (isSplitAudioModeRef.current && audio && !audio.paused) {
          audio.pause();
        }
        if (drift > 1.5 || !video) {
          seekToRef.current(expectedPos, {
            preservePaused: true,
            fromPartyRemote: true,
          });
        }
        setFailoverToast(
          `${snapshot.updatedByName} paused at ${formatTimecode(expectedPos)}`,
        );
      } else {
        userPausedRef.current = false;
        const seekThreshold = snapshot.lastAction === 'seek' ? 1.2 : 2.8;
        if (drift > seekThreshold || !video) {
          seekToRef.current(expectedPos, {
            preservePaused: false,
            fromPartyRemote: true,
          });
        } else if (video.paused) {
          if (isSplitAudioModeRef.current && audio) {
            audio.muted = isMutedRef.current;
            audio.volume = volumeRef.current;
            audio
              .play()
              .then(() => {
                audioUnlockedRef.current = true;
                setAudioBlockedByBrowser(false);
              })
              .catch(() => {});
            video.muted = true;
            video.play().catch(() => {});
          } else {
            video.play().catch((err) => {
              if (
                err &&
                (err.name === 'NotAllowedError' ||
                  /interact|gesture|permission/i.test(String(err.message || '')))
              ) {
                video.muted = true;
                setIsMuted(true);
                setAudioBlockedByBrowser(true);
                video.play().catch(() => {});
              }
            });
          }
        }
        if (snapshot.lastAction === 'seek') {
          setFailoverToast(
            `${snapshot.updatedByName} jumped to ${formatTimecode(expectedPos)}`,
          );
        } else if (snapshot.lastAction === 'play') {
          setFailoverToast(`${snapshot.updatedByName} resumed playback`);
        }
      }
    };

    const applyPresenceDelta = (delta: WatchPartyPresenceDelta) => {
      serverClockOffsetMsRef.current = delta.serverNowMs - Date.now();
      setPartySession((prev) => {
        if (!prev || prev.room.code !== delta.code || delta.seq < prev.room.seq) {
          return prev;
        }
        return {
          ...prev,
          room: {
            ...prev.room,
            seq: delta.seq,
            serverNowMs: delta.serverNowMs,
            positionSec: delta.positionSec,
            isPlaying: delta.isPlaying,
            playbackSpeed: delta.playbackSpeed,
            updatedAtServerMs: delta.updatedAtServerMs,
            participants: delta.participants,
          },
        };
      });
    };

    const handleIncomingChat = (msg: WatchPartyChatMessage) => {
      setPartySession((prev) => {
        if (!prev || prev.room.code !== activePartyCode) return prev;
        if (prev.room.messages.some((existing) => existing.id === msg.id)) {
          return prev;
        }
        return {
          ...prev,
          room: {
            ...prev.room,
            messages: [...prev.room.messages.slice(-49), msg],
          },
        };
      });
      const drawerHidden =
        !partyDrawerOpenRef.current ||
        isMiniPlayerRef.current ||
        isScreenLockedRef.current;
      if (drawerHidden && msg.viewerId !== activePartyViewerId) {
        setPartyUnreadCount((c) => c + 1);
      }
    };

    const unsubscribe = subscribeWatchPartyEvents({
      code: activePartyCode,
      sseTicket: activePartyTicket,
      onSync: applyIncomingSnapshot,
      onPresence: applyPresenceDelta,
      onChat: handleIncomingChat,
      onReaction: pushFloatingReaction,
      onRoomEnded: (reason) => {
        setPartySession(null);
        setPartyError(reason);
        setFailoverToast(reason);
      },
    });

    return () => {
      unsubscribe();
    };
  }, [
    activePartyCode,
    activePartyTicket,
    activePartyViewerId,
    media.id,
    pushFloatingReaction,
  ]);

  // Lightweight 6-second Watch Party presence & gentle drift-guard heartbeat
  useEffect(() => {
    if (!activePartyCode || !authToken) return;
    const id = window.setInterval(() => {
      const sess = partySessionRef.current;
      if (!sess) return;
      const video = videoRef.current;
      const livePos =
        pendingDeferredSeekRef.current ??
        (video && video.currentTime > 0 ? video.currentTime : intendedPositionSecRef.current);
      emitPartyPlaybackSync({
        event: 'heartbeat',
        positionSec: livePos,
        isPlaying: !userPausedRef.current,
      });

      // Gentle drift recovery (> 3.6s) when room is playing and this tab is a follower not currently buffering/seeking
      if (
        sess.viewerId !== sess.room.hostViewerId &&
        sess.room.isPlaying &&
        !isBufferingRef.current &&
        video &&
        !video.seeking &&
        pendingDeferredSeekRef.current === null
      ) {
        const expected = computeExpectedPartyPlayheadSec(
          sess.room,
          serverClockOffsetMsRef.current,
        );
        if (Math.abs(livePos - expected) > 3.6) {
          seekToRef.current(expected, {
            preservePaused: false,
            fromPartyRemote: true,
          });
        }
      }
    }, 6000);
    return () => window.clearInterval(id);
  }, [activePartyCode, authToken, emitPartyPlaybackSync]);

  const handleStartWatchParty = useCallback(async () => {
    if (!authToken) {
      setPartyError('Please sign in to start a Watch Party.');
      return;
    }
    setPartyBusy(true);
    setPartyError('');
    try {
      const video = videoRef.current;
      const livePos = Math.max(
        0,
        Math.round(
          ((pendingDeferredSeekRef.current ??
            (video && video.currentTime > 0
              ? video.currentTime
              : intendedPositionSecRef.current)) ||
            0) * 100,
        ) / 100,
      );
      const created = await createWatchPartyRoom({
        authToken,
        media,
        episode: selectedEpisode ?? null,
        preferredProviderCategory: activeStreamRef.current
          ? getStreamProviderCategory(activeStreamRef.current)
          : undefined,
        preferredStreamName: activeStreamRef.current?.name,
        positionSec: livePos,
        isPlaying: Boolean(video ? !video.paused : !userPausedRef.current),
        playbackSpeed,
      });
      serverClockOffsetMsRef.current = created.room.serverNowMs - Date.now();
      lastAppliedPartySeqRef.current = created.room.seq;
      setPartySession(created);
      setPartyDrawerOpen(true);
      const inviteUrl = buildWatchPartyInviteUrl(created.room.code);
      navigator.clipboard?.writeText(inviteUrl).catch(() => {});
      setPartyCopiedKind('link');
      if (partyCopyTimerRef.current) window.clearTimeout(partyCopyTimerRef.current);
      partyCopyTimerRef.current = window.setTimeout(() => {
        partyCopyTimerRef.current = null;
        setPartyCopiedKind(null);
      }, 2400);
      setFailoverToast(`Watch Party ${created.room.code} live · Invite link copied!`);
    } catch (err) {
      setPartyError(
        err instanceof Error ? err.message : 'Could not start Watch Party.',
      );
    } finally {
      setPartyBusy(false);
    }
  }, [authToken, media, playbackSpeed, selectedEpisode]);

  const handleJoinPartyInsidePlayer = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!authToken) {
        setPartyError('Please sign in to join a Watch Party.');
        return;
      }
      const cleanCode = normalizePartyCodeInput(partyJoinCodeInput);
      if (cleanCode.length !== 6) {
        setPartyError('Enter a 6-character Watch Party code.');
        return;
      }
      setPartyBusy(true);
      setPartyError('');
      try {
        const joined = await joinWatchPartyRoom({
          authToken,
          code: cleanCode,
        });
        serverClockOffsetMsRef.current = joined.room.serverNowMs - Date.now();
        lastAppliedPartySeqRef.current = joined.room.seq;
        setPartyJoinCodeInput('');
        if (joined.room.preferredProviderCategory) {
          preferredEpisodeProviderRef.current = joined.room.preferredProviderCategory;
        }
        if (joined.room.media.id !== media.id) {
          onJoinExternalPartyRoomRef.current?.(joined);
          return;
        }
        setPartySession(joined);
        if (joined.room.playbackSpeed) {
          setPlaybackSpeed(joined.room.playbackSpeed);
          if (videoRef.current) videoRef.current.playbackRate = joined.room.playbackSpeed;
          if (audioRef.current) audioRef.current.playbackRate = joined.room.playbackSpeed;
        }
        if (
          joined.room.episode &&
          joined.room.episode.id !== selectedEpisodeRef.current?.id
        ) {
          const ep =
            mediaVideosRef.current.find((v) => v.id === joined.room.episode?.id) ??
            joined.room.episode;
          switchToEpisode(ep, 'Joined Watch Party Episode', {
            fromPartyRemote: true,
            remoteIsPlaying: joined.room.isPlaying,
          });
        } else {
          const expectedPos = computeExpectedPartyPlayheadSec(
            joined.room,
            serverClockOffsetMsRef.current,
          );
          seekTo(expectedPos, {
            preservePaused: !joined.room.isPlaying,
            fromPartyRemote: true,
          });
        }
        setFailoverToast(`Joined Watch Party ${joined.room.code}`);
      } catch (err) {
        setPartyError(
          err instanceof Error ? err.message : 'Unable to join Watch Party.',
        );
      } finally {
        setPartyBusy(false);
      }
    },
    [authToken, media.id, partyJoinCodeInput, seekTo, switchToEpisode],
  );

  const handleCopyPartyInvite = useCallback(
    (kind: 'link' | 'code') => {
      if (!partySession) return;
      const textToCopy =
        kind === 'link'
          ? buildWatchPartyInviteUrl(partySession.room.code)
          : partySession.room.code;
      navigator.clipboard?.writeText(textToCopy).catch(() => {});
      setPartyCopiedKind(kind);
      if (partyCopyTimerRef.current) window.clearTimeout(partyCopyTimerRef.current);
      partyCopyTimerRef.current = window.setTimeout(() => {
        partyCopyTimerRef.current = null;
        setPartyCopiedKind(null);
      }, 2000);
    },
    [partySession],
  );

  const handleTogglePartyControlMode = useCallback(async () => {
    if (!partySession || !authToken) return;
    if (partySession.viewerId !== partySession.room.hostViewerId) return;
    const nextMode =
      partySession.room.controlMode === 'everyone' ? 'host-only' : 'everyone';
    try {
      const updated = await updateWatchPartyControlMode({
        authToken,
        code: partySession.room.code,
        controlMode: nextMode,
        viewerKey: partySession.viewerKey,
      });
      setPartySession((prev) =>
        prev && updated.seq >= prev.room.seq ? { ...prev, room: updated } : prev,
      );
    } catch (err) {
      setPartyError(err instanceof Error ? err.message : 'Failed to update controls.');
    }
  }, [authToken, partySession]);

  const handleSyncEveryoneNow = useCallback(() => {
    if (!partySession || !canLocalUserControlParty()) return;
    const video = videoRef.current;
    const livePos = Math.max(
      0,
      Math.round(
        ((pendingDeferredSeekRef.current ??
          (video && video.currentTime > 0
            ? video.currentTime
            : intendedPositionSecRef.current)) ||
          0) * 100,
      ) / 100,
    );
    const livePlaying = Boolean(video ? !video.paused : !userPausedRef.current);
    emitPartyPlaybackSync({
      event: 'seek',
      positionSec: livePos,
      isPlaying: livePlaying,
    });
    setFailoverToast(`Synced room to ${formatTimecode(livePos)}`);
  }, [canLocalUserControlParty, emitPartyPlaybackSync, partySession]);

  const handleSendPartyChat = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!partySession || !authToken) return;
      const clean = partyChatInput.trim();
      if (!clean) return;
      try {
        const sent = await sendWatchPartyChat({
          authToken,
          code: partySession.room.code,
          text: clean,
          viewerKey: partySession.viewerKey,
        });
        setPartyChatInput('');
        setPartySession((prev) => {
          if (!prev) return null;
          if (prev.room.messages.some((m) => m.id === sent.id)) return prev;
          return {
            ...prev,
            room: {
              ...prev.room,
              messages: [...prev.room.messages.slice(-49), sent],
            },
          };
        });
      } catch (err) {
        setPartyError(err instanceof Error ? err.message : 'Message failed to send.');
      }
    },
    [authToken, partyChatInput, partySession],
  );

  const handleSendPartyReaction = useCallback(
    (emoji: WatchPartyReactionEmoji) => {
      if (!partySession || !authToken) return;
      sendWatchPartyReaction({
        authToken,
        code: partySession.room.code,
        emoji,
        viewerKey: partySession.viewerKey,
      }).catch(() => {});
    },
    [authToken, partySession],
  );

  const handleLeaveWatchParty = useCallback(async () => {
    const current = partySessionRef.current;
    if (!current) return;
    setPartySession(null);
    setPartyError('');
    setPartyUnreadCount(0);
    setPartyCopiedKind(null);
    if (authToken) {
      await leaveWatchPartyRoom({
        authToken,
        code: current.room.code,
        viewerKey: current.viewerKey,
      });
    }
    setFailoverToast('Left Watch Party · Continuing solo playback');
  }, [authToken]);

  const remainingEpisodeSec =
    effectiveDurationSec > 60 && currentTimeSec > 10
      ? Math.max(0, Math.ceil(effectiveDurationSec - currentTimeSec))
      : null;
  const showNextEpisodeCard =
    Boolean(nextEpisode) &&
    !nextEpisodeDismissed &&
    remainingEpisodeSec !== null &&
    remainingEpisodeSec <= 15 &&
    remainingEpisodeSec > 0;

  useEffect(() => {
    return () => {
      if (gestureHudTimerRef.current) window.clearTimeout(gestureHudTimerRef.current);
      if (seekRippleTimerRef.current) window.clearTimeout(seekRippleTimerRef.current);
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current);
      if (hold2xTimerRef.current) window.clearTimeout(hold2xTimerRef.current);
      if (zoneSeekCommitTimerRef.current) window.clearTimeout(zoneSeekCommitTimerRef.current);
      if (scrubCommitTimerRef.current) window.clearTimeout(scrubCommitTimerRef.current);
      if (videoWaitingTimerRef.current) window.clearTimeout(videoWaitingTimerRef.current);
      if (audioWaitingTimerRef.current) window.clearTimeout(audioWaitingTimerRef.current);
      if (partyCopyTimerRef.current) window.clearTimeout(partyCopyTimerRef.current);
      reactionTimersRef.current.forEach((tid) => window.clearTimeout(tid));
      reactionTimersRef.current.clear();
    };
  }, []);

  // Keyboard shortcuts (Space, F, M, R/A for quick resolution cycle, ArrowLeft, ArrowRight, ArrowUp/Down for Volume, Shift+ArrowUp/Down or [/] for Brightness, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const inEditableField = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable),
      );

      if (e.key === 'Escape') {
        if (activePopover) {
          setActivePopover(null);
        } else if (partyDrawerOpen) {
          setPartyDrawerOpen(false);
        } else if (!inEditableField && !document.fullscreenElement) {
          onClose();
        }
        return;
      }

      if (inEditableField) return;

      if (e.key === ' ' || e.key.toLowerCase() === 'k') {
        if (e.key === ' ' && target && target.closest('button, a, [role="button"]')) {
          return;
        }
        e.preventDefault();
        togglePlayPause();
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key.toLowerCase() === 'a' || e.key.toLowerCase() === 'r') {
        e.preventDefault();
        cycleNextAspectRatio();
      } else if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        setIsMuted((prev) => {
          const next = !prev;
          if (isSplitAudioMode) {
            if (videoRef.current) videoRef.current.muted = true;
            if (audioRef.current) audioRef.current.muted = next;
          } else if (videoRef.current) {
            videoRef.current.muted = next;
          }
          showGestureHudBanner('volume', next ? 0 : volume * 100);
          return next;
        });
      } else if (e.key === 'ArrowLeft') {
        if (activeStream?.kind === 'direct') {
          e.preventDefault();
          triggerZoneSeek('left');
        }
      } else if (e.key === 'ArrowRight') {
        if (activeStream?.kind === 'direct') {
          e.preventDefault();
          triggerZoneSeek('right');
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (e.shiftKey) {
          applyBrightnessLevel(brightness + 0.05, true);
        } else {
          applyVolumeLevel((isMuted ? 0 : volume) + 0.05, true);
        }
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (e.shiftKey) {
          applyBrightnessLevel(brightness - 0.05, true);
        } else {
          applyVolumeLevel((isMuted ? 0 : volume) - 0.05, true);
        }
      } else if (e.key === ']') {
        e.preventDefault();
        applyBrightnessLevel(brightness + 0.05, true);
      } else if (e.key === '[') {
        e.preventDefault();
        applyBrightnessLevel(brightness - 0.05, true);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activePopover,
    activeStream?.kind,
    applyBrightnessLevel,
    applyVolumeLevel,
    brightness,
    cycleNextAspectRatio,
    isMuted,
    isSplitAudioMode,
    onClose,
    partyDrawerOpen,
    showGestureHudBanner,
    toggleFullscreen,
    togglePlayPause,
    triggerZoneSeek,
    volume,
  ]);

  const changeSpeed = (speed: number) => {
    if (!canLocalUserControlParty()) {
      setFailoverToast('Host-only controls are active in this Watch Party.');
      return;
    }
    setPlaybackSpeed(speed);
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
    if (audioRef.current) {
      audioRef.current.playbackRate = speed;
    }
    const video = videoRef.current;
    const livePos =
      pendingDeferredSeekRef.current ??
      (video && video.currentTime > 0 ? video.currentTime : intendedPositionSecRef.current);
    emitPartyPlaybackSync({
      event: 'seek',
      positionSec: livePos,
      isPlaying: !userPausedRef.current,
      playbackSpeed: speed,
    });
  };

  const availableSeasons = useMemo(() => {
    const s = new Set<number>();
    media.videos.forEach((v) => s.add(v.season));
    return Array.from(s).sort((a, b) => a - b);
  }, [media.videos]);

  const togglePopover = (target: Exclude<BottomPopoverType, null>) => {
    setActivePopover((prev) => (prev === target ? null : target));
  };

  const currentCropIndex = CROP_OPTIONS.findIndex((c) => c.mode === aspectMode);
  const currentCropLabel =
    CROP_OPTIONS[currentCropIndex]?.label ?? 'Auto Fit (Original)';
  const currentCropShortLabel =
    CROP_OPTIONS[currentCropIndex]?.shortLabel ?? 'Fit';

  const currentSubtitleTrack = subtitleTracks.find(
    (t) => t.id === selectedSubtitleTrackId,
  );

  return (
    <div
      className={`player-modal-backdrop ${showControlsHud && !isScreenLocked ? 'hud-visible' : 'hud-hidden'} ${isMiniPlayer ? 'mini-floating-player' : ''} ${isScreenLocked ? 'screen-locked' : ''}`}
      ref={containerRef}
      onMouseMove={resetHudTimer}
    >
      {/* Top Minimal Screening Header */}
      <header
        className={`player-top-bar ${showControlsHud && !isScreenLocked && !isMiniPlayer ? 'visible' : 'hidden'}`}
        onClick={(e) => {
          e.stopPropagation();
          resetHudTimer();
        }}
        onTouchStart={resetHudTimer}
      >
        <div className="player-top-left">
          <button
            type="button"
            className="player-icon-btn"
            onClick={onClose}
            title="Exit player (Esc)"
          >
            <X size={20} />
          </button>
          <div>
            <div className="player-title-row">
              <h2 className="player-film-title">{media.name}</h2>
              {selectedEpisode && (
                <span className="player-episode-pill">
                  S{selectedEpisode.season}:E{selectedEpisode.episode} — {selectedEpisode.name}
                </span>
              )}
            </div>
            <div className="player-source-badges">
              {activeStream ? (
                <>
                  <span className="tech-badge quality-pill">
                    {activeStream.qualityBadge || 'HD'}
                  </span>
                  {activeStream.audioBadge && (
                    <span className="tech-badge multi-audio-pill">
                      {activeStream.audioBadge}
                    </span>
                  )}
                  <span className="tech-badge">{activeStream.addonName}</span>
                  <span className="tech-badge accent">{activeStream.name}</span>
                  {activeStream.sizeLabel && (
                    <span className="tech-badge mono">{activeStream.sizeLabel}</span>
                  )}
                  {activeAudioTrackObj && (
                    <span className="tech-badge safe-tag">
                      Audio: {activeAudioTrackObj.langName}
                    </span>
                  )}
                </>
              ) : (
                <span className="tech-badge">
                  {loadingStreams
                    ? 'Finding best quality streams…'
                    : 'Choose a stream from Quality below'}
                </span>
              )}
              {media.imdbRating && (
                <span className="tech-badge mono">★ {media.imdbRating}</span>
              )}
            </div>
          </div>
        </div>

        {/* Top-Right Quick Utility Actions (Watch Party, Ambilight, Screenshot, Mini Player, Screen Lock) */}
        <div className="player-top-right">
          <button
            type="button"
            className={`player-watch-party-btn ${partySession ? 'live' : ''} ${partyDrawerOpen ? 'open' : ''}`}
            aria-expanded={partyDrawerOpen}
            aria-controls="watch-party-drawer"
            onClick={() => {
              setPartyDrawerOpen((prev) => !prev);
              setPartyUnreadCount(0);
              resetHudTimer();
            }}
            title={
              partySession
                ? `Watch Party ${partySession.room.code} (${partySession.room.participants.length} watching)`
                : 'Watch Together with friends in real time'
            }
          >
            {partySession && <span className="watch-party-live-dot" aria-hidden="true" />}
            <Users size={15} />
            <span>
              {partySession
                ? `Party · ${partySession.room.participants.length}`
                : 'Watch Party'}
            </span>
            {partyUnreadCount > 0 && !partyDrawerOpen && (
              <span className="watch-party-unread-pill mono">
                {partyUnreadCount > 9 ? '9+' : partyUnreadCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className={`player-icon-btn ${ambilightEnabled ? 'active-utility-btn' : ''}`}
            onClick={() => setAmbilightEnabled((prev) => !prev)}
            title={ambilightEnabled ? 'Disable Cinema Ambilight Glow' : 'Enable Cinema Ambilight Glow'}
          >
            <Sparkles size={17} />
          </button>
          <button
            type="button"
            className="player-icon-btn"
            onClick={captureScreenshotFrame}
            title="Capture Video Frame Screenshot (PNG)"
          >
            <Camera size={17} />
          </button>
          <button
            type="button"
            className={`player-icon-btn ${isMiniPlayer || isPiPActive ? 'active-utility-btn' : ''}`}
            onClick={() => setIsMiniPlayer((prev) => !prev)}
            title="Toggle Floating Mini Player (Browse while watching)"
          >
            <PictureInPicture2 size={17} />
          </button>
          <button
            type="button"
            className="player-icon-btn"
            onClick={() => {
              setIsScreenLocked(true);
              setActivePopover(null);
            }}
            title="Lock Touch Controls (Prevent accidental touches on phone)"
          >
            <Lock size={17} />
          </button>
        </div>
      </header>

      {/* Main Video / Trailer Stage (Supports Left/Right Double-Tap ±10s Seek + Left Drag/Wheel Brightness + Right Drag/Wheel Volume + Hold 2x Speed) */}
      <div
        className="player-stage"
        onPointerDown={(e) => {
          if (isScreenLocked) return;
          const target = e.target as HTMLElement | null;
          if (target && target.closest('button, a, input, .pause-dossier-overlay, .player-buffer-overlay, .next-episode-card-overlay, .watch-party-drawer-panel')) {
            return;
          }
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const relX = (e.clientX - rect.left) / rect.width;
          const side: 'left' | 'right' = relX < 0.5 ? 'left' : 'right';
          stageGestureRef.current = {
            active: true,
            pointerId: e.pointerId,
            side,
            startX: e.clientX,
            startY: e.clientY,
            startValue: side === 'left' ? brightness : isMuted ? 0 : volume,
            isDragging: false,
          };
          if (hold2xTimerRef.current) window.clearTimeout(hold2xTimerRef.current);
          hold2xTimerRef.current = window.setTimeout(() => {
            if (stageGestureRef.current && !stageGestureRef.current.isDragging) {
              suppressNextClickRef.current = true;
              startHold2xSpeed();
            }
          }, 420);
        }}
        onPointerMove={(e) => {
          if (isScreenLocked) return;
          const g = stageGestureRef.current;
          if (!g || !g.active || g.pointerId !== e.pointerId) return;
          const dy = g.startY - e.clientY;
          const dx = e.clientX - g.startX;
          if (Math.abs(dy) > 10 || Math.abs(dx) > 10) {
            if (hold2xTimerRef.current) {
              window.clearTimeout(hold2xTimerRef.current);
              hold2xTimerRef.current = null;
            }
          }
          if (!g.isDragging) {
            if (Math.abs(dy) < 12 || Math.abs(dx) > Math.abs(dy) * 1.1) {
              return;
            }
            g.isDragging = true;
            suppressNextClickRef.current = true;
            stopHold2xSpeed();
            if (singleTapTimerRef.current) {
              window.clearTimeout(singleTapTimerRef.current);
              singleTapTimerRef.current = null;
            }
          }
          const rect = e.currentTarget.getBoundingClientRect();
          const sensitivityPx = Math.max(180, rect.height * 0.55);
          const deltaNormalized = dy / sensitivityPx;
          if (g.side === 'left') {
            applyBrightnessLevel(g.startValue + deltaNormalized * 1.1, true);
          } else {
            applyVolumeLevel(g.startValue + deltaNormalized, true);
          }
          resetHudTimer();
        }}
        onPointerUp={(e) => {
          stopHold2xSpeed();
          if (stageGestureRef.current && stageGestureRef.current.pointerId === e.pointerId) {
            stageGestureRef.current = null;
          }
        }}
        onPointerCancel={() => {
          stopHold2xSpeed();
          stageGestureRef.current = null;
        }}
        onWheel={(e) => {
          if (isScreenLocked) return;
          const target = e.target as HTMLElement | null;
          if (target && target.closest('.bottom-popover-panel, .pause-dossier-overlay, .watch-party-drawer-panel')) {
            return;
          }
          if (Math.abs(e.deltaY) < 4) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const relX = (e.clientX - rect.left) / rect.width;
          const step = e.deltaY < 0 ? 0.05 : -0.05;
          if (relX < 0.5) {
            applyBrightnessLevel(brightness + step, true);
          } else {
            applyVolumeLevel((isMuted ? 0 : volume) + step, true);
          }
          resetHudTimer();
        }}
        onClick={(e) => {
          if (isScreenLocked) {
            resetHudTimer();
            return;
          }
          if (suppressNextClickRef.current) {
            suppressNextClickRef.current = false;
            return;
          }
          const target = e.target as HTMLElement | null;
          if (target && target.closest('button, a, input, .pause-dossier-overlay, .player-buffer-overlay, .next-episode-card-overlay, .watch-party-drawer-panel')) {
            return;
          }
          const rect = e.currentTarget.getBoundingClientRect();
          const relX = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
          const zone: 'left' | 'center' | 'right' =
            relX < 0.35 ? 'left' : relX > 0.65 ? 'right' : 'center';
          const now = Date.now();
          const elapsed = now - lastTapInfoRef.current.timeMs;

          if (elapsed > 0 && elapsed < 280 && lastTapInfoRef.current.zone === zone) {
            // Double-click / Double-tap detected!
            if (singleTapTimerRef.current) {
              window.clearTimeout(singleTapTimerRef.current);
              singleTapTimerRef.current = null;
            }
            lastTapInfoRef.current = { timeMs: 0, zone };
            resetHudTimer();
            if (zone === 'left') {
              triggerZoneSeek('left');
            } else if (zone === 'right') {
              triggerZoneSeek('right');
            } else {
              toggleFullscreen();
            }
            return;
          }

          lastTapInfoRef.current = { timeMs: now, zone };
          if (singleTapTimerRef.current) {
            window.clearTimeout(singleTapTimerRef.current);
          }
          singleTapTimerRef.current = window.setTimeout(() => {
            singleTapTimerRef.current = null;
            if (activePopover) {
              setActivePopover(null);
              resetHudTimer();
            } else if (!showControlsHud) {
              resetHudTimer();
            } else {
              resetHudTimer();
              togglePlayPause();
            }
          }, 230);
        }}
      >
        {/* Dynamic Cinema Ambilight Glow Layer */}
        {ambilightEnabled && (
          <div
            className="ambilight-stage-glow"
            style={{
              background: `radial-gradient(circle at 50% 50%, rgba(${ambilightColor}, 0.36) 0%, rgba(${ambilightColor}, 0.14) 52%, transparent 80%)`,
            }}
            aria-hidden="true"
          />
        )}

        {/* Camera Shutter Flash Effect for Video Screenshot */}
        {shutterFlashActive && <div className="shutter-flash-overlay" aria-hidden="true" />}

        {/* Floating Live Watch Party Reactions */}
        {floatingReactions.length > 0 && (
          <div className="watch-party-floating-reactions" aria-hidden="true">
            {floatingReactions.map((r) => (
              <div
                key={r.id}
                className="watch-party-reaction-bubble"
                style={{ right: `${Math.min(34, Math.max(4, Math.round(r.offsetPct * 0.35)))}%` }}
              >
                <span className="reaction-emoji">{r.emoji}</span>
                <span className="reaction-sender">{r.displayName}</span>
              </div>
            ))}
          </div>
        )}

        {/* Watch Together (Watch Party) Floating Cinema Drawer */}
        {partyDrawerOpen && !isMiniPlayer && !isScreenLocked && (
          <aside
            id="watch-party-drawer"
            className="watch-party-drawer-panel"
            aria-label="Watch Party Controls and Chat"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="watch-party-drawer-head">
              <div className="watch-party-drawer-title">
                <Users size={16} />
                <div>
                  <strong>Watch Together</strong>
                  <span>
                    {partySession
                      ? `Room ${partySession.room.code} · ${partySession.room.participants.length} watching`
                      : 'Real-time synchronized screening'}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="player-icon-btn small"
                onClick={() => setPartyDrawerOpen(false)}
                title="Hide Watch Party panel"
                aria-label="Hide Watch Party panel"
              >
                <X size={15} />
              </button>
            </div>

            {partyError && (
              <div className="watch-party-error-banner" role="alert">
                <span>{partyError}</span>
                <button
                  type="button"
                  onClick={() => setPartyError('')}
                  aria-label="Dismiss error"
                >
                  <X size={12} />
                </button>
              </div>
            )}

            {!partySession ? (
              <div className="watch-party-setup-body">
                <p className="watch-party-helper-copy">
                  Start a live room for <strong>{media.name}</strong>
                  {selectedEpisode
                    ? ` (S${selectedEpisode.season}:E${selectedEpisode.episode})`
                    : ''}{' '}
                  and share a 6-character code or link. Every play, pause, seek, and episode switch stays in sync with zero server video lag.
                </p>
                <button
                  type="button"
                  className="primary-amber-btn watch-party-full-btn"
                  disabled={partyBusy}
                  onClick={handleStartWatchParty}
                >
                  <Users size={15} />
                  <span>{partyBusy ? 'Creating Room…' : 'Start Watch Party'}</span>
                </button>

                <div className="watch-party-or-divider">
                  <span>OR JOIN WITH CODE</span>
                </div>

                <form className="watch-party-join-inline" onSubmit={handleJoinPartyInsidePlayer}>
                  <input
                    type="text"
                    className="watch-party-code-input mono"
                    placeholder="CODE (E.G. K7M9P2)"
                    aria-label="6-character Watch Party room code"
                    maxLength={6}
                    value={partyJoinCodeInput}
                    onChange={(e) =>
                      setPartyJoinCodeInput(normalizePartyCodeInput(e.target.value))
                    }
                  />
                  <button
                    type="submit"
                    className="secondary-outline-btn compact-btn"
                    disabled={partyBusy || partyJoinCodeInput.length !== 6}
                  >
                    <span>Join</span>
                  </button>
                </form>
              </div>
            ) : (
              <div className="watch-party-active-body">
                {/* Invite Code & Quick Actions Bar */}
                <div className="watch-party-invite-card">
                  <div className="watch-party-code-row">
                    <div>
                      <span className="watch-party-micro-label mono">ROOM CODE</span>
                      <strong className="watch-party-code-display mono">
                        {partySession.room.code}
                      </strong>
                    </div>
                    <div className="watch-party-invite-btns">
                      <button
                        type="button"
                        className="secondary-outline-btn compact-btn"
                        onClick={() => handleCopyPartyInvite('code')}
                        title="Copy 6-character room code"
                      >
                        {partyCopiedKind === 'code' ? <Check size={13} /> : <Copy size={13} />}
                        <span>{partyCopiedKind === 'code' ? 'Copied' : 'Code'}</span>
                      </button>
                      <button
                        type="button"
                        className="primary-amber-btn compact-btn"
                        onClick={() => handleCopyPartyInvite('link')}
                        title="Copy 1-click Watch Party invite link"
                      >
                        {partyCopiedKind === 'link' ? <Check size={13} /> : <Link2 size={13} />}
                        <span>{partyCopiedKind === 'link' ? 'Copied!' : 'Copy Link'}</span>
                      </button>
                    </div>
                  </div>

                  <div className="watch-party-subtools-row">
                    {partySession.viewerId === partySession.room.hostViewerId ? (
                      <button
                        type="button"
                        className={`watch-party-chip-btn ${partySession.room.controlMode === 'host-only' ? 'locked' : ''}`}
                        aria-pressed={partySession.room.controlMode === 'host-only'}
                        onClick={handleTogglePartyControlMode}
                        title="Toggle whether everyone or only the host can pause and seek"
                      >
                        <Shield size={12} />
                        <span>
                          {partySession.room.controlMode === 'host-only'
                            ? 'Host-Only Controls'
                            : 'Everyone Controls'}
                        </span>
                      </button>
                    ) : (
                      <span className="watch-party-mode-pill mono">
                        <Shield size={11} />
                        {partySession.room.controlMode === 'host-only'
                          ? 'Host Controls Only'
                          : 'Everyone Can Control'}
                      </span>
                    )}

                    {canLocalUserControlParty() && (
                      <button
                        type="button"
                        className="watch-party-chip-btn"
                        onClick={handleSyncEveryoneNow}
                        title="Snap all viewers to your exact timestamp right now"
                      >
                        <RefreshCw size={12} />
                        <span>Sync All</span>
                      </button>
                    )}

                    <button
                      type="button"
                      className="watch-party-chip-btn danger"
                      onClick={handleLeaveWatchParty}
                      title="Leave Watch Party"
                    >
                      <LogOut size={12} />
                      <span>Leave</span>
                    </button>
                  </div>
                </div>

                {/* Live Participants List */}
                <div className="watch-party-members-section">
                  <span className="watch-party-micro-label mono">
                    VIEWERS ({partySession.room.participants.length})
                  </span>
                  <div className="watch-party-members-list">
                    {partySession.room.participants.map((p) => (
                      <div key={p.viewerId} className="watch-party-member-row">
                        <span
                          className="watch-party-avatar"
                          style={{ backgroundColor: p.avatarColor }}
                        >
                          {p.displayName.slice(0, 1).toUpperCase()}
                        </span>
                        <div className="watch-party-member-info">
                          <strong>
                            {p.displayName}
                            {p.viewerId === partySession.viewerId ? ' (You)' : ''}
                          </strong>
                          {p.isHost && (
                            <span className="watch-party-host-tag mono">HOST</span>
                          )}
                        </div>
                        <span
                          className={`watch-party-status-pill mono ${p.connected ? p.status : 'offline'}`}
                        >
                          {!p.connected
                            ? 'Reconnecting'
                            : p.status === 'buffering'
                              ? 'Buffering…'
                              : p.status === 'playing'
                                ? `▶ ${formatTimecode(p.positionSec)}`
                                : `⏸ ${formatTimecode(p.positionSec)}`}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Quick Reactions Bar */}
                <div className="watch-party-reactions-strip">
                  {WATCH_PARTY_REACTION_EMOJIS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      className="watch-party-emoji-btn"
                      onClick={() => handleSendPartyReaction(emoji)}
                      title={`Send ${emoji} reaction`}
                      aria-label={`Send ${emoji} reaction`}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>

                {/* Live Room Chat */}
                <div className="watch-party-chat-box">
                  <div
                    className="watch-party-chat-messages"
                    role="log"
                    aria-live="polite"
                    aria-label="Watch Party live chat"
                  >
                    {partySession.room.messages.length === 0 ? (
                      <p className="watch-party-empty-chat">
                        Say hi or react live while watching together!
                      </p>
                    ) : (
                      partySession.room.messages.map((m) =>
                        m.kind === 'system' ? (
                          <div key={m.id} className="watch-party-system-msg">
                            {m.text}
                          </div>
                        ) : (
                          <div
                            key={m.id}
                            className={`watch-party-chat-msg ${m.viewerId === partySession.viewerId ? 'mine' : ''}`}
                          >
                            <span
                              className="chat-author"
                              style={{ color: m.avatarColor }}
                            >
                              {m.displayName}
                            </span>
                            <span className="chat-text">{m.text}</span>
                          </div>
                        ),
                      )
                    )}
                    <div ref={partyChatEndRef} />
                  </div>

                  <form className="watch-party-chat-form" onSubmit={handleSendPartyChat}>
                    <MessageSquare size={14} className="chat-input-icon" />
                    <input
                      type="text"
                      placeholder="Chat with room…"
                      aria-label="Chat message"
                      maxLength={280}
                      value={partyChatInput}
                      onChange={(e) => setPartyChatInput(e.target.value)}
                    />
                    <button
                      type="submit"
                      disabled={!partyChatInput.trim()}
                      title="Send message"
                      aria-label="Send message"
                    >
                      <Send size={14} />
                    </button>
                  </form>
                </div>
              </div>
            )}
          </aside>
        )}

        {/* Hold-to-2x Speed Indicator Pill */}
        {isHold2xActive && (
          <div className="hold-2x-pill">
            <Zap size={15} fill="currentColor" />
            <span>2x Speed · Hold</span>
          </div>
        )}

        {/* Screen Lock Floating Unlock Button (Mobile Anti-Accidental Touch) */}
        {isScreenLocked && (
          <button
            type="button"
            className="screen-locked-pill"
            onClick={(e) => {
              e.stopPropagation();
              setIsScreenLocked(false);
              resetHudTimer();
            }}
          >
            <Unlock size={16} />
            <span>Screen Locked — Tap to Unlock</span>
          </button>
        )}

        {/* Mini Floating Player Controls Overlay */}
        {isMiniPlayer && (
          <div className="mini-player-controls-overlay" onClick={(e) => e.stopPropagation()}>
            <div className="mini-player-title-bar">
              <strong>{media.name}</strong>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="player-icon-btn small"
                  onClick={() => setIsMiniPlayer(false)}
                  title="Expand to Full Player"
                >
                  <Maximize2 size={14} />
                </button>
                <button
                  type="button"
                  className="player-icon-btn small"
                  onClick={onClose}
                  title="Close Player"
                >
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="mini-player-bottom-btns">
              <button
                type="button"
                className="player-icon-btn small"
                onClick={() => triggerZoneSeek('left')}
                title="Rewind 10s"
              >
                <Rewind size={14} />
              </button>
              <button
                type="button"
                className="player-icon-btn small"
                onClick={togglePlayPause}
                title={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <Pause size={15} /> : <Play size={15} />}
              </button>
              <button
                type="button"
                className="player-icon-btn small"
                onClick={() => triggerZoneSeek('right')}
                title="Forward 10s"
              >
                <FastForward size={14} />
              </button>
            </div>
          </div>
        )}
        {/* Double-Click / Double-Tap ±10s Seek Ripple Overlay */}
        {seekRipple && (
          <div
            key={seekRipple.key}
            className={`seek-ripple-indicator ${seekRipple.side}`}
            aria-live="polite"
          >
            <div className="seek-ripple-bubble">
              {seekRipple.side === 'left' ? <Rewind size={24} /> : <FastForward size={24} />}
              <strong>
                {seekRipple.deltaSec > 0 ? `+${seekRipple.deltaSec}s` : `${seekRipple.deltaSec}s`}
              </strong>
              <span>{seekRipple.side === 'left' ? 'Rewind' : 'Forward'}</span>
            </div>
          </div>
        )}

        {/* Left Brightness / Right Volume Gesture & Scroll HUD Pill */}
        {gestureHud && (
          <div
            className={`gesture-hud-pill ${gestureHud.kind}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="gesture-hud-head">
              {gestureHud.kind === 'brightness' ? (
                <Sun size={17} className="gesture-hud-icon" />
              ) : gestureHud.valuePct === 0 ? (
                <VolumeX size={17} className="gesture-hud-icon" />
              ) : (
                <Volume2 size={17} className="gesture-hud-icon" />
              )}
              <span>
                {gestureHud.kind === 'brightness' ? 'Brightness' : 'Volume'}
              </span>
              <strong className="mono">{gestureHud.valuePct}%</strong>
            </div>
            <div className="gesture-hud-bar-track">
              <div
                className="gesture-hud-bar-fill"
                style={{
                  width: `${
                    gestureHud.kind === 'brightness'
                      ? Math.min(100, Math.max(0, ((gestureHud.valuePct - 20) / 130) * 100))
                      : Math.min(100, Math.max(0, gestureHud.valuePct))
                  }%`,
                }}
              />
            </div>
          </div>
        )}
        {/* Auto-Failover Notification Banner */}
        {failoverToast && (
          <div className="failover-toast-banner" onClick={(e) => e.stopPropagation()}>
            <Sparkles size={15} />
            <span>{failoverToast}</span>
          </div>
        )}

        {/* Browser Autoplay Audio Unmute Banner (if browser blocked async unmuted <audio>) */}
        {audioBlockedByBrowser && (
          <button
            type="button"
            className="failover-toast-banner"
            style={{
              cursor: 'pointer',
              border: '1px solid rgba(245, 197, 24, 0.75)',
              background: 'rgba(18, 16, 10, 0.94)',
              color: '#f5c518',
              zIndex: 60,
            }}
            onClick={(e) => {
              e.stopPropagation();
              const audio = audioRef.current;
              const video = videoRef.current;
              if (audio) {
                audio.muted = isMuted;
                audio.volume = volume;
                audio
                  .play()
                  .then(() => {
                    audioUnlockedRef.current = true;
                    setAudioBlockedByBrowser(false);
                    if (video && video.paused && !userPausedRef.current) {
                      video.play().catch(() => {});
                    }
                  })
                  .catch(() => {});
              }
            }}
          >
            <Volume2 size={16} />
            <span>Tap anywhere to enable audio</span>
          </button>
        )}

        {/* Always-mounted Audio Master Clock Element (pre-unlocked on initial user gesture) */}
        <audio
          ref={audioRef}
          style={{ display: 'none' }}
          preload="metadata"
          onLoadedData={() => {
            if (isSplitAudioMode && !isAudioHotSwappingRef.current) syncSplitPlayback();
          }}
          onCanPlay={() => {
            if (isSplitAudioMode && !isAudioHotSwappingRef.current) syncSplitPlayback();
          }}
          onCanPlayThrough={() => {
            if (isSplitAudioMode && !isAudioHotSwappingRef.current) syncSplitPlayback();
          }}
          onPlaying={() => {
            if (isSplitAudioMode && !isAudioHotSwappingRef.current) syncSplitPlayback();
          }}
          onWaiting={() => {
            if (isSplitAudioMode && !isAudioHotSwappingRef.current) {
              if (audioWaitingTimerRef.current) {
                window.clearTimeout(audioWaitingTimerRef.current);
              }
              audioWaitingTimerRef.current = window.setTimeout(() => {
                audioWaitingTimerRef.current = null;
                const audio = audioRef.current;
                if (!audio || audio.readyState >= 3 || isAudioHotSwappingRef.current) return;
                recordMidMovieStallAndMaybeSelfHeal();
                setIsBuffering(true);
                if (videoRef.current && !videoRef.current.paused && !videoRef.current.seeking) {
                  videoRef.current.pause();
                }
              }, 180);
            }
          }}
          onTimeUpdate={() => {
            if (isSplitAudioMode && !userPausedRef.current && !isAudioHotSwappingRef.current) {
              syncSplitPlayback();
            }
          }}
          onError={() => {
            if (isAudioHotSwappingRef.current) {
              isAudioHotSwappingRef.current = false;
            }
            if (useFfmpegAudioEngine) {
              setUseFfmpegAudioEngine(false);
              if (videoRef.current) {
                videoRef.current.muted = isMutedRef.current;
                if (videoRef.current.paused && !userPausedRef.current) {
                  videoRef.current.play().catch(() => {});
                }
              }
            }
          }}
        />

        {activeStream?.kind === 'direct' && activeStream.url && (
          <>
            <video
              ref={attachVideoRef}
              className={`player-video-element fit-${aspectMode}`}
              style={{
                filter: brightness !== 1 ? `brightness(${brightness})` : undefined,
              }}
              poster={media.background || media.poster}
              playsInline
              onLoadStart={() => {
                if (!isAudioHotSwappingRef.current) {
                  setIsBuffering(true);
                }
              }}
              onLoadedData={(e) => {
                tryApplyPendingDeferredSeek(e.currentTarget);
                if (isSplitAudioMode) {
                  syncSplitPlayback();
                }
              }}
              onProgress={(e) => {
                tryApplyPendingDeferredSeek(e.currentTarget);
              }}
              onWaiting={() => {
                if (videoWaitingTimerRef.current) {
                  window.clearTimeout(videoWaitingTimerRef.current);
                }
                videoWaitingTimerRef.current = window.setTimeout(() => {
                  videoWaitingTimerRef.current = null;
                  const video = videoRef.current;
                  if (!video || video.readyState >= 3) return;
                  recordMidMovieStallAndMaybeSelfHeal();
                  setIsBuffering(true);
                  if (
                    isSplitAudioMode &&
                    !isAudioHotSwappingRef.current &&
                    audioRef.current &&
                    !audioRef.current.paused
                  ) {
                    audioRef.current.pause();
                  }
                }, 180);
              }}
              onStalled={() => {
                if (!hasStartedPlaybackRef.current) {
                  setIsBuffering(true);
                }
              }}
              onSeeking={() => {
                if (!isAudioHotSwappingRef.current) {
                  setIsBuffering(true);
                }
              }}
              onSeeked={(e) => {
                const vid = e.currentTarget;
                const pendingTarget = pendingDeferredSeekRef.current;
                if (
                  pendingTarget !== null &&
                  (isDeferredSeekSatisfied(vid.currentTime, pendingTarget) ||
                    (deferredSeekAssignedRef.current &&
                      (pendingTarget <= 4 || vid.currentTime > 1.5)))
                ) {
                  pendingDeferredSeekRef.current = null;
                  deferredSeekAssignedRef.current = false;
                }
                if (pendingDeferredSeekRef.current === null) {
                  isSourceTransitioningRef.current = false;
                } else {
                  tryApplyPendingDeferredSeek(vid);
                  return;
                }
                if (isSplitAudioMode) {
                  syncSplitPlayback();
                } else {
                  setIsBuffering(false);
                  setHasFreezeFrame(false);
                  if (vid.paused && !userPausedRef.current) {
                    vid.play().catch(() => {});
                  }
                }
              }}
              onCanPlay={(e) => {
                const vid = e.currentTarget;
                tryApplyPendingDeferredSeek(vid);
                if (
                  pendingDeferredSeekRef.current !== null &&
                  !isDeferredSeekSatisfied(vid.currentTime, pendingDeferredSeekRef.current)
                ) {
                  return;
                }
                if (isSplitAudioMode) {
                  syncSplitPlayback();
                } else {
                  if (isRecoveringFromStallRef.current) {
                    const vAhead = getBufferedAheadSec(vid);
                    const waitedMs = Date.now() - stallStartedAtMsRef.current;
                    if (
                      vAhead < 1.8 &&
                      (vid?.readyState ?? 0) < 4 &&
                      waitedMs < 3000
                    ) {
                      return;
                    }
                    isRecoveringFromStallRef.current = false;
                  }
                  setIsBuffering(false);
                  if (vid?.paused && !userPausedRef.current) {
                    vid.play().catch(() => {});
                  }
                }
              }}
              onCanPlayThrough={(e) => {
                tryApplyPendingDeferredSeek(e.currentTarget);
                if (
                  pendingDeferredSeekRef.current !== null &&
                  !isDeferredSeekSatisfied(
                    e.currentTarget.currentTime,
                    pendingDeferredSeekRef.current,
                  )
                ) {
                  return;
                }
                isRecoveringFromStallRef.current = false;
                if (isSplitAudioMode) {
                  syncSplitPlayback();
                } else {
                  setIsBuffering(false);
                }
              }}
              onPlaying={(e) => {
                tryApplyPendingDeferredSeek(e.currentTarget);
                if (
                  pendingDeferredSeekRef.current !== null &&
                  !isDeferredSeekSatisfied(
                    e.currentTarget.currentTime,
                    pendingDeferredSeekRef.current,
                  )
                ) {
                  return;
                }
                setIsPlaying(true);
                isSourceTransitioningRef.current = false;
                if (isSplitAudioMode) {
                  syncSplitPlayback();
                } else {
                  if (isRecoveringFromStallRef.current) {
                    const vAhead = getBufferedAheadSec(videoRef.current);
                    const waitedMs = Date.now() - stallStartedAtMsRef.current;
                    if (
                      vAhead >= 1.8 ||
                      (videoRef.current?.readyState ?? 0) >= 4 ||
                      waitedMs >= 3000
                    ) {
                      isRecoveringFromStallRef.current = false;
                    }
                  }
                  setIsBuffering(false);
                  setHasStartedPlayback(true);
                  setHasFreezeFrame(false);
                  resetFailoverCountdown();
                }
              }}
              onPlay={() => {
                setIsPlaying(true);
                if (isSplitAudioMode) {
                  syncSplitPlayback();
                }
              }}
              onPause={(e) => {
                if (userPausedRef.current || !isSplitAudioMode) {
                  setIsPlaying(false);
                }
                if (userPausedRef.current && isSplitAudioMode && audioRef.current) {
                  audioRef.current.pause();
                }
                const actualPos = e.currentTarget.currentTime;
                const safePos =
                  actualPos > 1
                    ? actualPos
                    : intendedPositionSecRef.current > 1
                      ? intendedPositionSecRef.current
                      : 0;
                const dur = effectiveDurationSec || e.currentTarget.duration || 0;
                if (safePos > 1) {
                  onProgressRef.current(
                    {
                      mediaId: media.id,
                      mediaName: media.name,
                      mediaType: media.type,
                      poster: media.poster,
                      background: media.background,
                      episodeId: selectedEpisode?.id,
                      episodeLabel: selectedEpisode
                        ? `S${selectedEpisode.season}:E${selectedEpisode.episode} ${selectedEpisode.name}`
                        : undefined,
                      positionSec: safePos,
                      durationSec: dur,
                      updatedAtIso: new Date().toISOString(),
                    },
                    true,
                  );
                }
              }}
              onError={() => {
                setIsBuffering(true);
                switchToNextStream('Video format or server unavailable');
              }}
              onLoadedMetadata={(e) => {
                e.currentTarget.muted = isSplitAudioMode ? true : isMuted;
                e.currentTarget.volume = volume;
                if (audioRef.current) {
                  audioRef.current.muted = isMuted;
                  audioRef.current.volume = volume;
                }
                const dur = e.currentTarget.duration;
                if (Number.isFinite(dur) && dur > 0) {
                  setNativeDurationSec(dur);
                }
                // Apply any deferred seek only once `video.seekable` covers it; otherwise keep latched!
                if (pendingDeferredSeekRef.current !== null && pendingDeferredSeekRef.current > 0) {
                  tryApplyPendingDeferredSeek(e.currentTarget);
                } else {
                  pendingDeferredSeekRef.current = null;
                  isSourceTransitioningRef.current = false;
                }
              }}
              onTimeUpdate={(e) => {
                const vid = e.currentTarget;
                const actualPos = vid.currentTime;
                if (pendingDeferredSeekRef.current !== null) {
                  tryApplyPendingDeferredSeek(vid);
                  if (
                    pendingDeferredSeekRef.current !== null &&
                    !isDeferredSeekSatisfied(actualPos, pendingDeferredSeekRef.current)
                  ) {
                    return;
                  }
                }
                const expectedFloor = intendedPositionSecRef.current;
                if (
                  expectedFloor > 4 &&
                  actualPos < Math.min(3, expectedFloor - 2) &&
                  (isSourceTransitioningRef.current || vid.seeking)
                ) {
                  return;
                }

                if (actualPos >= 0.25 && !vid.seeking) {
                  isSourceTransitioningRef.current = false;
                }

                if (actualPos > 0.08 && !vid.paused) {
                  if (
                    !isSplitAudioMode ||
                    isAudioHotSwappingRef.current ||
                    (audioRef.current && audioRef.current.readyState >= 2 && !isRecoveringFromStallRef.current)
                  ) {
                    setIsBuffering(false);
                    setHasStartedPlayback(true);
                    setHasFreezeFrame(false);
                  }
                }
                if (isSplitAudioMode && !vid.paused && !isAudioHotSwappingRef.current) {
                  syncSplitPlayback();
                }
                const dur = effectiveDurationSec || vid.duration || 0;
                if (scrubPreviewSec === null && pendingSeekTargetRef.current === null) {
                  intendedPositionSecRef.current = actualPos;
                  currentTimeRef.current = actualPos;
                  setCurrentTimeSec(actualPos);
                }
                onProgressRef.current({
                  mediaId: media.id,
                  mediaName: media.name,
                  mediaType: media.type,
                  poster: media.poster,
                  background: media.background,
                  episodeId: selectedEpisode?.id,
                  episodeLabel: selectedEpisode
                    ? `S${selectedEpisode.season}:E${selectedEpisode.episode} ${selectedEpisode.name}`
                    : undefined,
                  positionSec: actualPos,
                  durationSec: dur,
                  updatedAtIso: new Date().toISOString(),
                });
              }}
              onEnded={() => {
                if (nextEpisode && !nextEpisodeDismissed) {
                  advanceToNextEpisode();
                }
              }}
            />
            {/* Freeze-Frame Canvas Overlay: Preserves the last decoded video frame during +10s/-10s seek & timeline scrubbing so the screen never turns black */}
            <canvas
              ref={freezeCanvasRef}
              className={`player-freeze-canvas fit-${aspectMode} ${hasFreezeFrame && isBuffering ? 'visible' : ''}`}
              style={{
                filter: brightness !== 1 ? `brightness(${brightness})` : undefined,
              }}
              aria-hidden="true"
            />
          </>
        )}

        {/* Centered Orbital Buffering Loader & 30-Second Auto-Failover Indicator */}
        {(loadingStreams ||
          (activeStream?.kind === 'direct' && (isBuffering || !hasStartedPlayback))) && (
          <div
            className={`player-buffer-overlay ${hasStartedPlayback || hasFreezeFrame ? 'over-frozen-frame' : ''}`}
          >
            <div className="buffer-orbital-spinner">
              <div className="orbital-ring outer" />
              <div className="orbital-ring inner" />
              <div className="orbital-core" />
            </div>
            <div className="buffer-status-block">
              <span className="buffer-kicker">
                {loadingStreams
                  ? 'FINDING BEST STREAMS…'
                  : hasStartedPlayback
                    ? 'LOADING VIDEO…'
                    : 'STARTING PLAYBACK…'}
              </span>
              {activeStream && (
                <strong className="buffer-stream-title">
                  {formatUserFriendlyQualityBadge(activeStream.qualityBadge, activeStream.kind)} · {activeStream.addonName} ({activeStream.name})
                </strong>
              )}
              {activeStream?.kind === 'direct' && streams.length > 1 && (
                <div className="buffer-failover-row">
                  <span className="buffer-countdown-pill mono">
                    Trying next server in {failoverCountdownSec}s
                  </span>
                  <button
                    type="button"
                    className="buffer-skip-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      switchToNextStream('Switched server');
                    }}
                  >
                    <span>Try Next Server</span>
                    <FastForward size={13} />
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {activeStream?.kind === 'youtube' && activeStream.ytId && (
          <div
            className="youtube-stage-embed"
            onClick={(e) => e.stopPropagation()}
            style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column' }}
          >
            <iframe
              title={activeStream.title}
              src={`https://www.youtube-nocookie.com/embed/${encodeURIComponent(activeStream.ytId)}?autoplay=1&rel=0&modestbranding=1`}
              style={{ width: '100%', height: '100%', border: 'none' }}
              referrerPolicy="no-referrer"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              allowFullScreen
            />
          </div>
        )}

        {!loadingStreams &&
          !activePopover &&
          activeStream?.kind === 'magnet' &&
          activeStream.url && (
          <div className="pause-dossier-overlay" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
              <span className="multi-audio-badge">
                {formatUserFriendlyServerStatus(activeStream.serverStatusBadge) || 'External Torrent App'}
              </span>
              {activeStream.qualityBadge && (
                <span className="quality-tier-badge tier-4k">
                  {formatUserFriendlyQualityBadge(activeStream.qualityBadge, activeStream.kind)}
                </span>
              )}
              {activeStream.audioBadge && (
                <span className="multi-audio-badge">
                  {activeStream.audioBadge}
                </span>
              )}
              {activeStream.sizeLabel && (
                <span className="mono size-pill">{activeStream.sizeLabel}</span>
              )}
            </div>
            <h3 className="pause-film-heading">{media.name}</h3>
            <p className="pause-synopsis" style={{ maxWidth: 640 }}>
              {activeStream.filename || activeStream.title}
            </p>

            <div className="hero-cta-row" style={{ marginTop: 14, flexWrap: 'wrap', gap: 10 }}>
              {streams.some((s) => s.kind === 'direct' && !s.unreachable) && (
                <button
                  type="button"
                  className="primary-amber-btn"
                  onClick={() => {
                    const fastestDirect =
                      streams.find((s) => s.kind === 'direct' && s.isTopResponsive && !s.unreachable) ||
                      streams.find((s) => s.kind === 'direct' && !s.unreachable);
                    if (fastestDirect) {
                      directVideoLoadedUrlRef.current = null;
                      setHasStartedPlayback(false);
                      setActiveStream(fastestDirect);
                    }
                  }}
                >
                  <Play size={16} />
                  <span>Play Direct Server</span>
                </button>
              )}

              <a
                href={activeStream.url}
                className="secondary-outline-btn"
                style={{ textDecoration: 'none' }}
              >
                <ExternalLink size={16} />
                <span>Open in Torrent App</span>
              </a>

              <button
                type="button"
                className="secondary-outline-btn"
                onClick={() => {
                  navigator.clipboard?.writeText(activeStream.url || '').catch(() => {});
                  setCopiedMagnet(true);
                }}
              >
                {copiedMagnet ? <Check size={16} /> : <Copy size={16} />}
                <span>{copiedMagnet ? 'Link Copied' : 'Copy Torrent Link'}</span>
              </button>

              <button
                type="button"
                className="secondary-outline-btn"
                onClick={() => togglePopover('quality')}
              >
                <Layers size={16} />
                <span>Choose Server ({streams.length})</span>
              </button>
            </div>
          </div>
        )}

        {!loadingStreams &&
          !activePopover &&
          (activeStream?.kind === 'external' || !activeStream) && (
          <div className="pause-dossier-overlay" onClick={(e) => e.stopPropagation()}>
            <span className="pause-kicker">
              {activeStream?.kind === 'external'
                ? `Watch on ${activeStream.name}`
                : 'No Stream Found'}
            </span>
            <h3 className="pause-film-heading">{media.name}</h3>
            <p className="pause-synopsis">
              {selectedEpisode?.overview ||
                media.description ||
                'Tap Quality below to pick another server.'}
            </p>

            <div className="hero-cta-row" style={{ marginTop: 12 }}>
              {activeStream?.kind === 'external' && activeStream.externalUrl && (
                <a
                  href={activeStream.externalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="primary-amber-btn"
                  style={{ textDecoration: 'none' }}
                >
                  <ExternalLink size={16} />
                  <span>Open on {activeStream.name}</span>
                </a>
              )}

              <button
                type="button"
                className="secondary-outline-btn"
                onClick={() => togglePopover('quality')}
              >
                <Layers size={16} />
                <span>Choose Server ({streams.length})</span>
              </button>
            </div>
          </div>
        )}

        {/* Subtle Pause Card when paused (and not currently buffering) and no bottom popover is open */}
        {activeStream?.kind === 'direct' &&
          !isPlaying &&
          hasStartedPlayback &&
          !isBuffering &&
          !activePopover &&
          !partyDrawerOpen && (
          <div className="pause-dossier-overlay" onClick={(e) => e.stopPropagation()}>
            <span className="pause-kicker">Paused</span>
            <h3 className="pause-film-heading">{media.name}</h3>
            <p className="pause-synopsis">{selectedEpisode?.overview ?? media.description}</p>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 6 }}>
              <button type="button" className="primary-amber-btn" onClick={togglePlayPause}>
                <Play size={16} />
                <span>Resume</span>
              </button>
              {probedAudioTracks.length > 1 && (
                <button
                  type="button"
                  className="secondary-outline-btn"
                  onClick={() => togglePopover('audio')}
                >
                  <Headphones size={16} />
                  <span>
                    Audio: {activeAudioTrackObj?.langName || 'Multi-Audio'} (
                    {probedAudioTracks.length})
                  </span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Auto-Play Next Episode Countdown Card (Binge Mode for TV Series) */}
        {showNextEpisodeCard && nextEpisode && (
          <div className="next-episode-card-overlay" onClick={(e) => e.stopPropagation()}>
            <div className="next-episode-card-head">
              <span className="pause-kicker">
                Up Next in {remainingEpisodeSec}s
              </span>
              <strong className="next-episode-card-title">
                S{nextEpisode.season}:E{nextEpisode.episode} — {nextEpisode.name}
              </strong>
            </div>
            <div className="next-episode-card-actions">
              <button
                type="button"
                className="primary-amber-btn compact-btn"
                onClick={advanceToNextEpisode}
              >
                <SkipForward size={14} />
                <span>Play Next Now</span>
              </button>
              <button
                type="button"
                className="secondary-outline-btn compact-btn"
                onClick={() => setNextEpisodeDismissed(true)}
              >
                <span>Cancel</span>
              </button>
            </div>
          </div>
        )}

        {/* Custom Styled Subtitle Renderer */}
        {activeStream?.kind === 'direct' && activeSubtitleText && (
          <div
            className="custom-subtitle-layer"
            style={{
              bottom: `${subStyle.bottomOffsetPct}%`,
            }}
          >
            <span
              className="custom-subtitle-box"
              style={{
                fontSize: `${subStyle.fontSizePx}px`,
                color: subStyle.textColor,
                fontWeight: subStyle.bold ? 700 : 500,
                backgroundColor: `rgba(10, 11, 14, ${subStyle.bgOpacity})`,
                textShadow: subStyle.outline
                  ? '0 2px 6px rgba(0,0,0,0.95), 0 0 2px rgba(0,0,0,0.95)'
                  : 'none',
              }}
            >
              {activeSubtitleText}
            </span>
          </div>
        )}
      </div>

      {/* Bottom Transport Deck with Upward Popover Dropdown Menus */}
      <footer
        className={`player-bottom-deck ${showControlsHud && !isScreenLocked && !isMiniPlayer ? 'visible' : 'hidden'}`}
        onClick={(e) => {
          e.stopPropagation();
          resetHudTimer();
        }}
        onTouchStart={resetHudTimer}
      >
        {/* Upward Floating Dropdown Popover */}
        {activePopover && (
          <div className="bottom-popover-panel">
            <div className="bottom-popover-header">
              <div className="bottom-popover-title">
                {activePopover === 'quality' && (
                  <>
                    <Layers size={16} />
                    <span>
                      Video Quality &amp; Servers ({streams.length})
                      {loadingMoreProviders ? ' · Finding more servers…' : ''}
                    </span>
                  </>
                )}
                {activePopover === 'audio' && (
                  <>
                    <Headphones size={16} />
                    <span>
                      Audio Language ({probedAudioTracks.length || 1})
                    </span>
                  </>
                )}
                {activePopover === 'subtitles' && (
                  <>
                    <Captions size={16} />
                    <span>Subtitles ({subtitleTracks.length})</span>
                  </>
                )}
                {activePopover === 'speed' && (
                  <>
                    <Gauge size={16} />
                    <span>Playback Speed ({playbackSpeed}x)</span>
                  </>
                )}
                {activePopover === 'crop' && (
                  <>
                    <Crop size={16} />
                    <span>Screen Fit ({currentCropLabel})</span>
                  </>
                )}
                {activePopover === 'episodes' && (
                  <>
                    <Tv size={16} />
                    <span>Episodes ({media.videos.length})</span>
                  </>
                )}
                {activePopover === 'bookmarks' && (
                  <>
                    <Bookmark size={16} />
                    <span>Scene Bookmarks ({sceneBookmarks.length})</span>
                  </>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {activePopover === 'quality' && (
                  <button
                    type="button"
                    className="mini-refresh-btn"
                    disabled={loadingStreams || loadingMoreProviders}
                    onClick={() => {
                      resetStreamAndServerHealthCaches(activeVideoId);
                      failedStreamIdsRef.current.clear();
                      setStreams([]);
                      setSelectedProviderCategory('all');
                      forceFreshServerRecheckRef.current = true;
                      setServerRecheckNonce((n) => n + 1);
                      setFailoverToast('Refreshing all servers…');
                    }}
                    title="Refresh and re-check all servers from scratch"
                  >
                    <RefreshCw
                      size={12}
                      style={{ marginRight: 5, verticalAlign: 'middle' }}
                      className={loadingStreams || loadingMoreProviders ? 'spin-icon' : ''}
                    />
                    {loadingStreams || loadingMoreProviders
                      ? 'Checking…'
                      : 'Refresh Servers'}
                  </button>
                )}
                <button
                  type="button"
                  className="player-icon-btn small"
                  onClick={() => setActivePopover(null)}
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            {/* 1. QUALITY / STREAMS DROPDOWN (Categorized by Provider & Sorted by Quality + Multi-Audio) */}
            {activePopover === 'quality' && (
              <div className="bottom-popover-body">
                {providerCategories.length > 1 && (
                  <div
                    className="button-strip compact provider-category-tabs"
                    style={{ flexWrap: 'wrap', marginBottom: 8 }}
                  >
                    {providerCategories.map((cat) => (
                      <button
                        key={cat.id}
                        type="button"
                        className={
                          effectiveProviderCategory === cat.id ? 'active-chip-btn' : ''
                        }
                        onClick={() => setSelectedProviderCategory(cat.id)}
                      >
                        {cat.label} ({cat.count})
                      </button>
                    ))}
                  </div>
                )}
                <div className="popover-list-scroll">
                  {filteredStreamsByProvider.length === 0 ? (
                    <p className="drawer-help-copy">
                      {loadingStreams
                        ? 'Finding available streams…'
                        : 'No streams available for this title right now.'}
                    </p>
                  ) : (
                    filteredStreamsByProvider.map((stream) => {
                      const isSelected = activeStream?.id === stream.id;
                      const providerLabel = getStreamProviderCategory(stream);
                      const tierClass =
                        (stream.qualityScore ?? 0) >= 2160
                          ? 'tier-4k'
                          : (stream.qualityScore ?? 0) >= 1080
                            ? 'tier-1080p'
                            : (stream.qualityScore ?? 0) >= 720
                              ? 'tier-720p'
                              : 'tier-sd';
                      return (
                        <button
                          key={stream.id}
                          ref={isSelected ? selectedStreamRowRef : undefined}
                          type="button"
                          className={`popover-option-row ${isSelected ? 'selected' : ''}`}
                          style={{ opacity: stream.unreachable ? 0.55 : 1 }}
                          onClick={() => {
                            if (stream.kind === 'external' && stream.externalUrl) {
                              window.open(stream.externalUrl, '_blank', 'noopener,noreferrer');
                              return;
                            }
                            userManuallySelectedStreamRef.current = true;
                            userClickedQualityRowRef.current = true;
                            const clickedIsNoSeek = isNoSeekStream(stream);
                            const prevPosSec = Math.max(
                              0,
                              Math.floor(
                                Math.max(intendedPositionSecRef.current, currentTimeRef.current),
                              ),
                            );
                            const resumeAtSec = clickedIsNoSeek ? 0 : prevPosSec;
                            if (clickedIsNoSeek && prevPosSec > 15) {
                              setFailoverToast(
                                'Playing from 00:00 (this stream does not support seeking)',
                              );
                            }
                            clearPendingTransitionTimers();
                            intendedPositionSecRef.current = resumeAtSec;
                            pendingDeferredSeekRef.current = resumeAtSec > 0 ? resumeAtSec : null;
                            pendingDeferredSeekSetAtMsRef.current = resumeAtSec > 0 ? Date.now() : 0;
                            deferredSeekAssignedRef.current = false;
                            isSeekingSplitRef.current = false;
                            isSourceTransitioningRef.current = true;
                            isRecoveringFromStallRef.current = false;
                            isAudioHotSwappingRef.current = false;
                            recentStallEventsRef.current = [];
                            streamStartOffsetRef.current = resumeAtSec;
                            currentTimeRef.current = resumeAtSec;
                            setStreamStartOffsetSec(resumeAtSec);
                            setCurrentTimeSec(resumeAtSec);
                            resetFailoverCountdown();
                            if (activeStream?.id === stream.id) {
                              directVideoLoadedUrlRef.current = null;
                              setStreamRefreshNonce((n) => n + 1);
                            } else {
                              setHasStartedPlayback(false);
                              setActiveStream(stream);
                            }
                            setActivePopover(null);
                          }}
                        >
                          <div className="popover-option-main">
                            <div className="popover-option-title-line">
                              <span className={`quality-tier-badge ${tierClass}`}>
                                {formatUserFriendlyQualityBadge(stream.qualityBadge, stream.kind)}
                              </span>
                              {stream.audioBadge && (
                                <span className="multi-audio-badge">
                                  {stream.audioBadge}
                                </span>
                              )}
                              {formatUserFriendlyServerStatus(stream.serverStatusBadge, stream.ttfbMs) && (
                                <span
                                  className={`server-ping-badge mono ${stream.unreachable ? 'offline' : 'online'}`}
                                >
                                  {formatUserFriendlyServerStatus(stream.serverStatusBadge, stream.ttfbMs)}
                                </span>
                              )}
                              <strong>{stream.name}</strong>
                              {stream.sizeLabel && (
                                <span className="mono size-pill">{stream.sizeLabel}</span>
                              )}
                              <span className="addon-origin-tag">{providerLabel}</span>
                            </div>
                            <span className="popover-option-sub">{stream.title}</span>
                          </div>
                          {isSelected && <Check size={16} className="selected-check" />}
                        </button>
                      );
                    })
                  )}
                </div>

                {externalLaunch.allowed && (
                  <>
                    <div className="popover-divider" />
                    <div className="popover-footer-tools">
                      <div className="external-handoff-inline">
                        <div className="button-strip compact">
                          {(['mpv', 'vlc', 'iina'] as ExternalPlayerKind[]).map((kind) => (
                            <button
                              key={kind}
                              type="button"
                              className={externalPlayer === kind ? 'active-chip-btn' : ''}
                              onClick={() => setExternalPlayer(kind)}
                            >
                              {kind.toUpperCase()}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          className="secondary-outline-btn compact-btn"
                          onClick={() => {
                            navigator.clipboard?.writeText(externalLaunch.commandPreview);
                            setCopiedExternalCmd(true);
                            setTimeout(() => setCopiedExternalCmd(false), 1800);
                          }}
                        >
                          {copiedExternalCmd ? <Check size={14} /> : <Copy size={14} />}
                          <span>
                            {copiedExternalCmd
                              ? 'Copied'
                              : `Copy for ${externalPlayer.toUpperCase()}`}
                          </span>
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* 2. AUDIO LANGUAGE / TRACK DROPDOWN (Sorted: Hindi -> English -> Other Languages) */}
            {activePopover === 'audio' && (
              <div className="bottom-popover-body">
                <div className="popover-list-scroll">
                  {probedAudioTracks.length > 0 ? (
                    probedAudioTracks.map((track) => {
                      const isSelected = selectedAudioTrackIndex === track.audioIndex;
                      const langPrio = getAudioTrackLanguagePriority(track);
                      const badgeTier =
                        langPrio === 0
                          ? 'tier-4k'
                          : langPrio === 1
                            ? 'tier-1080p'
                            : 'tier-720p';
                      return (
                        <button
                          key={track.audioIndex}
                          type="button"
                          className={`popover-option-row ${isSelected ? 'selected' : ''}`}
                          onClick={() => {
                            handleSelectAudioTrack(track.audioIndex);
                            setActivePopover(null);
                          }}
                        >
                          <div className="popover-option-main">
                            <div className="popover-option-title-line">
                              <span className={`quality-tier-badge ${badgeTier}`}>
                                {langPrio === 0
                                  ? 'HINDI'
                                  : langPrio === 1
                                    ? 'ENGLISH'
                                    : track.langCode.toUpperCase()}
                              </span>
                              <strong>
                                {track.langName} (Audio {track.audioIndex + 1})
                              </strong>
                              <span className="mono size-pill">
                                {formatUserFriendlyAudioSpec(track.codec, track.channels)}
                              </span>
                            </div>
                            <span className="popover-option-sub">
                              {track.title ? `${track.title} · ` : ''}Clear Voice &amp; Sound
                            </span>
                          </div>
                          {isSelected && <Check size={16} className="selected-check" />}
                        </button>
                      );
                    })
                  ) : (
                    <div className="popover-grid-options">
                      {[
                        { idx: 0, label: 'Audio 1 (Hindi / Main)' },
                        { idx: 1, label: 'Audio 2 (English / Second)' },
                        { idx: 2, label: 'Audio 3 (Other Language)' },
                        { idx: 3, label: 'Audio 4 (Alternate)' },
                      ].map(({ idx, label }) => (
                        <button
                          key={idx}
                          type="button"
                          className={`popover-option-row ${selectedAudioTrackIndex === idx ? 'selected' : ''}`}
                          onClick={() => {
                            handleSelectAudioTrack(idx);
                            setActivePopover(null);
                          }}
                        >
                          <strong>{label}</strong>
                          {selectedAudioTrackIndex === idx && (
                            <Check size={15} className="selected-check" />
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="popover-divider" />
                <label className="drawer-control-row" style={{ cursor: 'pointer' }}>
                  <span>
                    <Sparkles size={13} style={{ marginRight: 6, color: '#F5B041' }} />
                    Fix Missing Voice / Audio (Recommended)
                  </span>
                  <input
                    type="checkbox"
                    checked={useFfmpegAudioEngine}
                    onChange={(e) => {
                      const nextOffset = Math.max(0, Math.floor(currentTimeSec));
                      streamStartOffsetRef.current = nextOffset;
                      setStreamStartOffsetSec(nextOffset);
                      setUseFfmpegAudioEngine(e.target.checked);
                    }}
                  />
                </label>
              </div>
            )}

            {/* 3. SUBTITLES DROPDOWN */}
            {activePopover === 'subtitles' && (
              <div className="bottom-popover-body">
                <div className="popover-list-scroll" style={{ maxHeight: 190 }}>
                  <button
                    type="button"
                    className={`popover-option-row ${!subStyle.enabled || !selectedSubtitleTrackId ? 'selected' : ''}`}
                    onClick={() => {
                      setSubStyle((s) => ({ ...s, enabled: false }));
                    }}
                  >
                    <strong>Subtitles Off</strong>
                    {(!subStyle.enabled || !selectedSubtitleTrackId) && (
                      <Check size={16} className="selected-check" />
                    )}
                  </button>

                  {subtitleTracks.map((t) => {
                    const isSelected = subStyle.enabled && selectedSubtitleTrackId === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        className={`popover-option-row ${isSelected ? 'selected' : ''}`}
                        onClick={() => {
                          setSelectedSubtitleTrackId(t.id);
                          setSubStyle((s) => ({ ...s, enabled: true }));
                        }}
                      >
                        <div className="popover-option-main">
                          <div className="popover-option-title-line">
                            <span className="quality-tier-badge tier-720p">
                              {t.lang.toUpperCase()}
                            </span>
                            <strong>{t.label}</strong>
                          </div>
                          <span className="popover-option-sub">{t.addonName}</span>
                        </div>
                        {isSelected && <Check size={16} className="selected-check" />}
                      </button>
                    );
                  })}
                </div>

                {loadingSubtitleTrack && (
                  <span className="mono" style={{ fontSize: 11.5, color: '#F5B041' }}>
                    Loading subtitles…
                  </span>
                )}

                <div className="popover-divider" />

                <div className="subtitle-quick-controls">
                  <div className="drawer-control-row">
                    <span>
                      Subtitle Sync:{' '}
                      {subStyle.delayMs === 0
                        ? 'On Time'
                        : `${subStyle.delayMs > 0 ? '+' : ''}${(subStyle.delayMs / 1000).toFixed(2)}s`}
                    </span>
                    <div className="button-strip compact">
                      <button
                        type="button"
                        onClick={() => setSubStyle((s) => ({ ...s, delayMs: s.delayMs - 250 }))}
                      >
                        -0.25s
                      </button>
                      <button
                        type="button"
                        onClick={() => setSubStyle((s) => ({ ...s, delayMs: 0 }))}
                      >
                        Reset
                      </button>
                      <button
                        type="button"
                        onClick={() => setSubStyle((s) => ({ ...s, delayMs: s.delayMs + 250 }))}
                      >
                        +0.25s
                      </button>
                    </div>
                  </div>

                  <div className="drawer-control-row">
                    <span>Text Size ({subStyle.fontSizePx}px) &amp; Color</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <input
                        type="range"
                        min={16}
                        max={38}
                        value={subStyle.fontSizePx}
                        onChange={(e) =>
                          setSubStyle((s) => ({ ...s, fontSizePx: Number(e.target.value) }))
                        }
                        style={{ width: 90, accentColor: '#F5B041' }}
                      />
                      <div className="swatch-row" style={{ marginTop: 0 }}>
                        {SUBTITLE_SWATCHES.map((sw) => (
                          <button
                            key={sw.hex}
                            type="button"
                            className={`color-swatch ${subStyle.textColor === sw.hex ? 'selected' : ''}`}
                            style={{ backgroundColor: sw.hex, width: 20, height: 20 }}
                            title={sw.label}
                            onClick={() => setSubStyle((s) => ({ ...s, textColor: sw.hex }))}
                          />
                        ))}
                      </div>
                    </div>
                  </div>

                  <label className="drawer-control-row" style={{ cursor: 'pointer' }}>
                    <span>Hide sound descriptions ([music], ♪)</span>
                    <input
                      type="checkbox"
                      checked={subStyle.stripSdh}
                      onChange={(e) =>
                        setSubStyle((s) => ({ ...s, stripSdh: e.target.checked }))
                      }
                    />
                  </label>
                </div>

                {parsedCues.length > 0 && (
                  <details className="autosync-details">
                    <summary className="mono" style={{ fontSize: 11.5, cursor: 'pointer' }}>
                      Sync Subtitles (Tap the line currently being spoken)
                    </summary>
                    <div className="autosync-cue-list" style={{ marginTop: 8, maxHeight: 120 }}>
                      {parsedCues.slice(0, 40).map((cue) => (
                        <button
                          key={cue.id}
                          type="button"
                          className="autosync-cue-item"
                          onClick={() => {
                            const newDelay = computeAutoSyncDelayMs(
                              cue.startMs,
                              currentTimeSec * 1000,
                            );
                            setSubStyle((s) => ({ ...s, delayMs: newDelay }));
                          }}
                        >
                          <span className="mono cue-time">{formatTimecode(cue.startMs / 1000)}</span>
                          <span className="cue-text">{cue.text}</span>
                        </button>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            )}

            {/* 4. SPEED DROPDOWN */}
            {activePopover === 'speed' && (
              <div className="bottom-popover-body">
                <div className="popover-grid-options">
                  {SPEED_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`popover-option-row ${playbackSpeed === opt.value ? 'selected' : ''}`}
                      onClick={() => {
                        changeSpeed(opt.value);
                        setActivePopover(null);
                      }}
                    >
                      <strong>{opt.label}</strong>
                      {playbackSpeed === opt.value && (
                        <Check size={16} className="selected-check" />
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* 5. CROP / ASPECT RATIO DROPDOWN */}
            {activePopover === 'crop' && (
              <div className="bottom-popover-body">
                <div className="popover-list-scroll">
                  {CROP_OPTIONS.map((opt) => (
                    <button
                      key={opt.mode}
                      type="button"
                      className={`popover-option-row ${aspectMode === opt.mode ? 'selected' : ''}`}
                      onClick={() => {
                        setAspectMode(opt.mode);
                        setActivePopover(null);
                      }}
                    >
                      <div className="popover-option-main">
                        <strong>{opt.label}</strong>
                        <span className="popover-option-sub">{opt.desc}</span>
                      </div>
                      {aspectMode === opt.mode && <Check size={16} className="selected-check" />}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* 6. SERIES EPISODES DROPDOWN */}
            {activePopover === 'episodes' && (
              <div className="bottom-popover-body">
                {availableSeasons.length > 1 && (
                  <div className="button-strip compact" style={{ flexWrap: 'wrap' }}>
                    {availableSeasons.map((sNum) => (
                      <button
                        key={sNum}
                        type="button"
                        className={episodeSeasonFilter === sNum ? 'active-chip-btn' : ''}
                        onClick={() => setEpisodeSeasonFilter(sNum)}
                      >
                        Season {sNum}
                      </button>
                    ))}
                  </div>
                )}
                <div className="popover-list-scroll">
                  {media.videos
                    .filter((ep) => ep.season === episodeSeasonFilter)
                    .map((ep) => {
                      const isCurrent = selectedEpisode?.id === ep.id;
                      return (
                        <button
                          key={ep.id}
                          type="button"
                          className={`popover-option-row ${isCurrent ? 'selected' : ''}`}
                          onClick={() => {
                            switchToEpisode(ep, 'Switched Episode');
                          }}
                        >
                          <div className="popover-option-main">
                            <strong>
                              S{ep.season}:E{ep.episode} — {ep.name}
                            </strong>
                            {ep.overview && (
                              <span className="popover-option-sub">{ep.overview}</span>
                            )}
                          </div>
                          {isCurrent && <Check size={16} className="selected-check" />}
                        </button>
                      );
                    })}
                </div>
              </div>
            )}

            {/* 7. SCENE TIMESTAMP BOOKMARKS DROPDOWN */}
            {activePopover === 'bookmarks' && (
              <div className="bottom-popover-body">
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input
                    type="text"
                    className="directory-search-input"
                    style={{ flex: 1, padding: '7px 11px', fontSize: 12.5 }}
                    placeholder={`Bookmark note @ ${formatTimecode(currentTimeSec)}…`}
                    value={bookmarkNoteInput}
                    onChange={(e) => setBookmarkNoteInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addSceneBookmark();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="primary-amber-btn compact-btn"
                    onClick={() => addSceneBookmark()}
                  >
                    <Bookmark size={14} />
                    <span>+ Save ({formatTimecode(currentTimeSec)})</span>
                  </button>
                </div>

                <div className="popover-list-scroll">
                  {sceneBookmarks.length === 0 ? (
                    <p className="drawer-help-copy">
                      No bookmarked scenes yet. Click + Save above to bookmark your favorite moments.
                    </p>
                  ) : (
                    sceneBookmarks.map((bm) => (
                      <div key={bm.id} className="popover-option-row">
                        <div
                          className="popover-option-main"
                          style={{ cursor: 'pointer' }}
                          onClick={() => {
                            seekTo(bm.timeSec);
                            setActivePopover(null);
                          }}
                        >
                          <div className="popover-option-title-line">
                            <span className="quality-tier-badge tier-1080p mono">
                              {formatTimecode(bm.timeSec)}
                            </span>
                            <strong>{bm.label}</strong>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="player-icon-btn small"
                          onClick={(e) => {
                            e.stopPropagation();
                            removeSceneBookmark(bm.id);
                          }}
                          title="Delete Bookmark"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Timeline Scrubber */}
        <div className="timeline-scrub-row">
          <span className="mono timecode-readout">
            {formatTimecode(scrubPreviewSec ?? currentTimeSec)}
          </span>
          <input
            type="range"
            className="timeline-slider"
            min={0}
            max={Math.max(1, effectiveDurationSec || 7200)}
            step={1}
            value={scrubPreviewSec ?? currentTimeSec}
            disabled={activeStream?.kind !== 'direct'}
            onChange={(e) => handleTimelineSliderChange(Number(e.target.value))}
          />
          <span className="mono timecode-readout">{formatTimecode(effectiveDurationSec)}</span>
        </div>

        {/* Bottom Transport Bar with Unified Popover Dropdown Buttons + Quick Resolution Cycle + Fullscreen */}
        <div className="transport-controls-row">
          <div className="transport-left">
            <button
              type="button"
              className="player-icon-btn play-main-btn"
              onClick={togglePlayPause}
              disabled={activeStream?.kind !== 'direct'}
              title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
            >
              {isPlaying ? <Pause size={22} /> : <Play size={22} />}
            </button>
            <button
              type="button"
              className="player-icon-btn"
              onClick={() => triggerZoneSeek('left')}
              disabled={activeStream?.kind !== 'direct'}
              title="Rewind 10s (← or Double-Click Left)"
            >
              <Rewind size={18} />
            </button>
            <button
              type="button"
              className="player-icon-btn"
              onClick={() => triggerZoneSeek('right')}
              disabled={activeStream?.kind !== 'direct'}
              title="Forward 10s (→ or Double-Click Right)"
            >
              <FastForward size={18} />
            </button>

            <div className="volume-cluster">
              <button
                type="button"
                className="player-icon-btn"
                onClick={() => {
                  const next = !isMuted;
                  setIsMuted(next);
                  if (isSplitAudioMode) {
                    if (videoRef.current) videoRef.current.muted = true;
                    if (audioRef.current) audioRef.current.muted = next;
                  } else if (videoRef.current) {
                    videoRef.current.muted = next;
                  }
                  showGestureHudBanner('volume', next ? 0 : volume * 100);
                }}
                title="Mute / Unmute (M · Right Vertical Drag or Scroll)"
              >
                {isMuted || volume === 0 ? <VolumeX size={18} /> : <Volume2 size={18} />}
              </button>
              <input
                type="range"
                className="volume-slider"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={(e) => {
                  applyVolumeLevel(Number(e.target.value), true);
                }}
              />
            </div>

            <div className="brightness-cluster">
              <button
                type="button"
                className="player-icon-btn"
                onClick={() => applyBrightnessLevel(1, true)}
                title={`Brightness ${Math.round(brightness * 100)}% (Click to Reset · Left Vertical Drag or Scroll · Shift+↑/↓)`}
                aria-label="Reset Brightness"
              >
                <Sun size={17} />
              </button>
              <input
                type="range"
                className="brightness-slider"
                min={0.2}
                max={1.5}
                step={0.05}
                value={brightness}
                aria-label="Video Brightness"
                onChange={(e) => {
                  applyBrightnessLevel(Number(e.target.value), true);
                }}
              />
            </div>

            {/* Night Dialogue Audio Boost Button (100% -> 150% -> 200%) */}
            <button
              type="button"
              className={`bottom-dropdown-btn ${audioBoostPct > 100 ? 'active' : ''}`}
              onClick={cycleAudioBoost}
              title="Night Mode / Dialogue Audio Boost (Cycles 100% -> 150% -> 200%)"
            >
              <Zap size={14} />
              <span className="mono">{audioBoostPct}%</span>
            </button>

            {/* Fixed-Slot Prev Ep & Next Ep Buttons: always rendered side-by-side on TV Series so Next Ep never shifts under the cursor! */}
            {media.type === 'series' && sortedSeriesEpisodes.length > 1 && (
              <>
                <button
                  type="button"
                  className="bottom-dropdown-btn"
                  onClick={goToPreviousEpisode}
                  disabled={!prevEpisode}
                  title={
                    prevEpisode
                      ? `Play Previous Episode: S${prevEpisode.season}:E${prevEpisode.episode} — ${prevEpisode.name}`
                      : 'First Episode'
                  }
                >
                  <SkipBack size={14} />
                  <span>Prev Ep</span>
                </button>

                <button
                  type="button"
                  className="bottom-dropdown-btn"
                  onClick={advanceToNextEpisode}
                  disabled={!nextEpisode}
                  title={
                    nextEpisode
                      ? `Play Next Episode: S${nextEpisode.season}:E${nextEpisode.episode} — ${nextEpisode.name}`
                      : 'Last Episode'
                  }
                >
                  <SkipForward size={14} />
                  <span>Next Ep</span>
                </button>
              </>
            )}
          </div>

          {/* Right Bottom Control Deck: Dropdown Triggers + Quick Resolution Cycle + Fullscreen */}
          <div className="transport-right">
            {/* Scene Timestamp Bookmarks Dropdown Button */}
            <button
              type="button"
              className={`bottom-dropdown-btn ${activePopover === 'bookmarks' ? 'active' : ''}`}
              onClick={() => togglePopover('bookmarks')}
              title="Scene Timestamp Bookmarks"
            >
              <Bookmark size={14} />
              <span>
                Scenes{sceneBookmarks.length > 0 ? ` (${sceneBookmarks.length})` : ''}
              </span>
              <ChevronUp size={13} className="chevron-icon" />
            </button>
            {/* Series Episodes Dropdown Button */}
            {media.videos.length > 0 && (
              <button
                type="button"
                className={`bottom-dropdown-btn ${activePopover === 'episodes' ? 'active' : ''}`}
                onClick={() => togglePopover('episodes')}
                title="Choose Episode"
              >
                <Tv size={15} />
                <span>
                  {selectedEpisode
                    ? `S${selectedEpisode.season}:E${selectedEpisode.episode}`
                    : 'Episodes'}
                </span>
                <ChevronUp size={13} className="chevron-icon" />
              </button>
            )}

            {/* Quality & Streams Dropdown Button (Sorted by Quality & Multi-Audio) */}
            <button
              type="button"
              className={`bottom-dropdown-btn ${activePopover === 'quality' ? 'active' : ''}`}
              onClick={() => togglePopover('quality')}
              title="Stream Quality & Sources (Sorted by Quality & Multi-Audio)"
            >
              <Layers size={15} />
              <span>
                {activeStream?.qualityBadge
                  ? formatUserFriendlyQualityBadge(activeStream.qualityBadge, activeStream.kind)
                  : 'Quality'}{' '}
                · {streams.length}
              </span>
              <ChevronUp size={13} className="chevron-icon" />
            </button>

            {/* Audio Language Dropdown Button */}
            <button
              type="button"
              className={`bottom-dropdown-btn ${activePopover === 'audio' ? 'active' : ''}`}
              onClick={() => togglePopover('audio')}
              title="Change Audio Language / Track"
            >
              <Headphones size={15} />
              <span>
                {probingAudio
                  ? 'Loading…'
                  : activeAudioTrackObj
                    ? activeAudioTrackObj.langName
                    : 'Audio'}
                {probedAudioTracks.length > 1 ? ` (${probedAudioTracks.length})` : ''}
              </span>
              <ChevronUp size={13} className="chevron-icon" />
            </button>

            {/* Subtitles Dropdown Button */}
            <button
              type="button"
              className={`bottom-dropdown-btn ${activePopover === 'subtitles' ? 'active' : ''}`}
              onClick={() => togglePopover('subtitles')}
              title="Subtitles & Sync"
            >
              <Captions size={15} />
              <span>
                {subStyle.enabled && currentSubtitleTrack
                  ? currentSubtitleTrack.lang.toUpperCase()
                  : 'Subs'}
              </span>
              <ChevronUp size={13} className="chevron-icon" />
            </button>

            {/* Playback Speed Dropdown Button */}
            <button
              type="button"
              className={`bottom-dropdown-btn ${activePopover === 'speed' ? 'active' : ''}`}
              onClick={() => togglePopover('speed')}
              title="Playback Speed"
            >
              <Gauge size={15} />
              <span className="mono">{playbackSpeed}x</span>
              <ChevronUp size={13} className="chevron-icon" />
            </button>

            {/* Aspect Ratio / Cropping Dropdown Button */}
            <button
              type="button"
              className={`bottom-dropdown-btn ${activePopover === 'crop' ? 'active' : ''}`}
              onClick={() => togglePopover('crop')}
              title={`Video Aspect Ratio & Cropping (${currentCropLabel})`}
            >
              <Crop size={15} />
              <span className="mono">{currentCropShortLabel}</span>
              <ChevronUp size={13} className="chevron-icon" />
            </button>

            {/* Compact Square Quick Crop / Aspect Ratio Cycle Button (Click to step through resolutions sequentially) */}
            <button
              type="button"
              className="player-icon-btn quick-ratio-cycle-btn"
              onClick={cycleNextAspectRatio}
              title={`Quick Crop / Aspect Ratio (${currentCropShortLabel} — ${Math.max(1, currentCropIndex + 1)}/${CROP_OPTIONS.length}) · Click for next ratio (R)`}
              aria-label="Quick Aspect Ratio Cycle"
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="5" width="18" height="14" rx="2.5" />
                <path d="M7 9h3M7 9v3M17 15h-3M17 15v-3" />
              </svg>
            </button>

            {/* Fullscreen Toggle Button */}
            <button
              type="button"
              className="player-icon-btn fullscreen-btn"
              onClick={toggleFullscreen}
              title={isFullscreen ? 'Exit Fullscreen (F)' : 'Fullscreen (F)'}
            >
              {isFullscreen ? <Minimize2 size={19} /> : <Maximize2 size={19} />}
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
};
