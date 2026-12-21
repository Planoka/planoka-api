import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsUUID,
} from 'class-validator';

export class MarkNotificationsReadDto {
  @ApiPropertyOptional({ type: [String] })
  @IsArray()
  @IsUUID('4', { each: true })
  @ArrayMaxSize(100)
  @IsOptional()
  ids?: string[];

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  all?: boolean;
}
