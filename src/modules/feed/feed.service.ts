import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventType, FeedSource, PlanCard, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { FeedConfigurationService } from './feed-config.service';
import { FeedFanoutService } from './feed-fanout.service';
import { PlanCardService } from '../plans/plan-card.service';
import {
  composeFeedPage,
  RankedFeedCandidate,
  scoreFeedCandidate,
} from './feed-ranking';
import {
  measureSync,
  recordRankingTiming,
} from '../../common/timing/request-timing';
import {
  BaseCursorPayload,
  buildCursorPage,
  decodeCursor,
  encodeCursor,
  PaginatedResult,
  parseBoundedLimit,
} from '../../common/pagination/cursor';
import { runInBackground } from '../../common/serverless/background';

const SESSION_TTL_SECONDS = 30 * 60;
const SNAPSHOT_STALE_MS = 5 * 60 * 1000;
const MAX_LIMIT = 30;
const CANDIDATE_LIMIT = 600;

interface FeedSnapshotRecord {
  entries: PageEntry[];
  createdAt: number;
  sessionId: string;
  revision: number;
  version: number;
}

interface FeedSessionCursor extends BaseCursorPayload {
  k: 'feed';
  sid: string;
  v: number;
  off: number;
}

interface TopPlansCursor extends BaseCursorPayload {
  k: 'feed_top';
  pop: number;
  dt: string;
  id: string;
}

type FeedCandidate = {
  id: string;
  userId: string;
  ville: string;
  createdAt: Date;
  isFeatured: boolean;
  boostsCount: number;
  sharesCount: number;
  categoryIds: string[];
  categories: Array<{ id: string }>;
  _count: { favorites: number; comments: number; boosts: number };
};
type CandidateRef = { id: string; score: number };
type PageEntry = { id: string; source: FeedSource; score: number };

@Injectable()
export class FeedService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configuration: FeedConfigurationService,
    private readonly planCards: PlanCardService,
    @Optional() private readonly fanout?: FeedFanoutService,
  ) {}

  async getRecommended(
    clerkId: string,
    options: {
      cursor?: string;
      limit?: number;
      sessionId?: string;
      refresh?: boolean;
    } = {},
  ): Promise<PaginatedResult<Record<string, unknown>> & { sessionId: string }> {
    const decoded =
      options.cursor && !options.refresh
        ? decodeCursor<FeedSessionCursor>(options.cursor, 'feed')
        : null;
    const defaultLimit = decoded ? 10 : 6;
    const limit = parseBoundedLimit(options.limit, defaultLimit, MAX_LIMIT);
    const offset = decoded ? Math.max(0, decoded.off) : 0;

    const sessionId = options.refresh
      ? randomUUID()
      : (decoded?.sid ?? options.sessionId ?? randomUUID());
    if (!/^[\w-]{1,80}$/.test(sessionId)) {
      throw new BadRequestException('sessionId invalide.');
    }

    const [user, { version, settings }, revision] = await Promise.all([
      this.prisma.findUserByIdOrClerkId(clerkId),
      this.configuration.getConfiguration(),
      this.redis.getFeedRevision(),
    ]);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    if (!settings.enabled) {
      const interests = await this.prisma.userInterest.findMany({
        where: { userId: user.id },
        select: { categorieId: true },
      });
      const legacyPlans = await this.getLegacyRecommended(
        clerkId,
        user.ville,
        interests,
      );
      const viewerStateMap = await this.planCards.getViewerStateMap(
        user.id,
        legacyPlans.map((p) => p.id),
      );
      return {
        sessionId,
        items: legacyPlans.map((p) => ({
          ...p,
          ...(viewerStateMap.get(p.id) ?? {
            isBoosted: false,
            isFavorited: false,
          }),
        })),
        nextCursor: null,
        hasMore: false,
      };
    }

    const sessionKey = `feed:session:v2:${user.id}:${sessionId}:revision:${revision}:config:${version}`;
    const userSnapshotKey = `feed:snapshot:v1:${user.id}`;
    const [cachedSession, cachedSnapshot] = await Promise.all([
      this.redis.get(sessionKey) as Promise<PageEntry[] | null>,
      !decoded && !options.refresh
        ? (this.redis.get(
            userSnapshotKey,
          ) as Promise<FeedSnapshotRecord | null>)
        : Promise.resolve(null),
    ]);
    let sessionEntries: PageEntry[];

    if (cachedSession?.length) {
      sessionEntries = cachedSession;
    } else if (
      cachedSnapshot?.entries?.length &&
      cachedSnapshot.revision === revision &&
      cachedSnapshot.version === version
    ) {
      sessionEntries = cachedSnapshot.entries;
      await this.redis.set(sessionKey, sessionEntries, SESSION_TTL_SECONDS);
      if (Date.now() - cachedSnapshot.createdAt > SNAPSHOT_STALE_MS) {
        runInBackground(
          this.buildAndStoreFeedSnapshot(
            user,
            sessionId,
            revision,
            version,
            settings,
          ),
        );
      }
    } else {
      sessionEntries = await this.buildAndStoreFeedSnapshot(
        user,
        sessionId,
        revision,
        version,
        settings,
      );
    }
    runInBackground(this.redis.recordUserActivity(user.id));
    const entries = sessionEntries.slice(offset, offset + limit);
    const entryIds = entries.map((entry) => entry.id);

    const [cards, viewerStateMap] = await Promise.all([
      entryIds.length
        ? this.prisma.planCard.findMany({
            where: { planId: { in: entryIds } },
          })
        : Promise.resolve([] as PlanCard[]),
      this.planCards.getViewerStateMap(user.id, entryIds),
    ]);
    const byId = new Map(cards.map((card) => [card.planId, card]));
    const items = entries.flatMap((entry) => {
      const card = byId.get(entry.id);
      if (!card) return [];
      const state = viewerStateMap.get(card.planId) ?? {
        isBoosted: false,
        isFavorited: false,
      };
      return [
        {
          ...this.planCards.mapCardToResponse(card, state),
          source: entry.source,
        },
      ];
    });
    const nextOffset = offset + entries.length;
    const hasMore = nextOffset < sessionEntries.length;
    const nextCursor = hasMore
      ? encodeCursor<FeedSessionCursor>({
          k: 'feed',
          sid: sessionId,
          v: revision,
          off: nextOffset,
          exp: Date.now() + SESSION_TTL_SECONDS * 1000,
        })
      : null;

    return {
      sessionId,
      items,
      nextCursor,
      hasMore,
    };
  }

  private async buildAndStoreFeedSnapshot(
    user: { id: string; ville: string | null },
    sessionId: string,
    revision: number,
    version: number,
    settings: Awaited<
      ReturnType<FeedConfigurationService['getConfiguration']>
    >['settings'],
  ): Promise<PageEntry[]> {
    const [
      interests,
      following,
      preferences,
      affinities,
      redisSeen,
      persistedSeen,
    ] = await Promise.all([
      this.prisma.userInterest.findMany({
        where: { userId: user.id },
        select: { categorieId: true },
      }),
      this.prisma.follow.findMany({
        where: { followerId: user.id },
        select: { followingId: true },
      }),
      this.prisma.userCategoryPreference.findMany({
        where: { userId: user.id, hidden: true },
        select: { categoryId: true },
      }),
      this.prisma.userCategoryAffinity.findMany({
        where: { userId: user.id },
        select: { categoryId: true, score: true },
      }),
      this.redis.getSetMembers(`feed:seen:${user.id}:${sessionId}`),
      this.prisma.userEvent.findMany({
        where: {
          userId: user.id,
          sessionId,
          eventType: { in: [EventType.IMPRESSION, EventType.VIEW] },
        },
        select: { planId: true },
      }),
    ]);
    const seen = new Set(redisSeen);
    for (const event of persistedSeen) seen.add(event.planId);
    const pools = await this.getCandidatePools(
      {
        id: user.id,
        ville: user.ville,
        interests,
        following,
        preferences,
        affinities,
      },
      seen,
      revision,
      version,
      settings,
    );
    const candidateCount = Object.values(pools).reduce(
      (total, pool) => total + pool.length,
      0,
    );
    const selected = measureSync(recordRankingTiming, () =>
      composeFeedPage(
        pools,
        candidateCount,
        settings.feed,
        `${user.id}:${sessionId}`,
      ),
    );
    const featuredCandidates = [
      ...pools[FeedSource.DISCOVERY],
      ...pools[FeedSource.INTEREST],
      ...pools[FeedSource.FOLLOWING],
    ].filter((item) => item.isFeatured);
    const uniqueFeatured = Array.from(
      new Map(featuredCandidates.map((item) => [item.id, item])).values(),
    );
    const selectedWithFeatured = [...selected];
    for (const [fIdx, featured] of uniqueFeatured.entries()) {
      const alreadyInTop = selectedWithFeatured.some(
        (entry, idx) => entry.id === featured.id && idx < (fIdx + 1) * 6,
      );
      if (!alreadyInTop) {
        const existingIdx = selectedWithFeatured.findIndex(
          (e) => e.id === featured.id,
        );
        if (existingIdx >= 0) selectedWithFeatured.splice(existingIdx, 1);
        const targetSlot = Math.min(2 + fIdx * 6, selectedWithFeatured.length);
        selectedWithFeatured.splice(targetSlot, 0, featured);
      }
    }
    const entries: PageEntry[] = selectedWithFeatured.map(
      ({ id, source, score }) => ({ id, source, score }),
    );

    const sessionKey = `feed:session:v2:${user.id}:${sessionId}:revision:${revision}:config:${version}`;
    const userSnapshotKey = `feed:snapshot:v1:${user.id}`;
    const snapshot: FeedSnapshotRecord = {
      entries,
      createdAt: Date.now(),
      sessionId,
      revision,
      version,
    };
    await Promise.all([
      this.redis.set(sessionKey, entries, SESSION_TTL_SECONDS),
      this.redis.set(userSnapshotKey, snapshot, SESSION_TTL_SECONDS),
    ]);
    return entries;
  }

  async prewarmActiveUsers(batchLimit = 100): Promise<{
    activeUsers: number;
    warmed: number;
    skippedFresh: number;
  }> {
    const userIds = await this.redis.getActiveUsers24h(batchLimit);
    if (userIds.length === 0) {
      return { activeUsers: 0, warmed: 0, skippedFresh: 0 };
    }
    const [{ version, settings }, revision] = await Promise.all([
      this.configuration.getConfiguration(),
      this.redis.getFeedRevision(),
    ]);
    if (!settings.enabled) {
      return { activeUsers: userIds.length, warmed: 0, skippedFresh: 0 };
    }

    let warmed = 0;
    let skippedFresh = 0;
    const concurrency = 10;
    for (let i = 0; i < userIds.length; i += concurrency) {
      const slice = userIds.slice(i, i + concurrency);
      await Promise.all(
        slice.map(async (userId) => {
          const existing = (await this.redis.get(
            `feed:snapshot:v1:${userId}`,
          )) as FeedSnapshotRecord | null;
          if (
            existing &&
            existing.revision === revision &&
            existing.version === version &&
            Date.now() - existing.createdAt < SNAPSHOT_STALE_MS
          ) {
            skippedFresh += 1;
            return;
          }
          const user = await this.prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, ville: true },
          });
          if (!user) return;
          await this.buildAndStoreFeedSnapshot(
            user,
            existing?.sessionId ?? randomUUID(),
            revision,
            version,
            settings,
          );
          warmed += 1;
        }),
      );
    }
    return { activeUsers: userIds.length, warmed, skippedFresh };
  }

  private async getLegacyRecommended(
    clerkId: string,
    userVille: string | null,
    interests: Array<{ categorieId: string }>,
  ): Promise<Array<ReturnType<PlanCardService['mapCardToResponse']>>> {
    const cacheKey = `feed:recommended:${clerkId}`;
    const cached: unknown = await this.redis.get(cacheKey);
    if (Array.isArray(cached)) {
      return cached as Array<ReturnType<PlanCardService['mapCardToResponse']>>;
    }

    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const cards = await this.prisma.planCard.findMany({
      where: { publishedAt: { gte: since30d } },
      take: 100,
      orderBy: [{ publishedAt: 'desc' }, { planId: 'desc' }],
    });
    const categoryIds = new Set(
      interests.map((interest) => interest.categorieId),
    );
    const scored = cards.map((card) => {
      const ageDays = (Date.now() - card.publishedAt.getTime()) / 86_400_000;
      const freshness = Math.max(0, 30 - ageDays);
      const popularity = Math.min(
        40,
        card.favoritesCount * 5 + card.boostsCount * 4 + card.commentsCount,
      );
      const relevance = card.categoryIds.some((id) => categoryIds.has(id))
        ? 20
        : 0;
      const cityBonus =
        userVille && card.city.toLowerCase() === userVille.toLowerCase()
          ? 0.2
          : 0;
      return {
        card,
        score: Math.round(
          (freshness + popularity + relevance) * (1 + cityBonus),
        ),
      };
    });
    const sorted = scored.sort((a, b) => b.score - a.score);
    const result = sorted
      .slice(0, 20)
      .map(({ card }) => this.planCards.mapCardToResponse(card));
    await this.redis.set(cacheKey, result, 600);
    return result;
  }

  private async getCandidatePools(
    user: {
      id: string;
      ville: string | null;
      interests: Array<{ categorieId: string }>;
      following: Array<{ followingId: string }>;
      preferences: Array<{ categoryId: string }>;
      affinities: Array<{ categoryId: string; score: number }>;
    },
    seen: Set<string>,
    revision: number,
    configVersion: number,
    settings: Awaited<
      ReturnType<FeedConfigurationService['getConfiguration']>
    >['settings'],
  ): Promise<Record<FeedSource, RankedFeedCandidate[]>> {
    if (this.fanout?.isEnabled()) {
      return this.fanout.getPoolsForUser(user, seen);
    }

    const sources = [
      FeedSource.INTEREST,
      FeedSource.FOLLOWING,
      FeedSource.DISCOVERY,
    ];
    const cacheKeys = sources.map(
      (source) =>
        `feed:candidates:v2:${user.id}:${source}:${revision}:${configVersion}`,
    );
    const cached = await Promise.all(
      cacheKeys.map((key) => this.redis.get(key)),
    );
    const allCached = cached.every((pool) => Array.isArray(pool));
    const explicitInterests = new Set(
      user.interests.map((interest) => interest.categorieId),
    );
    const hiddenCategories = new Set(
      user.preferences.map((preference) => preference.categoryId),
    );
    const affinity = new Map(
      user.affinities.map((item) => [item.categoryId, item.score]),
    );
    const followedUsers = new Set(
      user.following.map((follow) => follow.followingId),
    );
    let candidates: FeedCandidate[];

    if (allCached) {
      const ids = [
        ...new Set(
          (cached as CandidateRef[][]).flat().map((candidate) => candidate.id),
        ),
      ];
      const rows = ids.length
        ? await this.prisma.planCard.findMany({
            where: { planId: { in: ids } },
            select: {
              planId: true,
              authorId: true,
              city: true,
              publishedAt: true,
              isFeatured: true,
              boostsCount: true,
              favoritesCount: true,
              commentsCount: true,
              sharesCount: true,
              categoryIds: true,
            },
          })
        : [];
      candidates = rows.map((row) => ({
        id: row.planId,
        userId: row.authorId,
        ville: row.city,
        createdAt: row.publishedAt,
        isFeatured: row.isFeatured,
        boostsCount: row.boostsCount,
        sharesCount: row.sharesCount,
        categoryIds: row.categoryIds,
        categories: row.categoryIds.map((id) => ({ id })),
        _count: {
          favorites: row.favoritesCount,
          comments: row.commentsCount,
          boosts: row.boostsCount,
        },
      }));
    } else {
      const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const interestCategoryIds = Array.from(
        new Set([
          ...explicitInterests,
          ...Array.from(affinity.entries())
            .filter(([, score]) => score > 0.25)
            .map(([id]) => id),
        ]),
      );
      const followedIds = Array.from(followedUsers);
      const cardCandidateSelect = {
        planId: true,
        authorId: true,
        city: true,
        publishedAt: true,
        isFeatured: true,
        boostsCount: true,
        favoritesCount: true,
        commentsCount: true,
        sharesCount: true,
        categoryIds: true,
      } satisfies Prisma.PlanCardSelect;

      // Run the 3 pool queries in parallel directly on PlanCard (no joins)
      const [interestCards, followingCards, discoveryCards] = await Promise.all(
        [
          interestCategoryIds.length > 0
            ? this.prisma.planCard.findMany({
                where: {
                  publishedAt: { gte: since },
                  authorId: { not: user.id },
                  categoryIds: { hasSome: interestCategoryIds },
                },
                take: 250,
                orderBy: [{ publishedAt: 'desc' }, { planId: 'desc' }],
                select: cardCandidateSelect,
              })
            : user.ville
              ? this.prisma.planCard.findMany({
                  where: {
                    publishedAt: { gte: since },
                    authorId: { not: user.id },
                    city: { equals: user.ville, mode: 'insensitive' },
                  },
                  take: 200,
                  orderBy: [{ publishedAt: 'desc' }, { planId: 'desc' }],
                  select: cardCandidateSelect,
                })
              : Promise.resolve([]),
          followedIds.length > 0
            ? this.prisma.planCard.findMany({
                where: {
                  publishedAt: { gte: since },
                  authorId: { in: followedIds },
                },
                take: 200,
                orderBy: [{ publishedAt: 'desc' }, { planId: 'desc' }],
                select: cardCandidateSelect,
              })
            : Promise.resolve([]),
          this.prisma.planCard.findMany({
            where: {
              OR: [{ publishedAt: { gte: since } }, { isFeatured: true }],
              authorId: { not: user.id },
            },
            take: 250,
            orderBy: [
              { popularity: 'desc' },
              { publishedAt: 'desc' },
              { planId: 'desc' },
            ],
            select: cardCandidateSelect,
          }),
        ],
      );

      const mergedMap = new Map<string, FeedCandidate>();
      for (const row of [
        ...interestCards,
        ...followingCards,
        ...discoveryCards,
      ]) {
        if (!mergedMap.has(row.planId)) {
          mergedMap.set(row.planId, {
            id: row.planId,
            userId: row.authorId,
            ville: row.city,
            createdAt: row.publishedAt,
            isFeatured: row.isFeatured,
            boostsCount: row.boostsCount,
            sharesCount: row.sharesCount,
            categoryIds: row.categoryIds,
            categories: row.categoryIds.map((id) => ({ id })),
            _count: {
              favorites: row.favoritesCount,
              comments: row.commentsCount,
              boosts: row.boostsCount,
            },
          });
        }
      }
      candidates = Array.from(mergedMap.values());
    }

    const pools: Record<FeedSource, RankedFeedCandidate[]> = {
      [FeedSource.INTEREST]: [],
      [FeedSource.FOLLOWING]: [],
      [FeedSource.DISCOVERY]: [],
    };
    const cachedIds = new Set<string>();

    if (allCached) {
      for (const [poolIndex, source] of sources.entries()) {
        const refs = cached[poolIndex] as CandidateRef[];
        const refById = new Map(refs.map((ref) => [ref.id, ref]));
        for (const plan of candidates) {
          const ref = refById.get(plan.id);
          if (!ref || seen.has(plan.id)) continue;
          pools[source].push({
            ...plan,
            createdAt: new Date(plan.createdAt),
            score: ref.score,
            source,
          });
          cachedIds.add(plan.id);
        }
      }
      return pools;
    }

    const now = Date.now();
    for (const plan of candidates) {
      if (seen.has(plan.id)) continue;
      const categoryIds = plan.categoryIds;
      if (categoryIds.some((id) => hiddenCategories.has(id))) continue;

      const hasInterest = categoryIds.some((id) => explicitInterests.has(id));
      const hasAffinity = categoryIds.some(
        (id) => (affinity.get(id) ?? 0) > 0.25,
      );
      const isFollowed = followedUsers.has(plan.userId);
      const sameCity =
        !!user.ville &&
        plan.ville.toLocaleLowerCase() === user.ville.toLocaleLowerCase();
      const base = {
        ...plan,
        score: 0,
        source: FeedSource.DISCOVERY,
      };
      const baseScore = scoreFeedCandidate(base, {
        now,
        seed: `${user.id}:${plan.id}`,
        halfLifeHours: settings.feed.freshnessHalfLifeHours,
        freshnessWeight: settings.feed.freshnessWeight,
        popularityWeight: settings.feed.popularityWeight,
        affinityWeight: settings.feed.affinityWeight,
        affinity: categoryIds.reduce(
          (total, id) => total + (affinity.get(id) ?? 0),
          0,
        ),
        sameCity,
      });
      const score = plan.isFeatured ? baseScore + 2.5 : baseScore;
      const ranked = { ...base, score };

      if (explicitInterests.size === 0 && affinity.size === 0 && !isFollowed) {
        pools[sameCity ? FeedSource.INTEREST : FeedSource.DISCOVERY].push(
          ranked,
        );
      } else if (hasInterest || hasAffinity) {
        pools[FeedSource.INTEREST].push({
          ...ranked,
          source: FeedSource.INTEREST,
        });
      } else if (isFollowed) {
        pools[FeedSource.FOLLOWING].push({
          ...ranked,
          source: FeedSource.FOLLOWING,
        });
      } else {
        pools[FeedSource.DISCOVERY].push({
          ...ranked,
          source: FeedSource.DISCOVERY,
        });
      }
      cachedIds.add(plan.id);
    }

    for (const [index, source] of sources.entries()) {
      const sorted = pools[source].sort((a, b) => b.score - a.score);
      const windowed = this.selectAdaptiveWindow(sorted);
      const refs = windowed
        .slice(0, CANDIDATE_LIMIT)
        .map(({ id, score }) => ({ id, score }));
      pools[source] = windowed.slice(0, CANDIDATE_LIMIT);
      await this.redis.set(
        cacheKeys[index],
        refs,
        settings.candidateTtlSeconds,
      );
    }
    return pools;
  }

  private selectAdaptiveWindow(
    candidates: RankedFeedCandidate[],
  ): RankedFeedCandidate[] {
    for (const days of [7, 14, 30]) {
      const cutoff = Date.now() - days * 86_400_000;
      const eligible = candidates.filter(
        (candidate) => candidate.createdAt.getTime() >= cutoff,
      );
      if (eligible.length >= 20) return eligible;
    }
    return candidates;
  }

  async getTopWeekly(
    viewerClerkId?: string,
    options: { cursor?: string; limit?: number } = {},
  ): Promise<PaginatedResult<Record<string, unknown>>> {
    const limit = parseBoundedLimit(options.limit, 10, MAX_LIMIT);
    const decoded = options.cursor
      ? decodeCursor<TopPlansCursor>(options.cursor, 'feed_top')
      : null;

    const cacheKey = decoded ? null : `feed:top_weekly:v3:first:l${limit}`;
    const loadRows = async () => {
      if (decoded) {
        const cursorDate = new Date(decoded.dt);
        return this.prisma.$queryRaw<PlanCard[]>`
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
            popularity, published_at AS "publishedAt", updated_at AS "updatedAt"
          FROM plan_cards
          WHERE (popularity, published_at, plan_id) < (${decoded.pop}::double precision, ${cursorDate}::timestamptz, ${decoded.id}::text)
          ORDER BY popularity DESC, published_at DESC, plan_id DESC
          LIMIT ${limit + 1}
        `;
      }
      return this.prisma.planCard.findMany({
        take: limit + 1,
        orderBy: [
          { popularity: 'desc' },
          { publishedAt: 'desc' },
          { planId: 'desc' },
        ],
      });
    };

    const [rows, viewer] = await Promise.all([
      cacheKey ? this.redis.getOrSet(cacheKey, 60, loadRows) : loadRows(),
      viewerClerkId
        ? this.prisma.findUserByIdOrClerkId(viewerClerkId)
        : Promise.resolve(null),
    ]);

    const page = buildCursorPage(rows, limit, (last) => ({
      k: 'feed_top',
      pop: last.popularity,
      dt: new Date(last.publishedAt).toISOString(),
      id: last.planId,
    }));

    const viewerStateMap = await this.planCards.getViewerStateMap(
      viewer?.id,
      page.items.map((c) => c.planId),
    );
    return {
      items: page.items.map((card) =>
        this.planCards.mapCardToResponse(
          card,
          viewer
            ? (viewerStateMap.get(card.planId) ?? {
                isBoosted: false,
                isFavorited: false,
              })
            : undefined,
        ),
      ),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }
}
