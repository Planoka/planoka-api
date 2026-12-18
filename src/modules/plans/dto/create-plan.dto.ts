import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { PlanMediaDto } from './plan-media.dto';

export class CreatePlanDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  titre!: string;

  @IsString()
  @IsNotEmpty()
  description!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  ville!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  budget?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(/^[+\d\s()-]{6,32}$/, {
    message: 'Numéro WhatsApp invalide.',
  })
  whatsapp?: string;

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
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => PlanMediaDto)
  media?: PlanMediaDto[];

  @IsOptional()
  @IsBoolean()
  showInReels?: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsUUID(undefined, { each: true })
  @IsNotEmpty()
  categoryIds!: string[];
}
