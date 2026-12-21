import {
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
} from 'class-validator';
import { Langue, Theme } from '@prisma/client';

export class UpdateUserDto {
  @IsString()
  @IsOptional()
  @MaxLength(80)
  nom?: string;

  @IsUrl({ protocols: ['https'], require_tld: true })
  @MaxLength(500)
  @IsOptional()
  avatarUrl?: string;

  @IsEnum(Langue)
  @IsOptional()
  langue?: Langue;

  @IsEnum(Theme)
  @IsOptional()
  theme?: Theme;

  @IsString()
  @IsOptional()
  @MaxLength(80)
  ville?: string;

  @IsBoolean()
  @IsOptional()
  onboardingCompleted?: boolean;
}
