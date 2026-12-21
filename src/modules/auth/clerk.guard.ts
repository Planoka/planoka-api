import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { IS_PUBLIC_KEY } from './roles.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { verifyToken } from '@clerk/backend';
import { recordAuthTiming } from '../../common/timing/request-timing';

@Injectable()
export class ClerkGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private jwtService: JwtService,
    private prisma: PrismaService,
    private configService: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const startNs = process.hrtime.bigint();
    try {
      return await this.verifyRequest(context);
    } finally {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      recordAuthTiming(durationMs);
    }
  }

  private async verifyRequest(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      if (isPublic) return true;
      throw new UnauthorizedException('Non autorisé : Token manquant');
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      if (isPublic) return true;
      throw new UnauthorizedException('Non autorisé : Token manquant');
    }

    const adminSecret =
      this.configService.get<string>('ADMIN_JWT_SECRET') ||
      this.configService.get<string>('JWT_SECRET');
    if (adminSecret) {
      let payload: {
        sub?: string;
        id?: string;
        type?: string;
        aud?: string;
      } | null = null;
      try {
        payload = await this.jwtService.verifyAsync(token, {
          secret: adminSecret,
          audience: 'planoka-admin',
          issuer: 'planoka-api',
        });
      } catch {
        payload = null;
      }

      if (
        payload &&
        payload.type === 'admin_session' &&
        (payload.sub || payload.id)
      ) {
        const userId = payload.sub || payload.id;
        const dbUser = await this.prisma.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            clerkId: true,
            nom: true,
            email: true,
            role: true,
            avatarUrl: true,
          },
        });

        if (!dbUser) {
          if (isPublic) return true;
          throw new UnauthorizedException(
            'Utilisateur introuvable ou session révoquée',
          );
        }

        request.user = {
          id: dbUser.id,
          clerkId: dbUser.clerkId || dbUser.id,
          nom: dbUser.nom,
          email: dbUser.email,
          role: dbUser.role,
          avatarUrl: dbUser.avatarUrl,
        };
        return true;
      }
    }

    const clerkSecretKey = this.configService.get<string>('CLERK_SECRET_KEY');
    if (clerkSecretKey) {
      const authorizedParties = (
        this.configService.get<string>('CLERK_AUTHORIZED_PARTIES') ?? ''
      )
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
      try {
        const payload = await verifyToken(token, {
          secretKey: clerkSecretKey,
          ...(authorizedParties.length > 0 ? { authorizedParties } : {}),
        });

        request.user = { clerkId: payload.sub };
        return true;
      } catch {
        if (isPublic) return true;
      }
    }

    if (isPublic) return true;
    throw new UnauthorizedException('Non autorisé : Token invalide ou expiré');
  }
}
