import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';

const CATEGORIES_CACHE_KEY = 'categories:v1:all';
const CATEGORIES_TTL_SECONDS = 6 * 60 * 60; // 6 hours

@Injectable()
export class CategoriesService {
  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
  ) {}

  async findAll() {
    return this.redis.getOrSet(
      CATEGORIES_CACHE_KEY,
      CATEGORIES_TTL_SECONDS,
      () =>
        this.prisma.category.findMany({
          select: {
            id: true,
            nomFr: true,
            nomEn: true,
            slug: true,
            icone: true,
            couleur: true,
          },
          orderBy: { nomFr: 'asc' },
        }),
    );
  }
}
