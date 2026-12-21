import { BadRequestException, Injectable } from '@nestjs/common';
import { PlanCard } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PlanCardService } from '../plans/plan-card.service';

@Injectable()
export class SearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly planCards: PlanCardService,
  ) {}

  async search(query: string) {
    const trimmed = query?.trim() ?? '';
    if (!trimmed) return { users: [], plans: [], cities: [], categories: [] };
    if (trimmed.length > 100) {
      throw new BadRequestException('La recherche ne peut pas dépasser 100 caractères.');
    }

    const contains = { contains: trimmed, mode: 'insensitive' as const };
    const likePattern = `%${trimmed}%`;

    const [users, planRows, categories, cityRows] = await Promise.all([
      this.prisma.user.findMany({
        where: { nom: contains },
        select: { id: true, nom: true, avatarUrl: true },
        take: 10,
      }),
      this.prisma.$queryRaw<PlanCard[]>`
        SELECT
          plan_id AS "planId",
          author_id AS "authorId",
          author_name AS "authorName",
          author_username AS "authorUsername",
          author_avatar AS "authorAvatar",
          title,
          excerpt,
          city,
          category_ids AS "categoryIds",
          media_kind AS "mediaKind",
          cover_url AS "coverUrl",
          poster_url AS "posterUrl",
          video_url AS "videoUrl",
          media_count AS "mediaCount",
          reel_format AS "reelFormat",
          reel_ready_at AS "reelReadyAt",
          is_featured AS "isFeatured",
          show_in_reels AS "showInReels",
          boosts_count AS "boostsCount",
          favorites_count AS "favoritesCount",
          comments_count AS "commentsCount",
          shares_count AS "sharesCount",
          popularity,
          published_at AS "publishedAt",
          updated_at AS "updatedAt"
        FROM plan_cards
        WHERE
          search_vector @@ plainto_tsquery('french', unaccent(${trimmed}))
          OR title % ${trimmed}
          OR title ILIKE ${likePattern}
          OR city ILIKE ${likePattern}
        ORDER BY
          (
            COALESCE(ts_rank(search_vector, plainto_tsquery('french', unaccent(${trimmed}))), 0)
            + COALESCE(similarity(title, ${trimmed}), 0)
          ) DESC,
          published_at DESC,
          plan_id DESC
        LIMIT 20
      `,
      this.prisma.category.findMany({
        where: { OR: [{ nomFr: contains }, { nomEn: contains }, { slug: contains }] },
        take: 10,
      }),
      this.prisma.$queryRaw<Array<{ city: string }>>`
        SELECT DISTINCT city
        FROM plan_cards
        WHERE city ILIKE ${likePattern}
        ORDER BY city ASC
        LIMIT 10
      `,
    ]);

    return {
      users,
      plans: planRows.map((card) => this.planCards.mapCardToResponse(card)),
      categories,
      cities: cityRows.map((row) => row.city),
    };
  }
}
