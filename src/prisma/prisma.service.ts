import { Injectable, OnModuleDestroy, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    // Prisma se connecte à la première requête, évitant une connexion DB par cold start.
    super({
      log:
        process.env.NODE_ENV === 'development'
          ? ['query', 'error', 'warn']
          : ['error'],
    });
  }

  async onModuleDestroy() {
    await this.$disconnect();
    this.logger.log('🔌 Connexion Prisma fermée');
  }

  /**
   * Trouve un utilisateur indifféremment par son id interne ou son clerkId
   */
  async findUserByIdOrClerkId(identifier: string) {
    if (!identifier) return null;
    return this.user.findFirst({
      where: {
        OR: [{ clerkId: identifier }, { id: identifier }],
      },
    });
  }
}
