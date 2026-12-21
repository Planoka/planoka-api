import {
  BadRequestException,
  Controller,
  Headers,
  Logger,
  Post,
  Req,
} from '@nestjs/common';
import { MediaProcessingStatus, PlanMediaType } from '@prisma/client';
import { v2 as cloudinary } from 'cloudinary';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { Public } from '../auth/roles.decorator';
import { computeReelFormat } from '../plans/reel-format';
import { FeedConfigurationService } from '../feed/feed-config.service';
import { PlanCardService } from '../plans/plan-card.service';

interface CloudinaryNotification {
  public_id?: string;
  resource_type?: string;
  secure_url?: string;
  duration?: number;
  width?: number;
  height?: number;
  status?: string;
  error?: unknown;
  eager?: Array<{ secure_url?: string; url?: string; status?: string }>;
}

@Public()
@Controller('webhooks/cloudinary')
export class CloudinaryWebhookController {
  private readonly logger = new Logger(CloudinaryWebhookController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly configuration: FeedConfigurationService,
    private readonly planCards: PlanCardService,
  ) {}

  @Post()
  async handle(
    @Headers('x-cld-signature') signature: string,
    @Headers('x-cld-timestamp') timestampHeader: string,
    @Req() request: RawBodyRequest<Request>,
  ) {
    const rawBody = request.rawBody;
    const timestamp = Number(timestampHeader);
    if (
      !rawBody ||
      !Buffer.isBuffer(rawBody) ||
      !signature ||
      !Number.isInteger(timestamp)
    ) {
      throw new BadRequestException('Signature ou corps Cloudinary manquant.');
    }
    if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 7200) {
      throw new BadRequestException('Notification Cloudinary expirée.');
    }
    if (
      !cloudinary.utils.verifyNotificationSignature(
        rawBody.toString('utf8'),
        timestamp,
        signature,
        7200,
      )
    ) {
      throw new BadRequestException('Signature Cloudinary invalide.');
    }

    let payload: CloudinaryNotification;
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as CloudinaryNotification;
    } catch {
      throw new BadRequestException('Payload Cloudinary invalide.');
    }
    if (!payload.public_id || payload.resource_type !== 'video') {
      return { received: true, ignored: true };
    }

    const dedupCount = await this.redis.incrementWithTtl(
      `webhook:cloudinary:${payload.public_id}:${timestamp}`,
      86400,
    );
    if (dedupCount !== null && dedupCount > 1) {
      return { received: true, duplicate: true };
    }

    const media = await this.prisma.planMedia.findFirst({
      where: { publicId: payload.public_id, type: PlanMediaType.VIDEO },
      include: {
        plan: { select: { id: true, reelFormat: true, reelReadyAt: true } },
      },
    });
    if (!media) {
      this.logger.warn(
        `Aucun média vidéo associé à la notification ${payload.public_id}.`,
      );
      return { received: true, ignored: true };
    }

    const failed = !!payload.error || payload.status === 'failed';
    const eagerMp4Url =
      payload.eager?.[0]?.secure_url || payload.eager?.[0]?.url;
    const readyVideoUrl = eagerMp4Url ?? payload.secure_url ?? media.streamUrl;
    const config = await this.configuration.getConfiguration();
    const eligibility = await this.prisma.$transaction(async (tx) => {
      await tx.planMedia.update({
        where: { id: media.id },
        data: {
          processingStatus: failed
            ? MediaProcessingStatus.FAILED
            : MediaProcessingStatus.READY,
          durationMs: payload.duration
            ? Math.round(payload.duration * 1000)
            : media.durationMs,
          width: payload.width ?? media.width,
          height: payload.height ?? media.height,
          streamUrl: readyVideoUrl,
        },
      });

      const mediaRows = await tx.planMedia.findMany({
        where: { planId: media.plan.id },
        orderBy: { position: 'asc' },
        select: { type: true, processingStatus: true, durationMs: true },
      });
      const nextEligibility = computeReelFormat(mediaRows, new Date(), {
        minPhotos: config.settings.minPhotos,
        photoSlideDurationMs: config.settings.photoSlideDurationMs,
      });
      const nextReadyAt =
        nextEligibility.reelFormat === media.plan.reelFormat &&
        media.plan.reelReadyAt
          ? media.plan.reelReadyAt
          : nextEligibility.reelReadyAt;
      await tx.plan.update({
        where: { id: media.plan.id },
        data: {
          ...nextEligibility,
          reelReadyAt: nextReadyAt,
        },
      });
      await this.planCards.upsertFromPlanId(tx, media.plan.id);
      return nextEligibility;
    });
    await this.redis.bumpFeedRevision();
    return { received: true, reelFormat: eligibility.reelFormat };
  }
}
