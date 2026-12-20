import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

export class UpdateNotificationPreferencesDto {
  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  pushEnabled?: boolean;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  newFollower?: boolean;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  boost?: boolean;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  categoryPlans?: boolean;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  planStatus?: boolean;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  commentsInApp?: boolean;
}
