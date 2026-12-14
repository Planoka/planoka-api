import { BadRequestException } from '@nestjs/common';
import {
  MediaProcessingStatus,
  PlanMediaType,
  ReelFormat,
} from '@prisma/client';

export interface ReelMediaInput {
  type: PlanMediaType;
  processingStatus: MediaProcessingStatus;
  durationMs?: number | null;
}

export interface ReelEligibility {
  reelFormat: ReelFormat;
  reelDurationMs: number | null;
  reelReadyAt: Date | null;
}

export const MIN_REEL_PHOTOS = 2;
export const PHOTO_SLIDE_DURATION_MS = 3_000;

export function computeReelFormat(
  media: ReelMediaInput[],
  now = new Date(),
  options: { minPhotos?: number; photoSlideDurationMs?: number } = {},
): ReelEligibility {
  const minPhotos = options.minPhotos ?? MIN_REEL_PHOTOS;
  const photoSlideDurationMs =
    options.photoSlideDurationMs ?? PHOTO_SLIDE_DURATION_MS;
  const videos = media.filter((item) => item.type === PlanMediaType.VIDEO);
  const photos = media.filter((item) => item.type === PlanMediaType.PHOTO);

  if (videos.length > 0) {
    const video = videos[0];
    if (
      videos.length !== 1 ||
      photos.length > 0 ||
      video.processingStatus !== MediaProcessingStatus.READY
    ) {
      return {
        reelFormat: ReelFormat.NONE,
        reelDurationMs: null,
        reelReadyAt: null,
      };
    }

    return {
      reelFormat: ReelFormat.VIDEO,
      reelDurationMs: video.durationMs ?? null,
      reelReadyAt: now,
    };
  }

  if (
    photos.length < minPhotos ||
    photos.some(
      (photo) => photo.processingStatus !== MediaProcessingStatus.READY,
    )
  ) {
    return {
      reelFormat: ReelFormat.NONE,
      reelDurationMs: null,
      reelReadyAt: null,
    };
  }

  return {
    reelFormat: ReelFormat.PHOTOS,
    reelDurationMs: photos.length * photoSlideDurationMs,
    reelReadyAt: now,
  };
}

export function assertExclusiveMedia(media: ReelMediaInput[]): void {
  const videos = media.filter((item) => item.type === PlanMediaType.VIDEO);
  const photos = media.filter((item) => item.type === PlanMediaType.PHOTO);
  if (videos.length > 1 || (videos.length > 0 && photos.length > 0)) {
    throw new BadRequestException(
      'Un plan accepte soit une vidéo, soit plusieurs photos, jamais les deux.',
    );
  }
}
