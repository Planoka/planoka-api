import { Body, Controller, Get, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import { CreateReelEventsDto } from './dto/reel-event.dto';
import { ReelsService } from './reels.service';

@ApiTags('reels')
@ApiBearerAuth('Clerk JWT')
@Controller('reels')
export class ReelsController {
  constructor(private readonly reelsService: ReelsService) {}

  @Get('feed')
  @ApiQuery({ name: 'limit', required: false, example: 5 })
  @ApiQuery({ name: 'sessionId', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  async getFeed(
    @CurrentUser() user: { clerkId: string },
    @Res({ passthrough: true }) response: Response,
    @Query('limit') limit?: string,
    @Query('sessionId') sessionId?: string,
    @Query('cursor') cursor?: string,
  ) {
    const result = await this.reelsService.getFeed(user.clerkId, {
      limit: limit === undefined || limit === '' ? undefined : Number(limit),
      sessionId,
      cursor,
    });
    response.setHeader('X-Feed-Session-Id', result.sessionId);
    return result;
  }

  @Post('events')
  recordEvents(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: CreateReelEventsDto,
  ) {
    return this.reelsService.recordEvents(user.clerkId, dto.events);
  }
}
