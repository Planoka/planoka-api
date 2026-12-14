import { EventType, FeedSource } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsEnum,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class ReelEventDto {
  @IsUUID()
  clientEventId!: string;

  @IsUUID()
  planId!: string;

  @IsEnum(EventType)
  type!: EventType;

  @IsUUID()
  sessionId!: string;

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
  @IsEnum(FeedSource)
  source?: FeedSource;
}

export class CreateReelEventsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ReelEventDto)
  events!: ReelEventDto[];
}
