import {
  MediaProcessingStatus,
  PlanMediaType,
  ReelFormat,
} from '@prisma/client';
import { computeReelFormat } from './reel-format';

describe('computeReelFormat', () => {
  const readyPhoto = {
    type: PlanMediaType.PHOTO,
    processingStatus: MediaProcessingStatus.READY,
  };

  it('does not make a single photo eligible', () => {
    expect(computeReelFormat([readyPhoto]).reelFormat).toBe(ReelFormat.NONE);
  });

  it('makes a slideshow eligible after the configured minimum', () => {
    const result = computeReelFormat(
      [readyPhoto, readyPhoto, readyPhoto],
      new Date('2026-01-01T00:00:00.000Z'),
      { minPhotos: 3, photoSlideDurationMs: 2500 },
    );
    expect(result).toEqual({
      reelFormat: ReelFormat.PHOTOS,
      reelDurationMs: 7500,
      reelReadyAt: new Date('2026-01-01T00:00:00.000Z'),
    });
  });

  it('keeps processing videos out of reels until ready', () => {
    expect(
      computeReelFormat([
        {
          type: PlanMediaType.VIDEO,
          processingStatus: MediaProcessingStatus.PROCESSING,
          durationMs: 12_000,
        },
      ]).reelFormat,
    ).toBe(ReelFormat.NONE);
  });

  it('marks a ready video as a video reel', () => {
    const result = computeReelFormat([
      {
        type: PlanMediaType.VIDEO,
        processingStatus: MediaProcessingStatus.READY,
        durationMs: 12_000,
      },
    ]);
    expect(result.reelFormat).toBe(ReelFormat.VIDEO);
    expect(result.reelDurationMs).toBe(12_000);
    expect(result.reelReadyAt).toBeInstanceOf(Date);
  });

  it('does not make mixed or multiple video media eligible', () => {
    const video = {
      type: PlanMediaType.VIDEO,
      processingStatus: MediaProcessingStatus.READY,
    };
    expect(computeReelFormat([video, readyPhoto, readyPhoto]).reelFormat).toBe(
      ReelFormat.NONE,
    );
    expect(computeReelFormat([video, video]).reelFormat).toBe(ReelFormat.NONE);
  });
});
