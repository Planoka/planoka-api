import { Test } from '@nestjs/testing';
import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import {
  MediaProcessingStatus,
  PlanMediaType,
  ReelFormat,
  ReelLaunchStatus,
} from '@prisma/client';
import { ResponseInterceptor } from '../../common/interceptors/response.interceptor';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { FeedConfigurationService } from '../feed/feed-config.service';
import { PlanCardService } from '../plans/plan-card.service';
import { ReelsController } from './reels.controller';
import { ReelsService } from './reels.service';

describe('GET /api/reels/feed', () => {
  it('returns eligible video and photo reels in the API response shape', async () => {
    const categoryVideo = {
      id: 'category-video',
      nomFr: 'Sorties',
      nomEn: 'Outings',
      slug: 'sorties',
      icone: 'Sparkles',
      couleur: '#E8610A',
    };
    const categoryPhotos = {
      id: 'category-photos',
      nomFr: 'Loisirs',
      nomEn: 'Leisure',
      slug: 'loisirs',
      icone: 'Sparkles',
      couleur: '#7C3AED',
    };
    const plans = [
      {
        id: 'video-plan',
        userId: 'video-author',
        titre: 'Plan vidéo',
        ville: 'Douala',
        reelFormat: ReelFormat.VIDEO,
        reelReadyAt: new Date(),
        createdAt: new Date(),
        boostsCount: 2,
        sharesCount: 1,
        status: 'ACTIVE',
        showInReels: true,
        categories: [categoryVideo],
        media: [
          {
            url: 'https://cdn.test/video.mp4',
            type: PlanMediaType.VIDEO,
            width: 720,
            height: 1280,
            posterUrl: 'https://cdn.test/video.jpg',
            streamUrl: 'https://cdn.test/video.m3u8',
            durationMs: 12000,
            processingStatus: MediaProcessingStatus.READY,
          },
        ],
        user: { id: 'video-author', nom: 'Auteur vidéo', avatarUrl: null },
        _count: { favorites: 1, comments: 3, boosts: 2 },
        reelMetric: null,
        reelLaunch: { status: ReelLaunchStatus.WIDENED },
      },
      {
        id: 'photo-plan',
        userId: 'photo-author',
        titre: 'Plan photos',
        ville: 'Yaoundé',
        reelFormat: ReelFormat.PHOTOS,
        reelReadyAt: new Date(),
        createdAt: new Date(),
        boostsCount: 1,
        sharesCount: 0,
        status: 'ACTIVE',
        showInReels: true,
        categories: [categoryPhotos],
        media: [
          {
            url: 'https://cdn.test/photo-1.jpg',
            type: PlanMediaType.PHOTO,
            width: 1080,
            height: 1350,
            posterUrl: null,
            streamUrl: null,
            durationMs: null,
            processingStatus: MediaProcessingStatus.READY,
          },
          {
            url: 'https://cdn.test/photo-2.jpg',
            type: PlanMediaType.PHOTO,
            width: 1080,
            height: 1350,
            posterUrl: null,
            streamUrl: null,
            durationMs: null,
            processingStatus: MediaProcessingStatus.READY,
          },
        ],
        user: { id: 'photo-author', nom: 'Auteur photo', avatarUrl: null },
        _count: { favorites: 0, comments: 1, boosts: 1 },
        reelMetric: null,
        reelLaunch: { status: ReelLaunchStatus.WIDENED },
      },
    ];
    const prisma = {
      findUserByIdOrClerkId: jest.fn().mockResolvedValue({
        id: 'viewer',
        ville: 'Douala',
      }),
      userInterest: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { categorieId: categoryVideo.id },
            { categorieId: categoryPhotos.id },
          ]),
      },
      follow: { findMany: jest.fn().mockResolvedValue([]) },
      userCategoryPreference: { findMany: jest.fn().mockResolvedValue([]) },
      userCategoryAffinity: { findMany: jest.fn().mockResolvedValue([]) },
      userEvent: { findMany: jest.fn().mockResolvedValue([]) },
      plan: { findMany: jest.fn().mockResolvedValue(plans) },
      planCard: {
        findMany: jest.fn().mockResolvedValue([
          {
            planId: 'video-plan',
            authorId: 'video-author',
            authorName: 'Auteur vidéo',
            authorUsername: null,
            authorAvatar: null,
            title: 'Plan vidéo',
            excerpt: '',
            city: 'Douala',
            categoryIds: [categoryVideo.id],
            mediaKind: 'VIDEO',
            coverUrl: 'https://cdn.test/video.jpg',
            photoUrls: [],
            posterUrl: 'https://cdn.test/video.jpg',
            videoUrl: 'https://cdn.test/video.mp4',
            mediaCount: 1,
            reelFormat: ReelFormat.VIDEO,
            reelReadyAt: new Date(),
            isFeatured: false,
            showInReels: true,
            boostsCount: 2,
            favoritesCount: 1,
            commentsCount: 3,
            sharesCount: 1,
            popularity: 10,
            publishedAt: new Date(),
          },
          {
            planId: 'photo-plan',
            authorId: 'photo-author',
            authorName: 'Auteur photo',
            authorUsername: null,
            authorAvatar: null,
            title: 'Plan photos',
            excerpt: '',
            city: 'Yaoundé',
            categoryIds: [categoryPhotos.id],
            mediaKind: 'PHOTOS',
            coverUrl: 'https://cdn.test/photo-1.jpg',
            photoUrls: [
              'https://cdn.test/photo-1.jpg',
              'https://cdn.test/photo-2.jpg',
            ],
            posterUrl: 'https://cdn.test/photo-1.jpg',
            videoUrl: null,
            mediaCount: 2,
            reelFormat: ReelFormat.PHOTOS,
            reelReadyAt: new Date(),
            isFeatured: false,
            showInReels: true,
            boostsCount: 1,
            favoritesCount: 0,
            commentsCount: 1,
            sharesCount: 0,
            popularity: 5,
            publishedAt: new Date(),
          },
        ]),
      },
      reelLaunch: {
        findMany: jest.fn().mockResolvedValue(
          plans.map((plan) => ({
            planId: plan.id,
            status: ReelLaunchStatus.WIDENED,
            targetUserIds: [],
          })),
        ),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      favorite: { findMany: jest.fn().mockResolvedValue([]) },
      boost: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const redis = {
      get: jest.fn().mockResolvedValue(null),
      getSetMembers: jest.fn().mockResolvedValue([]),
      set: jest.fn().mockResolvedValue(undefined),
    };
    const configuration = {
      getConfiguration: jest.fn().mockResolvedValue({
        version: 1,
        settings: {
          reelsEnabled: true,
          reels: {
            interestRatio: 40,
            followingRatio: 15,
            discoveryRatio: 45,
            freshnessHalfLifeDays: 6,
            minVideosPerPage: 1,
            minPhotosPerPage: 0,
            launchTargetSize: 100,
            launchMinimumImpressions: 100,
            launchCompletionRate: 0.35,
            launchEngagementRate: 0.08,
          },
        },
      }),
    };
    const planCards = new PlanCardService(prisma as unknown as PrismaService);
    const service = new ReelsService(
      prisma as unknown as PrismaService,
      redis as unknown as RedisService,
      configuration as unknown as FeedConfigurationService,
      planCards,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [ReelsController],
      providers: [{ provide: ReelsService, useValue: service }],
    }).compile();
    const app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as Request & { user?: { clerkId: string } }).user = {
        clerkId: 'viewer',
      };
      next();
    });
    app.useGlobalInterceptors(new ResponseInterceptor());
    await app.init();

    try {
      const server = app.getHttpServer() as Server;
      const response = await request(server)
        .get('/api/reels/feed?limit=2&sessionId=test-reels-session')
        .expect(200);
      const body = response.body as {
        success: boolean;
        data: {
          sessionId: string;
          nextCursor: string | null;
          hasMore: boolean;
          items: Array<{
            planId: string;
            reelFormat: ReelFormat;
            media: Array<{
              url: string;
              type: PlanMediaType;
              streamUrl?: string;
            }>;
          }>;
        };
      };

      expect(body.success).toBe(true);
      expect(body.data.hasMore).toBe(false);
      expect(body.data.nextCursor).toBeNull();
      expect(body.data.sessionId).toBe('test-reels-session');
      expect(response.headers['x-feed-session-id']).toBe('test-reels-session');
      expect(body.data.items.map((item) => item.planId).sort()).toEqual([
        'photo-plan',
        'video-plan',
      ]);
      expect(
        body.data.items.find((item) => item.planId === 'video-plan'),
      ).toMatchObject({
        reelFormat: ReelFormat.VIDEO,
        media: [
          {
            url: 'https://cdn.test/video.mp4',
            type: PlanMediaType.VIDEO,
            streamUrl: 'https://cdn.test/video.mp4',
          },
        ],
      });
      expect(
        body.data.items.find((item) => item.planId === 'photo-plan'),
      ).toMatchObject({
        reelFormat: ReelFormat.PHOTOS,
        media: [
          { url: 'https://cdn.test/photo-1.jpg', type: PlanMediaType.PHOTO },
          { url: 'https://cdn.test/photo-2.jpg', type: PlanMediaType.PHOTO },
        ],
      });
    } finally {
      await app.close();
    }

    expect(prisma.plan.findMany).not.toHaveBeenCalled();
    expect(prisma.planCard.findMany).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith(
      expect.stringContaining('reels:session:v2:viewer:test-reels-session'),
      expect.any(Array),
      1800,
    );
  }, 20_000);

  it('uses open SAMPLE exploration, video-first & same-city priority, and dynamically shifts empty following ratio', async () => {
    const now = new Date();
    const cards = Array.from({ length: 24 }, (_, idx) => ({
      planId: `plan-${idx}`,
      authorId: `author-${idx}`,
      authorName: `Author ${idx}`,
      authorUsername: null,
      authorAvatar: null,
      title: `Plan ${idx}`,
      excerpt: '',
      city: idx === 5 ? 'Douala' : 'Yaoundé',
      categoryIds: [idx === 5 ? 'cat-food' : 'cat-other'],
      mediaKind: idx === 2 ? 'PHOTOS' : 'VIDEO',
      coverUrl: `https://cdn.test/${idx}.jpg`,
      photoUrls:
        idx === 2 ? ['https://cdn.test/a.jpg', 'https://cdn.test/b.jpg'] : [],
      posterUrl: `https://cdn.test/${idx}.jpg`,
      videoUrl: idx === 2 ? null : `https://cdn.test/${idx}.mp4`,
      mediaCount: idx === 2 ? 2 : 1,
      reelFormat: idx === 2 ? ReelFormat.PHOTOS : ReelFormat.VIDEO,
      reelReadyAt: now,
      isFeatured: false,
      showInReels: true,
      boostsCount: 0,
      favoritesCount: 0,
      commentsCount: 0,
      sharesCount: 0,
      popularity: 1,
      publishedAt: now,
    }));

    const prisma = {
      findUserByIdOrClerkId: jest.fn().mockResolvedValue({
        id: 'viewer-new',
        ville: 'Douala',
      }),
      userInterest: {
        findMany: jest.fn().mockResolvedValue([{ categorieId: 'cat-food' }]),
      },
      follow: { findMany: jest.fn().mockResolvedValue([]) },
      userCategoryPreference: { findMany: jest.fn().mockResolvedValue([]) },
      userCategoryAffinity: { findMany: jest.fn().mockResolvedValue([]) },
      userEvent: { findMany: jest.fn().mockResolvedValue([]) },
      planCard: { findMany: jest.fn().mockResolvedValue(cards) },
      plan: { findMany: jest.fn().mockResolvedValue([]) },
      reelMetric: { findMany: jest.fn().mockResolvedValue([]) },
      reelLaunch: {
        findMany: jest.fn().mockResolvedValue(
          cards.map((c) => ({
            planId: c.planId,
            status: ReelLaunchStatus.SAMPLE,
            targetUserIds: ['someone-else'], // Not viewer-new! Open exploration ignores targetUserIds
            impressions: 10,
          })),
        ),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      favorite: { findMany: jest.fn().mockResolvedValue([]) },
      boost: { findMany: jest.fn().mockResolvedValue([]) },
    };

    const redis = {
      get: jest.fn().mockResolvedValue(null),
      getSetMembers: jest.fn().mockResolvedValue([]),
      set: jest.fn().mockResolvedValue(undefined),
    };
    const configuration = {
      getConfiguration: jest.fn().mockResolvedValue({
        version: 1,
        settings: {
          reelsEnabled: true,
          reels: {
            interestRatio: 40,
            followingRatio: 15,
            discoveryRatio: 45,
            freshnessHalfLifeDays: 6,
            minVideosPerPage: 1,
            minPhotosPerPage: 0,
            launchTargetSize: 100,
            launchMinimumImpressions: 100,
          },
        },
      }),
    };

    const service = new ReelsService(
      prisma as unknown as PrismaService,
      redis as unknown as RedisService,
      configuration as unknown as FeedConfigurationService,
      new PlanCardService(prisma as unknown as PrismaService),
    );

    const res = await service.getFeed('viewer-new', {
      limit: 5,
      sessionId: 'open-sample-session',
    });

    // All 24 SAMPLE items remain eligible even though > 20 and viewer is not in targetUserIds
    expect(res.items).toHaveLength(5);
    expect(res.hasMore).toBe(true);
    // Same-city + matching-interest video plan-5 is ranked into page 1
    expect(res.items.map((item) => item.planId)).toContain('plan-5');
    // Video-first with minPhotosPerPage=0 does not force photo-only plan-2 to replace videos
    expect(
      res.items.every((item) => item.reelFormat === ReelFormat.VIDEO),
    ).toBe(true);
  });

  it('reranks only the unserved tail during a session based on real-time skip and complete signals', async () => {
    const store = new Map<string, unknown>();
    const cards = [
      {
        planId: 'served-0',
        authorId: 'a0',
        city: 'Douala',
        categoryIds: ['food'],
        reelFormat: ReelFormat.VIDEO,
        reelReadyAt: new Date(),
        isFeatured: false,
        showInReels: true,
        boostsCount: 0,
        favoritesCount: 0,
        commentsCount: 0,
        sharesCount: 0,
        photoUrls: [],
        coverUrl: null,
        posterUrl: null,
        videoUrl: 'https://cdn.test/0.mp4',
        authorName: 'A0',
        authorAvatar: null,
        title: 'S0',
        excerpt: '',
        publishedAt: new Date(),
      },
      {
        planId: 'food-tail',
        authorId: 'a1',
        city: 'Douala',
        categoryIds: ['food'],
        reelFormat: ReelFormat.VIDEO,
        reelReadyAt: new Date(),
        isFeatured: false,
        showInReels: true,
        boostsCount: 0,
        favoritesCount: 0,
        commentsCount: 0,
        sharesCount: 0,
        photoUrls: [],
        coverUrl: null,
        posterUrl: null,
        videoUrl: 'https://cdn.test/1.mp4',
        authorName: 'A1',
        authorAvatar: null,
        title: 'Food Tail',
        excerpt: '',
        publishedAt: new Date(),
      },
      {
        planId: 'night-tail',
        authorId: 'a2',
        city: 'Douala',
        categoryIds: ['nightlife'],
        reelFormat: ReelFormat.VIDEO,
        reelReadyAt: new Date(),
        isFeatured: false,
        showInReels: true,
        boostsCount: 0,
        favoritesCount: 0,
        commentsCount: 0,
        sharesCount: 0,
        photoUrls: [],
        coverUrl: null,
        posterUrl: null,
        videoUrl: 'https://cdn.test/2.mp4',
        authorName: 'A2',
        authorAvatar: null,
        title: 'Night Tail',
        excerpt: '',
        publishedAt: new Date(),
      },
    ];
    store.set('reels:session:v2:viewer:sid-rt:config:1', [
      {
        id: 'served-0',
        source: 'DISCOVERY',
        authorId: 'a0',
        categoryIds: ['food'],
        baseScore: 0.9,
      },
      {
        id: 'food-tail',
        source: 'DISCOVERY',
        authorId: 'a1',
        categoryIds: ['food'],
        baseScore: 0.8,
      },
      {
        id: 'night-tail',
        source: 'DISCOVERY',
        authorId: 'a2',
        categoryIds: ['nightlife'],
        baseScore: 0.65,
      },
    ]);
    store.set('reels:signals:v1:viewer:sid-rt', {
      categories: { food: -1.5, nightlife: 1.5 },
      authors: {},
    });

    const prisma = {
      findUserByIdOrClerkId: jest
        .fn()
        .mockResolvedValue({ id: 'viewer', ville: 'Douala' }),
      planCard: {
        findMany: jest.fn().mockResolvedValue(cards),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      favorite: { findMany: jest.fn().mockResolvedValue([]) },
      boost: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const redis = {
      get: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
      set: jest.fn((key: string, val: unknown) => {
        store.set(key, val);
        return Promise.resolve();
      }),
      getSetMembers: jest.fn().mockResolvedValue([]),
    };
    const configuration = {
      getConfiguration: jest.fn().mockResolvedValue({
        version: 1,
        settings: {
          reelsEnabled: true,
          reels: {
            interestRatio: 40,
            followingRatio: 15,
            discoveryRatio: 45,
            freshnessHalfLifeDays: 6,
            minVideosPerPage: 1,
            minPhotosPerPage: 0,
            launchTargetSize: 100,
            launchMinimumImpressions: 100,
          },
        },
      }),
    };

    const service = new ReelsService(
      prisma as unknown as PrismaService,
      redis as unknown as RedisService,
      configuration as unknown as FeedConfigurationService,
      new PlanCardService(prisma as unknown as PrismaService),
    );

    const page1 = await service.getFeed('viewer', {
      limit: 1,
      sessionId: 'sid-rt',
    });
    expect(page1.items.map((i) => i.planId)).toEqual(['served-0']);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await service.getFeed('viewer', {
      limit: 2,
      sessionId: 'sid-rt',
      cursor: page1.nextCursor!,
    });
    // night-tail overtakes food-tail because of positive nightlife + negative food session signals,
    // while served-0 stays untouched before offset 1 (no duplicate, no gap).
    expect(page2.items.map((i) => i.planId)).toEqual([
      'night-tail',
      'food-tail',
    ]);
  });
});
