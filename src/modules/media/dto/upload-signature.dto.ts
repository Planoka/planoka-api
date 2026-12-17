import { IsIn, IsOptional } from 'class-validator';

export class UploadSignatureDto {
  @IsOptional()
  @IsIn(['image', 'video'])
  resourceType?: 'image' | 'video';
}
