import { ArrayMaxSize, IsArray, IsUUID } from 'class-validator';

export class SetInterestsDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  categoryIds: string[];
}
