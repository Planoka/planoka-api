import { Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Role } from '@prisma/client';
import type { Response } from 'express';
import { Public, Roles } from '../auth/roles.decorator';
import { MusicService } from './music.service';

@ApiTags('music')
@Controller('music')
export class MusicController {
  constructor(private readonly musicService: MusicService) {}

  @Public()
  @Get('trending')
  @ApiOperation({ summary: 'Pistes musicales tendance (Audius)' })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  @ApiQuery({ name: 'genre', required: false })
  getTrending(@Query('limit') limit?: string, @Query('genre') genre?: string) {
    return this.musicService.getTrending(limit ? Number(limit) : 20, genre);
  }

  @Public()
  @Get('search')
  @ApiOperation({ summary: 'Rechercher une musique sur Audius' })
  @ApiQuery({ name: 'q', required: true })
  @ApiQuery({ name: 'limit', required: false, example: 20 })
  search(@Query('q') q = '', @Query('limit') limit?: string) {
    return this.musicService.searchTracks(q, limit ? Number(limit) : 20);
  }

  @Public()
  @Get('stream/:trackId')
  @ApiOperation({ summary: 'Rediriger vers le flux audio Audius' })
  async stream(@Param('trackId') trackId: string, @Res() response: Response) {
    const url = await this.musicService.resolveStreamUrl(trackId);
    response.setHeader('Cache-Control', 'public, max-age=300');
    return response.redirect(302, url);
  }

  @Roles(Role.ADMIN)
  @Post('assign-missing')
  @ApiBearerAuth('Clerk JWT')
  @ApiOperation({
    summary:
      'Attribuer une musique tendance aux Reels éligibles qui n’ont pas encore de son',
  })
  assignMissing(
    @Query('includeVideos') includeVideos?: string,
    @Query('limit') limit?: string,
  ) {
    return this.musicService.assignMusicToEligibleReels({
      includeVideos: includeVideos === 'true',
      limit: limit ? Number(limit) : 100,
    });
  }
}
