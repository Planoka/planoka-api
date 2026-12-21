import { Injectable, Logger } from '@nestjs/common';
import { FeedSource, UserFeedPool } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { RankedFeedCandidate } from './feed-ranking';

const MAX_ROWS_PER_USER = 300;
const FANOUT_BATCH_SIZE = 200;

@Injectable()
export class FeedFanoutService {
  private readonly logger = new Logger(FeedFanoutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  isEnabled(): boolean {
    const flag = process.env.FEED_FANOUT;
    return flag === 'true' || flag === '1';
  }

  async fanOutPlan(planId: string): Promise<{ inserted: number }> {
    if (!this.isEnabled()) return { inserted: 0 };

    const card = await this.prisma.planCard.findUnique({
      where: { planId },
      select: {
        planId: true,
        authorId: true,
        city: true,
        categoryIds: true,
        popularity: true,
        publishedAt: true,
      },
    });
    if (!card) return { inserted: 0 };

    const since14d = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const [followers, interestUsers] = await Promise.all([
      this.prisma.follow.findMany({
        where: { followingId: card.authorId },
        select: { followerId: true },
        take: 2000,
      }),
      card.categoryIds.length > 0
        ? this.prisma.user.findMany({
            where: {
              id: { not: card.authorId },
              ville: { equals: card.city, mode: 'insensitive' },
              updatedAt: { gte: since14d },
              interests: { some: { categorieId: { in: card.categoryIds } } },
            },
            select: { id: true },
            take: 2000,
          })
        : Promise.resolve([]),
    ]);

    const rowsByUser = new Map<string, { pool: UserFeedPool; score: number }>();
    for (const f of followers) {
      if (f.followerId !== card.authorId) {
        rowsByUser.set(f.followerId, {
          pool: UserFeedPool.FOLLOWING,
          score: card.popularity + 1.0,
        });
      }
    }
    for (const u of interestUsers) {
      if (!rowsByUser.has(u.id)) {
        rowsByUser.set(u.id, {
          pool: UserFeedPool.INTEREST,
          score: card.popularity,
        });
      }
    }

    const entries = Array.from(rowsByUser.entries()).map(([userId, meta]) => ({
      userId,
      planId: card.planId,
      pool: meta.pool,
      score: meta.score,
      createdAt: card.publishedAt,
    }));

    let inserted = 0;
    for (let i = 0; i < entries.length; i += FANOUT_BATCH_SIZE) {
      const batch = entries.slice(i, i + FANOUT_BATCH_SIZE);
      const res = await this.prisma.userFeedItem.createMany({
        data: batch,
        skipDuplicates: true,
      });
      inserted += res.count;
    }

    // Trim oldest rows beyond MAX_ROWS_PER_USER per recipient
    const recipientIds = entries.map((e) => e.userId);
    if (recipientIds.length > 0) {
      await this.prisma.$executeRaw`
        DELETE FROM user_feed_items
        WHERE id IN (
          SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC, plan_id DESC) AS rn
            FROM user_feed_items
            WHERE user_id = ANY(${recipientIds}::text[])
          ) ranked
          WHERE rn > ${MAX_ROWS_PER_USER}
        )
      `;
    }

    return { inserted };
  }

  async removePlan(planId: string): Promise<void> {
    await this.prisma.userFeedItem.deleteMany({ where: { planId } });
  }

  async lazyRebuildUserFeed(user: {
    id: string;
    ville: string | null;
    interests: Array<{ categorieId: string }>;
    following: Array<{ followingId: string }>;
  }): Promise<void> {
    const interestIds = user.interests.map((i) => i.categorieId);
    const followingIds = user.following.map((f) => f.followingId);

    const [interestCards, followingCards] = await Promise.all([
      interestIds.length > 0
        ? this.prisma.planCard.findMany({
            where: {
              authorId: { not: user.id },
              categoryIds: { hasSome: interestIds },
              ...(user.ville
                ? { city: { equals: user.ville, mode: 'insensitive' } }
                : {}),
            },
            orderBy: [
              { popularity: 'desc' },
              { publishedAt: 'desc' },
              { planId: 'desc' },
            ],
            take: 150,
            select: { planId: true, popularity: true, publishedAt: true },
          })
        : Promise.resolve([]),
      followingIds.length > 0
        ? this.prisma.planCard.findMany({
            where: { authorId: { in: followingIds } },
            orderBy: [{ publishedAt: 'desc' }, { planId: 'desc' }],
            take: 150,
            select: { planId: true, popularity: true, publishedAt: true },
          })
        : Promise.resolve([]),
    ]);

    const rows: Array<{
      userId: string;
      planId: string;
      pool: UserFeedPool;
      score: number;
      createdAt: Date;
    }> = [];
    const seen = new Set<string>();
    for (const c of followingCards) {
      seen.add(c.planId);
      rows.push({
        userId: user.id,
        planId: c.planId,
        pool: UserFeedPool.FOLLOWING,
        score: c.popularity,
        createdAt: c.publishedAt,
      });
    }
    for (const c of interestCards) {
      if (seen.has(c.planId)) continue;
      rows.push({
        userId: user.id,
        planId: c.planId,
        pool: UserFeedPool.INTEREST,
        score: c.popularity,
        createdAt: c.publishedAt,
      });
    }
    if (rows.length > 0) {
      await this.prisma.userFeedItem.createMany({
        data: rows,
        skipDuplicates: true,
      });
    }
  }

  async getPoolsForUser(
    user: {
      id: string;
      ville: string | null;
      interests: Array<{ categorieId: string }>;
      following: Array<{ followingId: string }>;
    },
    seen: Set<string>,
  ): Promise<Record<FeedSource, RankedFeedCandidate[]>> {
    let fanoutRows = await this.prisma.userFeedItem.findMany({
      where: { userId: user.id },
      orderBy: [{ score: 'desc' }, { planId: 'desc' }],
      take: 300,
    });

    if (fanoutRows.length === 0) {
      await this.lazyRebuildUserFeed(user);
      fanoutRows = await this.prisma.userFeedItem.findMany({
        where: { userId: user.id },
        orderBy: [{ score: 'desc' }, { planId: 'desc' }],
        take: 300,
      });
    }

    const discoveryKey = `feed:discovery:v1:${(user.ville ?? 'all').toLowerCase()}`;
    const discoveryCards = await this.redis.getOrSet(discoveryKey, 120, () =>
      this.prisma.planCard.findMany({
        orderBy: [
          { popularity: 'desc' },
          { publishedAt: 'desc' },
          { planId: 'desc' },
        ],
        take: 150,
        select: {
          planId: true,
          authorId: true,
          city: true,
          publishedAt: true,
          isFeatured: true,
          boostsCount: true,
          sharesCount: true,
          categoryIds: true,
          popularity: true,
        },
      }),
    );

    const fanoutIds = fanoutRows.map((r) => r.planId);
    const fanoutCards = fanoutIds.length
      ? await this.prisma.planCard.findMany({
          where: { planId: { in: fanoutIds } },
          select: {
            planId: true,
            authorId: true,
            city: true,
            publishedAt: true,
            isFeatured: true,
            boostsCount: true,
            sharesCount: true,
            categoryIds: true,
          },
        })
      : [];
    const cardById = new Map(fanoutCards.map((c) => [c.planId, c]));

    const pools: Record<FeedSource, RankedFeedCandidate[]> = {
      [FeedSource.INTEREST]: [],
      [FeedSource.FOLLOWING]: [],
      [FeedSource.DISCOVERY]: [],
    };

    for (const row of fanoutRows) {
      if (seen.has(row.planId)) continue;
      const card = cardById.get(row.planId);
      if (!card) continue;
      const source =
        row.pool === UserFeedPool.FOLLOWING
          ? FeedSource.FOLLOWING
          : FeedSource.INTEREST;
      pools[source].push({
        id: card.planId,
        userId: card.authorId,
        ville: card.city,
        createdAt: new Date(card.publishedAt),
        categories: card.categoryIds.map((id) => ({ id })),
        boostsCount: card.boostsCount,
        sharesCount: card.sharesCount,
        _count: { favorites: 0, comments: 0, boosts: card.boostsCount },
        score: row.score,
        source,
      });
    }

    for (const card of discoveryCards) {
      if (seen.has(card.planId) || card.authorId === user.id) continue;
      pools[FeedSource.DISCOVERY].push({
        id: card.planId,
        userId: card.authorId,
        ville: card.city,
        createdAt: new Date(card.publishedAt),
        categories: card.categoryIds.map((id) => ({ id })),
        boostsCount: card.boostsCount,
        sharesCount: card.sharesCount,
        _count: { favorites: 0, comments: 0, boosts: card.boostsCount },
        score: card.popularity,
        source: FeedSource.DISCOVERY,
      });
    }

    return pools;
  }
}
