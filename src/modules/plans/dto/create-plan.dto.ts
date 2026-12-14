import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { LocationSource } from '@prisma/client';
import { PlanMediaDto } from './plan-media.dto';

export class CreatePlanDto {
  @IsString()
  @IsNotEmpty()
  titre!: string;

  @IsString()
  @IsNotEmpty()
  description!: string;

  @IsString()
  @IsNotEmpty()
  ville!: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  @IsOptional()
  @IsEnum(LocationSource)
  locationSource?: LocationSource;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => PlanMediaDto)
  media?: PlanMediaDto[];

  @IsOptional()
  @IsBoolean()
  showInReels?: boolean;

  @IsArray()
  @IsUUID(undefined, { each: true })
  @IsNotEmpty()
  categoryIds!: string[];
}
