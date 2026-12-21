import { EventType, FeedSource, UsageSurface } from '@prisma/client';
import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

export class CreateEventDto {
  @IsEnum(EventType)
  type: EventType;

  @IsUUID()
  @IsNotEmpty()
  planId: string;

  @IsOptional()
  @IsEnum(UsageSurface)
  surface?: UsageSurface;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(86_400_000)
  watchMs?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(86_400_000)
  durationMs?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  mediaIndex?: number;

  @IsOptional()
  @IsUUID()
  sessionId?: string;

  @IsOptional()
  @IsEnum(FeedSource)
  feedSource?: FeedSource;

  @IsOptional()
  @IsUUID()
  clientEventId?: string;
}
