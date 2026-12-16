import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { IS_PUBLIC_KEY } from './roles.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { verifyToken } from '@clerk/backend';

@Injectable()
export class ClerkGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private jwtService: JwtService,
    private prisma: PrismaService,
    private configService: ConfigService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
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

    const jwtSecret = this.configService.get<string>('JWT_SECRET');
    if (jwtSecret) {
      let payload: { sub?: string; id?: string } | null = null;
      try {
        payload = await this.jwtService.verifyAsync(token, { secret: jwtSecret });
      } catch {
        payload = null;
      }

      if (payload && (payload.sub || payload.id)) {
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
          throw new UnauthorizedException('Utilisateur introuvable ou session révoquée');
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
      try {
        const payload = await verifyToken(token, {
          secretKey: clerkSecretKey,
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
