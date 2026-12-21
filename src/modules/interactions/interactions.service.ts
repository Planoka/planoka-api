import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PlanCardService } from '../plans/plan-card.service';

@Injectable()
export class InteractionsService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private planCards: PlanCardService,
  ) {}

  /**
   * Ajoute ou retire un plan des favoris (Toggle)
   */
  async toggleFavorite(planId: string, clerkId: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const plan = await this.prisma.plan.findUnique({ where: { id: planId } });
    if (!plan || plan.status !== 'ACTIVE') {
      throw new NotFoundException('Plan introuvable');
    }

    const existing = await this.prisma.favorite.findUnique({
      where: { userId_planId: { userId: user.id, planId: planId } },
    });

    if (existing) {
      await this.prisma.$transaction(async (tx) => {
        await tx.favorite.delete({
          where: { id: existing.id },
        });
        await this.planCards.adjustCounters(tx, planId, { favorites: -1 });
      });
      return { favorited: false };
    } else {
      await this.prisma.$transaction(async (tx) => {
        await tx.favorite.create({
          data: { userId: user.id, planId: planId },
        });
        await this.planCards.adjustCounters(tx, planId, { favorites: 1 });
      });
      return { favorited: true };
    }
  }

  /**
   * Boost un plan ou retire le boost (Toggle)
   * Met à jour le compteur boostsCount dans la table Plan pour les perfs de tri
   */
  async toggleBoost(planId: string, clerkId: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const plan = await this.prisma.plan.findUnique({
      where: { id: planId },
      include: { user: true },
    });
    if (!plan || plan.status !== 'ACTIVE') {
      throw new NotFoundException('Plan introuvable');
    }

    const existing = await this.prisma.boost.findUnique({
      where: { planId_userId: { planId: planId, userId: user.id } },
    });

    if (existing) {
      await this.prisma.$transaction(async (tx) => {
        await tx.boost.delete({ where: { id: existing.id } });
        await tx.plan.update({
          where: { id: planId },
          data: { boostsCount: { decrement: 1 } },
        });
        await this.planCards.adjustCounters(tx, planId, { boosts: -1 });
      });
      return { boosted: false };
    } else {
      await this.prisma.$transaction(async (tx) => {
        await tx.boost.create({ data: { userId: user.id, planId: planId } });
        await tx.plan.update({
          where: { id: planId },
          data: { boostsCount: { increment: 1 } },
        });
        await this.planCards.adjustCounters(tx, planId, { boosts: 1 });
      });

      // Envoyer une notification groupée + web push au propriétaire du plan
      if (plan.userId !== user.id) {
        await this.notifications.notifyPlanBoosted({
          recipientId: plan.userId,
          planId: plan.id,
          planTitle: plan.titre,
          actorId: user.id,
          actorName: user.nom,
          actorAvatarUrl: user.avatarUrl,
          totalBoosts: plan.boostsCount + 1,
        });
      }

      return { boosted: true };
    }
  }

  /**
   * Incrémente le compteur de partages d'un plan
   */
  async recordShare(planId: string) {
    const plan = await this.prisma.plan.findUnique({ where: { id: planId } });
    if (!plan || plan.status !== 'ACTIVE') {
      throw new NotFoundException('Plan introuvable');
    }

    const updatedPlan = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.plan.update({
        where: { id: planId },
        data: { sharesCount: { increment: 1 } },
        select: { sharesCount: true },
      });
      await this.planCards.adjustCounters(tx, planId, { shares: 1 });
      return updated;
    });

    return { success: true, sharesCount: updatedPlan.sharesCount };
  }
}
