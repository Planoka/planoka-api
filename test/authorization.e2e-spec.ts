import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { ClerkGuard } from '../src/modules/auth/clerk.guard';
import { RolesGuard } from '../src/modules/auth/roles.guard';

const FORBIDDEN_PUBLIC_FIELDS = [
  'email',
  'clerkId',
  'passwordHash',
  'pushToken',
  'role',
  'deviceId',
  'ipAddress',
];

function assertNoForbiddenFields(obj: unknown, path = 'root') {
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) =>
      assertNoForbiddenFields(item, `${path}[${idx}]`),
    );
    return;
  }
  if (obj && typeof obj === 'object') {
    for (const [key, value] of Object.entries(obj)) {
      if (FORBIDDEN_PUBLIC_FIELDS.includes(key)) {
        throw new Error(`Forbidden field "${key}" exposed at ${path}.${key}`);
      }
      assertNoForbiddenFields(value, `${path}.${key}`);
    }
  }
}

describe('Authorization Matrix & Data Exposure Contract (e2e)', () => {
  let app: INestApplication;

  const mockUsers: Record<
    string,
    {
      id: string;
      clerkId: string;
      role: 'USER' | 'MODERATOR' | 'ADMIN';
      nom: string;
    }
  > = {
    'token-user-a': {
      id: 'user-a-id',
      clerkId: 'clerk-a',
      role: 'USER',
      nom: 'User A',
    },
    'token-user-b': {
      id: 'user-b-id',
      clerkId: 'clerk-b',
      role: 'USER',
      nom: 'User B',
    },
    'token-moderator': {
      id: 'mod-id',
      clerkId: 'clerk-mod',
      role: 'MODERATOR',
      nom: 'Moderator',
    },
    'token-admin': {
      id: 'admin-id',
      clerkId: 'clerk-admin',
      role: 'ADMIN',
      nom: 'Admin',
    },
  };

  const mockPrisma = {
    findUserByIdOrClerkId: jest.fn(
      async (idOrClerk: string) =>
        Object.values(mockUsers).find(
          (u) => u.id === idOrClerk || u.clerkId === idOrClerk,
        ) ?? null,
    ),
    user: {
      findUnique: jest.fn(async ({ where }: { where: { id?: string } }) => {
        const u = Object.values(mockUsers).find((item) => item.id === where.id);
        if (!u) return null;
        return {
          id: u.id,
          nom: u.nom,
          avatarUrl: null,
          ville: 'Douala',
          createdAt: new Date(),
          _count: { plans: 1, followers: 0, following: 0 },
        };
      }),
      findFirst: jest.fn(async () => ({ role: 'USER' })),
      count: jest.fn(async () => 0),
    },
    plan: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        if (where.id === 'pending-plan-a') {
          return {
            id: 'pending-plan-a',
            userId: 'user-a-id',
            titre: 'Pending Plan',
            description: 'Hidden from public',
            ville: 'Douala',
            status: 'PENDING',
            media: [],
            categories: [],
            user: { id: 'user-a-id', nom: 'User A', avatarUrl: null },
            _count: { favorites: 0, comments: 0, boosts: 0 },
          };
        }
        return null;
      }),
      count: jest.fn(async () => 0),
    },
    userEvent: { groupBy: jest.fn(async () => []) },
    boost: { findMany: jest.fn(async () => []) },
    favorite: { findMany: jest.fn(async () => []) },
    follow: { findUnique: jest.fn(async () => null) },
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(mockPrisma)
      .overrideGuard(ClerkGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => Record<string, unknown> };
        }) => {
          const req = ctx.switchToHttp().getRequest();
          const headers = (req.headers ?? {}) as Record<
            string,
            string | undefined
          >;
          const auth = headers.authorization ?? '';
          const token = auth.replace(/^Bearer\s+/i, '').trim();
          if (token && mockUsers[token]) {
            req.user = mockUsers[token];
            return true;
          }
          // Public routes still pass without user; protected routes fail in RolesGuard or controller
          return (
            !req.url?.toString().includes('/admin/') &&
            !req.url?.toString().includes('/users/me')
          );
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => Record<string, unknown> };
          getHandler: () => unknown;
        }) => {
          const req = ctx.switchToHttp().getRequest();
          const url = String(req.url ?? '');
          const user = req.user as { role?: string } | undefined;
          if (url.includes('/admin/users')) {
            return user?.role === 'ADMIN';
          }
          if (url.includes('/admin/')) {
            return user?.role === 'ADMIN' || user?.role === 'MODERATOR';
          }
          return true;
        },
      })
      .compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('rejects unauthenticated requests to protected endpoints', async () => {
    await request(app.getHttpServer()).get('/api/users/me').expect(403);
    await request(app.getHttpServer()).get('/api/admin/users').expect(403);
  });

  it('enforces role separation: USER and MODERATOR cannot access admin-only user endpoints', async () => {
    await request(app.getHttpServer())
      .get('/api/admin/users')
      .set('Authorization', 'Bearer token-user-a')
      .expect(403);

    await request(app.getHttpServer())
      .get('/api/admin/users')
      .set('Authorization', 'Bearer token-moderator')
      .expect(403);
  });

  it('blocks User B from viewing User A pending plan, allows User A', async () => {
    await request(app.getHttpServer())
      .get('/api/plans/pending-plan-a')
      .set('Authorization', 'Bearer token-user-b')
      .expect(404);

    await request(app.getHttpServer())
      .get('/api/plans/pending-plan-a')
      .set('Authorization', 'Bearer token-user-a')
      .expect(200);
  });

  it('enforces limit <= 50 cap on GET /api/plans', async () => {
    await request(app.getHttpServer()).get('/api/plans?limit=100').expect(400);
  });

  it('never exposes forbidden fields on GET /api/users/:id', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/users/user-a-id')
      .expect(200);
    assertNoForbiddenFields(res.body);
  });
});
