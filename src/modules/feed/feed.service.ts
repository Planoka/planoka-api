import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventType, FeedSource, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { FeedConfigurationService } from './feed-config.service';
import {
  composeFeedPage,
  RankedFeedCandidate,
  scoreFeedCandidate,
} from './feed-ranking';
import {
  measureSync,
  recordRankingTiming,
} from '../../common/timing/request-timing';

const SESSION_TTL_SECONDS = 30 * 60;
const MAX_LIMIT = 50;
const CANDIDATE_LIMIT = 600;

const feedPlanInclude = {
  media: { orderBy: { position: 'asc' as const } },
  categories: true,
  user: { select: { id: true, nom: true, avatarUrl: true } },
  _count: { select: { favorites: true, comments: true, boosts: true } },
} satisfies Prisma.PlanInclude;

type FeedPlan = Prisma.PlanGetPayload<{ include: typeof feedPlanInclude }>;
const feedCandidateSelect = {
  id: true,
  userId: true,
  ville: true,
  createdAt: true,
  isFeatured: true,
  boostsCount: true,
  sharesCount: true,
  categories: { select: { id: true } },
  _count: { select: { favorites: true, comments: true, boosts: true } },
} satisfies Prisma.PlanSelect;
type FeedCandidate = Prisma.PlanGetPayload<{
  select: typeof feedCandidateSelect;
}>;
type CandidateRef = { id: string; score: number };
type PageEntry = { id: string; source: FeedSource; score: number };

@Injectable()
export class FeedService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configuration: FeedConfigurationService,
  ) {}

  async getRecommended(
    clerkId: string,
    options: {
      page?: number;
      limit?: number;
      sessionId?: string;
      refresh?: boolean;
    } = {},
  ): Promise<{
    plans: Array<FeedPlan & { source?: FeedSource }>;
    sessionId: string;
  }> {
    const page = options.page ?? 1;
    const limit = options.limit ?? 20;
    if (!Number.isInteger(page) || page < 1) {
      throw new BadRequestException('page doit être un entier positif.');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new BadRequestException(
        `limit doit être compris entre 1 et ${MAX_LIMIT}.`,
      );
    }

    const sessionId =
      options.refresh || !options.sessionId ? randomUUID() : options.sessionId;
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
      return {
        sessionId,
        plans: await this.attachViewerState(legacyPlans, user.id, user.id),
      };
    }

    const sessionKey = `feed:session:v2:${user.id}:${sessionId}:limit:${limit}:revision:${revision}:config:${version}`;
    const cachedSession = (await this.redis.get(sessionKey)) as
      | PageEntry[]
      | null;
    let sessionEntries: PageEntry[];

    if (cachedSession?.length) {
      sessionEntries = cachedSession;
    } else {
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
      // Intercaler périodiquement les plans boostés par l'admin (À la une), même hors intérêts de l'utilisateur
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
          const targetSlot = Math.min(
            2 + fIdx * 6,
            selectedWithFeatured.length,
          );
          selectedWithFeatured.splice(targetSlot, 0, featured);
        }
      }
      sessionEntries = selectedWithFeatured.map(({ id, source, score }) => ({
        id,
        source,
        score,
      }));
      await this.redis.set(sessionKey, sessionEntries, SESSION_TTL_SECONDS);
    }
    const entries = sessionEntries.slice((page - 1) * limit, page * limit);

    const plans = await this.prisma.plan.findMany({
      relationLoadStrategy: 'join',
      where: {
        id: { in: entries.map((entry) => entry.id) },
        status: 'ACTIVE',
      },
      include: feedPlanInclude,
    });
    const byId = new Map(plans.map((plan) => [plan.id, plan]));
    const ordered = entries.flatMap((entry) => {
      const plan = byId.get(entry.id);
      return plan ? [{ ...plan, source: entry.source }] : [];
    });
    const enriched = await this.attachViewerState(ordered, user.id, user.id);
    return {
      sessionId,
      plans: enriched,
    };
  }

  private async getLegacyRecommended(
    clerkId: string,
    userVille: string | null,
    interests: Array<{ categorieId: string }>,
  ): Promise<FeedPlan[]> {
    const cacheKey = `feed:recommended:${clerkId}`;
    const cached: unknown = await this.redis.get(cacheKey);
    if (Array.isArray(cached)) return cached as FeedPlan[];

    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const plans = await this.prisma.plan.findMany({
      where: { status: 'ACTIVE', createdAt: { gte: since30d } },
      take: 100,
      include: feedPlanInclude,
      orderBy: { createdAt: 'desc' },
    });
    const categoryIds = new Set(
      interests.map((interest) => interest.categorieId),
    );
    const scored = plans.map((plan) => {
      const ageDays = (Date.now() - plan.createdAt.getTime()) / 86_400_000;
      const freshness = Math.max(0, 30 - ageDays);
      const popularity = Math.min(
        40,
        plan._count.favorites * 5 +
          plan._count.boosts * 4 +
          plan._count.comments,
      );
      const relevance = plan.categories.some((category) =>
        categoryIds.has(category.id),
      )
        ? 20
        : 0;
      const cityBonus =
        userVille && plan.ville.toLowerCase() === userVille.toLowerCase()
          ? 0.2
          : 0;
      return {
        plan,
        score: Math.round(
          (freshness + popularity + relevance) * (1 + cityBonus),
        ),
      };
    });
    const sorted = scored.sort((a, b) => b.score - a.score);
    let result: FeedPlan[];
    if (interests.length === 0) {
      const buckets = new Map<string, FeedPlan[]>();
      for (const { plan } of sorted) {
        const key = plan.categories[0]?.id ?? '__uncategorized__';
        const list = buckets.get(key);
        if (list) list.push(plan);
        else buckets.set(key, [plan]);
      }
      result = [];
      const keys = Array.from(buckets.keys());
      while (result.length < 20) {
        let added = false;
        for (const key of keys) {
          if (result.length >= 20) break;
          const list = buckets.get(key);
          if (list && list.length > 0) {
            result.push(list.shift()!);
            added = true;
          }
        }
        if (!added) break;
      }
    } else {
      result = sorted.slice(0, 20).map(({ plan }) => plan);
    }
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
      candidates = ids.length
        ? await this.prisma.plan.findMany({
            where: { id: { in: ids }, status: 'ACTIVE' },
            select: feedCandidateSelect,
          })
        : [];
    } else {
      const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const [recentCandidates, featuredPlans] = await Promise.all([
        this.prisma.plan.findMany({
          where: {
            status: 'ACTIVE',
            createdAt: { gte: since },
            userId: { not: user.id },
          },
          take: CANDIDATE_LIMIT,
          orderBy: { createdAt: 'desc' },
          select: feedCandidateSelect,
        }),
        this.prisma.plan.findMany({
          where: {
            status: 'ACTIVE',
            isFeatured: true,
            userId: { not: user.id },
          },
          take: 30,
          orderBy: { updatedAt: 'desc' },
          select: feedCandidateSelect,
        }),
      ]);
      const mergedMap = new Map<string, FeedCandidate>();
      for (const p of [...featuredPlans, ...recentCandidates]) {
        if (!mergedMap.has(p.id)) mergedMap.set(p.id, p);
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
      const categoryIds = plan.categories.map((category) => category.id);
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

  private async attachViewerState<T extends { id: string }>(
    plans: T[],
    viewerIdOrClerkId?: string,
    knownViewerId?: string,
  ): Promise<
    Array<
      T & { isBoosted?: boolean; isFavorited?: boolean; viewsCount: number }
    >
  > {
    if (plans.length === 0) return [];
    const planIds = plans.map((plan) => plan.id);

    const resolvedViewerId =
      knownViewerId ??
      (viewerIdOrClerkId
        ? (await this.prisma.findUserByIdOrClerkId(viewerIdOrClerkId))?.id
        : undefined);

    if (!resolvedViewerId) {
      const viewRows = await this.prisma.userEvent.groupBy({
        by: ['planId'],
        where: { planId: { in: planIds }, eventType: EventType.VIEW },
        _count: { id: true },
      });
      const viewsByPlan = new Map(
        viewRows.map((row) => [row.planId, row._count.id]),
      );
      return plans.map((plan) => ({
        ...plan,
        viewsCount: viewsByPlan.get(plan.id) ?? 0,
      }));
    }

    const [viewRows, boosts, favorites] = await Promise.all([
      this.prisma.userEvent.groupBy({
        by: ['planId'],
        where: { planId: { in: planIds }, eventType: EventType.VIEW },
        _count: { id: true },
      }),
      this.prisma.boost.findMany({
        where: { userId: resolvedViewerId, planId: { in: planIds } },
        select: { planId: true },
      }),
      this.prisma.favorite.findMany({
        where: { userId: resolvedViewerId, planId: { in: planIds } },
        select: { planId: true },
      }),
    ]);

    const viewsByPlan = new Map(
      viewRows.map((row) => [row.planId, row._count.id]),
    );
    const boostedSet = new Set(boosts.map((b) => b.planId));
    const favoritedSet = new Set(favorites.map((f) => f.planId));

    return plans.map((plan) => ({
      ...plan,
      viewsCount: viewsByPlan.get(plan.id) ?? 0,
      isBoosted: boostedSet.has(plan.id),
      isFavorited: favoritedSet.has(plan.id),
    }));
  }

  async getTopWeekly(
    viewerClerkId?: string,
    options: { page?: number; limit?: number } = {},
  ) {
    const page = options.page ?? 1;
    const limit = options.limit ?? 20;
    if (!Number.isInteger(page) || page < 1) {
      throw new BadRequestException('page doit être un entier positif.');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new BadRequestException(
        `limit doit être compris entre 1 et ${MAX_LIMIT}.`,
      );
    }

    const cacheKey = `feed:top_weekly:p${page}:l${limit}`;
    const since7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const plans = await this.redis.getOrSet<FeedPlan[]>(cacheKey, 60, () =>
      this.prisma.plan.findMany({
        where: { status: 'ACTIVE', createdAt: { gte: since7d } },
        skip: (page - 1) * limit,
        take: limit,
        include: feedPlanInclude,
        orderBy: [{ boostsCount: 'desc' }, { createdAt: 'desc' }],
      }),
    );
    return this.attachViewerState(plans, viewerClerkId);
  }
}
