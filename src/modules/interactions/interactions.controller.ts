import { Controller, Post, Param } from '@nestjs/common';
import { InteractionsService } from './interactions.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

@ApiTags('interactions')
@ApiBearerAuth('Clerk JWT')
@Controller('plans/:id')
export class InteractionsController {
  constructor(private readonly interactionsService: InteractionsService) {}

  @Post('favorite')
  toggleFavorite(
    @Param('id') id: string,
    @CurrentUser() user: { clerkId: string },
  ) {
    return this.interactionsService.toggleFavorite(id, user.clerkId);
  }

  @Post('boost')
  toggleBoost(
    @Param('id') id: string,
    @CurrentUser() user: { clerkId: string },
  ) {
    return this.interactionsService.toggleBoost(id, user.clerkId);
  }

  @Post('share')
  recordShare(@Param('id') id: string) {
    return this.interactionsService.recordShare(id);
  }
}
