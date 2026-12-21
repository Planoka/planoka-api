import {
  Injectable,
  UnauthorizedException,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
  Logger,
  Optional,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PlanCardService } from '../plans/plan-card.service';
import { FeedFanoutService } from '../feed/feed-fanout.service';
import { runInBackground } from '../../common/serverless/background';
import { AuthRateLimiterService } from './auth-rate-limiter.service';
import { AdminLoginDto } from './dto/admin-login.dto';
import { CreateAdminUserDto } from './dto/create-admin-user.dto';
import { AssignRoleDto } from './dto/assign-role.dto';
import { ModeratePlanDto } from './dto/moderate-plan.dto';
import { UpdateAdminUserDto } from './dto/update-admin-user.dto';
import { UpdateAdminMeDto } from './dto/update-admin-me.dto';
import { ChangeAdminPasswordDto } from './dto/change-admin-password.dto';
import {
  Langue,
  PlanStatus,
  ReelFormat,
  ReportStatus,
  Role,
  Prisma,
} from '@prisma/client';
import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcryptjs';

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly rateLimiter: AuthRateLimiterService,
    private readonly redis: RedisService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly planCards?: PlanCardService,
    @Optional() private readonly fanout?: FeedFanoutService,
  ) {}

  // ─── Authentification Administrateur ─────────────────────────
  /**
   * Connexion sécurisée de l'administrateur avec email et mot de passe (sans Clerk)
   */
  async login(dto: AdminLoginDto, clientIp = '127.0.0.1') {
    const normalizedEmail = dto.email.trim().toLowerCase();
    const rateLimitKey = `${clientIp}:${normalizedEmail}`;

    // 1. Vérification anti brute-force
    await this.rateLimiter.checkLimit(rateLimitKey);

    // 2. Recherche de l'utilisateur par email
    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    // 3. Vérification de l'existence et du hash de mot de passe
    if (!user || !user.passwordHash) {
      await this.rateLimiter.recordFailedAttempt(rateLimitKey);
      throw new UnauthorizedException('Email ou mot de passe incorrect');
    }

    // 4. Comparaison sécurisée du mot de passe avec bcrypt
    const isPasswordValid = await bcrypt.compare(
      dto.password,
      user.passwordHash,
    );
    if (!isPasswordValid) {
      await this.rateLimiter.recordFailedAttempt(rateLimitKey);
      throw new UnauthorizedException('Email ou mot de passe incorrect');
    }

    // 5. Vérification du rôle d'administration (seuls les ADMIN sont autorisés sur ce portail)
    if (user.role !== Role.ADMIN) {
      this.logger.warn(
        `Tentative de connexion au portail admin refusée pour le compte non-admin: ${user.email} (rôle: ${user.role})`,
      );
      throw new ForbiddenException(
        'Accès refusé : Seuls les comptes administrateurs peuvent accéder à cet espace',
      );
    }

    // 6. Succès : réinitialiser le limiteur de tentatives
    await this.rateLimiter.clearAttempts(rateLimitKey);

    // 7. Génération du JWT signé
    const payload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      nom: user.nom,
      type: 'admin_session',
    };

    const adminSecret = process.env.ADMIN_JWT_SECRET || process.env.JWT_SECRET;
    const accessToken = await this.jwtService.signAsync(payload, {
      ...(adminSecret ? { secret: adminSecret } : {}),
      audience: 'planoka-admin',
      issuer: 'planoka-api',
      expiresIn: '4h',
    });

    this.logger.log(
      `Connexion réussie de l'administrateur : ${user.email} (id: ${user.id})`,
    );

    return {
      accessToken,
      user: {
        id: user.id,
        nom: user.nom,
        email: user.email,
        role: user.role,
        avatarUrl: user.avatarUrl,
        ville: user.ville,
        langue: user.langue,
        theme: user.theme,
        createdAt: user.createdAt,
      },
    };
  }

  /**
   * Récupère le profil de l'administrateur actuellement connecté
   */
  async getMe(adminId: string) {
    const admin = await this.prisma.user.findUnique({
      where: { id: adminId },
      select: {
        id: true,
        nom: true,
        email: true,
        role: true,
        avatarUrl: true,
        ville: true,
        langue: true,
        theme: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!admin) {
      throw new NotFoundException('Administrateur introuvable');
    }

    return admin;
  }

  async updateMe(adminId: string, dto: UpdateAdminMeDto) {
    const data: Prisma.UserUpdateInput = {};
    if (dto.nom !== undefined) data.nom = dto.nom.trim();
    if (dto.ville !== undefined) data.ville = dto.ville.trim() || null;
    if (dto.langue !== undefined) {
      data.langue = dto.langue === 'fr' ? Langue.FR : Langue.EN;
    }

    const updated = await this.prisma.user.update({
      where: { id: adminId },
      data,
      select: {
        id: true,
        nom: true,
        email: true,
        role: true,
        avatarUrl: true,
        ville: true,
        langue: true,
        theme: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    await this.recordAuditLog({
      action: 'ADMIN_PROFILE_UPDATED',
      targetType: 'USER',
      targetId: adminId,
      details: updated.nom,
      adminId: updated.id,
      adminEmail: updated.email,
    });
    return updated;
  }

  async changePassword(adminId: string, dto: ChangeAdminPasswordDto) {
    const admin = await this.prisma.user.findUnique({
      where: { id: adminId },
      select: { id: true, email: true, passwordHash: true },
    });
    if (!admin || !admin.passwordHash) {
      throw new BadRequestException(
        'Ce compte ne dispose pas d’un mot de passe local.',
      );
    }

    const valid = await bcrypt.compare(dto.currentPassword, admin.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Le mot de passe actuel est incorrect.');
    }
    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException(
        'Le nouveau mot de passe doit être différent de l’actuel.',
      );
    }

    const nextHash = await bcrypt.hash(dto.newPassword, 12);
    await this.prisma.user.update({
      where: { id: adminId },
      data: { passwordHash: nextHash },
    });

    await this.recordAuditLog({
      action: 'ADMIN_PASSWORD_CHANGED',
      targetType: 'USER',
      targetId: adminId,
      adminId: admin.id,
      adminEmail: admin.email,
    });

    return { success: true, message: 'Mot de passe modifié avec succès.' };
  }

  // ─── Gestion des Utilisateurs & Rôles ─────────────────────────

  /**
   * Créer un utilisateur et lui attribuer un rôle dans le système
   */
  async createUser(dto: CreateAdminUserDto) {
    const normalizedEmail = dto.email.trim().toLowerCase();

    // 1. Vérifier si l'email existe déjà
    const existingEmail = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
    });
    if (existingEmail) {
      throw new ConflictException(
        'Un utilisateur avec cette adresse email existe déjà',
      );
    }

    // 2. Vérifier si un clerkId a été fourni et s'il est déjà pris
    if (dto.clerkId) {
      const existingClerk = await this.prisma.user.findUnique({
        where: { clerkId: dto.clerkId },
      });
      if (existingClerk) {
        throw new ConflictException(
          'Un utilisateur avec cet identifiant Clerk existe déjà',
        );
      }
    }

    // 3. Hachage du mot de passe s'il est fourni
    let passwordHash: string | null = null;
    if (dto.password) {
      passwordHash = await bcrypt.hash(dto.password, 12);
    }

    // 4. Création en base
    const user = await this.prisma.user.create({
      data: {
        nom: dto.nom.trim(),
        email: normalizedEmail,
        passwordHash,
        role: dto.role || Role.USER,
        ville: dto.ville?.trim() || null,
        avatarUrl: dto.avatarUrl || null,
        langue: dto.langue,
        theme: dto.theme,
        clerkId: dto.clerkId || null,
      },
      select: {
        id: true,
        nom: true,
        email: true,
        role: true,
        ville: true,
        avatarUrl: true,
        langue: true,
        theme: true,
        clerkId: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    this.logger.log(
      `Nouvel utilisateur créé par admin: ${user.email} (rôle: ${user.role})`,
    );
    return user;
  }

  /**
   * Attribuer ou modifier le rôle d'un utilisateur
   */
  async assignRole(
    userId: string,
    dto: AssignRoleDto,
    currentAdminId?: string,
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('Utilisateur introuvable');
    }

    // Empêcher l'administrateur de s'auto-rétrograder
    if (
      currentAdminId &&
      user.id === currentAdminId &&
      dto.role !== Role.ADMIN
    ) {
      throw new BadRequestException(
        "Action refusée : Vous ne pouvez pas révoquer vos propres privilèges d'administrateur",
      );
    }

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { role: dto.role },
      select: {
        id: true,
        nom: true,
        email: true,
        role: true,
        updatedAt: true,
      },
    });

    this.logger.log(
      `Rôle de l'utilisateur ${user.email} modifié en: ${dto.role}`,
    );
    return updated;
  }

  /**
   * Consulter les détails complets d'un utilisateur
   */
  async getUserById(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        nom: true,
        email: true,
        role: true,
        ville: true,
        avatarUrl: true,
        langue: true,
        theme: true,
        clerkId: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: {
            plans: true,
            boosts: true,
            favorites: true,
            comments: true,
            reports: true,
            following: true,
            followers: true,
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('Utilisateur introuvable');
    }

    return user;
  }

  /**
   * Modifier les données d'un utilisateur (nom, email, ville, mot de passe, rôle)
   */
  async updateUser(
    id: string,
    dto: UpdateAdminUserDto,
    currentAdminId?: string,
  ) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) {
      throw new NotFoundException('Utilisateur introuvable');
    }

    // Vérifier si tentative d'auto-rétrogradation
    if (
      currentAdminId &&
      user.id === currentAdminId &&
      dto.role &&
      dto.role !== Role.ADMIN
    ) {
      throw new BadRequestException(
        "Action refusée : Vous ne pouvez pas révoquer vos propres privilèges d'administrateur",
      );
    }

    const updateData: Prisma.UserUpdateInput = {};

    if (dto.nom !== undefined) updateData.nom = dto.nom.trim();
    if (dto.ville !== undefined) updateData.ville = dto.ville.trim();
    if (dto.avatarUrl !== undefined) updateData.avatarUrl = dto.avatarUrl;
    if (dto.langue !== undefined) updateData.langue = dto.langue;
    if (dto.theme !== undefined) updateData.theme = dto.theme;
    if (dto.role !== undefined) updateData.role = dto.role;

    if (dto.email !== undefined) {
      const normalizedEmail = dto.email.trim().toLowerCase();
      if (normalizedEmail !== user.email) {
        const existing = await this.prisma.user.findUnique({
          where: { email: normalizedEmail },
        });
        if (existing) {
          throw new ConflictException(
            'Cette adresse email est déjà utilisée par un autre compte',
          );
        }
        updateData.email = normalizedEmail;
      }
    }

    if (dto.password) {
      updateData.passwordHash = await bcrypt.hash(dto.password, 12);
    }

    return this.prisma.user.update({
      where: { id },
      data: updateData,
      select: {
        id: true,
        nom: true,
        email: true,
        role: true,
        ville: true,
        avatarUrl: true,
        langue: true,
        theme: true,
        updatedAt: true,
      },
    });
  }

  /**
   * Supprimer un compte utilisateur
   */
  async deleteUser(id: string, currentAdminId?: string) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) {
      throw new NotFoundException('Utilisateur introuvable');
    }

    if (currentAdminId && user.id === currentAdminId) {
      throw new BadRequestException(
        'Action refusée : Vous ne pouvez pas supprimer votre propre compte administrateur',
      );
    }

    await this.prisma.user.delete({ where: { id } });
    return {
      success: true,
      message: `Utilisateur ${user.email} supprimé avec succès`,
    };
  }

  /**
   * Liste des utilisateurs avec pagination, filtre par rôle et recherche
   */
  async getUsers(page = 1, limit = 20, role?: Role, search?: string) {
    const skip = (page - 1) * limit;

    const where: Prisma.UserWhereInput = {};

    if (role) {
      where.role = role;
    }

    if (search && search.trim().length > 0) {
      const cleanSearch = search.trim();
      where.OR = [
        { nom: { contains: cleanSearch, mode: 'insensitive' } },
        { email: { contains: cleanSearch, mode: 'insensitive' } },
      ];
    }

    const [data, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          nom: true,
          email: true,
          role: true,
          ville: true,
          createdAt: true,
          avatarUrl: true,
          _count: { select: { plans: true, boosts: true, reports: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.user.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        lastPage: Math.ceil(total / limit) || 1,
      },
    };
  }

  // ─── KPIs globaux ──────────────────────────────────────────────
  async getStats() {
    const sevenDaysAgo = new Date(Date.now() - 7 * 86400 * 1000);
    const [
      usersCount,
      plansCount,
      activePlansCount,
      reportsCount,
      pendingReportsCount,
      boostsCount,
      commentsCount,
      watchAgg,
      recentEvents,
    ] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.plan.count(),
      this.prisma.plan.count({ where: { status: PlanStatus.ACTIVE } }),
      this.prisma.report.count(),
      this.prisma.report.count({ where: { statut: ReportStatus.PENDING } }),
      this.prisma.boost.count(),
      this.prisma.comment.count(),
      this.prisma.userEvent.aggregate({
        where: { watchMs: { not: null } },
        _avg: { watchMs: true },
      }),
      this.prisma.userEvent.findMany({
        where: { createdAt: { gte: sevenDaysAgo } },
        select: { userId: true, createdAt: true },
      }),
    ]);

    const daysByUser = new Map<string, Set<string>>();
    for (const ev of recentEvents) {
      const day = ev.createdAt.toISOString().slice(0, 10);
      let set = daysByUser.get(ev.userId);
      if (!set) {
        set = new Set<string>();
        daysByUser.set(ev.userId, set);
      }
      set.add(day);
    }

    // Merge Redis daily active users across the last 7 days for accurate retention
    for (let offset = 6; offset >= 0; offset--) {
      const day = new Date(Date.now() - offset * 86400 * 1000)
        .toISOString()
        .slice(0, 10);
      const redisUsers = await this.redis.getDailyActiveUserIds(day);
      for (const userId of redisUsers) {
        let set = daysByUser.get(userId);
        if (!set) {
          set = new Set<string>();
          daysByUser.set(userId, set);
        }
        set.add(day);
      }
    }

    const activeUsersCount = daysByUser.size;
    const returningUsersCount = Array.from(daysByUser.values()).filter(
      (days) => days.size >= 2,
    ).length;
    const retentionRate =
      activeUsersCount > 0
        ? Math.round((returningUsersCount / activeUsersCount) * 100)
        : 0;

    return {
      users: usersCount,
      plans: plansCount,
      activePlans: activePlansCount,
      reports: reportsCount,
      pendingReports: pendingReportsCount,
      boosts: boostsCount,
      comments: commentsCount,
      avgWatchMs: Math.round(watchAgg._avg.watchMs ?? 0),
      retentionRate,
    };
  }

  // ─── Connexions par jour (7 derniers jours) ────────────────────
  async getDailyStats() {
    const days: string[] = [];
    for (let offset = 6; offset >= 0; offset--) {
      days.push(
        new Date(Date.now() - offset * 86400 * 1000).toISOString().slice(0, 10),
      );
    }

    const since = new Date(`${days[0]}T00:00:00.000Z`);
    const [events, redisSets] = await Promise.all([
      this.prisma.userEvent.findMany({
        where: { createdAt: { gte: since } },
        select: { createdAt: true, userId: true },
      }),
      Promise.all(days.map((day) => this.redis.getDailyActiveUserIds(day))),
    ]);

    const byDay: Record<string, Set<string>> = {};
    for (const day of days) {
      byDay[day] = new Set();
    }
    for (const e of events) {
      const day = e.createdAt.toISOString().split('T')[0];
      if (byDay[day]) byDay[day].add(e.userId);
    }
    days.forEach((day, idx) => {
      for (const userId of redisSets[idx] ?? []) {
        byDay[day].add(userId);
      }
    });

    return days.map((date) => ({
      date,
      activeUsers: byDay[date].size,
    }));
  }

  // ─── Répartition géographique des utilisateurs ────────────────
  async getGeoStats() {
    const users = await this.prisma.user.groupBy({
      by: ['ville'],
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
      take: 20,
    });

    return users.map((u) => ({
      ville: u.ville || 'Non renseignée',
      count: u._count.id,
    }));
  }

  // ─── Utilisateurs actifs dans les 10 dernières minutes ─────────
  async getActiveUsers() {
    const since = new Date(Date.now() - 10 * 60 * 1000);
    const [eventActive, redisIds] = await Promise.all([
      this.prisma.userEvent.findMany({
        where: { createdAt: { gte: since } },
        distinct: ['userId'],
        select: { user: { select: { id: true, nom: true, avatarUrl: true } } },
      }),
      this.redis.getActiveUserIds(10 * 60 * 1000),
    ]);

    const byId = new Map<
      string,
      { id: string; nom: string; avatarUrl: string | null }
    >();
    for (const entry of eventActive) {
      byId.set(entry.user.id, entry.user);
    }

    const missingIds = redisIds.filter((id) => !byId.has(id));
    if (missingIds.length > 0) {
      const extraUsers = await this.prisma.user.findMany({
        where: { id: { in: missingIds } },
        select: { id: true, nom: true, avatarUrl: true },
      });
      for (const user of extraUsers) {
        byId.set(user.id, user);
      }
    }

    const users = Array.from(byId.values());
    return { count: users.length, users };
  }

  // ─── Liste des plans pour modération ──────────────────────────
  async getPlans(
    page = 1,
    limit = 20,
    status?: string,
    format?: ReelFormat,
    search?: string,
  ) {
    const skip = (page - 1) * limit;
    const where: Prisma.PlanWhereInput = {};
    if (status) where.status = status as PlanStatus;
    if (format) where.reelFormat = format;
    if (search && search.trim().length > 0) {
      const term = search.trim();
      where.OR = [
        { titre: { contains: term, mode: 'insensitive' } },
        { ville: { contains: term, mode: 'insensitive' } },
        { description: { contains: term, mode: 'insensitive' } },
      ];
    }
    const [data, total] = await Promise.all([
      this.prisma.plan.findMany({
        where,
        include: {
          user: { select: { nom: true, email: true } },
          categories: true,
          media: { orderBy: { position: 'asc' } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.plan.count({ where }),
    ]);
    return { data, meta: { total, page, lastPage: Math.ceil(total / limit) } };
  }

  async deletePlan(id: string, admin?: { id?: string; email?: string }) {
    const plan = await this.prisma.plan.findUnique({
      where: { id },
      select: { id: true, titre: true },
    });
    if (!plan) throw new NotFoundException('Plan introuvable');
    await this.prisma.$transaction(async (tx) => {
      await tx.plan.delete({ where: { id } });
      await this.planCards?.deleteByPlanId(tx, id);
    });
    if (this.fanout?.isEnabled()) {
      runInBackground(this.fanout.removePlan(id));
    }
    await this.redis.bumpFeedRevision();
    await this.recordAuditLog({
      action: 'PLAN_DELETED',
      targetType: 'PLAN',
      targetId: id,
      details: plan.titre,
      adminId: admin?.id,
      adminEmail: admin?.email,
    });
    return { success: true, message: 'Plan supprimé' };
  }

  // ─── Gestion des Catégories ───────────────────────────────────
  async createCategory(
    dto: {
      nomFr: string;
      nomEn: string;
      slug?: string;
      icone?: string;
      couleur?: string;
    },
    admin?: { id?: string; email?: string },
  ) {
    const nomFr = dto.nomFr?.trim();
    const nomEn = dto.nomEn?.trim() || nomFr;
    if (!nomFr) throw new BadRequestException('Le nom français est requis.');

    const rawSlug = (dto.slug?.trim() || nomFr)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60);
    if (!rawSlug) throw new BadRequestException('Slug invalide.');

    const existing = await this.prisma.category.findUnique({
      where: { slug: rawSlug },
    });
    if (existing)
      throw new ConflictException('Une catégorie avec ce slug existe déjà.');

    const couleur = /^#[0-9a-fA-F]{6}$/.test(dto.couleur?.trim() ?? '')
      ? dto.couleur!.trim()
      : '#e8610a';
    const icone = dto.icone?.trim().slice(0, 40) || '🏷️';

    const created = await this.prisma.category.create({
      data: { nomFr, nomEn, slug: rawSlug, icone, couleur },
    });
    await this.redis.bumpFeedRevision();
    await this.recordAuditLog({
      action: 'CATEGORY_CREATED',
      targetType: 'CATEGORY',
      targetId: created.id,
      details: `${created.nomFr} (${created.slug})`,
      adminId: admin?.id,
      adminEmail: admin?.email,
    });
    return created;
  }

  async updateCategory(
    id: string,
    dto: {
      nomFr?: string;
      nomEn?: string;
      slug?: string;
      icone?: string;
      couleur?: string;
    },
    admin?: { id?: string; email?: string },
  ) {
    const existing = await this.prisma.category.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Catégorie introuvable');

    const data: Prisma.CategoryUpdateInput = {};
    if (dto.nomFr !== undefined) data.nomFr = dto.nomFr.trim();
    if (dto.nomEn !== undefined) data.nomEn = dto.nomEn.trim();
    if (dto.icone !== undefined) data.icone = dto.icone.trim().slice(0, 40);
    if (dto.couleur !== undefined) {
      if (!/^#[0-9a-fA-F]{6}$/.test(dto.couleur.trim())) {
        throw new BadRequestException(
          'Couleur hexadécimale invalide (ex: #e8610a).',
        );
      }
      data.couleur = dto.couleur.trim();
    }
    if (dto.slug !== undefined) {
      const cleanSlug = dto.slug
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
      if (!cleanSlug) throw new BadRequestException('Slug invalide.');
      if (cleanSlug !== existing.slug) {
        const conflict = await this.prisma.category.findUnique({
          where: { slug: cleanSlug },
        });
        if (conflict) throw new ConflictException('Ce slug est déjà utilisé.');
      }
      data.slug = cleanSlug;
    }

    const updated = await this.prisma.category.update({ where: { id }, data });
    await this.redis.bumpFeedRevision();
    await this.recordAuditLog({
      action: 'CATEGORY_UPDATED',
      targetType: 'CATEGORY',
      targetId: id,
      details: updated.nomFr,
      adminId: admin?.id,
      adminEmail: admin?.email,
    });
    return updated;
  }

  async deleteCategory(id: string, admin?: { id?: string; email?: string }) {
    const existing = await this.prisma.category.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Catégorie introuvable');
    await this.prisma.category.delete({ where: { id } });
    await this.redis.bumpFeedRevision();
    await this.recordAuditLog({
      action: 'CATEGORY_DELETED',
      targetType: 'CATEGORY',
      targetId: id,
      details: existing.nomFr,
      adminId: admin?.id,
      adminEmail: admin?.email,
    });
    return { success: true, message: 'Catégorie supprimée' };
  }

  // ─── Modérer un plan (changer status / featured) ──────────────
  async updatePlan(
    id: string,
    data: ModeratePlanDto,
    admin?: { id?: string; email?: string },
  ) {
    const updateData: Prisma.PlanUpdateInput = {
      ...(data.status !== undefined ? { status: data.status } : {}),
      ...(data.isFeatured !== undefined ? { isFeatured: data.isFeatured } : {}),
    };
    const updated = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.plan.update({
        where: { id },
        data: updateData,
        include: { categories: true },
      });
      await this.planCards?.upsertFromPlanId(tx, saved.id);
      return saved;
    });
    if (data.status === PlanStatus.ACTIVE) {
      if (this.fanout?.isEnabled()) {
        runInBackground(this.fanout.fanOutPlan(updated.id));
      }
      await this.notifications.notifyPlanStatus({
        recipientId: updated.userId,
        planId: updated.id,
        planTitle: updated.titre,
        status: 'ACTIVE',
      });
      const primaryCategory = updated.categories[0];
      if (primaryCategory && updated.ville) {
        await this.notifications.notifyNewPlanInCategory({
          planId: updated.id,
          authorId: updated.userId,
          categoryId: primaryCategory.id,
          categoryNameFr: primaryCategory.nomFr,
          categoryNameEn: primaryCategory.nomEn,
          city: updated.ville,
        });
      }
    } else if (
      data.status === PlanStatus.REJECTED ||
      data.status === PlanStatus.ARCHIVED
    ) {
      if (this.fanout?.isEnabled()) {
        runInBackground(this.fanout.removePlan(updated.id));
      }
      if (data.status === PlanStatus.REJECTED) {
        await this.notifications.notifyPlanStatus({
          recipientId: updated.userId,
          planId: updated.id,
          planTitle: updated.titre,
          status: 'REJECTED',
        });
      }
    } else if (data.isFeatured === true) {
      await this.notifications.createInAppNotification({
        userId: updated.userId,
        type: 'system',
        title: 'Plan À la une',
        message: `Votre plan « ${updated.titre} » a été mis en avant !`,
        planId: updated.id,
      });
    }
    await this.recordAuditLog({
      action: data.status ? `PLAN_${data.status}` : 'PLAN_FEATURED',
      targetType: 'PLAN',
      targetId: id,
      details: updated.titre,
      adminId: admin?.id,
      adminEmail: admin?.email,
    });
    return updated;
  }

  async updateReport(
    id: string,
    body: { status: ReportStatus; rejectPlan?: boolean },
    admin?: { id?: string; email?: string },
  ) {
    if (!Object.values(ReportStatus).includes(body.status)) {
      throw new BadRequestException('Statut de signalement invalide.');
    }

    const report = await this.prisma.report.findUnique({ where: { id } });
    if (!report) {
      throw new NotFoundException('Signalement introuvable');
    }

    const updated = await this.prisma.report.update({
      where: { id },
      data: { statut: body.status },
      include: {
        plan: { select: { id: true, titre: true, status: true } },
        user: { select: { id: true, nom: true, email: true } },
      },
    });

    if (body.rejectPlan && report.planId) {
      await this.prisma.$transaction(async (tx) => {
        await tx.plan.update({
          where: { id: report.planId },
          data: { status: PlanStatus.REJECTED },
        });
        await this.planCards?.deleteByPlanId(tx, report.planId);
      });
    }

    await this.recordAuditLog({
      action: body.rejectPlan
        ? 'REPORT_RESOLVED_AND_PLAN_REJECTED'
        : `REPORT_${body.status}`,
      targetType: 'REPORT',
      targetId: id,
      details: updated.plan?.titre ?? report.raison,
      adminId: admin?.id,
      adminEmail: admin?.email,
    });

    return updated;
  }

  async recordAuditLog(entry: {
    action: string;
    targetType: string;
    targetId?: string;
    details?: string;
    adminId?: string;
    adminEmail?: string;
  }) {
    await this.redis.pushAdminAuditLog({
      id: randomUUID(),
      ...entry,
      createdAt: new Date().toISOString(),
    });
  }

  async getLogs(limit = 50) {
    return this.redis.getAdminAuditLogs(Math.min(Math.max(limit, 1), 200));
  }

  async getReelStats() {
    const where = {
      status: 'ACTIVE' as const,
      showInReels: true,
      reelFormat: { not: ReelFormat.NONE },
    };
    const [eligible, byFormat, processing] = await Promise.all([
      this.prisma.plan.count({ where }),
      this.prisma.plan.groupBy({
        by: ['reelFormat'],
        where,
        _count: { id: true },
      }),
      this.prisma.planMedia.groupBy({
        by: ['processingStatus'],
        where: { type: 'VIDEO' },
        _count: { id: true },
      }),
    ]);
    return {
      eligible,
      byFormat: byFormat.map((entry) => ({
        format: entry.reelFormat,
        count: entry._count.id,
      })),
      videoProcessing: processing.map((entry) => ({
        status: entry.processingStatus,
        count: entry._count.id,
      })),
    };
  }

  async cleanupOldEvents(
    retentionDays = 90,
    admin?: { id?: string; email?: string },
  ) {
    const safeDays = Math.min(Math.max(retentionDays, 30), 365);
    const cutoff = new Date(Date.now() - safeDays * 24 * 60 * 60 * 1000);
    const result = await this.prisma.userEvent.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
    await this.recordAuditLog({
      action: 'EVENTS_RETENTION_CLEANUP',
      targetType: 'USER_EVENT',
      details: `deleted=${result.count}; retentionDays=${safeDays}`,
      adminId: admin?.id,
      adminEmail: admin?.email,
    });
    return {
      success: true,
      deletedCount: result.count,
      retentionDays: safeDays,
    };
  }
}
