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
      user: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'viewer',
          ville: 'Douala',
          interests: [
            { categorieId: categoryVideo.id },
            { categorieId: categoryPhotos.id },
          ],
          following: [],
          preferences: [],
          affinities: [],
        }),
      },
      userEvent: { findMany: jest.fn().mockResolvedValue([]) },
      plan: { findMany: jest.fn().mockResolvedValue(plans) },
      reelLaunch: {
        findMany: jest.fn().mockResolvedValue(
          plans.map((plan) => ({
            planId: plan.id,
            status: ReelLaunchStatus.WIDENED,
            targetUserIds: [],
          })),
        ),
      },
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
            interestRatio: 50,
            followingRatio: 20,
            discoveryRatio: 30,
            freshnessHalfLifeDays: 6,
            minVideosPerPage: 1,
            minPhotosPerPage: 1,
            launchTargetSize: 50,
          },
        },
      }),
    };
    const service = new ReelsService(
      prisma as unknown as PrismaService,
      redis as unknown as RedisService,
      configuration as unknown as FeedConfigurationService,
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
          page: number;
          sessionId: string;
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
      expect(body.data.page).toBe(1);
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
            streamUrl: 'https://cdn.test/video.m3u8',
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

    expect(prisma.plan.findMany).toHaveBeenCalledTimes(2);
    expect(redis.set).toHaveBeenCalledWith(
      expect.stringContaining('reels:session:v2:viewer:test-reels-session'),
      expect.any(Array),
      1800,
    );
  }, 20_000);
});
