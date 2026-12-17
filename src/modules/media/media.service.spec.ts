import { ForbiddenException } from '@nestjs/common';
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
    expect(() => service.getUploadSignature('../current-user', 'image')).toThrow(
      'Identifiant utilisateur invalide',
    );
  });
});
