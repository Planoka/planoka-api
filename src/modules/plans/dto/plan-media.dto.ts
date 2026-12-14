import { PlanMediaType } from '@prisma/client';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Min,
} from 'class-validator';

export class PlanMediaDto {
  @IsEnum(PlanMediaType)
  type!: PlanMediaType;

  @IsInt()
  @Min(0)
  position!: number;

  @IsUrl({ protocols: ['https'], require_tld: true })
  url!: string;

  @IsOptional()
  @IsString()
  publicId?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  width?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  height?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  durationMs?: number;

  @IsOptional()
  @IsUrl({ protocols: ['https'], require_tld: true })
  streamUrl?: string;

  @IsOptional()
  @IsUrl({ protocols: ['https'], require_tld: true })
  posterUrl?: string;
}
