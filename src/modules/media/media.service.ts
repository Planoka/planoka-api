import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { MediaProcessingStatus } from '@prisma/client';
import { v2 as cloudinary } from 'cloudinary';
import { Readable } from 'stream';

@Injectable()
export class MediaService {
  constructor() {
    // Le SDK Cloudinary détecte automatiquement la variable d'environnement CLOUDINARY_URL
  }

  async uploadMedia(file: Express.Multer.File): Promise<{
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
    return new Promise((resolve, reject) => {
      const upload = cloudinary.uploader.upload_stream(
        { folder: 'planoka', resource_type: 'auto' },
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

  async deleteMedia(publicIds: string[]) {
    const results: Array<{ publicId: string; result?: any; error?: string }> = [];
    for (const publicId of publicIds) {
      try {
        const result = await cloudinary.uploader.destroy(publicId, { resource_type: 'auto' });
        results.push({ publicId, result });
      } catch (error) {
        results.push({ publicId, error: (error as Error).message });
      }
    }
    return { deleted: results };
  }
}
