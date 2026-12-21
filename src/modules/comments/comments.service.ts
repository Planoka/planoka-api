import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateCommentDto } from './dto/create-comment.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { PlanCardService } from '../plans/plan-card.service';
import { runInBackground } from '../../common/serverless/background';
import {
  BaseCursorPayload,
  buildCursorPage,
  decodeCursor,
  parseBoundedLimit,
} from '../../common/pagination/cursor';

interface CommentsCursor extends BaseCursorPayload {
  k: 'comments';
  dt: string;
  id: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

@Injectable()
export class CommentsService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private planCards: PlanCardService,
  ) {}

  async create(planId: string, clerkId: string, dto: CreateCommentDto) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const plan = await this.prisma.plan.findUnique({
      where: { id: planId },
      include: { user: true },
    });
    if (!plan || plan.status !== 'ACTIVE') {
      throw new NotFoundException('Plan introuvable');
    }

    const comment = await this.prisma.$transaction(async (tx) => {
      const created = await tx.comment.create({
        data: {
          contenu: dto.contenu,
          planId,
          userId: user.id,
          parentId: dto.parentId,
        },
        include: { user: { select: { nom: true, avatarUrl: true } } },
      });
      await tx.plan.update({
        where: { id: planId },
        data: { commentsCount: { increment: 1 } },
      });
      await this.planCards.adjustCounters(tx, planId, { comments: 1 });
      return created;
    });

    // Envoyer une notification à l'auteur du plan en arrière-plan (ne jamais bloquer/casser la création du commentaire)
    if (plan.userId !== user.id) {
      const planOwner = plan.user;
      const notificationTitle = 'Nouveau commentaire';
      const notificationBody = `${user.nom} a commenté votre plan « ${plan.titre} »`;

      runInBackground(
        (async () => {
          await this.notifications.createInAppNotification({
            userId: plan.userId,
            type: 'comment',
            title: notificationTitle,
            message: notificationBody,
            planId: plan.id,
            actorId: user.id,
            actorName: user.nom,
            actorAvatarUrl: user.avatarUrl,
          });

          if (planOwner.email) {
            const safeOwnerName = escapeHtml(planOwner.nom);
            const safeAuthorName = escapeHtml(user.nom);
            const safePlanTitle = escapeHtml(plan.titre);
            const safeContent = escapeHtml(dto.contenu);
            const emailHtml = `
              <div style="font-family: sans-serif; padding: 20px; color: #333;">
                <h2>Bonjour ${safeOwnerName},</h2>
                <p><strong>${safeAuthorName}</strong> a laissé un commentaire sur votre plan <strong>${safePlanTitle}</strong> :</p>
                <blockquote style="background: #f5f5f5; padding: 15px; border-left: 4px solid #FF6B35; margin: 15px 0;">
                  "${safeContent}"
                </blockquote>
                <p>Pour y répondre, ouvrez l'application Planoka.</p>
                <br />
                <p>L'équipe Planoka</p>
              </div>
            `;
            await this.notifications.sendEmail(
              planOwner.email,
              `Nouveau commentaire sur votre plan "${plan.titre}"`,
              emailHtml,
            );
          }
        })(),
      );
    }

    return comment;
  }

  async findByPlan(
    planId: string,
    options: { cursor?: string; limit?: number } = {},
  ) {
    const limit = parseBoundedLimit(options.limit, 20, 50);
    const decoded = options.cursor
      ? decodeCursor<CommentsCursor>(options.cursor, 'comments')
      : null;

    const plan = await this.prisma.plan.findUnique({
      where: { id: planId },
      select: { status: true },
    });
    if (!plan || plan.status !== 'ACTIVE') {
      throw new NotFoundException('Plan introuvable');
    }

    const cursorDate = decoded ? new Date(decoded.dt) : null;
    const rows = await this.prisma.comment.findMany({
      where: {
        planId,
        ...(cursorDate && decoded
          ? {
              OR: [
                { createdAt: { lt: cursorDate } },
                { createdAt: cursorDate, id: { lt: decoded.id } },
              ],
            }
          : {}),
      },
      include: { user: { select: { nom: true, avatarUrl: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    return buildCursorPage(rows, limit, (last) => ({
      k: 'comments',
      dt: new Date(last.createdAt).toISOString(),
      id: last.id,
    }));
  }

  async remove(commentId: string, clerkId: string, planId?: string) {
    const user = await this.prisma.findUserByIdOrClerkId(clerkId);
    if (!user) throw new NotFoundException('Utilisateur introuvable');

    const comment = await this.prisma.comment.findUnique({
      where: { id: commentId },
    });
    if (!comment || (planId && comment.planId !== planId)) {
      throw new NotFoundException('Commentaire introuvable');
    }

    // Seul l'auteur ou un admin peut supprimer
    if (comment.userId !== user.id && user.role !== 'ADMIN') {
      throw new ForbiddenException(
        'Vous ne pouvez pas supprimer ce commentaire',
      );
    }

    // Compter les réponses directes/indirectes supprimées en cascade pour ajuster commentsCount
    const allPlanComments = await this.prisma.comment.findMany({
      where: { planId: comment.planId },
      select: { id: true, parentId: true },
    });
    const toDelete = new Set<string>([commentId]);
    let added = true;
    while (added) {
      added = false;
      for (const item of allPlanComments) {
        if (
          item.parentId &&
          toDelete.has(item.parentId) &&
          !toDelete.has(item.id)
        ) {
          toDelete.add(item.id);
          added = true;
        }
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.comment.delete({ where: { id: commentId } });
      const plan = await tx.plan.findUnique({
        where: { id: comment.planId },
        select: { commentsCount: true },
      });
      const nextCount = Math.max(0, (plan?.commentsCount ?? 0) - toDelete.size);
      await tx.plan.update({
        where: { id: comment.planId },
        data: { commentsCount: nextCount },
      });
      await this.planCards.adjustCounters(tx, comment.planId, {
        comments: -toDelete.size,
      });
    });

    return { success: true, message: 'Commentaire supprimé' };
  }
}
