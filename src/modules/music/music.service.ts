import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ReelFormat } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';

export interface AudiusTrackItem {
  id: string;
  title: string;
  artist: string;
  durationSec: number;
  genre: string | null;
  mood: string | null;
  artworkUrl: string | null;
  license: string | null;
  streamUrl: string;
}

interface RawAudiusTrack {
  id?: string;
  title?: string;
  duration?: number;
  genre?: string;
  mood?: string;
  license?: string;
  is_streamable?: boolean;
  artwork?: Record<string, string> | null;
  cover_art_sizes?: Record<string, string> | null;
  user?: {
    name?: string;
    handle?: string;
  };
}

const AUDIUS_API_BASE = 'https://api.audius.co/v1';
const AUDIUS_APP_NAME = 'Planoka';
const TRENDING_TTL_SECONDS = 15 * 60;
const SEARCH_TTL_SECONDS = 5 * 60;
const STREAM_URL_TTL_SECONDS = 10 * 60;

@Injectable()
export class MusicService {
  private readonly logger = new Logger(MusicService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  private normalizeTrack(raw: RawAudiusTrack): AudiusTrackItem | null {
    if (!raw.id || !raw.title || raw.is_streamable === false) return null;
    const artworkObj = raw.cover_art_sizes ?? raw.artwork ?? {};
    const artworkUrl =
      artworkObj['480x480'] ||
      artworkObj['150x150'] ||
      artworkObj['1000x1000'] ||
      null;
    const artist = raw.user?.name || raw.user?.handle || 'Audius Artist';
    return {
      id: raw.id,
      title: raw.title,
      artist,
      durationSec:
        typeof raw.duration === 'number' && Number.isFinite(raw.duration)
          ? Math.max(1, Math.round(raw.duration))
          : 0,
      genre: raw.genre ?? null,
      mood: raw.mood ?? null,
      artworkUrl,
      license: raw.license ?? null,
      streamUrl: `/api/music/stream/${encodeURIComponent(raw.id)}`,
    };
  }

  private async fetchAudiusTracks(
    path: string,
    limit: number,
  ): Promise<AudiusTrackItem[]> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const separator = path.includes('?') ? '&' : '?';
      const url = `${AUDIUS_API_BASE}${path}${separator}app_name=${AUDIUS_APP_NAME}`;
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        throw new ServiceUnavailableException(
          `Audius API indisponible (${res.status}).`,
        );
      }
      const json = (await res.json()) as { data?: RawAudiusTrack[] };
      const rawList = Array.isArray(json.data) ? json.data : [];
      const normalized = rawList
        .map((item) => this.normalizeTrack(item))
        .filter((item): item is AudiusTrackItem => item !== null);

      // Prioritize commercial-friendly licenses over -NC tracks
      normalized.sort((a, b) => {
        const aNc = a.license?.toUpperCase().includes('-NC') ? 1 : 0;
        const bNc = b.license?.toUpperCase().includes('-NC') ? 1 : 0;
        return aNc - bNc;
      });
      return normalized.slice(0, limit);
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      this.logger.warn(
        `Erreur Audius (${path}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    } finally {
      clearTimeout(timeout);
    }
  }

  async getTrending(
    limit = 20,
    genre?: string,
  ): Promise<{ items: AudiusTrackItem[] }> {
    const safeLimit = Math.min(Math.max(limit, 1), 40);
    const cleanGenre = genre?.trim() || '';
    const cacheKey = `music:audius:trending:v1:${cleanGenre || 'all'}:l${safeLimit}`;
    const items = await this.redis.getOrSet(
      cacheKey,
      TRENDING_TTL_SECONDS,
      () =>
        this.fetchAudiusTracks(
          `/tracks/trending?limit=${Math.min(50, safeLimit * 2)}${cleanGenre ? `&genre=${encodeURIComponent(cleanGenre)}` : ''}`,
          safeLimit,
        ),
    );
    return { items };
  }

  async searchTracks(
    query: string,
    limit = 20,
  ): Promise<{ items: AudiusTrackItem[] }> {
    const trimmed = query.trim();
    if (!trimmed) return this.getTrending(limit);
    const safeLimit = Math.min(Math.max(limit, 1), 40);
    const cacheKey = `music:audius:search:v1:${trimmed.toLowerCase()}:l${safeLimit}`;
    const items = await this.redis.getOrSet(cacheKey, SEARCH_TTL_SECONDS, () =>
      this.fetchAudiusTracks(
        `/tracks/search?query=${encodeURIComponent(trimmed)}`,
        safeLimit,
      ),
    );
    return { items };
  }

  async resolveStreamUrl(trackId: string): Promise<string> {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(trackId)) {
      throw new BadRequestException('Identifiant de piste audio invalide.');
    }
    const cacheKey = `music:audius:stream:v1:${trackId}`;
    const cached = (await this.redis.get(cacheKey)) as string | null;
    if (cached) return cached;

    const fallbackUrl = `${AUDIUS_API_BASE}/tracks/${encodeURIComponent(trackId)}/stream?app_name=${AUDIUS_APP_NAME}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch(fallbackUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
      });
      const location = res.headers.get('location');
      if (
        location &&
        res.status >= 300 &&
        res.status < 400 &&
        location.startsWith('https://')
      ) {
        await this.redis.set(cacheKey, location, STREAM_URL_TTL_SECONDS);
        return location;
      }
      return fallbackUrl;
    } catch {
      return fallbackUrl;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Assigns Audius background music to existing eligible Reels that currently
   * have no musicTrackId (by default multi-photo carousels, optionally silent videos too).
   */
  async assignMusicToEligibleReels(options?: {
    includeVideos?: boolean;
    limit?: number;
  }): Promise<{ scanned: number; updated: number }> {
    const safeLimit = Math.min(Math.max(options?.limit ?? 100, 1), 500);
    const { items: tracks } = await this.getTrending(30);
    if (tracks.length === 0) {
      return { scanned: 0, updated: 0 };
    }

    const targets = await this.prisma.plan.findMany({
      where: {
        status: 'ACTIVE',
        showInReels: true,
        musicTrackId: null,
        reelFormat: options?.includeVideos
          ? { in: [ReelFormat.PHOTOS, ReelFormat.VIDEO] }
          : ReelFormat.PHOTOS,
      },
      orderBy: { createdAt: 'desc' },
      take: safeLimit,
      select: { id: true, reelFormat: true },
    });

    let updated = 0;
    for (let i = 0; i < targets.length; i += 1) {
      const plan = targets[i];
      const track = tracks[i % tracks.length];
      await this.prisma.$transaction(async (tx) => {
        await tx.plan.update({
          where: { id: plan.id },
          data: {
            musicTrackId: track.id,
            musicTitle: track.title.slice(0, 160),
            musicArtist: track.artist.slice(0, 120),
            musicArtworkUrl: track.artworkUrl,
            musicStartSec: 0,
            muteVideoAudio: false,
          },
        });
        await tx.planCard.updateMany({
          where: { planId: plan.id },
          data: {
            musicTrackId: track.id,
            musicTitle: track.title.slice(0, 160),
            musicArtist: track.artist.slice(0, 120),
            musicArtworkUrl: track.artworkUrl,
            musicStartSec: 0,
            muteVideoAudio: false,
          },
        });
      });
      updated += 1;
    }

    if (updated > 0) {
      await this.redis.bumpFeedRevision();
    }
    return { scanned: targets.length, updated };
  }
}
