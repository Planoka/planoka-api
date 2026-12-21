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
import {
  composeFeedPage,
  RankedFeedCandidate,
  stableHash,
} from '../feed/feed-ranking';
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
const REELS_SNAPSHOT_STALE_MS = 5 * 60 * 1000;
const MAX_LIMIT = 12;

interface ReelsSessionCursor extends BaseCursorPayload {
  k: 'reels';
  sid: string;
  v: number;
  off: number;
}

interface ReelsSnapshotRecord {
  entries: SessionEntry[];
  createdAt: number;
  version: number;
}

const reelPlanInclude = {
  media: { orderBy: { position: 'asc' as const } },
  categories: true,
  user: { select: { id: true, nom: true, avatarUrl: true } },
  _count: { select: { favorites: true, comments: true, boosts: true } },
  reelMetric: true,
  reelLaunch: true,
} satisfies Prisma.PlanInclude;

const reelCandidateSelect = {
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
type ReelCandidate = Prisma.PlanGetPayload<{
  select: typeof reelCandidateSelect;
}>;
type SessionEntry = { id: string; source: FeedSource };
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
    const [cachedEntries, cachedSnapshot] = await Promise.all([
      this.redis.get(sessionKey) as Promise<SessionEntry[] | null>,
      !decoded
        ? (this.redis.get(snapshotKey) as Promise<ReelsSnapshotRecord | null>)
        : Promise.resolve(null),
    ]);
    let sessionEntries: SessionEntry[];

    if (cachedEntries?.length) {
      sessionEntries = cachedEntries;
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
        initialCandidates,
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
        this.prisma.plan.findMany({
          where: {
            status: 'ACTIVE',
            showInReels: true,
            reelFormat: { not: ReelFormat.NONE },
            reelReadyAt: { not: null },
            userId: { not: user.id },
            media: { some: { processingStatus: MediaProcessingStatus.READY } },
          },
          orderBy: { reelReadyAt: 'desc' },
          take: 250,
          select: reelCandidateSelect,
        }),
      ]);
      const seen = new Set(redisSeen);
      for (const event of persistedSeen) seen.add(event.planId);
      let candidates: ReelCandidate[] = initialCandidates;

      // Fallback 1: include author's own ACTIVE reels if no other creators have reels
      if (candidates.length === 0) {
        candidates = await this.prisma.plan.findMany({
          where: {
            status: 'ACTIVE',
            showInReels: true,
            reelFormat: { not: ReelFormat.NONE },
            media: { some: { processingStatus: MediaProcessingStatus.READY } },
          },
          orderBy: { createdAt: 'desc' },
          take: 150,
          select: reelCandidateSelect,
        });
      }

      // Fallback 2: include any ACTIVE plans with >= 2 photos or a ready video if reelFormat was not set yet
      if (candidates.length === 0) {
        const rawFallback = await this.prisma.plan.findMany({
          where: {
            status: 'ACTIVE',
            showInReels: true,
            media: { some: {} },
          },
          orderBy: { createdAt: 'desc' },
          take: 150,
          select: reelCandidateSelect,
        });
        candidates = rawFallback.filter((plan) => {
          const hasReadyVideo = plan.media.some(
            (m) =>
              m.type === 'VIDEO' &&
              m.processingStatus === MediaProcessingStatus.READY,
          );
          const photoCount = plan.media.filter(
            (m) => m.type === 'PHOTO',
          ).length;
          return hasReadyVideo || photoCount >= 2;
        });
      }

      await this.initializeLaunches(
        candidates,
        settings.reels.launchTargetSize,
      );
      const launches = await this.prisma.reelLaunch.findMany({
        where: { planId: { in: candidates.map((plan) => plan.id) } },
      });
      const launchByPlan = new Map(
        launches.map((launch) => [launch.planId, launch]),
      );
      const isSmallCatalog = candidates.length <= 20;
      let eligible = candidates.filter((plan) => {
        if (seen.has(plan.id)) return false;
        const launch = launchByPlan.get(plan.id);
        if (launch?.status === ReelLaunchStatus.STOPPED) return false;
        if (
          !isSmallCatalog &&
          launch?.status === ReelLaunchStatus.SAMPLE &&
          !launch.targetUserIds.includes(user.id)
        ) {
          return false;
        }
        return true;
      });

      // Fallback 3: if all candidates were already seen in this session, recycle non-stopped ones
      if (eligible.length === 0 && candidates.length > 0) {
        eligible = candidates.filter(
          (plan) =>
            launchByPlan.get(plan.id)?.status !== ReelLaunchStatus.STOPPED,
        );
      }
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
            {
              interestRatio: settings.reels.interestRatio,
              followingRatio: settings.reels.followingRatio,
              discoveryRatio: settings.reels.discoveryRatio,
            },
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
    const [cards, viewerStateMap] = await Promise.all([
      entryIds.length
        ? this.prisma.planCard.findMany({
            where: {
              planId: { in: entryIds },
              showInReels: true,
            },
          })
        : Promise.resolve([] as PlanCard[]),
      this.planCards.getViewerStateMap(user.id, entryIds),
    ]);
    const cardById = new Map(cards.map((card) => [card.planId, card]));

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
    const raw = plans
      .map((plan) => {
        const metrics = plan.reelMetric;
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
          (plan.isFeatured ? 0.4 : 0);
        const ageDays = Math.max(
          0,
          (Date.now() -
            (plan.reelReadyAt?.getTime() ?? plan.createdAt.getTime())) /
            86_400_000,
        );
        const freshness = Math.exp((-Math.LN2 * ageDays) / halfLifeDays);
        const sameCity =
          !!user.ville && user.ville.toLowerCase() === plan.ville.toLowerCase();
        const categoryIds = plan.categories.map((category) => category.id);
        const hasInterest = categoryIds.some((id) => explicit.has(id));
        const hasAffinity = categoryIds.some(
          (id) => (affinity.get(id) ?? 0) > 0.25,
        );
        const source =
          hasInterest || hasAffinity
            ? FeedSource.INTEREST
            : following.has(plan.userId)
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
          score: rawScore * freshness * (sameCity ? 1.2 : 1),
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

    for (const format of [ReelFormat.VIDEO, ReelFormat.PHOTOS]) {
      const formatCandidates = raw.filter(
        (candidate) => candidate.plan.reelFormat === format,
      );
      const min = Math.min(
        ...formatCandidates.map((candidate) => candidate.score),
        0,
      );
      const max = Math.max(
        ...formatCandidates.map((candidate) => candidate.score),
        0,
      );
      for (const candidate of formatCandidates) {
        candidate.formatScore =
          max === min ? 0.5 : (candidate.score - min) / (max - min);
      }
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

  private spaceAuthors(candidates: ReelRanked[], limit: number): ReelRanked[] {
    const remaining = [...candidates];
    const result: ReelRanked[] = [];
    while (remaining.length && result.length < limit) {
      const tail = result.slice(-5);
      let index = remaining.findIndex((candidate) =>
        tail.every((item) => item.userId !== candidate.userId),
      );
      if (index < 0)
        index = remaining.findIndex(
          (candidate) => candidate.userId !== result.at(-1)?.userId,
        );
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
    const result = [...selected];
    const ensureFormat = (format: ReelFormat, minimum: number) => {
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

  private async initializeLaunches(
    plans: ReelCandidate[],
    targetSize: number,
  ): Promise<void> {
    const uninitialized = plans.filter((plan) => !plan.reelLaunch);
    if (uninitialized.length === 0) return;
    const categoryIds = [
      ...new Set(
        uninitialized.flatMap((plan) =>
          plan.categories.map((category) => category.id),
        ),
      ),
    ];
    const cities = [...new Set(uninitialized.map((plan) => plan.ville))];
    const cohort = await this.prisma.user.findMany({
      where: {
        OR: [
          ...(cities.length
            ? [{ ville: { in: cities, mode: 'insensitive' as const } }]
            : []),
          ...(categoryIds.length
            ? [{ interests: { some: { categorieId: { in: categoryIds } } } }]
            : []),
        ],
      },
      select: {
        id: true,
        ville: true,
        interests: { select: { categorieId: true } },
      },
      take: Math.min(1000, Math.max(targetSize * 10, 500)),
    });
    await this.prisma.reelLaunch.createMany({
      data: uninitialized.map((plan) => {
        const categories = new Set(
          plan.categories.map((category) => category.id),
        );
        const eligible = cohort
          .filter(
            (member) =>
              member.id !== plan.userId &&
              (member.ville?.toLowerCase() === plan.ville.toLowerCase() ||
                member.interests.some((interest) =>
                  categories.has(interest.categorieId),
                )),
          )
          .sort(
            (left, right) =>
              stableHash(`${plan.id}:${left.id}`) -
              stableHash(`${plan.id}:${right.id}`),
          )
          .slice(0, targetSize);
        return {
          planId: plan.id,
          targetSize,
          targetUserIds: eligible.map((member) => member.id),
        };
      }),
      skipDuplicates: true,
    });
  }

  async recordEvents(clerkId: string, events: ReelEventDto[]) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');
    let accepted = 0;
    let duplicates = 0;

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
        !plan.reelReadyAt ||
        plan.reelLaunch?.status === ReelLaunchStatus.STOPPED ||
        (plan.reelLaunch?.status === ReelLaunchStatus.SAMPLE &&
          !plan.reelLaunch.targetUserIds.includes(user.id))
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
      await this.updateMetric(plan.id, event);
      await this.updateAffinity(
        user.id,
        plan.categories.map((category) => category.id),
        event.type,
      );
      if (plan.reelLaunch?.status === ReelLaunchStatus.SAMPLE) {
        await this.evaluateLaunch(plan.id);
      }
    }

    return { accepted, duplicates };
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
      await this.prisma.reelLaunch.updateMany({
        where: { planId, status: ReelLaunchStatus.SAMPLE },
        data: { impressions: { increment: 1 } },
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
