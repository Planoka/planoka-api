import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  EventType,
  FeedSource,
  MediaProcessingStatus,
  PlanCard,
  Prisma,
  ReelLaunchStatus,
  ReelFormat,
  UsageSurface,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { FeedConfigurationService } from '../feed/feed-config.service';
import { PlanCardService } from '../plans/plan-card.service';
import { composeFeedPage, RankedFeedCandidate } from '../feed/feed-ranking';
import {
  measureSync,
  recordRankingTiming,
} from '../../common/timing/request-timing';
import {
  BaseCursorPayload,
  decodeCursor,
  encodeCursor,
  parseBoundedLimit,
} from '../../common/pagination/cursor';
import { runInBackground } from '../../common/serverless/background';
import { ReelEventDto } from './dto/reel-event.dto';

const SESSION_TTL_SECONDS = 30 * 60;
const MAX_LIMIT = 12;
const REELS_SIGNALS_PREFIX = 'reels:signals:v1';

interface ReelsSessionCursor extends BaseCursorPayload {
  k: 'reels';
  sid: string;
  v: number;
  off: number;
}

interface ReelsSessionSignals {
  categories: Record<string, number>;
  authors: Record<string, number>;
}

interface ReelsSnapshotRecord {
  entries: SessionEntry[];
  createdAt: number;
  version: number;
}

interface ReelMetricSnapshot {
  impressions: number;
  completions: number;
  watchedRatioSum: number;
  shares: number;
  favorites: number;
  boosts: number;
  planClicks: number;
  earlySkips: number;
}

interface ReelLaunchSnapshot {
  status: ReelLaunchStatus;
  impressions: number;
}

interface ReelCandidate {
  id: string;
  userId: string;
  ville: string;
  createdAt: Date;
  reelFormat: ReelFormat;
  reelReadyAt: Date | null;
  isFeatured: boolean;
  boostsCount: number;
  sharesCount: number;
  categories: Array<{ id: string }>;
  _count: { favorites: number; comments: number; boosts: number };
  reelMetric: ReelMetricSnapshot | null;
  reelLaunch: ReelLaunchSnapshot | null;
}

const legacyReelCandidateSelect = {
  id: true,
  userId: true,
  ville: true,
  createdAt: true,
  reelFormat: true,
  reelReadyAt: true,
  isFeatured: true,
  boostsCount: true,
  sharesCount: true,
  categories: { select: { id: true } },
  media: { select: { type: true, processingStatus: true } },
  _count: { select: { favorites: true, comments: true, boosts: true } },
  reelMetric: true,
  reelLaunch: true,
} satisfies Prisma.PlanSelect;

type SessionEntry = {
  id: string;
  source: FeedSource;
  authorId?: string;
  categoryIds?: string[];
  baseScore?: number;
};

type ReelRanked = RankedFeedCandidate & {
  plan: ReelCandidate;
  formatScore: number;
};

const REEL_EVENT_TYPES = new Set<EventType>([
  EventType.IMPRESSION,
  EventType.VIEW,
  EventType.COMPLETE,
  EventType.REPLAY,
  EventType.SKIP,
  EventType.PLAN_CLICK,
  EventType.SLIDE_ADVANCE,
  EventType.BOOST,
  EventType.FAVORITE,
  EventType.SHARE,
]);

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

@Injectable()
export class ReelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configuration: FeedConfigurationService,
    private readonly planCards: PlanCardService,
  ) {}

  async getFeed(
    clerkId: string,
    options: { limit?: number; sessionId?: string; cursor?: string },
  ) {
    const decoded = options.cursor
      ? decodeCursor<ReelsSessionCursor>(options.cursor, 'reels')
      : null;
    const limit = parseBoundedLimit(options.limit, 5, MAX_LIMIT);
    const offset = decoded ? Math.max(0, decoded.off) : 0;

    const sessionId = decoded?.sid ?? options.sessionId ?? randomUUID();
    if (!/^[\w-]{1,80}$/.test(sessionId)) {
      throw new BadRequestException('sessionId invalide.');
    }

    const [user, { version, settings }] = await Promise.all([
      this.prisma.findUserByIdOrClerkId(clerkId),
      this.configuration.getConfiguration(),
    ]);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    if (!settings.reelsEnabled) {
      return { sessionId, items: [], nextCursor: null, hasMore: false };
    }

    const sessionKey = `reels:session:v2:${user.id}:${sessionId}:config:${version}`;
    const snapshotKey = `reels:snapshot:v1:${user.id}`;
    const [cachedEntries, cachedSnapshot, sessionSignals] = await Promise.all([
      this.redis.get(sessionKey) as Promise<SessionEntry[] | null>,
      !decoded
        ? (this.redis.get(snapshotKey) as Promise<ReelsSnapshotRecord | null>)
        : Promise.resolve(null),
      decoded
        ? (this.redis.get(
            `${REELS_SIGNALS_PREFIX}:${user.id}:${sessionId}`,
          ) as Promise<ReelsSessionSignals | null>)
        : Promise.resolve(null),
    ]);
    let sessionEntries: SessionEntry[];
    const prefetchedCardsById = new Map<string, PlanCard>();

    if (cachedEntries?.length) {
      sessionEntries =
        offset > 0 && offset < cachedEntries.length && sessionSignals
          ? await this.rerankTailWithSessionSignals(
              sessionKey,
              cachedEntries,
              offset,
              sessionSignals,
            )
          : cachedEntries;
    } else if (
      cachedSnapshot?.entries?.length &&
      cachedSnapshot.version === version
    ) {
      sessionEntries = cachedSnapshot.entries;
      await this.redis.set(sessionKey, sessionEntries, SESSION_TTL_SECONDS);
    } else {
      const [
        interests,
        following,
        preferences,
        affinities,
        redisSeen,
        persistedSeen,
        initialCards,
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
        this.prisma.planCard.findMany({
          where: {
            showInReels: true,
            reelFormat: { not: ReelFormat.NONE },
            reelReadyAt: { not: null },
            authorId: { not: user.id },
          },
          orderBy: [{ reelReadyAt: 'desc' }, { planId: 'desc' }],
          take: 250,
        }),
      ]);
      const seen = new Set(redisSeen);
      for (const event of persistedSeen) seen.add(event.planId);

      let cards: PlanCard[] = initialCards;
      if (cards.length === 0) {
        cards = await this.prisma.planCard.findMany({
          where: {
            showInReels: true,
            reelFormat: { not: ReelFormat.NONE },
          },
          orderBy: [{ publishedAt: 'desc' }, { planId: 'desc' }],
          take: 150,
        });
      }

      let candidates: ReelCandidate[] = [];
      if (cards.length > 0) {
        for (const card of cards) {
          prefetchedCardsById.set(card.planId, card);
        }
        const candidateIds = cards.map((card) => card.planId);
        const metricModel = (
          this.prisma as unknown as {
            reelMetric?: {
              findMany?: (
                args: unknown,
              ) => Promise<Array<ReelMetricSnapshot & { planId: string }>>;
            };
          }
        ).reelMetric;
        const launchModel = (
          this.prisma as unknown as {
            reelLaunch?: {
              findMany?: (
                args: unknown,
              ) => Promise<Array<ReelLaunchSnapshot & { planId: string }>>;
            };
          }
        ).reelLaunch;

        const [metricsRows, launchRows] = await Promise.all([
          metricModel?.findMany
            ? metricModel.findMany({
                where: { planId: { in: candidateIds } },
                select: {
                  planId: true,
                  impressions: true,
                  completions: true,
                  watchedRatioSum: true,
                  shares: true,
                  favorites: true,
                  boosts: true,
                  planClicks: true,
                  earlySkips: true,
                },
              })
            : Promise.resolve([]),
          launchModel?.findMany
            ? launchModel.findMany({
                where: { planId: { in: candidateIds } },
                select: {
                  planId: true,
                  status: true,
                  impressions: true,
                },
              })
            : Promise.resolve([]),
        ]);

        const metricByPlan = new Map(metricsRows.map((m) => [m.planId, m]));
        const launchByPlan = new Map(launchRows.map((l) => [l.planId, l]));

        candidates = cards.map((card) => ({
          id: card.planId,
          userId: card.authorId,
          ville: card.city,
          createdAt: card.publishedAt,
          reelFormat: card.reelFormat,
          reelReadyAt: card.reelReadyAt,
          isFeatured: card.isFeatured,
          boostsCount: card.boostsCount,
          sharesCount: card.sharesCount,
          categories: card.categoryIds.map((id) => ({ id })),
          _count: {
            favorites: card.favoritesCount,
            comments: card.commentsCount,
            boosts: card.boostsCount,
          },
          reelMetric: metricByPlan.get(card.planId) ?? null,
          reelLaunch: launchByPlan.get(card.planId) ?? null,
        }));
      } else {
        // Legacy fallback when PlanCard hasn't been populated yet (e.g. non-backfilled plans)
        const rawFallback = await this.prisma.plan.findMany({
          where: {
            status: 'ACTIVE',
            showInReels: true,
            media: { some: {} },
          },
          orderBy: { createdAt: 'desc' },
          take: 150,
          select: legacyReelCandidateSelect,
        });
        candidates = rawFallback
          .filter((plan) => {
            const hasReadyVideo = plan.media.some(
              (m) =>
                m.type === 'VIDEO' &&
                m.processingStatus === MediaProcessingStatus.READY,
            );
            const photoCount = plan.media.filter(
              (m) => m.type === 'PHOTO',
            ).length;
            return hasReadyVideo || photoCount >= 2;
          })
          .map((plan) => {
            const hasReadyVideo = plan.media.some(
              (m) =>
                m.type === 'VIDEO' &&
                m.processingStatus === MediaProcessingStatus.READY,
            );
            const resolvedFormat =
              plan.reelFormat !== ReelFormat.NONE
                ? plan.reelFormat
                : hasReadyVideo
                  ? ReelFormat.VIDEO
                  : ReelFormat.PHOTOS;
            return {
              ...plan,
              reelFormat: resolvedFormat,
            };
          });
      }

      runInBackground(
        this.ensureLaunchRows(candidates, settings.reels.launchTargetSize),
      );

      // Open exploration: no static targetUserIds gate and no hard STOPPED block
      let eligible = candidates.filter((plan) => !seen.has(plan.id));
      if (eligible.length === 0 && candidates.length > 0) {
        eligible = candidates.filter(
          (plan) => plan.reelLaunch?.status !== ReelLaunchStatus.STOPPED,
        );
        if (eligible.length === 0) {
          eligible = candidates;
        }
      }

      const effectiveRatios = this.computeEffectiveRatios(settings.reels, {
        hasFollowing: following.length > 0,
        hasInterestsOrAffinity:
          interests.length > 0 || affinities.some((a) => a.score > 0.25),
      });

      const { spaced, ranked, candidateCount } = measureSync(
        recordRankingTiming,
        () => {
          const ranked = this.rankCandidates(
            eligible,
            {
              id: user.id,
              ville: user.ville,
              interests,
              following,
              preferences,
              affinities,
            },
            settings.reels.freshnessHalfLifeDays,
            settings.reels.launchMinimumImpressions,
          );
          const pools: Record<FeedSource, ReelRanked[]> = {
            [FeedSource.INTEREST]: [],
            [FeedSource.FOLLOWING]: [],
            [FeedSource.DISCOVERY]: [],
          };
          for (const candidate of ranked)
            pools[candidate.source].push(candidate);

          const candidateCount = Object.values(pools).reduce(
            (total, pool) => total + pool.length,
            0,
          );
          const mixedIds = composeFeedPage(
            pools,
            candidateCount,
            effectiveRatios,
            `${user.id}:${sessionId}`,
          );
          const rankedById = new Map(
            ranked.map((candidate) => [candidate.id, candidate]),
          );
          const mixed = mixedIds.flatMap((candidate) => {
            const rankedCandidate = rankedById.get(candidate.id);
            return rankedCandidate ? [rankedCandidate] : [];
          });
          return {
            spaced: this.spaceAuthors(mixed, candidateCount),
            ranked,
            candidateCount,
          };
        },
      );
      const balanced = this.enforceFormatQuotas(
        spaced,
        ranked,
        settings.reels,
        candidateCount,
      );
      sessionEntries = balanced.map((candidate) => ({
        id: candidate.id,
        source: candidate.source,
        authorId: candidate.userId,
        categoryIds: candidate.categories.map((c) => c.id),
        baseScore: candidate.score,
      }));
      const precomputedReels = sessionEntries.slice(0, 20);
      await Promise.all([
        this.redis.set(sessionKey, sessionEntries, SESSION_TTL_SECONDS),
        this.redis.set(
          snapshotKey,
          {
            entries: precomputedReels,
            createdAt: Date.now(),
            version,
          } satisfies ReelsSnapshotRecord,
          SESSION_TTL_SECONDS,
        ),
      ]);
    }
    if (this.redis.recordUserActivity) {
      runInBackground(this.redis.recordUserActivity(user.id));
    }

    const entries = sessionEntries.slice(offset, offset + limit);
    const entryIds = entries.map((entry) => entry.id);
    const missingCardIds = entryIds.filter(
      (id) => !prefetchedCardsById.has(id),
    );
    const [fetchedCards, viewerStateMap] = await Promise.all([
      missingCardIds.length
        ? this.prisma.planCard.findMany({
            where: {
              planId: { in: missingCardIds },
              showInReels: true,
            },
          })
        : Promise.resolve([] as PlanCard[]),
      this.planCards.getViewerStateMap(user.id, entryIds),
    ]);
    const cardById = new Map<string, PlanCard>();
    for (const entryId of entryIds) {
      const prefetched = prefetchedCardsById.get(entryId);
      if (prefetched) cardById.set(entryId, prefetched);
    }
    for (const card of fetchedCards) {
      cardById.set(card.planId, card);
    }

    const nextOffset = offset + entries.length;
    const hasMore = nextOffset < sessionEntries.length;
    const nextCursor = hasMore
      ? encodeCursor<ReelsSessionCursor>({
          k: 'reels',
          sid: sessionId,
          v: version,
          off: nextOffset,
          exp: Date.now() + SESSION_TTL_SECONDS * 1000,
        })
      : null;

    return {
      sessionId,
      nextCursor,
      hasMore,
      items: entries.flatMap((entry) => {
        const card = cardById.get(entry.id);
        if (!card) return [];
        const viewerState = viewerStateMap.get(card.planId) ?? {
          isBoosted: false,
          isFavorited: false,
        };
        const media =
          card.reelFormat === ReelFormat.VIDEO && card.videoUrl
            ? [
                {
                  url: card.videoUrl,
                  type: 'VIDEO' as const,
                  width: null,
                  height: null,
                  posterUrl: card.posterUrl,
                  streamUrl: card.videoUrl,
                  durationMs: null,
                },
              ]
            : card.photoUrls?.length
              ? card.photoUrls.map((url) => ({
                  url,
                  type: 'PHOTO' as const,
                  width: null,
                  height: null,
                  posterUrl: null,
                  streamUrl: null,
                  durationMs: null,
                }))
              : card.coverUrl
                ? [
                    {
                      url: card.coverUrl,
                      type: 'PHOTO' as const,
                      width: null,
                      height: null,
                      posterUrl: card.posterUrl,
                      streamUrl: null,
                      durationMs: null,
                    },
                  ]
                : [];
        return [
          {
            planId: card.planId,
            reelFormat: card.reelFormat,
            media,
            music: card.musicTrackId
              ? {
                  trackId: card.musicTrackId,
                  title: card.musicTitle ?? '',
                  artist: card.musicArtist ?? '',
                  artworkUrl: card.musicArtworkUrl ?? null,
                  startSec: card.musicStartSec ?? 0,
                  muteVideoAudio: Boolean(card.muteVideoAudio),
                }
              : null,
            title: card.title,
            description: card.excerpt,
            ville: card.city,
            categoryIds: card.categoryIds,
            author: {
              id: card.authorId,
              nom: card.authorName,
              avatarUrl: card.authorAvatar,
            },
            counters: {
              boosts: card.boostsCount,
              favorites: card.favoritesCount,
              comments: card.commentsCount,
              shares: card.sharesCount,
            },
            viewerState: {
              boosted: viewerState.isBoosted,
              favorited: viewerState.isFavorited,
            },
            source: entry.source,
          },
        ];
      }),
    };
  }

  private computeEffectiveRatios(
    base: {
      interestRatio: number;
      followingRatio: number;
      discoveryRatio: number;
    },
    profile: { hasFollowing: boolean; hasInterestsOrAffinity: boolean },
  ) {
    let interestRatio = base.interestRatio;
    let followingRatio = base.followingRatio;
    let discoveryRatio = base.discoveryRatio;

    if (!profile.hasFollowing && followingRatio > 0) {
      discoveryRatio += followingRatio;
      followingRatio = 0;
    }
    if (!profile.hasInterestsOrAffinity && interestRatio > 0) {
      const shifted = Math.round(interestRatio / 2);
      interestRatio -= shifted;
      discoveryRatio += shifted;
    }
    return { interestRatio, followingRatio, discoveryRatio };
  }

  private rankCandidates(
    plans: ReelCandidate[],
    user: {
      id: string;
      ville: string | null;
      interests: Array<{ categorieId: string }>;
      following: Array<{ followingId: string }>;
      preferences: Array<{ categoryId: string }>;
      affinities: Array<{ categoryId: string; score: number }>;
    },
    halfLifeDays: number,
    launchMinimumImpressions: number,
  ): ReelRanked[] {
    const explicit = new Set(
      user.interests.map((interest) => interest.categorieId),
    );
    const hidden = new Set(
      user.preferences.map((preference) => preference.categoryId),
    );
    const following = new Set(
      user.following.map((follow) => follow.followingId),
    );
    const affinity = new Map(
      user.affinities.map((item) => [item.categoryId, item.score]),
    );
    const now = Date.now();
    const trimmedUserCity = user.ville?.trim().toLowerCase() || null;

    const raw = plans
      .map((plan) => {
        const metrics = plan.reelMetric;
        const launch = plan.reelLaunch;
        const prior = 10;
        const impressions = metrics?.impressions ?? 0;
        const completion =
          ((metrics?.completions ?? 0) + prior * 0.3) / (impressions + prior);
        const watchedRatio =
          ((metrics?.watchedRatioSum ?? 0) + prior * 0.5) /
          (impressions + prior);
        const shares =
          ((metrics?.shares ?? 0) + prior * 0.01) / (impressions + prior);
        const favorites =
          ((metrics?.favorites ?? 0) + prior * 0.03) / (impressions + prior);
        const clicks =
          ((metrics?.planClicks ?? 0) + prior * 0.05) / (impressions + prior);
        const earlySkipRate =
          (metrics?.earlySkips ?? 0) / (impressions + prior);
        const rawScore =
          0.35 * completion +
          0.25 * watchedRatio +
          0.2 * shares +
          0.1 * favorites +
          0.1 * clicks -
          0.2 * earlySkipRate +
          (plan.isFeatured ? 0.35 : 0);

        const ageMs = Math.max(
          0,
          now - (plan.reelReadyAt?.getTime() ?? plan.createdAt.getTime()),
        );
        const ageDays = ageMs / 86_400_000;
        const freshness = Math.exp((-Math.LN2 * ageDays) / halfLifeDays);

        const sameCity =
          Boolean(trimmedUserCity) &&
          trimmedUserCity === plan.ville.trim().toLowerCase();
        const cityMultiplier = !trimmedUserCity ? 1 : sameCity ? 1.5 : 0.65;
        const formatMultiplier =
          plan.reelFormat === ReelFormat.VIDEO ? 1.15 : 1.0;

        const categoryIds = plan.categories.map((category) => category.id);
        const hasInterest = categoryIds.some((id) => explicit.has(id));
        const hasAffinity = categoryIds.some(
          (id) => (affinity.get(id) ?? 0) > 0.25,
        );
        const isFollowedAuthor = following.has(plan.userId);
        const launchImpressions = launch?.impressions ?? impressions;
        const isSamplePhase =
          launch?.status !== ReelLaunchStatus.WIDENED &&
          launch?.status !== ReelLaunchStatus.STOPPED &&
          launchImpressions < launchMinimumImpressions &&
          ageMs <= 72 * 3_600_000;

        let launchMultiplier = 1;
        if (launch?.status === ReelLaunchStatus.STOPPED) {
          launchMultiplier = isFollowedAuthor ? 0.85 : 0.25;
        } else if (isSamplePhase) {
          launchMultiplier =
            sameCity || hasInterest || hasAffinity ? 1.25 : 1.1;
        }

        const source =
          hasInterest || hasAffinity
            ? FeedSource.INTEREST
            : isFollowedAuthor
              ? FeedSource.FOLLOWING
              : FeedSource.DISCOVERY;

        const base = {
          id: plan.id,
          userId: plan.userId,
          categories: plan.categories.map(({ id }) => ({ id })),
          createdAt: plan.createdAt,
          ville: plan.ville,
          boostsCount: plan.boostsCount,
          sharesCount: plan.sharesCount,
          _count: plan._count,
          score: Math.max(
            0,
            rawScore *
              freshness *
              cityMultiplier *
              formatMultiplier *
              launchMultiplier,
          ),
          source,
          plan,
          formatScore: 0,
        };
        return {
          ...base,
          categoryIds,
          hidden: categoryIds.some((id) => hidden.has(id)),
        };
      })
      .filter((candidate) => !candidate.hidden);

    // Unified global min-max normalization so videos keep their organic lead
    const scores = raw.map((candidate) => candidate.score);
    const min = Math.min(...scores, 0);
    const max = Math.max(...scores, 0);
    for (const candidate of raw) {
      candidate.formatScore =
        max === min ? 0.5 : (candidate.score - min) / (max - min);
    }

    return raw
      .map(
        ({
          id,
          userId,
          categories,
          createdAt,
          ville,
          boostsCount,
          sharesCount,
          _count,
          source,
          plan,
          formatScore,
        }) => ({
          id,
          userId,
          categories,
          createdAt,
          ville,
          boostsCount,
          sharesCount,
          _count,
          source,
          plan,
          formatScore,
          score: formatScore,
        }),
      )
      .sort((a, b) => b.score - a.score);
  }

  private spaceAuthors<T extends { userId?: string }>(
    candidates: T[],
    limit: number,
    seedTail: Array<{ userId?: string }> = [],
  ): T[] {
    const remaining = [...candidates];
    const result: T[] = [];
    while (remaining.length && result.length < limit) {
      const tail = [...seedTail, ...result].slice(-5);
      let index = remaining.findIndex(
        (candidate) =>
          !candidate.userId ||
          tail.every((item) => item.userId !== candidate.userId),
      );
      if (index < 0) {
        const prevAuthor = result.at(-1)?.userId ?? seedTail.at(-1)?.userId;
        index = remaining.findIndex(
          (candidate) => !candidate.userId || candidate.userId !== prevAuthor,
        );
      }
      if (index < 0) index = 0;
      result.push(remaining.splice(index, 1)[0]);
    }
    return result;
  }

  private enforceFormatQuotas(
    selected: ReelRanked[],
    ranked: ReelRanked[],
    settings: {
      minVideosPerPage: number;
      minPhotosPerPage: number;
    },
    limit: number,
  ): ReelRanked[] {
    if (settings.minVideosPerPage <= 0 && settings.minPhotosPerPage <= 0) {
      return selected;
    }
    const result = [...selected];
    const ensureFormat = (format: ReelFormat, minimum: number) => {
      if (minimum <= 0) return;
      const count = result.filter(
        (item) => item.plan.reelFormat === format,
      ).length;
      const missing = Math.max(0, Math.min(minimum, limit) - count);
      const replacements = ranked
        .filter(
          (item) =>
            item.plan.reelFormat === format &&
            !result.some((chosen) => chosen.id === item.id),
        )
        .slice(0, missing);
      for (const replacement of replacements) {
        const replaceIndex = result.findIndex(
          (item) =>
            item.plan.reelFormat !== format &&
            result.filter(
              (candidate) => candidate.plan.reelFormat === item.plan.reelFormat,
            ).length >
              (item.plan.reelFormat === ReelFormat.VIDEO
                ? settings.minVideosPerPage
                : settings.minPhotosPerPage),
        );
        if (replaceIndex < 0) break;
        result[replaceIndex] = replacement;
      }
    };
    ensureFormat(ReelFormat.VIDEO, settings.minVideosPerPage);
    ensureFormat(ReelFormat.PHOTOS, settings.minPhotosPerPage);
    return this.spaceAuthors(result, limit);
  }

  private async rerankTailWithSessionSignals(
    sessionKey: string,
    entries: SessionEntry[],
    offset: number,
    signals: ReelsSessionSignals,
  ): Promise<SessionEntry[]> {
    const hasCategories = Object.keys(signals.categories ?? {}).length > 0;
    const hasAuthors = Object.keys(signals.authors ?? {}).length > 0;
    if (!hasCategories && !hasAuthors) return entries;

    const head = entries.slice(0, offset);
    const tail = entries.slice(offset);
    if (tail.length <= 1 || tail.every((e) => e.baseScore === undefined)) {
      return entries;
    }

    const scoredTail = tail
      .map((entry, idx) => {
        const catDeltas = (entry.categoryIds ?? []).map(
          (catId) => signals.categories[catId] ?? 0,
        );
        const avgCatDelta =
          catDeltas.length > 0
            ? clamp(
                catDeltas.reduce((sum, val) => sum + val, 0) / catDeltas.length,
                -1.5,
                1.5,
              )
            : 0;
        const authorDelta = entry.authorId
          ? clamp(signals.authors[entry.authorId] ?? 0, -1.5, 1.5)
          : 0;
        const multiplier = clamp(
          1 + avgCatDelta * 0.25 + authorDelta * 0.2,
          0.35,
          2.0,
        );
        const base = entry.baseScore ?? 0.5;
        return {
          entry,
          userId: entry.authorId,
          adjustedScore: Math.max(0.01, base) * multiplier,
          originalIndex: idx,
        };
      })
      .sort(
        (a, b) =>
          b.adjustedScore - a.adjustedScore ||
          a.originalIndex - b.originalIndex,
      );

    const spacedTail = this.spaceAuthors(
      scoredTail,
      scoredTail.length,
      head.slice(-5).map((e) => ({ userId: e.authorId })),
    ).map((item) => item.entry);

    const updated = [...head, ...spacedTail];
    await this.redis.set(sessionKey, updated, SESSION_TTL_SECONDS);
    return updated;
  }

  private async ensureLaunchRows(
    plans: ReelCandidate[],
    targetSize: number,
  ): Promise<void> {
    const launchModel = (
      this.prisma as unknown as {
        reelLaunch?: {
          createMany?: (args: unknown) => Promise<unknown>;
        };
      }
    ).reelLaunch;
    if (!launchModel?.createMany) return;
    const uninitialized = plans.filter((plan) => !plan.reelLaunch);
    if (uninitialized.length === 0) return;

    await launchModel.createMany({
      data: uninitialized.map((plan) => ({
        planId: plan.id,
        targetSize,
        targetUserIds: [],
      })),
      skipDuplicates: true,
    });
  }

  async recordEvents(clerkId: string, events: ReelEventDto[]) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    let accepted = 0;
    let duplicates = 0;
    const sessionDeltas = new Map<
      string,
      { categories: Map<string, number>; authors: Map<string, number> }
    >();

    for (const event of events) {
      if (!REEL_EVENT_TYPES.has(event.type)) {
        throw new BadRequestException(
          `Type d’événement Reels interdit : ${event.type}`,
        );
      }
      if (
        event.watchMs !== undefined &&
        event.durationMs !== undefined &&
        event.watchMs > event.durationMs
      ) {
        throw new BadRequestException(
          'watchMs ne peut pas dépasser durationMs.',
        );
      }
      const plan = await this.prisma.plan.findUnique({
        where: { id: event.planId },
        include: { categories: { select: { id: true } }, reelLaunch: true },
      });
      if (!plan)
        throw new NotFoundException(`Plan introuvable : ${event.planId}`);
      if (
        plan.status !== 'ACTIVE' ||
        !plan.showInReels ||
        plan.reelFormat === ReelFormat.NONE ||
        !plan.reelReadyAt
      ) {
        throw new NotFoundException(
          `Plan Reels indisponible : ${event.planId}`,
        );
      }
      const seenKey = `feed:seen:${user.id}:${event.sessionId}`;

      try {
        await this.prisma.userEvent.create({
          data: {
            userId: user.id,
            planId: plan.id,
            eventType: event.type,
            surface: UsageSurface.REELS,
            watchMs: event.watchMs,
            durationMs: event.durationMs,
            mediaIndex: event.mediaIndex,
            sessionId: event.sessionId,
            feedSource: event.source,
            clientEventId: event.clientEventId,
          },
        });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          duplicates += 1;
          continue;
        }
        throw error;
      }

      accepted += 1;
      if (
        event.type === EventType.IMPRESSION ||
        event.type === EventType.VIEW
      ) {
        await this.redis.addToSet(seenKey, [plan.id], SESSION_TTL_SECONDS);
      }
      const categoryIds = plan.categories.map((category) => category.id);
      await this.updateMetric(plan.id, event);
      await this.updateAffinity(user.id, categoryIds, event.type);

      const signalWeight = this.sessionSignalWeight(event);
      if (signalWeight !== 0) {
        let bucket = sessionDeltas.get(event.sessionId);
        if (!bucket) {
          bucket = { categories: new Map(), authors: new Map() };
          sessionDeltas.set(event.sessionId, bucket);
        }
        for (const catId of categoryIds) {
          bucket.categories.set(
            catId,
            (bucket.categories.get(catId) ?? 0) + signalWeight,
          );
        }
        bucket.authors.set(
          plan.userId,
          (bucket.authors.get(plan.userId) ?? 0) + signalWeight * 0.6,
        );
      }

      if (
        !plan.reelLaunch ||
        plan.reelLaunch.status === ReelLaunchStatus.SAMPLE
      ) {
        await this.evaluateLaunch(plan.id);
      }
    }

    if (sessionDeltas.size > 0) {
      await Promise.all(
        Array.from(sessionDeltas.entries()).map(([sid, delta]) =>
          this.flushSessionSignals(user.id, sid, delta),
        ),
      );
    }

    return { accepted, duplicates };
  }

  private sessionSignalWeight(event: ReelEventDto): number {
    switch (event.type) {
      case EventType.SKIP:
        return (event.watchMs ?? 0) < 2000 ? -0.35 : -0.1;
      case EventType.COMPLETE:
        return 0.25;
      case EventType.REPLAY:
      case EventType.FAVORITE:
      case EventType.BOOST:
      case EventType.SHARE:
        return 0.4;
      default:
        return 0;
    }
  }

  private async flushSessionSignals(
    userId: string,
    sessionId: string,
    delta: { categories: Map<string, number>; authors: Map<string, number> },
  ): Promise<void> {
    const key = `${REELS_SIGNALS_PREFIX}:${userId}:${sessionId}`;
    const existing = ((await this.redis.get(
      key,
    )) as ReelsSessionSignals | null) ?? {
      categories: {},
      authors: {},
    };
    const next: ReelsSessionSignals = {
      categories: { ...(existing.categories ?? {}) },
      authors: { ...(existing.authors ?? {}) },
    };
    for (const [catId, val] of delta.categories.entries()) {
      next.categories[catId] = clamp(
        (next.categories[catId] ?? 0) + val,
        -2,
        2,
      );
    }
    for (const [authorId, val] of delta.authors.entries()) {
      next.authors[authorId] = clamp(
        (next.authors[authorId] ?? 0) + val,
        -2,
        2,
      );
    }
    await this.redis.set(key, next, SESSION_TTL_SECONDS);
  }

  private async updateMetric(planId: string, event: ReelEventDto) {
    const increment = { increment: 1 };
    const data: Prisma.ReelMetricUpdateInput = {};
    const create: Prisma.ReelMetricCreateInput = {
      plan: { connect: { id: planId } },
    };
    switch (event.type) {
      case EventType.IMPRESSION:
        data.impressions = increment;
        create.impressions = 1;
        break;
      case EventType.COMPLETE:
        data.completions = increment;
        create.completions = 1;
        break;
      case EventType.REPLAY:
        data.replays = increment;
        create.replays = 1;
        break;
      case EventType.SKIP:
        data.skips = increment;
        create.skips = 1;
        if ((event.watchMs ?? 0) < 2000) {
          data.earlySkips = increment;
          create.earlySkips = 1;
        }
        break;
      case EventType.PLAN_CLICK:
        data.planClicks = increment;
        create.planClicks = 1;
        break;
      case EventType.SHARE:
        data.shares = increment;
        create.shares = 1;
        break;
      case EventType.FAVORITE:
        data.favorites = increment;
        create.favorites = 1;
        break;
      case EventType.BOOST:
        data.boosts = increment;
        create.boosts = 1;
        break;
      default:
        break;
    }
    if (
      event.watchMs !== undefined &&
      event.durationMs &&
      event.durationMs > 0
    ) {
      const ratio = Math.min(1, event.watchMs / event.durationMs);
      data.watchedRatioSum = { increment: ratio };
      create.watchedRatioSum = ratio;
    }
    if (Object.keys(data).length === 0) return;
    await this.prisma.reelMetric.upsert({
      where: { planId },
      create,
      update: data,
    });
    if (event.type === EventType.IMPRESSION) {
      await this.prisma.reelLaunch.upsert({
        where: { planId },
        create: {
          planId,
          status: ReelLaunchStatus.SAMPLE,
          targetUserIds: [],
          impressions: 1,
        },
        update: { impressions: { increment: 1 } },
      });
    }
  }

  private async updateAffinity(
    userId: string,
    categoryIds: string[],
    type: EventType,
  ) {
    let weight = 0;
    switch (type) {
      case EventType.COMPLETE:
        weight = 0.15;
        break;
      case EventType.REPLAY:
        weight = 0.2;
        break;
      case EventType.FAVORITE:
        weight = 0.3;
        break;
      case EventType.BOOST:
        weight = 0.35;
        break;
      case EventType.SHARE:
        weight = 0.25;
        break;
      default:
        break;
    }
    if (!weight || categoryIds.length === 0) return;
    for (const categoryId of categoryIds) {
      await this.prisma.userCategoryAffinity.upsert({
        where: { userId_categoryId: { userId, categoryId } },
        create: { userId, categoryId, score: weight, signalCount: 1 },
        update: {
          score: { increment: weight },
          signalCount: { increment: 1 },
        },
      });
    }
  }

  private async evaluateLaunch(planId: string) {
    const launch = await this.prisma.reelLaunch.findUnique({
      where: { planId },
    });
    if (!launch || launch.status !== ReelLaunchStatus.SAMPLE) return;
    const config = await this.configuration.getConfiguration();
    if (launch.impressions < config.settings.reels.launchMinimumImpressions)
      return;
    const metrics = await this.prisma.reelMetric.findUnique({
      where: { planId },
    });
    if (!metrics) return;
    const completionRate =
      metrics.completions / Math.max(1, metrics.impressions);
    const engagementCount =
      metrics.shares + metrics.favorites + metrics.boosts + metrics.planClicks;
    const engagementRate = engagementCount / Math.max(1, metrics.impressions);
    const widen =
      completionRate >= config.settings.reels.launchCompletionRate &&
      engagementRate >= config.settings.reels.launchEngagementRate;
    await this.prisma.reelLaunch.update({
      where: { planId },
      data: {
        status: widen ? ReelLaunchStatus.WIDENED : ReelLaunchStatus.STOPPED,
        completionRate,
        engagementRate,
        evaluatedAt: new Date(),
      },
    });
  }
}
