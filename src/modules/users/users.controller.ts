import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Patch,
  Delete,
  Query,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { Public } from '../auth/roles.decorator';
import { PublicCache } from '../../common/decorators/public-cache.decorator';
import { SetInterestsDto } from './dto/set-interests.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { SetCategoryHiddenDto } from './dto/set-category-hidden.dto';
import { RecordConsentDto } from './dto/record-consent.dto';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';

@ApiTags('users')
@ApiBearerAuth('Clerk JWT')
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get('me')
  getMyProfile(@CurrentUser() user: { clerkId: string }) {
    return this.usersService.getMyProfile(user.clerkId);
  }

  @Patch('me')
  updateProfile(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: UpdateUserDto,
  ) {
    return this.usersService.updateProfile(user.clerkId, dto);
  }

  @Delete('me')
  deleteMyAccount(@CurrentUser() user: { clerkId: string }) {
    return this.usersService.deleteMyAccount(user.clerkId);
  }

  // L'ordre est important : 'me/favorites' doit être AVANT ':id'
  @Get('me/favorites')
  getMyFavorites(
    @CurrentUser() user: { clerkId: string },
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.usersService.getMyFavorites(user.clerkId, {
      cursor,
      limit: limit === undefined || limit === '' ? undefined : Number(limit),
    });
  }

  @Post('me/interests')
  setMyInterests(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: SetInterestsDto,
  ) {
    return this.usersService.setMyInterests(user.clerkId, dto.categoryIds);
  }

  @Post('me/consent')
  recordMyConsent(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: RecordConsentDto,
  ) {
    return this.usersService.recordConsent(user.clerkId, dto);
  }

  @Patch('me/categories/:categoryId/hidden')
  setCategoryHidden(
    @CurrentUser() user: { clerkId: string },
    @Param('categoryId') categoryId: string,
    @Body() dto: SetCategoryHiddenDto,
  ) {
    return this.usersService.setCategoryHidden(
      user.clerkId,
      categoryId,
      dto.hidden,
    );
  }

  // ── Follow / Unfollow ──────────────────────────────────────────
  @Post(':id/follow')
  toggleFollow(
    @CurrentUser() user: { clerkId: string },
    @Param('id') targetUserId: string,
  ) {
    return this.usersService.toggleFollow(user.clerkId, targetUserId);
  }

  @Get(':id/followers')
  @Public()
  @PublicCache(60, 300)
  getFollowers(
    @Param('id') id: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.usersService.getFollowers(id, {
      cursor,
      limit: limit === undefined || limit === '' ? undefined : Number(limit),
    });
  }

  @Get(':id/following')
  @Public()
  @PublicCache(60, 300)
  getFollowing(
    @Param('id') id: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.usersService.getFollowing(id, {
      cursor,
      limit: limit === undefined || limit === '' ? undefined : Number(limit),
    });
  }

  // Profil public — doit être en DERNIER pour ne pas écraser les routes 'me/...'
  @Get(':id')
  @Public()
  @PublicCache(60, 300)
  getPublicProfile(
    @Param('id') id: string,
    @CurrentUser() user?: { clerkId?: string },
  ) {
    return this.usersService.getPublicProfile(id, user?.clerkId);
  }
}

@ApiTags('users')
@ApiBearerAuth('Clerk JWT')
@Controller('me')
export class MeConsentController {
  constructor(private readonly usersService: UsersService) {}

  @Post('consent')
  recordConsent(
    @CurrentUser() user: { clerkId: string },
    @Body() dto: RecordConsentDto,
  ) {
    return this.usersService.recordConsent(user.clerkId, dto);
  }
}
