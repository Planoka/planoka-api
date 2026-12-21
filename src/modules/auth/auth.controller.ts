import {
  BadRequestException,
  ConflictException,
  Controller,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CurrentUser } from './current-user.decorator';
import { createClerkClient } from '@clerk/backend';

const userProfileSelect = {
  id: true,
  clerkId: true,
  nom: true,
  email: true,
  avatarUrl: true,
  role: true,
  langue: true,
  theme: true,
  ville: true,
  createdAt: true,
  updatedAt: true,
};

@Controller('auth')
export class AuthController {
  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
  ) {}

  @Post('sync')
  async syncUser(@CurrentUser() user: { clerkId: string }) {
    const existing = await this.prisma.user.findUnique({
      where: { clerkId: user.clerkId },
      select: userProfileSelect,
    });

    if (existing) {
      await this.redis.recordUserActivity(existing.id);
      return existing;
    }

    const clerkSecretKey = process.env.CLERK_SECRET_KEY;
    if (!clerkSecretKey) {
      throw new ServiceUnavailableException(
        'Le service Clerk n’est pas configuré.',
      );
    }
    const clerkClient = createClerkClient({ secretKey: clerkSecretKey });
    const clerkUser = await clerkClient.users.getUser(user.clerkId);
    const email = clerkUser.emailAddresses?.[0]?.emailAddress
      ?.trim()
      .toLowerCase();
    if (!email) {
      throw new BadRequestException(
        'Un compte Planoka doit disposer d’une adresse e-mail.',
      );
    }

    const firstName = clerkUser.firstName || '';
    const lastName = clerkUser.lastName || '';
    const nom =
      `${firstName} ${lastName}`.trim() || clerkUser.username || 'Utilisateur';
    const avatarUrl = clerkUser.imageUrl || null;

    const existingByEmail = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, clerkId: true, avatarUrl: true },
    });

    if (existingByEmail) {
      if (existingByEmail.clerkId && existingByEmail.clerkId !== user.clerkId) {
        throw new ConflictException(
          'Cette adresse e-mail est déjà associée à un autre compte.',
        );
      }
      const updated = await this.prisma.user.update({
        where: { id: existingByEmail.id },
        data: {
          clerkId: user.clerkId,
          ...(!existingByEmail.avatarUrl && avatarUrl ? { avatarUrl } : {}),
        },
        select: userProfileSelect,
      });
      await this.redis.recordUserActivity(updated.id);
      return updated;
    }

    const created = await this.prisma.user.create({
      data: {
        clerkId: user.clerkId,
        nom,
        email,
        avatarUrl,
        role: 'USER',
      },
      select: userProfileSelect,
    });
    await this.redis.recordUserActivity(created.id);
    return created;
  }
}
