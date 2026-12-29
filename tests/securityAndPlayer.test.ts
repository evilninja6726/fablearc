import { describe, expect, it } from 'vitest';
import {
  buildSafeExternalPlayerCommand,
  sanitizeDownloadFilename,
  validateAddonOrStreamUrl,
  verifyArtifactSha256,
} from '../src/security/securityGuards';
import {
  computeAutoSyncDelayMs,
  DEFAULT_SUBTITLE_STYLE,
  findActiveCue,
  parseSubtitles,
} from '../src/player/subtitleEngine';
import {
  addonSupportsResource,
  applyCachedServerHealth,
  buildP2pMagnetUri,
  buildStreamingCatalogsManifestUrl,
  canBrowserPlayAudioCodecNatively,
  DEFAULT_ABYSSUS_MANIFEST_URL,
  DEFAULT_BOOTSTRAP_MANIFEST_URLS,
  DEFAULT_DESIFLIX_MANIFEST_URL,
  DEFAULT_ONECLICKSTREAM_MANIFEST_URL,
  DEFAULT_PENGUPLAY_MANIFEST_URL,
  DEFAULT_PLAVIO_MANIFEST_URL,
  extractStreamQualityInfo,
  getStreamProviderCategory,
  getStreamProviderGroupRank,
  isDirectCorsFastPathUrl,
  isDiscordOrPromoSpam,
  isOfflineStream,
  markStreamOfflineInCache,
  normalizeManifestUrl,
  normalizeStremioMeta,
  parseStreamingCatalogsConfig,
  ProbedAudioTrack,
  sortAudioTracksByLanguagePriority,
  sortStreamsByDecreasingQuality,
  StremioAddonManifest,
  StremioMediaItem,
  StremioStreamItem,
  stripStreamOnlyProviderCatalogs,
  upgradeLegacyDefaultAddonUrl,
} from '../src/addons/stremioProtocol';
import {
  detectConceptClustersForText,
  parseNaturalLanguageSuggestionQuery,
  rankSimilarMediaItems,
  scoreCandidatesForSuggestionPrompt,
} from '../src/intelligence/recommendationEngine';
import {
  canVideoSeekImmediatelyTo,
  STREAM_FAILOVER_TIMEOUT_SEC,
} from '../src/components/CinemaPlayerModal';

describe('streamZ Security Boundaries', () => {
  it('blocks loopback, cloud metadata, and private LAN SSRF targets', () => {
    expect(validateAddonOrStreamUrl('http://127.0.0.1:8080/api').allowed).toBe(false);
    expect(validateAddonOrStreamUrl('https://localhost:3000/manifest.json').allowed).toBe(false);
    expect(validateAddonOrStreamUrl('https://[::1]/manifest.json').allowed).toBe(false);
    expect(validateAddonOrStreamUrl('http://169.254.169.254/latest/meta-data/').allowed).toBe(false);
    expect(validateAddonOrStreamUrl('https://192.168.1.50/manifest.json').allowed).toBe(false);
    expect(validateAddonOrStreamUrl('https://10.0.0.1/manifest.json').allowed).toBe(false);
    expect(validateAddonOrStreamUrl('https://0x7f000001/manifest.json').allowed).toBe(false);
  });

  it('permits verified HTTPS addon endpoints and opt-in LAN media servers', () => {
    const cinemeta = validateAddonOrStreamUrl('https://v3-cinemeta.strem.io/manifest.json');
    expect(cinemeta.allowed).toBe(true);

    const streamingCatalogs = validateAddonOrStreamUrl(
      'https://7a82163c306e-stremio-netflix-catalog-addon.baby-beamup.club/manifest.json',
    );
    expect(streamingCatalogs.allowed).toBe(true);

    const lanBlockedByDefault = validateAddonOrStreamUrl('http://192.168.1.50:8096/Items');
    expect(lanBlockedByDefault.allowed).toBe(false);

    const lanExplicitlyPermitted = validateAddonOrStreamUrl('http://192.168.1.50:8096/Items', {
      requireHttps: false,
      allowExplicitLanMediaServer: true,
    });
    expect(lanExplicitlyPermitted.allowed).toBe(true);
  });

  it('blocks file:// and custom OS protocol handlers in ExternalPlayer launch', () => {
    const fileAttempt = buildSafeExternalPlayerCommand(
      'mpv',
      'file:///System/Applications/Calculator.app',
      'Malicious Stream',
    );
    expect(fileAttempt.allowed).toBe(false);

    const validAttempt = buildSafeExternalPlayerCommand(
      'mpv',
      'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
      'Doctor Sleep',
    );
    expect(validAttempt.allowed).toBe(true);
    expect(validAttempt.argv).toEqual([
      'mpv',
      '--no-config',
      '--force-media-title=Doctor Sleep',
      '--',
      'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
    ]);
  });

  it('neutralizes path traversal and reserved filenames in downloads', () => {
    expect(sanitizeDownloadFilename('../../.ssh/authorized_keys')).toBe('authorized_keys');
    expect(sanitizeDownloadFilename('..\\..\\Windows\\System32\\cmd.exe')).toBe('cmd.exe');
    expect(sanitizeDownloadFilename('CON.txt')).toBe('streamz-media.mp4');
    expect(sanitizeDownloadFilename('Movie_1080p.mp4')).toBe('Movie_1080p.mp4');
  });

  it('verifies artifact SHA-256 digests via WebCrypto', async () => {
    const sample = 'streamZ-release-1.0.0-manifest';
    const first = await verifyArtifactSha256(sample, '0000');
    expect(first.verified).toBe(false);

    const second = await verifyArtifactSha256(sample, first.actualHex);
    expect(second.verified).toBe(true);
  });
});

describe('Default Addons & Decreasing Stream Quality Sorting', () => {
  it('pre-configures all 7 requested default Stremio addons', () => {
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(
      'https://aiometadata.elfhosted.com/stremio/manifest.json',
    );
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(
      'https://addon.notorrent2.workers.dev/manifest.json',
    );
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(DEFAULT_PENGUPLAY_MANIFEST_URL);
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(DEFAULT_PLAVIO_MANIFEST_URL);
    expect(DEFAULT_PLAVIO_MANIFEST_URL).toContain('https://hd.plavio.site/c/');
    expect(isDirectCorsFastPathUrl(DEFAULT_PLAVIO_MANIFEST_URL)).toBe(true);
    expect(
      getStreamProviderCategory({
        addonId: 'community.plaviohd',
        addonName: 'PlavioHD',
      }),
    ).toBe('PlavioHD');
    expect(
      getStreamProviderGroupRank({
        addonId: 'community.plaviohd',
        addonName: 'PlavioHD',
      }),
    ).toBeLessThan(
      getStreamProviderGroupRank({
        addonId: 'org.111477.stremio',
        addonName: '111477',
      }),
    );
    expect(upgradeLegacyDefaultAddonUrl('https://pengu.uk/manifest.json')).toBe(
      DEFAULT_PENGUPLAY_MANIFEST_URL,
    );
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(
      'https://st.111477.xyz/config/aHR0cHM6Ly9hLjExMTQ3Ny54eXov/manifest.json',
    );
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(
      'https://hdhub.thevolecitor.qzz.io/eyJ0b3Jib3giOiJ1bnNldCIsInF1YWxpdGllcyI6IjIxNjBwLDEwODBwLDcyMHAiLCJzb3J0IjoiZGVzYyJ9/manifest.json',
    );
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(DEFAULT_ABYSSUS_MANIFEST_URL);
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(DEFAULT_DESIFLIX_MANIFEST_URL);
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(DEFAULT_ONECLICKSTREAM_MANIFEST_URL);
    expect(isDirectCorsFastPathUrl(DEFAULT_ABYSSUS_MANIFEST_URL)).toBe(true);
    expect(isDirectCorsFastPathUrl(DEFAULT_DESIFLIX_MANIFEST_URL)).toBe(true);
    expect(isDirectCorsFastPathUrl(DEFAULT_ONECLICKSTREAM_MANIFEST_URL)).toBe(true);
    expect(
      isDirectCorsFastPathUrl(
        'https://1clickstream.vercel.app/region=IN1/stream/movie/tt0816692.json',
      ),
    ).toBe(true);
    expect(
      getStreamProviderCategory({
        addonId: 'org.1clickstream.streams_eab53389',
        addonName: '1ClickStream | Direct HTTP Streams (IN1 Region)',
      }),
    ).toBe('1ClickStream');
    expect(
      normalizeManifestUrl('http://manifest.desitvhub.eu.org/manifest.json'),
    ).toBe(DEFAULT_DESIFLIX_MANIFEST_URL);
    expect(
      upgradeLegacyDefaultAddonUrl('http://manifest.desitvhub.eu.org/manifest.json'),
    ).toBe(DEFAULT_DESIFLIX_MANIFEST_URL);
    expect(
      getStreamProviderCategory({
        addonId: 'community.desiflix.serials',
        addonName: 'DesiFlix',
      }),
    ).toBe('DesiFlix');
    const strippedDesiFlix = stripStreamOnlyProviderCatalogs(
      {
        id: 'community.desiflix.serials',
        version: '2.0.0',
        name: 'DesiFlix',
        description: 'Indian Movies and Series',
        resources: [
          'catalog',
          { name: 'meta', types: ['movie', 'series'], idPrefixes: ['dsx:', 'tt'] },
          { name: 'stream', types: ['movie', 'series'], idPrefixes: ['dsx:', 'tt'] },
        ],
        types: ['movie', 'series'],
        idPrefixes: ['dsx:', 'tt', 'tmdb:'],
        catalogs: [{ type: 'series', id: 'dsx-web', name: 'Web Series - DesiFlix' }],
      },
      DEFAULT_DESIFLIX_MANIFEST_URL,
    );
    expect(strippedDesiFlix.catalogs).toEqual([]);
    expect(addonSupportsResource(strippedDesiFlix, 'catalog')).toBe(false);
    expect(addonSupportsResource(strippedDesiFlix, 'meta')).toBe(false);
    expect(addonSupportsResource(strippedDesiFlix, 'stream', 'series', 'tt6156584:1:1')).toBe(true);
    expect(
      DEFAULT_BOOTSTRAP_MANIFEST_URLS.some(
        (u) => u.includes('torrentio') || u.includes('torrentsdb'),
      ),
    ).toBe(false);
    expect(
      getStreamProviderCategory({
        addonId: 'org.stremio.abyssus-reborn',
        addonName: 'Abyssus',
      }),
    ).toBe('Abyssus');
    expect(
      getStreamProviderGroupRank({
        addonId: 'org.stremio.abyssus-reborn',
        addonName: 'Abyssus',
      }),
    ).toBeLessThan(
      getStreamProviderGroupRank({
        addonId: 'org.111477.stremio',
        addonName: '111477',
      }),
    );
    expect(isDiscordOrPromoSpam('✨ Fuel the Voyage ✨')).toBe(true);
    expect(isDiscordOrPromoSpam('https://a.abyssus.dpdns.org/#donate')).toBe(true);
    const enrichedMagnet = buildP2pMagnetUri(
      'b1d85d08e0db92e03e1c0f26e74cf86db9538213',
      'The.Batman.2022.mkv',
      ['udp://tracker.opentrackr.org:1337/announce'],
    );
    expect(enrichedMagnet).toContain('magnet:?xt=urn:btih:b1d85d08e0db92e03e1c0f26e74cf86db9538213');
    expect(enrichedMagnet).toContain('dn=The.Batman.2022.mkv');
    expect(enrichedMagnet).toContain(encodeURIComponent('udp://tracker.opentrackr.org:1337/announce'));
    expect(enrichedMagnet).toContain(encodeURIComponent('wss://tracker.openwebtorrent.com'));
    // Streaming Catalogs addon commented out for now:
    // expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(
    //   'https://7a82163c306e-stremio-netflix-catalog-addon.baby-beamup.club/manifest.json',
    // );
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(
      'https://opensubtitlesv3-pro.dexter21767.com/manifest.json',
    );
    expect(canBrowserPlayAudioCodecNatively('AAC')).toBe(true);
    expect(canBrowserPlayAudioCodecNatively('mp3')).toBe(true);
    expect(canBrowserPlayAudioCodecNatively('opus')).toBe(true);
    expect(canBrowserPlayAudioCodecNatively('dts')).toBe(false);

    const ds4kInfo = extractStreamQualityInfo(
      'HdHub 2160p',
      '[PixelDrain] [💾 2.3GB] Sinners.2025.1080p.10Bit.HEVC.DS4K.WEB-DL.Hindi-English.mkv',
    );
    expect(ds4kInfo.qualityScore).toBe(1080);
    expect(ds4kInfo.qualityBadge).toBe('1080p FHD');

    const sampleClipInfo = extractStreamQualityInfo(
      'HdHub 2160p',
      '[PixelDrain] [💾 125.17 MB] SAMPLE-Sinners.2025.1080p.DS4K.WEB-DL.mkv',
    );
    expect(sampleClipInfo.isPromo).toBe(true);

    const mixedStreams: StremioStreamItem[] = [
      {
        id: 'fast-1',
        addonId: 'hdhub',
        addonName: 'HdHub',
        name: '1080p',
        title: 'Fast Stream',
        kind: 'direct',
        url: 'https://cdn.example.com/fast.mp4',
        serverStatusBadge: '420ms',
      },
      {
        id: 'slow-1',
        addonId: 'hdhub',
        addonName: 'HdHub',
        name: '1080p',
        title: 'Slow Timeout Stream',
        kind: 'direct',
        url: 'https://cdn.example.com/slow.mp4',
        serverStatusBadge: 'Slow / Timeout',
      },
      {
        id: 'offline-1',
        addonId: 'hdhub',
        addonName: 'HdHub',
        name: '720p',
        title: 'Offline Stream',
        kind: 'direct',
        url: 'https://cdn.example.com/offline.mp4',
      },
    ];
    markStreamOfflineInCache('https://cdn.example.com/offline.mp4');
    expect(isOfflineStream(mixedStreams[1])).toBe(false);
    const filtered = applyCachedServerHealth(mixedStreams);
    expect(filtered.map((s) => s.id)).toEqual(['fast-1', 'slow-1']);
  });

  it('parses resolution quality and sorts streams in strictly decreasing order (4K -> 1080p -> 720p -> 480p)', () => {
    const unsorted: StremioStreamItem[] = [
      {
        id: 'promo-1',
        addonId: 'com.stremio.HdHub',
        addonName: 'HdHub',
        name: '🌟 Donation needed.',
        title: 'Support development',
        kind: 'external',
        externalUrl: 'https://ko-fi.com/example',
        ...extractStreamQualityInfo('🌟 Donation needed.', 'Support development'),
      },
      {
        id: '720p-stream',
        addonId: 'com.stremio.HdHub',
        addonName: 'HdHub',
        name: 'HdHub - 720p',
        title: 'Dune.Part.Two.2024.720p.WEB-DL [1.45 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/dune-720p.mkv',
        ...extractStreamQualityInfo('HdHub - 720p', 'Dune.Part.Two.2024.720p.WEB-DL [1.45 GB]'),
      },
      {
        id: '1080p-small',
        addonId: 'org.111477.stremio',
        addonName: '111477',
        name: '1080p',
        title: 'Dune.Part.Two.2024.1080p.WEBRip [3.60 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/dune-1080p-small.mkv',
        ...extractStreamQualityInfo('1080p', 'Dune.Part.Two.2024.1080p.WEBRip [3.60 GB]'),
      },
      {
        id: '4k-remux',
        addonId: 'org.111477.stremio',
        addonName: '111477',
        name: '2160p',
        title: 'Dune.Part.Two.2024.2160p.UHD.BluRay.TrueHD.7.1 [73.50 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/dune-2160p.mkv',
        ...extractStreamQualityInfo(
          '2160p',
          'Dune.Part.Two.2024.2160p.UHD.BluRay.TrueHD.7.1 [73.50 GB]',
        ),
      },
      {
        id: '1080p-large',
        addonId: 'com.stremio.HdHub',
        addonName: 'HdHub',
        name: 'HdHub - 1080p',
        title: 'Dune.Part.Two.2024.1080p.BluRay [21.84 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/dune-1080p-large.mkv',
        ...extractStreamQualityInfo('HdHub - 1080p', 'Dune.Part.Two.2024.1080p.BluRay [21.84 GB]'),
      },
    ];

    const sorted = sortStreamsByDecreasingQuality(unsorted);
    expect(sorted.map((s) => s.id)).toEqual([
      '4k-remux',
      '1080p-large',
      '1080p-small',
      '720p-stream',
      'promo-1',
    ]);
    expect(sorted[0].qualityBadge).toBe('4K UHD');
    expect(sorted[1].qualityBadge).toBe('1080p FHD');
    expect(sorted[3].qualityBadge).toBe('720p HD');
  });

  it('sorts streams first by quality tier and prioritizes Multi-Audio / Dual-Audio within each quality tier', () => {
    const streams: StremioStreamItem[] = [
      {
        id: '1080p-single-large',
        addonId: 'org.111477.stremio',
        addonName: '111477',
        name: '1080p',
        title: 'The.100.S01E01.1080p.BluRay.x264 [8.50 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/1080p-single.mkv',
        ...extractStreamQualityInfo('1080p', 'The.100.S01E01.1080p.BluRay.x264 [8.50 GB]'),
      },
      {
        id: '1080p-dual-audio',
        addonId: 'com.stremio.HdHub',
        addonName: 'HdHub',
        name: 'HdHub - 1080p',
        title: 'The.100.S01E01.1080p.WEB-DL.Dual-Audio.Hindi-English [2.10 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/1080p-dual.mkv',
        ...extractStreamQualityInfo(
          'HdHub - 1080p',
          'The.100.S01E01.1080p.WEB-DL.Dual-Audio.Hindi-English [2.10 GB]',
        ),
      },
      {
        id: '1080p-multi-audio',
        addonId: 'com.stremio.HdHub',
        addonName: 'HdHub',
        name: 'HdHub - 1080p Multi',
        title: 'The.100.S01E01.1080p.BluRay.Multi-Audio [3.40 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/1080p-multi.mkv',
        ...extractStreamQualityInfo(
          'HdHub - 1080p Multi',
          'The.100.S01E01.1080p.BluRay.Multi-Audio [3.40 GB]',
        ),
      },
      {
        id: '4k-single',
        addonId: 'org.111477.stremio',
        addonName: '111477',
        name: '2160p',
        title: 'The.100.S01E01.2160p.UHD.WEB-DL [14.20 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/4k-single.mkv',
        ...extractStreamQualityInfo('2160p', 'The.100.S01E01.2160p.UHD.WEB-DL [14.20 GB]'),
      },
      {
        id: '4k-multi-audio',
        addonId: 'com.stremio.HdHub',
        addonName: 'HdHub',
        name: '2160p Multi',
        title: 'The.100.S01E01.2160p.UHD.Multi-Audio.Hin-Eng-Tam [11.00 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/4k-multi.mkv',
        ...extractStreamQualityInfo(
          '2160p Multi',
          'The.100.S01E01.2160p.UHD.Multi-Audio.Hin-Eng-Tam [11.00 GB]',
        ),
      },
    ];

    const sorted = sortStreamsByDecreasingQuality(streams);
    expect(sorted.map((s) => s.id)).toEqual([
      '4k-multi-audio',
      '4k-single',
      '1080p-multi-audio',
      '1080p-dual-audio',
      '1080p-single-large',
    ]);
    expect(sorted[0].isMultiAudio).toBe(true);
    expect(sorted[0].audioBadge).toBe('Multi-Audio');
    expect(sorted[2].audioBadge).toBe('Multi-Audio');
    expect(sorted[3].audioBadge).toBe('Dual Audio');
  });

  it('groups streams by Provider Order (PenguPlay -> HdHub -> CNCVerse -> 111477 -> WebStreamr) inside each Quality tier, then Multi-Audio first (Option B)', () => {
    const unsorted: StremioStreamItem[] = [
      {
        id: '1080p-hdhub-multi',
        addonId: 'com.stremio.HdHub',
        addonName: 'HdHub',
        name: 'HdHub 1080p',
        title: 'Film.2025.1080p.WEB-DL.Multi-Audio [2.8 GB]',
        kind: 'direct',
        url: 'https://pixeldrain.dev/u/hdhub1080m',
        ...extractStreamQualityInfo('HdHub 1080p', 'Film.2025.1080p.WEB-DL.Multi-Audio [2.8 GB]'),
      },
      {
        id: '1080p-pengu-single',
        addonId: 'org.pengu.stream',
        addonName: 'PenguPlay',
        name: 'PenguPlay 1080p',
        title: 'Film.2025.1080p.WEB-DL [2.4 GB]',
        kind: 'direct',
        url: 'https://fsl.cdn.example.com/pengu1080s.mkv',
        ...extractStreamQualityInfo('PenguPlay 1080p', 'Film.2025.1080p.WEB-DL [2.4 GB]'),
      },
      {
        id: '4k-webstreamr-multi',
        addonId: 'webstreamr',
        addonName: 'WebStreamr',
        name: 'WebStreamr 4K',
        title: 'Film.2025.2160p.Multi-Audio [12.0 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/webstreamr4k.mkv',
        ...extractStreamQualityInfo('WebStreamr 4K', 'Film.2025.2160p.Multi-Audio [12.0 GB]'),
      },
      {
        id: '4k-cnc-eng-multi',
        addonId: 'com.cncverse.stremiobridge.p2tztbugmd1ys',
        addonName: 'CNCVerse · English & 4K',
        name: 'CNCVerse 4K',
        title: 'Film.2025.2160p.UHD.Multi-Audio [14.0 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/cnc-eng-4k.mkv',
        ...extractStreamQualityInfo('CNCVerse 4K', 'Film.2025.2160p.UHD.Multi-Audio [14.0 GB]'),
      },
      {
        id: '4k-cnc-hin-single',
        addonId: 'com.cncverse.stremiobridge.pwoi7q4u220fz',
        addonName: 'CNCVerse · Hindi & Indian OTT',
        name: 'CNCVerse Hindi 4K',
        title: 'Film.2025.2160p.UHD [11.5 GB]',
        kind: 'direct',
        url: 'https://cdn.example.com/cnc-hin-4k.mkv',
        ...extractStreamQualityInfo('CNCVerse Hindi 4K', 'Film.2025.2160p.UHD [11.5 GB]'),
      },
      {
        id: '4k-hdhub-single',
        addonId: 'com.stremio.HdHub',
        addonName: 'HdHub',
        name: 'HdHub 2160p',
        title: 'Film.2025.2160p.UHD.WEB-DL [9.5 GB]',
        kind: 'direct',
        url: 'https://pixeldrain.dev/u/hdhub4ks',
        ...extractStreamQualityInfo('HdHub 2160p', 'Film.2025.2160p.UHD.WEB-DL [9.5 GB]'),
      },
      {
        id: '4k-hdhub-multi',
        addonId: 'com.stremio.HdHub',
        addonName: 'HdHub',
        name: 'HdHub 2160p Multi',
        title: 'Film.2025.2160p.UHD.Multi-Audio.Hin-Eng [10.8 GB]',
        kind: 'direct',
        url: 'https://pixeldrain.dev/u/hdhub4km',
        ...extractStreamQualityInfo(
          'HdHub 2160p Multi',
          'Film.2025.2160p.UHD.Multi-Audio.Hin-Eng [10.8 GB]',
        ),
      },
      {
        id: '4k-pengu-single',
        addonId: 'org.pengu.stream',
        addonName: 'PenguPlay',
        name: 'PenguPlay 4K',
        title: 'Film.2025.2160p.WEB-DL [13.0 GB]',
        kind: 'direct',
        url: 'https://fsl.cdn.example.com/pengu4ks.mkv',
        ...extractStreamQualityInfo('PenguPlay 4K', 'Film.2025.2160p.WEB-DL [13.0 GB]'),
      },
      {
        id: '4k-pengu-multi',
        addonId: 'org.pengu.stream',
        addonName: 'PenguPlay',
        name: 'PenguPlay 4K Multi',
        title: 'Film.2025.2160p.WEB-DL.Multi-Audio [15.0 GB]',
        kind: 'direct',
        url: 'https://fsl.cdn.example.com/pengu4km.mkv',
        ...extractStreamQualityInfo(
          'PenguPlay 4K Multi',
          'Film.2025.2160p.WEB-DL.Multi-Audio [15.0 GB]',
        ),
      },
    ];

    const sorted = sortStreamsByDecreasingQuality(unsorted);
    expect(sorted.map((s) => s.id)).toEqual([
      // 4K tier grouped strictly by provider, Multi-Audio first inside each provider:
      '4k-pengu-multi',
      '4k-pengu-single',
      '4k-hdhub-multi',
      '4k-hdhub-single',
      '4k-cnc-hin-single',
      '4k-cnc-eng-multi',
      '4k-webstreamr-multi',
      // 1080p tier grouped strictly by provider:
      '1080p-pengu-single',
      '1080p-hdhub-multi',
    ]);
  });
});

describe('Streaming Catalogs (pw.ers.netflix-catalog) & Stremio Protocol Engine', () => {
  it('encodes and decodes Streaming Catalogs Base64 service configuration URLs', () => {
    const customConfig = {
      providers: ['nfx', 'hbm', 'dnp', 'amp', 'atp', 'jhs', 'cru'],
      rpdbKey: 't0-free-rpdb',
      countryCode: 'IN',
      netflixTop10Global: true,
      netflixTop10Country: true,
      netflixTop10CountryCode: 'IN',
    };

    const builtUrl = buildStreamingCatalogsManifestUrl(customConfig);
    expect(builtUrl).toContain(
      'https://7a82163c306e-stremio-netflix-catalog-addon.baby-beamup.club/',
    );
    expect(builtUrl.endsWith('/manifest.json')).toBe(true);

    const parsedBack = parseStreamingCatalogsConfig(builtUrl);
    expect(parsedBack).toEqual(customConfig);
  });

  it('normalizes Streaming Catalogs metas (genre array, trailers, JustWatch/Metahub posters)', () => {
    const rawNetflixItem = {
      imdb_id: 'tt5606664',
      name: 'Doctor Sleep',
      type: 'movie',
      year: '2019',
      imdbRating: '7.3',
      genre: ['Drama', 'Fantasy', 'Horror'],
      director: ['Mike Flanagan'],
      cast: ['Ewan McGregor', 'Rebecca Ferguson'],
      poster: 'https://images.justwatch.com/poster/154016932/s332/img',
      background: 'https://images.metahub.space/background/medium/tt5606664/img',
      trailers: [{ source: '6u8ggerDcwg', type: 'Trailer' }],
    };

    const normalized = normalizeStremioMeta(rawNetflixItem, {
      addonId: 'pw.ers.netflix-catalog',
      addonName: 'Streaming Catalogs',
      catalogId: 'nfx',
      catalogName: 'Netflix — Movies',
    });

    expect(normalized).not.toBeNull();
    expect(normalized?.id).toBe('tt5606664');
    expect(normalized?.imdbId).toBe('tt5606664');
    expect(normalized?.genres).toEqual(['Drama', 'Fantasy', 'Horror']);
    expect(normalized?.trailers).toEqual([{ source: '6u8ggerDcwg', type: 'Trailer' }]);
    expect(normalized?.sourceCatalogId).toBe('nfx');
  });

  it('evaluates string and object resource descriptors with idPrefixes', () => {
    const manifest: StremioAddonManifest = {
      id: 'pw.ers.netflix-catalog',
      version: '1.1.1',
      name: 'Streaming Catalogs',
      description: 'Trending movies and series',
      resources: [
        'catalog',
        { name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt'] },
      ],
      types: ['movie', 'series'],
      idPrefixes: ['tt'],
      catalogs: [{ id: 'nfx', type: 'movie', name: 'Netflix' }],
    };

    expect(addonSupportsResource(manifest, 'catalog', 'movie')).toBe(true);
    expect(addonSupportsResource(manifest, 'meta', 'series', 'tt17491088')).toBe(true);
    expect(addonSupportsResource(manifest, 'meta', 'series', 'kitsu:123')).toBe(false);
    expect(addonSupportsResource(manifest, 'stream', 'movie', 'tt5606664')).toBe(false);
  });
});

describe('Subtitle & Non-AI AutoSync Engine', () => {
  const sampleVtt = `WEBVTT

00:00:02.000 --> 00:00:05.000
[radio static]
Check the telemetry on the Oude Kerk relay.
`;

  it('parses WebVTT cues, strips SDH when toggled, computes AutoSync delay, and keeps subtitles off by default', () => {
    expect(DEFAULT_SUBTITLE_STYLE.enabled).toBe(false);
    expect(
      getStreamProviderCategory({ addonId: 'org.pengu.stream', addonName: 'PenguPlay' }),
    ).toBe('PenguPlay');
    expect(
      getStreamProviderCategory({ addonId: 'com.stremio.HdHub', addonName: 'HdHub' }),
    ).toBe('HdHub');
    expect(
      getStreamProviderCategory({
        addonId: 'com.cncverse.stremiobridge.p2tztbugmd1ys',
        addonName: 'CNCVerse Bridge',
      }),
    ).toBe('CNCVerse · English & 4K');

    const cues = parseSubtitles(sampleVtt);
    expect(cues).toHaveLength(1);
    expect(cues[0].startMs).toBe(2000);

    const withSdh = findActiveCue(cues, 3000, 0, false);
    expect(withSdh).toContain('[radio static]');

    const strippedSdh = findActiveCue(cues, 3000, 0, true);
    expect(strippedSdh).toBe('Check the telemetry on the Oude Kerk relay.');

    const delayMs = computeAutoSyncDelayMs(2000, 4500);
    expect(delayMs).toBe(2500);
    expect(findActiveCue(cues, 4500, delayMs, true)).toBe(
      'Check the telemetry on the Oude Kerk relay.',
    );
  });
});

describe('Commercial SQLite WAL Database (Per-User Auth, Watch History & Deduplicated Providers)', () => {
  it('isolates watch history, watchlist, and deduplicated providers per user account', async () => {
    const { StreamZDatabase } = await import('../src/server/streamzDb');
    const db = new StreamZDatabase(':memory:');

    // Register two distinct users
    const userA = db.registerUser({
      email: 'alice@streamz.app',
      password: 'password123',
      displayName: 'Alice',
      avatarColor: '#06B6D4',
    });
    const userB = db.registerUser({
      email: 'bob@streamz.app',
      password: 'password456',
      displayName: 'Bob',
      avatarColor: '#F43F5E',
    });

    expect(userA.state.user.displayName).toBe('Alice');
    expect(userB.state.user.displayName).toBe('Bob');

    // Sync providers for User A and User B (sharing a common manifest URL to test global registry deduplication)
    const sharedProvider = {
      manifestUrl: 'https://pengu.uk/%7B%22auth_token%22%3A%22jBIrOxA27mMz_WvoR_ZCAMR72uZegRCgWJzw9P0IIUQ%22%7D/manifest.json',
      enabled: true,
      manifest: { id: 'org.pengu', name: 'PenguPlay', version: '1.0.0', catalogs: [] },
      lastCheckedIso: new Date().toISOString(),
    };
    const aliceOnlyProvider = {
      manifestUrl: 'https://v3-cinemeta.strem.io/manifest.json',
      enabled: true,
      manifest: { id: 'com.linvo.cinemeta', name: 'Cinemeta', version: '3.0.0', catalogs: [] },
      lastCheckedIso: new Date().toISOString(),
    };

    db.syncUserProviders(userA.state.user.id, [sharedProvider, aliceOnlyProvider]);
    db.syncUserProviders(userB.state.user.id, [sharedProvider]);

    // Add watch history to User A
    db.upsertWatchHistoryItem(userA.state.user.id, {
      mediaId: 'tt15239678',
      mediaName: 'Dune: Part Two',
      mediaType: 'movie',
      poster: 'https://images.metahub.space/poster/medium/tt15239678/img',
      positionSec: 1840,
      durationSec: 9960,
      updatedAtIso: new Date().toISOString(),
    });

    const stateA = db.getUserState(userA.state.user.id);
    const stateB = db.getUserState(userB.state.user.id);

    expect(stateA.providers).toHaveLength(2);
    expect(stateB.providers).toHaveLength(1);
    expect(stateA.watchHistory).toHaveLength(1);
    expect(stateA.watchHistory[0].positionSec).toBe(1840);
    // Metahub URL is reconstructed automatically after being stored as NULL to save bytes
    expect(stateA.watchHistory[0].poster).toBe(
      'https://images.metahub.space/poster/medium/tt15239678/img',
    );
    expect(stateB.watchHistory).toHaveLength(0);

    // Delete single item and clear watch history
    db.deleteWatchHistoryItem(userA.state.user.id, 'tt15239678');
    expect(db.getUserState(userA.state.user.id).watchHistory).toHaveLength(0);

    // Verify 3NF global catalog deduplication & ultra-compact per-user storage report
    const report = db.getStorageEfficiencyReport();
    expect(report.counts.users).toBe(2);
    expect(report.counts.deduplicatedProviders).toBe(2);
    expect(report.counts.deduplicatedMediaCatalog).toBe(1);
    expect(report.estimatedActiveUserTotalBytes).toBeLessThan(450);

    // Verify editing an existing addon for User A (both custom URL and custom display name) never affects User B
    const aliceEditedProvider = {
      manifestUrl: 'https://pengu.uk/%7B%22auth_token%22%3A%22alice_private_token_999%22%7D/manifest.json',
      enabled: true,
      manifest: { id: 'org.pengu', name: 'Alice Custom PenguPlay', version: '1.0.0', catalogs: [] },
      lastCheckedIso: new Date().toISOString(),
    };
    const aliceRenamedSharedUrlProvider = {
      manifestUrl: sharedProvider.manifestUrl,
      enabled: true,
      manifest: { id: 'org.pengu.shared', name: 'Alice Renamed Shared URL', version: '1.0.0', catalogs: [] },
      lastCheckedIso: new Date().toISOString(),
    };

    db.syncUserProviders(userA.state.user.id, [
      aliceEditedProvider,
      aliceRenamedSharedUrlProvider,
      aliceOnlyProvider,
    ]);

    const afterEditA = db.getUserState(userA.state.user.id);
    const afterEditB = db.getUserState(userB.state.user.id);

    expect(afterEditA.providers[0].manifestUrl).toContain('alice_private_token_999');
    expect((afterEditA.providers[0].manifest as { name: string }).name).toBe(
      'Alice Custom PenguPlay',
    );
    expect((afterEditA.providers[1].manifest as { name: string }).name).toBe(
      'Alice Renamed Shared URL',
    );

    // User B's provider URL and manifest name are 100% unchanged!
    expect(afterEditB.providers).toHaveLength(1);
    expect(afterEditB.providers[0].manifestUrl).toBe(sharedProvider.manifestUrl);
    expect((afterEditB.providers[0].manifest as { name: string }).name).toBe('PenguPlay');
  });

  it('orders multi-audio tracks with priority to Hindi first (#1), then English (#2), then any other language', () => {
    const rawTracks: ProbedAudioTrack[] = [
      {
        audioIndex: 0,
        streamIndex: 1,
        langCode: 'tam',
        langName: 'Tamil',
        codec: 'EAC3',
        channels: '5.1',
        label: 'Tamil (EAC3 5.1)',
      },
      {
        audioIndex: 1,
        streamIndex: 2,
        langCode: 'hin',
        langName: 'Hindi',
        codec: 'EAC3',
        channels: '5.1',
        label: 'Hindi (EAC3 5.1)',
      },
      {
        audioIndex: 2,
        streamIndex: 3,
        langCode: 'jpn',
        langName: 'Japanese',
        codec: 'AAC',
        channels: 'stereo',
        label: 'Japanese (AAC stereo)',
      },
      {
        audioIndex: 3,
        streamIndex: 4,
        langCode: 'eng',
        langName: 'English',
        codec: 'EAC3',
        channels: '5.1',
        label: 'English (EAC3 5.1)',
      },
    ];

    const sorted = sortAudioTracksByLanguagePriority(rawTracks);
    expect(sorted.map((t) => t.langCode)).toEqual(['hin', 'eng', 'tam', 'jpn']);
    // Preserves true FFmpeg stream audioIndex so `-map 0:a:${audioIndex}` maps the exact track
    expect(sorted[0].audioIndex).toBe(1);
    expect(sorted[1].audioIndex).toBe(3);
  });

  it('coalesces concurrent requests (Single-Flight) and caches JSON payloads via StreamZCacheEngine', async () => {
    const { StreamZCacheEngine } = await import('../src/server/redisCacheEngine');
    const cache = new StreamZCacheEngine(100);
    let upstreamCallCount = 0;

    const fetcher = async () => {
      upstreamCallCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return JSON.stringify({ metas: [{ id: 'tt15239678', name: 'Dune: Part Two' }] });
    };

    const [r1, r2, r3] = await Promise.all([
      cache.getOrFetch('sz:test:dune', 60, fetcher),
      cache.getOrFetch('sz:test:dune', 60, fetcher),
      cache.getOrFetch('sz:test:dune', 60, fetcher),
    ]);

    expect(upstreamCallCount).toBe(1);
    expect(r1.data).toBe(r2.data);
    expect(r2.data).toBe(r3.data);

    const cachedAgain = await cache.getOrFetch('sz:test:dune', 60, fetcher);
    expect(upstreamCallCount).toBe(1);
    expect(cachedAgain.cacheStatus).toBe('HIT-L1');
    expect(JSON.parse(cachedAgain.data).metas[0].name).toBe('Dune: Part Two');
  });

  it('enforces RBAC admin user provisioning, password_hash column storage, and changeUserPassword verification', async () => {
    const { StreamZDatabase } = await import('../src/server/streamzDb');
    const db = new StreamZDatabase(':memory:');

    // First user registered automatically becomes admin
    const adminReg = db.registerUser({
      email: 'admin@streamz.cinema',
      password: 'AdminPassword1!',
      displayName: 'Chief Admin',
    });
    const adminId = adminReg.state.user.id;
    expect(adminReg.state.user.role).toBe('admin');
    expect(db.isUserAdmin(adminId)).toBe(true);

    // Admin creates a new member with strict validation
    const createdMember = db.adminCreateUser(adminId, {
      email: 'member@streamz.cinema',
      password: 'MemberPassword9!',
      displayName: 'Elena Vance',
      role: 'user',
    });
    expect(createdMember.role).toBe('user');
    expect(createdMember.passwordHash).toMatch(/^scrypt\$[0-9a-f]+\$[0-9a-f]+$/);
    expect(db.isUserAdmin(createdMember.id)).toBe(false);

    // Non-admin user is blocked from creating users
    expect(() =>
      db.adminCreateUser(createdMember.id, {
        email: 'unauth@streamz.cinema',
        password: 'ValidPassword9!',
        displayName: 'Unauthorized User',
      }),
    ).toThrow(/administrator privileges required/i);

    // Validation blocks weak passwords or invalid names
    expect(() =>
      db.adminCreateUser(adminId, {
        email: 'bad@streamz.cinema',
        password: 'weak',
        displayName: 'Valid Name',
      }),
    ).toThrow(/at least 8 characters/i);

    // Member can change their own password via changeUserPassword
    expect(() =>
      db.changeUserPassword({
        userId: createdMember.id,
        currentPassword: 'WrongCurrentPassword1!',
        newPassword: 'UpdatedPassword2!',
      }),
    ).toThrow(/current password is incorrect/i);

    db.changeUserPassword({
      userId: createdMember.id,
      currentPassword: 'MemberPassword9!',
      newPassword: 'UpdatedPassword2!',
    });

    // Old password fails, new password succeeds
    expect(() =>
      db.loginUser({
        email: 'member@streamz.cinema',
        password: 'MemberPassword9!',
      }),
    ).toThrow(/invalid email or password/i);

    const relogin = db.loginUser({
      email: 'member@streamz.cinema',
      password: 'UpdatedPassword2!',
    });
    expect(relogin.state.user.displayName).toBe('Elena Vance');

    // Admin can update user role, name, and password directly via adminUpdateUser
    const promoted = db.adminUpdateUser(adminId, createdMember.id, {
      displayName: 'Elena Vance (Lead)',
      role: 'admin',
      newPassword: 'AdminSetPassword3!',
    });
    expect(promoted.role).toBe('admin');
    expect(promoted.displayName).toBe('Elena Vance (Lead)');

    const adminList = db.adminListUsers(adminId);
    expect(adminList).toHaveLength(2);
    expect(adminList.every((u) => u.passwordHash.startsWith('scrypt$'))).toBe(true);
  });

  it('ranks similar movies and natural-language suggestions by concept (post-apocalyptic, space, blood/vampire), genre, and release era', () => {
    const baseMovie: StremioMediaItem = {
      id: 'tt-target',
      type: 'movie',
      name: '28 Years Later',
      description:
        'Survivors in a post-apocalyptic wasteland fight for survival after a deadly rage virus outbreak.',
      year: '2025',
      releaseInfo: '2025',
      imdbRating: '8.1',
      genres: ['Sci-Fi', 'Horror', 'Thriller'],
      cast: ['Cillian Murphy'],
      director: ['Danny Boyle'],
      writer: [],
      trailers: [],
      videos: [],
    };

    const candidates: StremioMediaItem[] = [
      {
        id: 'tt-romcom-1998',
        type: 'movie',
        name: 'Summer Wedding',
        description: 'Two lovers plan a romantic wedding in Paris.',
        year: '1998',
        releaseInfo: '1998',
        imdbRating: '7.4',
        genres: ['Romance', 'Comedy'],
        cast: [],
        director: [],
        writer: [],
        trailers: [],
        videos: [],
      },
      {
        id: 'tt-space-2014',
        type: 'movie',
        name: 'Beyond the Wormhole',
        description:
          'Astronauts aboard an interstellar spacecraft travel through a wormhole to colonize a distant alien planet.',
        year: '2019',
        releaseInfo: '2019',
        imdbRating: '8.6',
        genres: ['Sci-Fi', 'Adventure'],
        cast: [],
        director: [],
        writer: [],
        trailers: [],
        videos: [],
      },
      {
        id: 'tt-apoc-2024',
        type: 'movie',
        name: 'Fallout Protocol',
        description:
          'In a dystopian post-apocalyptic world ravaged by a deadly pandemic virus, a group of survivors searches for a safe bunker.',
        year: '2024',
        releaseInfo: '2024',
        imdbRating: '8.0',
        genres: ['Sci-Fi', 'Thriller', 'Horror'],
        cast: [],
        director: [],
        writer: [],
        trailers: [],
        videos: [],
      },
      {
        id: 'tt-blood-vampire-2025',
        type: 'movie',
        name: 'Crimson Fangs',
        description:
          'An ancient immortal vampire unleashes a bloody supernatural slaughter across the city.',
        year: '2025',
        releaseInfo: '2025',
        imdbRating: '7.9',
        genres: ['Horror', 'Action'],
        cast: [],
        director: [],
        writer: [],
        trailers: [],
        videos: [],
      },
    ];

    const clusters = detectConceptClustersForText(baseMovie.description!);
    expect(clusters[0]?.id).toBe('post-apocalyptic');

    const similar = rankSimilarMediaItems(baseMovie, candidates, 5);
    expect(similar.items[0]?.id).toBe('tt-apoc-2024');
    expect(similar.matchedConceptLabels).toContain('Post-Apocalyptic & Survival');

    const spacePrompt = parseNaturalLanguageSuggestionQuery(
      'interstellar space exploration with astronauts after 2015',
    );
    expect(spacePrompt.matchedClusters.some((c) => c.id === 'space-cosmos')).toBe(true);
    expect(spacePrompt.yearRange?.min).toBe(2015);
    const spaceScored = scoreCandidatesForSuggestionPrompt(spacePrompt, candidates);
    expect(spaceScored[0]?.item.id).toBe('tt-space-2014');

    const bloodPrompt = parseNaturalLanguageSuggestionQuery('bloody vampire action horror 2025');
    expect(bloodPrompt.matchedClusters.some((c) => c.id === 'blood-vampire-gore')).toBe(true);
    const bloodScored = scoreCandidatesForSuggestionPrompt(bloodPrompt, candidates);
    expect(bloodScored[0]?.item.id).toBe('tt-blood-vampire-2025');
  });

  it('guards forward seeking during buffering via canVideoSeekImmediatelyTo and enforces 30s failover timeout', () => {
    expect(STREAM_FAILOVER_TIMEOUT_SEC).toBe(30);

    // 1. Metadata not yet loaded (readyState === 0) -> cannot assign currentTime immediately
    expect(
      canVideoSeekImmediatelyTo({ readyState: 0, seekable: { length: 0, start: () => 0, end: () => 0 } }, 1800),
    ).toBe(false);

    // 2. MKV header loaded (readyState === 1, duration known) while Cues index is still [0, 0] -> MUST return false so browser never clamps to 00:00!
    expect(
      canVideoSeekImmediatelyTo(
        {
          readyState: 1,
          seekable: {
            length: 1,
            start: () => 0,
            end: () => 0,
          },
        },
        1800,
      ),
    ).toBe(false);

    // 3. Empty seekable TimeRanges at readyState === 1 -> MUST return false
    expect(
      canVideoSeekImmediatelyTo(
        {
          readyState: 1,
          seekable: {
            length: 0,
            start: () => 0,
            end: () => 0,
          },
        },
        600,
      ),
    ).toBe(false);

    // 4. Seekable range covers target timestamp -> safe to assign video.currentTime immediately
    expect(
      canVideoSeekImmediatelyTo(
        {
          readyState: 1,
          seekable: {
            length: 1,
            start: () => 0,
            end: () => 10462,
          },
        },
        1800,
      ),
    ).toBe(true);
  });

  it('strips Abyssus #donate / Fuel the Voyage promo cards and keeps Direct HTTP servers ahead of fallback items', () => {
    expect(isDiscordOrPromoSpam('✨ Fuel the Voyage ✨')).toBe(true);
    expect(isDiscordOrPromoSpam('https://a.abyssus.dpdns.org/#donate')).toBe(true);
    const promoCheck = extractStreamQualityInfo(
      '✨ Fuel the Voyage ✨',
      'fueling (donating) hides this message and keep us ALIVE',
    );
    expect(promoCheck.isPromo).toBe(true);
  });
});

describe('In-Memory Watch Party Hub & Client Clock Synchronization', () => {
  it('creates rooms, rolls forward playhead on join, enforces host-only controls, transfers host on leave, and evicts empty rooms', async () => {
    const { WatchPartyHub, isValidRoomCode, normalizeRoomCode } = await import(
      '../src/server/watchPartyHub'
    );
    const { computeExpectedPartyPlayheadSec, normalizePartyCodeInput } = await import(
      '../src/player/watchPartyClient'
    );

    expect(normalizeRoomCode('k7m-9p2!')).toBe('K7M9P2');
    expect(normalizePartyCodeInput(' ab23-cd99 ')).toBe('AB23CD');

    const hub = new WatchPartyHub();
    const created = hub.createRoom({
      userId: 1,
      displayName: 'Alice',
      avatarColor: '#E11D48',
      clientViewerKey: 'tab_alice1234',
      media: {
        id: 'tt15239678',
        name: 'Dune: Part Two',
        type: 'movie',
        genres: ['Sci-Fi'],
        director: ['Denis Villeneuve'],
        cast: ['Timothée Chalamet'],
        videos: [],
      },
      positionSec: 120,
      isPlaying: true,
      playbackSpeed: 1,
    });

    expect(isValidRoomCode(created.room.code)).toBe(true);
    expect(created.room.participants).toHaveLength(1);
    expect(created.room.participants[0].isHost).toBe(true);
    expect(hub.getActiveRoomCount()).toBe(1);

    // Join second viewer (Bob)
    const joined = hub.joinRoom({
      code: created.room.code.toLowerCase(),
      userId: 2,
      displayName: 'Bob',
      avatarColor: '#38BDF8',
      clientViewerKey: 'tab_bob56789',
    });
    expect(joined.room.participants).toHaveLength(2);
    expect(joined.room.positionSec).toBeGreaterThanOrEqual(120);

    // Expected playhead advances smoothly when playing and freezes when paused
    const playingExpected = computeExpectedPartyPlayheadSec(
      {
        positionSec: 300,
        isPlaying: true,
        playbackSpeed: 1,
        updatedAtServerMs: Date.now() - 4000,
      },
      0,
    );
    expect(playingExpected).toBeGreaterThanOrEqual(303.5);
    expect(playingExpected).toBeLessThanOrEqual(305.5);

    const pausedExpected = computeExpectedPartyPlayheadSec(
      {
        positionSec: 300,
        isPlaying: false,
        playbackSpeed: 1,
        updatedAtServerMs: Date.now() - 10_000,
      },
      0,
    );
    expect(pausedExpected).toBe(300);

    // Host locks controls to host-only -> Bob cannot pause/seek, Alice can
    const lockedSnap = hub.setControlMode({
      code: created.room.code,
      userId: 1,
      clientViewerKey: 'tab_alice1234',
      controlMode: 'host-only',
    });
    expect(lockedSnap.controlMode).toBe('host-only');

    expect(() =>
      hub.syncRoomState({
        code: created.room.code,
        userId: 2,
        clientViewerKey: 'tab_bob56789',
        event: 'pause',
        positionSec: 180,
        isPlaying: false,
      }),
    ).toThrow(/Host-only controls/i);

    const hostSeekSnap = hub.syncRoomState({
      code: created.room.code,
      userId: 1,
      clientViewerKey: 'tab_alice1234',
      event: 'seek',
      positionSec: 640,
      isPlaying: false,
    });
    expect(hostSeekSnap.positionSec).toBe(640);
    expect(hostSeekSnap.isPlaying).toBe(false);

    // Chat strips control characters and caps length; unsupported reaction emojis are rejected
    const chatMsg = hub.sendChatMessage({
      code: created.room.code,
      userId: 2,
      clientViewerKey: 'tab_bob56789',
      text: '  Great scene!\u0000\u0007  ',
    });
    expect(chatMsg.text).toBe('Great scene!');
    expect(() =>
      hub.sendReaction({
        code: created.room.code,
        userId: 2,
        clientViewerKey: 'tab_bob56789',
        emoji: '<script>alert(1)</script>',
      }),
    ).toThrow(/Unsupported reaction/i);

    // Original host leaves -> Bob becomes host automatically
    const aliceLeave = hub.leaveRoom({
      code: created.room.code,
      userId: 1,
      clientViewerKey: 'tab_alice1234',
    });
    expect(aliceLeave.closed).toBe(false);

    // Bob can now control the room as the new host!
    const bobNowHostSnap = hub.syncRoomState({
      code: created.room.code,
      userId: 2,
      clientViewerKey: 'tab_bob56789',
      event: 'play',
      positionSec: 645,
      isPlaying: true,
    });
    expect(bobNowHostSnap.hostViewerId).toBe(joined.viewerId);

    // Last viewer leaves -> room is immediately destroyed from RAM
    const bobLeave = hub.leaveRoom({
      code: created.room.code,
      userId: 2,
      clientViewerKey: 'tab_bob56789',
    });
    expect(bobLeave.closed).toBe(true);
    expect(hub.getActiveRoomCount()).toBe(0);
    hub.dispose();
  });
});

describe('Strict Stream Media Matching & No-Seek End-of-List Ordering', () => {
  it('filters out streams belonging to a different movie, wrong sequel/year, movie-for-series, or wrong episode while keeping valid & generic streams', async () => {
    const { isStreamMatchingRequestedMedia } = await import(
      '../src/addons/stremioProtocol'
    );

    const dunePartTwo = {
      id: 'tt15239678',
      imdbId: 'tt15239678',
      name: 'Dune: Part Two',
      year: '2024',
      releaseInfo: '2024',
    };

    // Valid Dune: Part Two streams ("Part Two", "Part 2", generic HLS server)
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt15239678',
        mediaItem: dunePartTwo,
        streamName: 'PenguPlay 4K',
        streamTitle: 'Dune.Part.Two.2024.2160p.AMZN.WEB-DL.DDP5.1.H.265.mkv',
        streamUrl: 'https://pixeldrain.dev/api/file/abc12345',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt15239678',
        mediaItem: dunePartTwo,
        streamName: 'HdHub 1080p',
        streamTitle: '[HdHub4u] Dune Part 2 (2024) 1080p Dual Audio [Hindi + English] WEB-DL.mkv',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt15239678',
        mediaItem: dunePartTwo,
        streamName: '1ClickStream',
        streamTitle: 'Auto (HLS) · 1080p Multi-Audio',
        streamUrl: 'https://cdn.example.com/hls/playlist.m3u8',
      }),
    ).toBe(true);

    // Reject wrong movie / prequel ("Dune 2021", "Animal 2023", or TV series episode S01E01)
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt15239678',
        mediaItem: dunePartTwo,
        streamName: 'HdHub 1080p',
        streamTitle: 'Dune.2021.1080p.BluRay.x264.mkv',
      }),
    ).toBe(false);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt15239678',
        mediaItem: dunePartTwo,
        streamName: 'DesiFlix',
        streamTitle: 'Animal (2023) 1080p Hindi WEB-DL.mkv',
      }),
    ).toBe(false);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt15239678',
        mediaItem: dunePartTwo,
        streamName: 'CNCVerse',
        streamTitle: 'Dune.Prophecy.S01E01.1080p.WEB-DL.mkv',
      }),
    ).toBe(false);

    // Numeric movie title ("1917" released in 2019) keeps "1917" as title and validates 2019 as year
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt8579674',
        mediaItem: { id: 'tt8579674', name: '1917', releaseInfo: '2019' },
        streamName: 'PenguPlay',
        streamTitle: '1917.2019.2160p.UHD.BluRay.x265.mkv',
      }),
    ).toBe(true);

    // Series Snowpiercer (2020–2024) S01E01 rejects 2013 Snowpiercer Movie, rejects S01E02, and rejects Breaking Bad S01E01
    const snowpiercerSeries = {
      id: 'tt6156584',
      imdbId: 'tt6156584',
      name: 'Snowpiercer',
      releaseInfo: '2020–2024',
    };
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'series',
        videoId: 'tt6156584:1:1',
        mediaItem: snowpiercerSeries,
        streamName: 'CNCVerse',
        streamTitle: 'Snowpiercer.S01E01.First.the.Weather.Changed.1080p.NF.WEB-DL.mkv',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'series',
        videoId: 'tt6156584:1:1',
        mediaItem: snowpiercerSeries,
        streamName: 'HdHub',
        streamTitle: 'Snowpiercer.2013.1080p.BluRay.Hindi.English.mkv',
      }),
    ).toBe(false);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'series',
        videoId: 'tt6156584:1:1',
        mediaItem: snowpiercerSeries,
        streamName: 'CNCVerse',
        streamTitle: 'Snowpiercer.S01E02.1080p.NF.WEB-DL.mkv',
      }),
    ).toBe(false);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'series',
        videoId: 'tt6156584:1:1',
        mediaItem: snowpiercerSeries,
        streamName: 'DesiFlix',
        streamTitle: 'Breaking.Bad.S01E01.1080p.BluRay.mkv',
      }),
    ).toBe(false);

    // Multi-line Stremio badge header + generic URL basename (`/video.mp4` / `/download.mkv`)
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt15239678',
        mediaItem: dunePartTwo,
        streamName: 'TorBox 4K',
        streamTitle: '⚡ TorBox · Cached · 4K HDR\n📁 Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.mkv\n🔊 Hindi + English · 14.2 GB',
        streamUrl: 'https://cdn.example.com/files/video.mp4',
      }),
    ).toBe(true);

    // Embedded 4-digit year inside the movie/series title itself ("Wonder Woman 1984" (2020), "Scam 1992" (2020))
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt7126948',
        mediaItem: { id: 'tt7126948', name: 'Wonder Woman 1984', releaseInfo: '2020' },
        streamName: 'PenguPlay',
        streamTitle: 'Wonder.Woman.1984.2020.2160p.WEB-DL.DDP5.1.Atmos.mkv',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt0451279',
        mediaItem: { id: 'tt0451279', name: 'Wonder Woman', releaseInfo: '2017' },
        streamName: 'PenguPlay',
        streamTitle: 'Wonder.Woman.1984.2020.2160p.WEB-DL.mkv',
      }),
    ).toBe(false);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'series',
        videoId: 'tt12392504:1:1',
        mediaItem: { id: 'tt12392504', name: 'Scam 1992: The Harshad Mehta Story', releaseInfo: '2020' },
        streamName: 'DesiFlix',
        streamTitle: 'Scam.1992.The.Harshad.Mehta.Story.S01E01.1080p.SONYLIV.WEB-DL.mkv',
      }),
    ).toBe(true);

    // Diacritic / accented titles ("Shōgun", "Narcos: México"), split S3.E01, short lang codes ("Hin.Eng"), and edition words inside target ("The Final Cut", "The Lego Movie")
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'series',
        videoId: 'tt2788316:1:1',
        mediaItem: { id: 'tt2788316', name: 'Shōgun', releaseInfo: '2024' },
        streamName: 'CNCVerse',
        streamTitle: 'Shogun.S01E01.2160p.DSNP.WEB-DL.mkv',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'series',
        videoId: 'tt8714904:1:1',
        mediaItem: { id: 'tt8714904', name: 'Narcos: México', releaseInfo: '2018' },
        streamName: 'CNCVerse',
        streamTitle: 'Narcos.Mexico.S01E01.1080p.NF.WEB-DL.mkv',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'series',
        videoId: 'tt12004706:3:1',
        mediaItem: { id: 'tt12004706', name: 'Panchayat', releaseInfo: '2020' },
        streamName: 'DesiFlix',
        streamTitle: 'Panchayat.S3.E01.1080p.AMZN.WEB-DL.mkv',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt15354916',
        mediaItem: { id: 'tt15354916', name: 'Jawan', releaseInfo: '2023' },
        streamName: 'HdHub',
        streamTitle: 'Jawan.Hin.Eng.1080p.NF.WEB-DL.mkv',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt0364343',
        mediaItem: { id: 'tt0364343', name: 'The Final Cut', releaseInfo: '2004' },
        streamName: 'PlavioHD',
        streamTitle: 'The.Final.Cut.2004.1080p.WEB-DL.mkv',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt1490017',
        mediaItem: { id: 'tt1490017', name: 'The Lego Movie', releaseInfo: '2014' },
        streamName: 'PlavioHD',
        streamTitle: 'The.Lego.Movie.2014.1080p.BluRay.mkv',
      }),
    ).toBe(true);

    // Keep streams whose movie name and year match even when extra subtitle/tagline/uploader lines or non-matching URL basenames are present
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt9389998',
        mediaItem: { id: 'tt9389998', name: 'Pushpa', releaseInfo: '2021' },
        streamName: 'HdHub 1080p',
        streamTitle: 'Pushpa: The Rise - Part 1 (2021) 1080p Multi-Audio WEB-DL.mkv',
        streamUrl: 'https://cdn.example.com/files/custom-random-tag.mp4',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt8178634',
        mediaItem: { id: 'tt8178634', name: 'RRR', releaseInfo: '2022' },
        streamName: 'Movies4u',
        streamTitle: 'RRR.AKA.Rise.Roar.Revolt.2022.2160p.WEB-DL.mkv',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt8178634',
        mediaItem: { id: 'tt8178634', name: 'RRR', releaseInfo: '2022' },
        streamName: '🎬Movies4u ❄️ 1080p • CNCVerse Bridge',
        streamTitle:
          'RRR (2022) Dual Audio [Hindi + Telugu] 1080p WEB-DL\nHubCloud 10Gbps [Download]',
      }),
    ).toBe(true);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt8178634',
        mediaItem: { id: 'tt8178634', name: 'RRR', releaseInfo: '2022' },
        streamName: 'Movies4u',
        streamTitle: 'Pushpa.AKA.The.Rise.2022.2160p.WEB-DL.mkv',
      }),
    ).toBe(false);
    expect(
      isStreamMatchingRequestedMedia({
        mediaType: 'movie',
        videoId: 'tt1160419',
        mediaItem: { id: 'tt1160419', name: 'Dune', releaseInfo: '2021' },
        streamName: 'CNCVerse',
        streamTitle: 'Dune.Part.Two.2024.1080p.WEB-DL.mkv',
      }),
    ).toBe(false);
  });

  it('sorts all No Seek (supportsByteRange === false) streams to the very end after all seekable direct & external streams and persists via markStreamNoSeekInCache', async () => {
    const {
      sortStreamsByDecreasingQuality,
      isNoSeekStream,
      markStreamNoSeekInCache,
      applyCachedServerHealth,
    } = await import('../src/addons/stremioProtocol');

    const mixedStreams = [
      {
        id: '4k-no-seek',
        addonId: 'pengu',
        addonName: 'PenguPlay',
        name: 'Pengu 4K NoSeek',
        title: 'Movie 2160p',
        kind: 'direct' as const,
        url: 'https://cdn.example.com/4k.mkv',
        qualityScore: 2160,
        qualityBadge: '4K UHD',
        supportsByteRange: false,
        serverStatusBadge: 'No Seek · 200',
      },
      {
        id: '720p-seekable',
        addonId: 'plavio',
        addonName: 'PlavioHD',
        name: 'Plavio 720p',
        title: 'Movie 720p',
        kind: 'direct' as const,
        url: 'https://pixeldrain.dev/api/file/720p',
        qualityScore: 720,
        qualityBadge: '720p HD',
        supportsByteRange: true,
      },
      {
        id: '1080p-seekable',
        addonId: 'cnc',
        addonName: 'CNCVerse · English & 4K',
        name: 'CNC 1080p',
        title: 'Movie 1080p',
        kind: 'direct' as const,
        url: 'https://pixeldrain.dev/api/file/1080p',
        qualityScore: 1080,
        qualityBadge: '1080p FHD',
        supportsByteRange: true,
      },
      {
        id: 'external-mirror',
        addonId: '1click',
        addonName: '1ClickStream',
        name: 'VegaMovies External',
        title: 'External Page',
        kind: 'external' as const,
        externalUrl: 'https://example.com/watch',
        qualityScore: 0,
        qualityBadge: 'EXTERNAL',
      },
      {
        id: '1080p-gdocs-noseek',
        addonId: 'hdhub',
        addonName: 'HdHub',
        name: 'GDocs 1080p',
        title: 'Movie 1080p',
        kind: 'direct' as const,
        url: 'https://video-downloads.googleusercontent.com/abc',
        qualityScore: 1080,
        qualityBadge: '1080p FHD',
      },
    ];

    expect(isNoSeekStream(mixedStreams[0]!)).toBe(true);
    expect(isNoSeekStream(mixedStreams[2]!)).toBe(false);
    expect(isNoSeekStream(mixedStreams[4]!)).toBe(true);

    const ordered = sortStreamsByDecreasingQuality(mixedStreams);
    expect(ordered.map((s) => s.id)).toEqual([
      '1080p-seekable',
      '720p-seekable',
      'external-mirror',
      '4k-no-seek',
      '1080p-gdocs-noseek',
    ]);

    // Also verify markStreamNoSeekInCache persists No Seek across applyCachedServerHealth waves
    const runtimeDiscoveredUrl = 'https://mirror.example.com/runtime-http200-only.mkv';
    markStreamNoSeekInCache(runtimeDiscoveredUrl);
    const hydrated = applyCachedServerHealth([
      {
        id: 'runtime-4k-discovered-noseek',
        addonId: 'movies4u',
        addonName: 'Movies4u',
        name: 'Movies4u 4K',
        title: 'RRR 2160p',
        kind: 'direct' as const,
        url: runtimeDiscoveredUrl,
        qualityScore: 2160,
        qualityBadge: '4K UHD',
      },
      mixedStreams[1]!,
    ]);
    expect(hydrated.map((s) => s.id)).toEqual([
      '720p-seekable',
      'runtime-4k-discovered-noseek',
    ]);
    expect(hydrated[1]?.supportsByteRange).toBe(false);
    expect(hydrated[1]?.serverStatusBadge).toBe('No Seek · 200');
  });

  it('extracts accurate resolution badges for Auto • HLS vs BluRay REMUX streams', async () => {
    const { extractStreamQualityInfo } = await import(
      '../src/addons/stremioProtocol'
    );

    const autoHlsInfo = extractStreamQualityInfo(
      '🎬CineStream 😮💨 Auto • CNCVerse Bridge',
      'Movie Title Auto • HLS WEBRip',
    );
    expect(autoHlsInfo.qualityBadge).not.toBe('HD Remux');
    expect(autoHlsInfo.qualityScore).toBe(720);

    const trueRemuxInfo = extractStreamQualityInfo(
      'PenguPlay',
      'Movie.Title.2024.BluRay.REMUX.AVC.DTS-HD.MA.mkv',
    );
    expect(trueRemuxInfo.qualityBadge).toBe('HD Remux');
    expect(trueRemuxInfo.qualityScore).toBe(900);
  });

  it('clears cached offline/health flags and re-fetches addon streams from scratch on resetStreamAndServerHealthCaches / forceFresh', async () => {
    const {
      applyCachedServerHealth,
      fetchStreamsFromAddons,
      markStreamOfflineInCache,
      resetStreamAndServerHealthCaches,
    } = await import('../src/addons/stremioProtocol');

    const testUrl = 'https://cdn-recheck.example.com/Hostel.2005.1080p.BluRay.mp4';
    markStreamOfflineInCache(testUrl);

    const sampleStream = {
      id: 'hostel-1',
      addonId: 'test.recheck',
      addonName: 'RecheckAddon',
      name: 'Recheck 1080p',
      title: 'Hostel.2005.1080p.BluRay.mp4',
      kind: 'direct' as const,
      url: testUrl,
      qualityScore: 1080,
      qualityBadge: '1080p FHD',
    };

    // Before reset: marked offline and filtered out
    expect(applyCachedServerHealth([sampleStream])).toHaveLength(0);

    // After reset: offline cache cleared, stream restored
    resetStreamAndServerHealthCaches('tt0450278');
    expect(applyCachedServerHealth([sampleStream])).toHaveLength(1);

    // Also verify fetchStreamsFromAddons(..., { forceFresh: true }) bypasses streamListCache & CLIENT_JSON_CACHE
    let upstreamHits = 0;
    const prevFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => {
        upstreamHits += 1;
        return new Response(
          JSON.stringify({
            streams: [
              {
                name: 'Recheck 1080p',
                title: `Hostel.2005.1080p.BluRay.x264.mp4 · Wave${upstreamHits}`,
                url: `https://cdn-recheck.example.com/files/Hostel.2005.1080p.mp4?wave=${upstreamHits}`,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const fakeAddon = {
        manifestUrl: 'https://addon-recheck.example.com/manifest.json',
        enabled: true,
        lastCheckedIso: new Date().toISOString(),
        manifest: {
          id: 'org.fablearc.recheck',
          version: '1.0.0',
          name: 'Recheck Addon',
          description: 'Test',
          resources: ['stream'],
          types: ['movie'],
          catalogs: [],
        },
      };
      const hostelItem = {
        id: 'tt0450278',
        imdbId: 'tt0450278',
        type: 'movie',
        name: 'Hostel',
        year: '2005',
        genres: ['Horror'],
        cast: [],
        director: [],
        writer: [],
        trailers: [],
        videos: [],
      };

      const first = await fetchStreamsFromAddons([fakeAddon], 'movie', 'tt0450278', hostelItem);
      expect(upstreamHits).toBe(1);
      expect(first[0]?.title).toContain('Wave1');

      // Cached call does not hit upstream again
      const secondCached = await fetchStreamsFromAddons([fakeAddon], 'movie', 'tt0450278', hostelItem);
      expect(upstreamHits).toBe(1);
      expect(secondCached[0]?.title).toContain('Wave1');

      // forceFresh call bypasses all caches and fetches Wave2
      const thirdFresh = await fetchStreamsFromAddons(
        [fakeAddon],
        'movie',
        'tt0450278',
        hostelItem,
        undefined,
        { forceFresh: true },
      );
      expect(upstreamHits).toBe(2);
      expect(thirdFresh[0]?.title).toContain('Wave2');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('supports Nuvio mobile addons (PencariMovie Telegram MP4s, PlavioHD /c/ upgrade, 1ClickStream IN1+USA7, NoTorrent), client-IP token preservation, 302 wrong-movie rejection, and plain-English UI badges', async () => {
    const {
      DEFAULT_BOOTSTRAP_MANIFEST_URLS,
      DEFAULT_NOTORRENT_MANIFEST_URL,
      DEFAULT_ONECLICKSTREAM_MANIFEST_URL,
      DEFAULT_ONECLICKSTREAM_USA7_MANIFEST_URL,
      DEFAULT_PENCARIMOVIE_MANIFEST_URL,
      DEFAULT_PENGUPLAY_MANIFEST_URL,
      DEFAULT_PLAVIO_MANIFEST_URL,
      doesResolvedUrlExplicitlyMismatchMedia,
      extractStreamQualityInfo,
      formatUserFriendlyAudioSpec,
      formatUserFriendlyQualityBadge,
      formatUserFriendlyServerStatus,
      isDirectCorsFastPathUrl,
      isDiscordOrPromoSpam,
      isIpBoundStreamUrl,
      isNoSeekStream,
      rankStreamsByResponsiveness,
      stripStreamOnlyProviderCatalogs,
      upgradeLegacyDefaultAddonUrl,
    } = await import('../src/addons/stremioProtocol');

    // 1. Nuvio phone addons present & legacy broken URLs auto-upgrade cleanly
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(DEFAULT_PENCARIMOVIE_MANIFEST_URL);
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(DEFAULT_PLAVIO_MANIFEST_URL);
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(DEFAULT_ONECLICKSTREAM_MANIFEST_URL);
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(DEFAULT_ONECLICKSTREAM_USA7_MANIFEST_URL);
    expect(DEFAULT_BOOTSTRAP_MANIFEST_URLS).toContain(DEFAULT_NOTORRENT_MANIFEST_URL);
    expect(
      upgradeLegacyDefaultAddonUrl(
        'https://hd.plavio.site/u/57rBC7jiSl9i_RIiqJ7kBg/manifest.json',
      ),
    ).toBe(DEFAULT_PLAVIO_MANIFEST_URL);
    expect(
      upgradeLegacyDefaultAddonUrl(
        'https://pengu.uk/%7B%22auth_token%22%3A%22jBIrOxA27mMz_WvoR_ZCAMR72uZegRCgWJzw9P0IIUQ%22%7D/manifest.json',
      ),
    ).toBe(DEFAULT_PENGUPLAY_MANIFEST_URL);
    // Custom private user PenguPlay tokens are never clobbered
    expect(
      upgradeLegacyDefaultAddonUrl(
        'https://pengu.uk/%7B%22auth_token%22%3A%22alice_private_token_999%22%7D/manifest.json',
      ),
    ).toContain('alice_private_token_999');

    // 2. PencariMovie direct MP4 streams with "• ⚡ Telegram • BluRay • H.264" are NOT dropped as promo spam,
    // while non-playable Telegram promo cards and "[Free Trial]" ads ARE blocked
    expect(
      extractStreamQualityInfo(
        'PencariMovie 1080p',
        'It Chapter Two (2019) • 1080p • ⚡ Telegram • BluRay • H.264 • 2.15 GB',
        '',
        true,
      ).isPromo,
    ).toBe(false);
    expect(isDiscordOrPromoSpam('Join our Telegram channel for updates', false)).toBe(true);
    expect(isDiscordOrPromoSpam('[Free Trial] Go Premium to watch 4K', true)).toBe(true);
    expect(
      isDiscordOrPromoSpam('https://www.paypal.com/ncp/payment/283WL2A4WG9AC', true),
    ).toBe(true);
    expect(
      isDiscordOrPromoSpam('Original Audio [FREE TRIAL]\nDirect Stream - Notorrent', true),
    ).toBe(false);

    // 3. Direct browser CORS fast-path enabled for PenguPlay, PencariMovie, PlavioHD, 1ClickStream & NoTorrent (0 Render bytes + client-IP tokens)
    expect(
      isDirectCorsFastPathUrl(
        `${DEFAULT_PENGUPLAY_MANIFEST_URL.replace('/manifest.json', '')}/stream/movie/tt7349950.json`,
      ),
    ).toBe(true);
    expect(
      isDirectCorsFastPathUrl(
        `${DEFAULT_PENCARIMOVIE_MANIFEST_URL.replace('/manifest.json', '')}/stream/movie/tt7349950.json`,
      ),
    ).toBe(true);
    expect(
      isDirectCorsFastPathUrl(
        'https://addon.notorrent2.workers.dev/stream/movie/tt7349950.json',
      ),
    ).toBe(true);

    // 4. Stream-only providers (PencariMovie, NoTorrent, DesiFlix) strip catalogs so homepage & search have 0 duplicate cards
    const strippedPencari = stripStreamOnlyProviderCatalogs(
      {
        id: 'com.pencarimovie.stremio',
        version: '1.0.0',
        name: 'PencariMovie',
        description: 'Direct MP4',
        resources: ['catalog', 'meta', 'stream'],
        types: ['movie', 'series'],
        catalogs: [{ id: 'top', type: 'movie', name: 'Pencari Top' }],
      },
      DEFAULT_PENCARIMOVIE_MANIFEST_URL,
    );
    expect(strippedPencari.catalogs).toEqual([]);
    expect(strippedPencari.resources).toEqual(['stream']);

    // 5. Client-IP-bound URLs preserve original stream.url instead of Render US datacenter resolvedUrl,
    // 302 wrong-movie filenames (`Ray.Gunn.2026...mkv` for It Chapter Two 2019) are rejected,
    // and mobileNetwork mode selects fast 1080p H.264 MP4 over bloated 18 GB 4K HEVC MKV!
    expect(isIpBoundStreamUrl('https://pengu.uk/play/abc123/tt7349950')).toBe(true);
    expect(isIpBoundStreamUrl('https://stream1.pencarimovie.com/direct/tt7349950.mp4')).toBe(true);
    const itChapterTwo = {
      id: 'tt7349950',
      imdbId: 'tt7349950',
      type: 'movie',
      name: 'It Chapter Two',
      year: '2019',
      genres: ['Horror'],
      cast: [],
      director: [],
      writer: [],
      trailers: [],
      videos: [],
    };
    expect(
      doesResolvedUrlExplicitlyMismatchMedia(
        'https://cdn.hubcloud.example/files/Ray.Gunn.2026.1080p.NF.WEB-DL.Multi.mkv',
        'movie',
        'tt7349950',
        itChapterTwo,
      ),
    ).toBe(true);
    expect(
      doesResolvedUrlExplicitlyMismatchMedia(
        'https://cdn.hubcloud.example/files/Ray_Gunn_2026_1080p_WEB-DL.mkv',
        'movie',
        'tt7349950',
        itChapterTwo,
      ),
    ).toBe(true);
    expect(
      doesResolvedUrlExplicitlyMismatchMedia(
        'https://cdn.example.com/streams/video-S01E01-1080p.mp4',
        'series',
        'tt6156584:1:1',
        { id: 'tt6156584', name: 'Snowpiercer', year: '2020' },
      ),
    ).toBe(false);
    expect(
      doesResolvedUrlExplicitlyMismatchMedia(
        'https://cdn.example.com/streams/movie-2024-1080p.mp4',
        'movie',
        'tt7349950',
        itChapterTwo,
      ),
    ).toBe(false);
    expect(
      doesResolvedUrlExplicitlyMismatchMedia(
        'https://cdn.example.com/streams/video-1080p.mp4',
        'movie',
        'tt7349950',
        itChapterTwo,
      ),
    ).toBe(false);

    const prevFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                id: 'heavy-4k-hevc',
                ok: true,
                unreachable: false,
                isHttps: true,
                supportsByteRange: true,
                resolvedUrl: 'https://r2.example.com/It.Chapter.Two.2019.2160p.HEVC.10bit.mkv',
                ttfbMs: 280,
                speedMbps: 22,
                responsivenessScore: 690,
                statusBadge: '280ms',
              },
              {
                id: 'mobile-1080p-mp4',
                ok: true,
                unreachable: false,
                isHttps: true,
                supportsByteRange: true,
                resolvedUrl: 'https://us-datacenter-signed.pengu.uk/token-bound-to-render.mp4',
                ttfbMs: 260,
                speedMbps: 24,
                responsivenessScore: 700,
                statusBadge: '260ms',
              },
              {
                id: 'wrong-movie-redirect',
                ok: true,
                unreachable: false,
                isHttps: true,
                supportsByteRange: true,
                resolvedUrl: 'https://cdn.example.com/Ray.Gunn.2026.2160p.WEB-DL.mkv',
                ttfbMs: 190,
                speedMbps: 30,
                responsivenessScore: 800,
                statusBadge: '190ms',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch;

      const rankedMobile = await rankStreamsByResponsiveness(
        [
          {
            id: 'heavy-4k-hevc',
            addonId: 'hdhub',
            addonName: 'HdHub',
            name: 'HdHub 4K HEVC',
            title: 'It.Chapter.Two.2019.2160p.10bit.HEVC.BluRay.mkv',
            kind: 'direct',
            url: 'https://r2.example.com/It.Chapter.Two.2019.2160p.HEVC.10bit.mkv',
            qualityScore: 2160,
            qualityBadge: '4K UHD',
            sizeBytes: 18 * 1024 * 1024 * 1024,
          },
          {
            id: 'mobile-1080p-mp4',
            addonId: 'pengu',
            addonName: 'PenguPlay',
            name: 'PenguPlay 1080p MP4',
            title: 'It.Chapter.Two.2019.1080p.BluRay.x264.Dual-Audio.mp4',
            kind: 'direct',
            url: 'https://pengu.uk/play/client-ip-route/tt7349950',
            qualityScore: 1080,
            qualityBadge: '1080p FHD',
            audioScore: 1,
            isMultiAudio: true,
            sizeBytes: 2.2 * 1024 * 1024 * 1024,
          },
          {
            id: 'wrong-movie-redirect',
            addonId: '1click',
            addonName: '1ClickStream',
            name: '1Click 4KHDHub',
            title: 'It Chapter Two 2019 4K',
            kind: 'direct',
            url: 'https://hub.example.com/file/999',
            qualityScore: 2160,
            qualityBadge: '4K UHD',
            sizeBytes: 8 * 1024 * 1024 * 1024,
          },
        ],
        'test-token',
        {
          forceFresh: true,
          mobileNetwork: true,
          mediaType: 'movie',
          videoId: 'tt7349950',
          mediaItem: itChapterTwo,
        },
      );

      // Wrong-movie 302 redirect dropped!
      expect(rankedMobile.some((s) => s.id === 'wrong-movie-redirect')).toBe(false);
      // Mobile winner is the 2.2 GB 1080p H.264 MP4 (isTopResponsive: true) AND its PenguPlay URL was NOT overwritten by Render's datacenter token!
      const mobileWinner = rankedMobile.find((s) => s.isTopResponsive);
      expect(mobileWinner?.id).toBe('mobile-1080p-mp4');
      expect(mobileWinner?.resolvedDirectUrl).toBe(
        'https://pengu.uk/play/client-ip-route/tt7349950',
      );
    } finally {
      globalThis.fetch = prevFetch;
    }

    // 6. Plain-English UI badge formatters & Plays from Start compatibility
    expect(formatUserFriendlyQualityBadge('4K UHD')).toBe('4K Ultra HD');
    expect(formatUserFriendlyQualityBadge('1080p FHD')).toBe('1080p Full HD');
    expect(formatUserFriendlyQualityBadge('HD Remux')).toBe('Original HD');
    expect(formatUserFriendlyServerStatus('No Seek · 200')).toBe('Plays from Start');
    expect(formatUserFriendlyServerStatus('240ms', 240)).toBe('Fast');
    expect(formatUserFriendlyServerStatus('1100ms', 1100)).toBe('Good');
    expect(formatUserFriendlyServerStatus('Slow / Timeout')).toBe('Slow');
    expect(formatUserFriendlyAudioSpec('eac3', '5.1')).toBe('Surround 5.1');
    expect(isNoSeekStream({ serverStatusBadge: 'Plays from Start' })).toBe(true);
  });
});
