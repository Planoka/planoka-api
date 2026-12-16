import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { MediaProcessingStatus } from '@prisma/client';
import { v2 as cloudinary } from 'cloudinary';
import { Readable } from 'stream';

@Injectable()
export class MediaService {
  constructor() {
    // Le SDK Cloudinary détecte automatiquement la variable d'environnement CLOUDINARY_URL
  }

  async uploadMedia(file: Express.Multer.File, ownerId: string): Promise<{
    url: string;
    publicId: string;
    resourceType: string;
    processingStatus: MediaProcessingStatus;
    width?: number;
    height?: number;
    durationMs?: number;
    streamUrl?: string;
    posterUrl?: string;
  }> {
    if (!/^[\w-]{1,128}$/.test(ownerId)) {
      throw new BadRequestException('Identifiant utilisateur invalide');
    }

    return new Promise((resolve, reject) => {
      const upload = cloudinary.uploader.upload_stream(
        { folder: `planoka/${ownerId}`, resource_type: 'auto' },
        (error, result) => {
          if (error) return reject(new InternalServerErrorException('Erreur Cloudinary'));
          if (!result) return reject(new InternalServerErrorException('Pas de résultat Cloudinary'));
          const isVideo = result.resource_type === 'video';
          resolve({
            url: result.secure_url,
            publicId: result.public_id,
            resourceType: result.resource_type,
            processingStatus: isVideo
              ? MediaProcessingStatus.PROCESSING
              : MediaProcessingStatus.READY,
            width: result.width,
            height: result.height,
            durationMs: result.duration ? Math.round(result.duration * 1000) : undefined,
            streamUrl: isVideo
              ? cloudinary.url(result.public_id, {
                  resource_type: 'video',
                  format: 'm3u8',
                  secure: true,
                })
              : undefined,
            posterUrl: isVideo
              ? cloudinary.url(result.public_id, {
                  resource_type: 'video',
                  format: 'jpg',
                  secure: true,
                })
              : undefined,
          });
        },
      );

      // Convertir le buffer du fichier en stream lisible pour Cloudinary
      const readableStream = new Readable();
      readableStream.push(file.buffer);
      readableStream.push(null);
      
      readableStream.pipe(upload);
    });
  }

  async deleteMedia(publicIds: string[], ownerId: string) {
    if (!/^[\w-]{1,128}$/.test(ownerId)) {
      throw new BadRequestException('Identifiant utilisateur invalide');
    }

    const ownerPrefix = `planoka/${ownerId}/`;
    if (publicIds.some((publicId) => !publicId.startsWith(ownerPrefix) || publicId.includes('..'))) {
      throw new ForbiddenException('Vous ne pouvez supprimer que vos propres médias');
    }

    const results: Array<{ publicId: string; result: string }> = [];
    for (const publicId of publicIds) {
      const { result } = await cloudinary.uploader.destroy(publicId, { resource_type: 'auto' });
      results.push({ publicId, result });
    }
    return { deleted: results };
  }
}
