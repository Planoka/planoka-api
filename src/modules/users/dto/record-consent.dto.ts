import {
  IsDateString,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class RecordConsentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  termsVersion: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  privacyVersion: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  rulesVersion: string;

  @IsDateString()
  @IsOptional()
  acceptedAt?: string;
}
