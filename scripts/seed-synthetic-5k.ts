import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { PrismaClient, PlanCardMediaKind, ReelFormat } from '@prisma/client';
import { buildExcerpt, computePlanPopularity } from '../src/modules/plans/plan-card.service';

const LOCAL_DB = 'postgresql://ops:change-me-strong@localhost:5432/planoka_test?schema=public';

async function main() {
  const prisma = new PrismaClient({
    datasources: { db: { url: process.env.DATABASE_URL || LOCAL_DB } },
  });

  const existingUsers = await prisma.user.count();
  if (existingUsers < 2000) {
    const cities = ['Yaoundé', 'Douala', 'Buea', 'Kribi', 'Bafoussam', 'Limbe'];
    const needed = 2000 - existingUsers;
    const userRows = Array.from({ length: needed }, (_, i) => ({
      id: randomUUID(),
      nom: `Synth User ${existingUsers + i}`,
      email: `synth-${existingUsers + i}-${Date.now()}@example.local`,
      ville: cities[i % cities.length],
    }));
    for (let i = 0; i < userRows.length; i += 500) {
      await prisma.user.createMany({ data: userRows.slice(i, i + 500), skipDuplicates: true });
    }
  }

  const users = await prisma.user.findMany({ select: { id: true, nom: true, ville: true }, take: 2000 });
  const cats = await prisma.category.findMany({ select: { id: true, nomFr: true } });
  if (cats.length === 0) {
    await prisma.category.createMany({
      data: [
        { nomFr: 'Restaurants', nomEn: 'Restaurants', slug: 'restaurants', icone: 'utensils', couleur: '#E8610A' },
        { nomFr: 'Loisirs', nomEn: 'Leisure', slug: 'loisirs', icone: 'music', couleur: '#7C3AED' },
        { nomFr: 'Sorties', nomEn: 'Outings', slug: 'sorties', icone: 'sparkles', couleur: '#059669' },
      ],
      skipDuplicates: true,
    });
  }
  const allCats = await prisma.category.findMany({ select: { id: true, nomFr: true } });

  // Interests & follows for first 200 users
  const interestRows: Array<{ userId: string; categorieId: string }> = [];
  const followRows: Array<{ followerId: string; followingId: string }> = [];
  for (let i = 0; i < Math.min(200, users.length); i++) {
    interestRows.push({ userId: users[i].id, categorieId: allCats[i % allCats.length].id });
    for (let j = 1; j <= 5; j++) {
      followRows.push({ followerId: users[i].id, followingId: users[(i + j) % users.length].id });
    }
  }
  await prisma.userInterest.createMany({ data: interestRows, skipDuplicates: true });
  await prisma.follow.createMany({ data: followRows, skipDuplicates: true });

  const existingPlans = await prisma.plan.count();
  const targetPlans = 5000;
  if (existingPlans < targetPlans) {
    const cities = ['Yaoundé', 'Douala', 'Buea', 'Kribi', 'Bafoussam', 'Limbe'];
    const neededPlans = targetPlans - existingPlans;
    const now = Date.now();
    const planRows: Array<{
      id: string;
      userId: string;
      titre: string;
      description: string;
      ville: string;
      status: 'ACTIVE';
      reelFormat: ReelFormat;
      reelReadyAt: Date;
      boostsCount: number;
      commentsCount: number;
      sharesCount: number;
      createdAt: Date;
    }> = [];
    const cardRows: Array<{
      planId: string;
      authorId: string;
      authorName: string;
      title: string;
      excerpt: string;
      city: string;
      categoryIds: string[];
      mediaKind: PlanCardMediaKind;
      coverUrl: string;
      posterUrl: string;
      videoUrl: string | null;
      mediaCount: number;
      reelFormat: ReelFormat;
      reelReadyAt: Date;
      boostsCount: number;
      favoritesCount: number;
      commentsCount: number;
      sharesCount: number;
      popularity: number;
      publishedAt: Date;
    }> = [];

    for (let i = 0; i < neededPlans; i++) {
      const idx = existingPlans + i;
      const author = users[idx % users.length];
      const cat = allCats[idx % allCats.length];
      const city = cities[idx % cities.length];
      const isVideo = idx % 4 === 0;
      const publishedAt = new Date(now - idx * 60_000);
      const id = randomUUID();
      const title = `Bon Plan ${idx} ${city} ${cat.nomFr}`;
      const desc = `Découvrez ce lieu incontournable à ${city} pour profiter de ${cat.nomFr} entre amis ou en famille.`;
      const boostsCount = idx % 25;
      const sharesCount = idx % 7;

      planRows.push({
        id,
        userId: author.id,
        titre: title,
        description: desc,
        ville: city,
        status: 'ACTIVE',
        reelFormat: isVideo ? ReelFormat.VIDEO : ReelFormat.PHOTOS,
        reelReadyAt: publishedAt,
        boostsCount,
        commentsCount: 0,
        sharesCount,
        createdAt: publishedAt,
      });

      cardRows.push({
        planId: id,
        authorId: author.id,
        authorName: author.nom,
        title,
        excerpt: buildExcerpt(desc),
        city,
        categoryIds: [cat.id],
        mediaKind: isVideo ? PlanCardMediaKind.VIDEO : PlanCardMediaKind.PHOTOS,
        coverUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
        posterUrl: 'https://res.cloudinary.com/demo/video/upload/dog.jpg',
        videoUrl: isVideo ? 'https://res.cloudinary.com/demo/video/upload/dog.mp4' : null,
        mediaCount: isVideo ? 1 : 2,
        reelFormat: isVideo ? ReelFormat.VIDEO : ReelFormat.PHOTOS,
        reelReadyAt: publishedAt,
        boostsCount,
        favoritesCount: idx % 10,
        commentsCount: 0,
        sharesCount,
        popularity: computePlanPopularity({
          boostsCount,
          favoritesCount: idx % 10,
          commentsCount: 0,
          sharesCount,
          publishedAt,
        }),
        publishedAt,
      });
    }

    for (let i = 0; i < planRows.length; i += 500) {
      await prisma.plan.createMany({ data: planRows.slice(i, i + 500), skipDuplicates: true });
      await prisma.planCard.createMany({ data: cardRows.slice(i, i + 500), skipDuplicates: true });
    }
    await prisma.$executeRaw`
      UPDATE plan_cards
      SET search_vector = to_tsvector('french', unaccent(coalesce(title, '') || ' ' || coalesce(city, '') || ' ' || coalesce(excerpt, '') || ' ' || coalesce(author_name, '')))
      WHERE search_vector IS NULL
    `;
  }

  const [uCount, pCount, cCount] = await Promise.all([
    prisma.user.count(),
    prisma.plan.count({ where: { status: 'ACTIVE' } }),
    prisma.planCard.count(),
  ]);
  console.log({ users: uCount, activePlans: pCount, planCards: cCount });
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
