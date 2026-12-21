import 'dotenv/config';
import { PrismaService } from '../src/prisma/prisma.service';
import { PlanCardService } from '../src/modules/plans/plan-card.service';

async function main() {
  const prisma = new PrismaService();
  const planCards = new PlanCardService(prisma);
  const result = await planCards.reconcileAll();
  console.log('PlanCard backfill complete:', result);
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
