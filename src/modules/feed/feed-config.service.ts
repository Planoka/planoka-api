import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';

const settingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    reelsEnabled: z.boolean().default(false),
    minPhotos: z.number().int().min(2).max(10).default(2),
    photoSlideDurationMs: z.number().int().min(1000).max(10000).default(3000),
    candidateTtlSeconds: z.number().int().min(120).max(300).default(180),
    feed: z
      .object({
        interestRatio: z.number().min(0).max(100).default(50),
        followingRatio: z.number().min(0).max(100).default(25),
        discoveryRatio: z.number().min(0).max(100).default(25),
        freshnessHalfLifeHours: z.number().min(48).max(72).default(60),
        freshnessWeight: z.number().min(0).max(10).default(1),
        popularityWeight: z.number().min(0).max(10).default(1),
        affinityWeight: z.number().min(0).max(10).default(1),
      })
      .strict()
      .default({}),
    reels: z
      .object({
        interestRatio: z.number().min(0).max(100).default(50),
        followingRatio: z.number().min(0).max(100).default(20),
        discoveryRatio: z.number().min(0).max(100).default(30),
        freshnessHalfLifeDays: z.number().min(5).max(7).default(6),
        minVideosPerPage: z.number().int().min(0).max(8).default(1),
        minPhotosPerPage: z.number().int().min(0).max(8).default(1),
        launchTargetSize: z.number().int().min(50).max(100).default(100),
        launchMinimumImpressions: z
          .number()
          .int()
          .min(50)
          .max(1000)
          .default(100),
        launchCompletionRate: z.number().min(0).max(1).default(0.35),
        launchEngagementRate: z.number().min(0).max(1).default(0.08),
      })
      .strict()
      .default({}),
  })
  .strict()
  .superRefine((config, context) => {
    const feedTotal =
      config.feed.interestRatio +
      config.feed.followingRatio +
      config.feed.discoveryRatio;
    const reelsTotal =
      config.reels.interestRatio +
      config.reels.followingRatio +
      config.reels.discoveryRatio;
    if (feedTotal !== 100) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['feed'],
        message: 'Les ratios du feed doivent totaliser 100.',
      });
    }
    if (reelsTotal !== 100) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reels'],
        message: 'Les ratios Reels doivent totaliser 100.',
      });
    }
  });

export type FeedConfiguration = z.infer<typeof settingsSchema>;

const DEFAULT_CONFIG = settingsSchema.parse({});
const CONFIG_CACHE_KEY = 'feed:config:v1';

@Injectable()
export class FeedConfigurationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async getConfiguration(): Promise<{
    version: number;
    settings: FeedConfiguration;
  }> {
    const cached: unknown = await this.redis.get(CONFIG_CACHE_KEY);
    if (cached && typeof cached === 'object') {
      const cachedRecord = cached as Record<string, unknown>;
      const cachedSettings = settingsSchema.safeParse(cachedRecord.settings);
      if (typeof cachedRecord.version === 'number' && cachedSettings.success) {
        return {
          version: cachedRecord.version,
          settings: cachedSettings.data,
        };
      }
    }

    const persisted = await this.prisma.feedConfiguration.findUnique({
      where: { id: 'default' },
    });
    const settings = persisted
      ? this.parseSettings(persisted.settings)
      : DEFAULT_CONFIG;
    const result = { version: persisted?.version ?? 1, settings };
    await this.redis.set(CONFIG_CACHE_KEY, result, 300);
    return result;
  }

  async updateConfiguration(
    input: unknown,
    adminId: string,
  ): Promise<{ version: number; settings: FeedConfiguration }> {
    const parsed = settingsSchema.safeParse(input);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Configuration feed invalide',
        details: parsed.error.issues,
      });
    }

    const current = await this.prisma.feedConfiguration.findUnique({
      where: { id: 'default' },
      select: { version: true },
    });
    const version = (current?.version ?? 0) + 1;
    const saved = await this.prisma.feedConfiguration.upsert({
      where: { id: 'default' },
      create: {
        id: 'default',
        version,
        settings: parsed.data,
        updatedById: adminId,
      },
      update: {
        version,
        settings: parsed.data,
        updatedById: adminId,
      },
    });
    await this.redis.del(CONFIG_CACHE_KEY);
    await this.redis.bumpFeedRevision();
    return { version: saved.version, settings: parsed.data };
  }

  private parseSettings(value: Prisma.JsonValue): FeedConfiguration {
    const parsed = settingsSchema.safeParse(value);
    if (!parsed.success) {
      throw new BadRequestException(
        'La configuration feed persistée est invalide.',
      );
    }
    return parsed.data;
  }
}
