import { ForbiddenException } from '@nestjs/common';
import { PlanMediaType } from '@prisma/client';
import { MediaService } from './media.service';

describe('MediaService', () => {
  const service = new MediaService();

  it('refuses deletion outside the authenticated user folder', async () => {
    await expect(
      service.deleteMedia(['planoka/another-user/photo'], 'current-user'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects invalid owner identifiers before using Cloudinary', async () => {
    await expect(
      service.deleteMedia(['planoka/current-user/photo'], '../current-user'),
    ).rejects.toThrow('Identifiant utilisateur invalide');
  });

  it('rejects invalid owner identifiers when requesting upload signature', () => {
    expect(() =>
      service.getUploadSignature('../current-user', 'image'),
    ).toThrow('Identifiant utilisateur invalide');
  });

  it('allows media uploaded under either DB userId or clerkId folder', () => {
    expect(() =>
      service.validateMediaReferenceSync({
        publicId: 'planoka/user_2clerk123/photo_abc',
        url: 'https://res.cloudinary.com/demo/image/upload/v1/planoka/user_2clerk123/photo_abc.jpg',
        ownerId: ['db-uuid-1', 'user_2clerk123'],
        expectedType: PlanMediaType.PHOTO,
      }),
    ).not.toThrow();

    expect(() =>
      service.validateMediaReferenceSync({
        publicId: 'planoka/other_user/photo_abc',
        url: 'https://res.cloudinary.com/demo/image/upload/v1/planoka/other_user/photo_abc.jpg',
        ownerId: ['db-uuid-1', 'user_2clerk123'],
        expectedType: PlanMediaType.PHOTO,
      }),
    ).toThrow(ForbiddenException);
  });
});
