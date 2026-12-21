import { BadRequestException, Injectable } from '@nestjs/common';
import { PlanCard } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PlanCardService } from '../plans/plan-card.service';
import {
  BaseCursorPayload,
  buildCursorPage,
  decodeCursor,
  parseBoundedLimit,
} from '../../common/pagination/cursor';

interface SearchCursor extends BaseCursorPayload {
  k: 'search';
  r: number;
  dt: string;
  id: string;
}

type RankedPlanCardRow = PlanCard & { searchRank: number };

@Injectable()
export class SearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly planCards: PlanCardService,
  ) {}

  async search(
    query: string,
    options: { cursor?: string; limit?: number } = {},
  ) {
    const trimmed = query?.trim() ?? '';
    if (!trimmed) {
      return {
        items: [],
        nextCursor: null,
        hasMore: false,
        users: [],
        plans: [],
        cities: [],
        categories: [],
      };
    }
    if (trimmed.length > 100) {
      throw new BadRequestException(
        'La recherche ne peut pas dépasser 100 caractères.',
      );
    }

    const limit = parseBoundedLimit(options.limit, 15, 30);
    const decoded = options.cursor
      ? decodeCursor<SearchCursor>(options.cursor, 'search')
      : null;

    const contains = { contains: trimmed, mode: 'insensitive' as const };
    const likePattern = `%${trimmed}%`;
    const cursorDate = decoded ? new Date(decoded.dt) : null;

    const [users, planRows, categories, cityRows] = await Promise.all([
      decoded
        ? Promise.resolve([])
        : this.prisma.user.findMany({
            where: { nom: contains },
            select: { id: true, nom: true, avatarUrl: true },
            take: 10,
          }),
      cursorDate && decoded
        ? this.prisma.$queryRaw<RankedPlanCardRow[]>`
            SELECT * FROM (
              SELECT
                plan_id AS "planId", author_id AS "authorId", author_name AS "authorName",
                author_username AS "authorUsername", author_avatar AS "authorAvatar",
                title, excerpt, city, latitude, longitude, category_ids AS "categoryIds",
                media_kind AS "mediaKind", cover_url AS "coverUrl", photo_urls AS "photoUrls",
                poster_url AS "posterUrl", video_url AS "videoUrl", media_count AS "mediaCount",
                reel_format AS "reelFormat", reel_ready_at AS "reelReadyAt",
                music_track_id AS "musicTrackId", music_title AS "musicTitle",
                music_artist AS "musicArtist", music_artwork_url AS "musicArtworkUrl",
                music_start_sec AS "musicStartSec", mute_video_audio AS "muteVideoAudio",
                is_featured AS "isFeatured", show_in_reels AS "showInReels",
                boosts_count AS "boostsCount", favorites_count AS "favoritesCount",
                comments_count AS "commentsCount", shares_count AS "sharesCount",
                views_count AS "viewsCount",
                popularity, published_at AS "publishedAt", updated_at AS "updatedAt",
                (
                  COALESCE(ts_rank(search_vector, plainto_tsquery('french', unaccent(${trimmed}))), 0)
                  + COALESCE(similarity(title, ${trimmed}), 0)
                )::double precision AS "searchRank"
              FROM plan_cards
              WHERE
                search_vector @@ plainto_tsquery('french', unaccent(${trimmed}))
                OR title % ${trimmed}
                OR title ILIKE ${likePattern}
                OR city ILIKE ${likePattern}
            ) ranked
            WHERE ("searchRank", "publishedAt", "planId") < (${decoded.r}::double precision, ${cursorDate}::timestamptz, ${decoded.id}::text)
            ORDER BY "searchRank" DESC, "publishedAt" DESC, "planId" DESC
            LIMIT ${limit + 1}
          `
        : this.prisma.$queryRaw<RankedPlanCardRow[]>`
            SELECT
              plan_id AS "planId", author_id AS "authorId", author_name AS "authorName",
              author_username AS "authorUsername", author_avatar AS "authorAvatar",
              title, excerpt, city, latitude, longitude, category_ids AS "categoryIds",
              media_kind AS "mediaKind", cover_url AS "coverUrl", photo_urls AS "photoUrls",
              poster_url AS "posterUrl", video_url AS "videoUrl", media_count AS "mediaCount",
              reel_format AS "reelFormat", reel_ready_at AS "reelReadyAt",
              music_track_id AS "musicTrackId", music_title AS "musicTitle",
              music_artist AS "musicArtist", music_artwork_url AS "musicArtworkUrl",
              music_start_sec AS "musicStartSec", mute_video_audio AS "muteVideoAudio",
              is_featured AS "isFeatured", show_in_reels AS "showInReels",
              boosts_count AS "boostsCount", favorites_count AS "favoritesCount",
              comments_count AS "commentsCount", shares_count AS "sharesCount",
              views_count AS "viewsCount",
              popularity, published_at AS "publishedAt", updated_at AS "updatedAt",
              (
                COALESCE(ts_rank(search_vector, plainto_tsquery('french', unaccent(${trimmed}))), 0)
                + COALESCE(similarity(title, ${trimmed}), 0)
              )::double precision AS "searchRank"
            FROM plan_cards
            WHERE
              search_vector @@ plainto_tsquery('french', unaccent(${trimmed}))
              OR title % ${trimmed}
              OR title ILIKE ${likePattern}
              OR city ILIKE ${likePattern}
            ORDER BY "searchRank" DESC, "publishedAt" DESC, "planId" DESC
            LIMIT ${limit + 1}
          `,
      decoded
        ? Promise.resolve([])
        : this.prisma.category.findMany({
            where: {
              OR: [
                { nomFr: contains },
                { nomEn: contains },
                { slug: contains },
              ],
            },
            take: 10,
          }),
      decoded
        ? Promise.resolve([])
        : this.prisma.$queryRaw<Array<{ city: string }>>`
            SELECT DISTINCT city
            FROM plan_cards
            WHERE city ILIKE ${likePattern}
            ORDER BY city ASC
            LIMIT 10
          `,
    ]);

    const page = buildCursorPage(planRows, limit, (last) => ({
      k: 'search',
      r: Number(last.searchRank ?? 0),
      dt: new Date(last.publishedAt).toISOString(),
      id: last.planId,
    }));
    const items = page.items.map((card) =>
      this.planCards.mapCardToResponse(card),
    );

    return {
      items,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      users,
      plans: items,
      categories,
      cities: cityRows.map((row) => row.city),
    };
  }
}
