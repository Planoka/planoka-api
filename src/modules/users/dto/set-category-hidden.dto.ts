import { IsBoolean } from 'class-validator';

export class SetCategoryHiddenDto {
  @IsBoolean()
  hidden!: boolean;
}
