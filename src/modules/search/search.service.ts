import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class SearchService {
  constructor(private readonly prisma: PrismaService) {}

  async search(query: string) {
    if (!query) return { users: [], plans: [], cities: [], categories: [] };
    if (query.length > 100) {
      throw new BadRequestException('La recherche ne peut pas dépasser 100 caractères.');
    }

    const contains = { contains: query, mode: 'insensitive' as const };
    const [users, plans, categories, cityRows] = await Promise.all([
      this.prisma.user.findMany({
        where: { nom: contains },
        select: { id: true, nom: true, avatarUrl: true },
        take: 10,
      }),
      this.prisma.plan.findMany({
        where: {
          status: 'ACTIVE',
          OR: [
            { titre: contains },
            { description: contains },
            { ville: contains },
            { user: { nom: contains } },
            {
              categories: {
                some: {
                  OR: [{ nomFr: contains }, { nomEn: contains }, { slug: contains }],
                },
              },
            },
          ],
        },
        include: {
          media: { orderBy: { position: 'asc' } },
          categories: true,
          user: { select: { id: true, nom: true, avatarUrl: true } },
          _count: { select: { favorites: true, comments: true, boosts: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
      this.prisma.category.findMany({
        where: { OR: [{ nomFr: contains }, { nomEn: contains }, { slug: contains }] },
        take: 10,
      }),
      this.prisma.plan.findMany({
        where: { status: 'ACTIVE', ville: contains },
        select: { ville: true },
        distinct: ['ville'],
        take: 10,
      }),
    ]);

    return {
      users,
      plans,
      categories,
      cities: cityRows.map((row) => row.ville),
    };
  }
}
