import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { MediaProcessingStatus, PlanMediaType } from '@prisma/client';
import { v2 as cloudinary } from 'cloudinary';
import { Readable } from 'stream';

@Injectable()
export class MediaService {
  constructor() {
    // Le SDK Cloudinary détecte automatiquement la variable d'environnement CLOUDINARY_URL
  }

  async uploadMedia(
    file: Express.Multer.File,
    ownerId: string,
  ): Promise<{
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
          if (error)
            return reject(
              new InternalServerErrorException('Erreur Cloudinary'),
            );
          if (!result)
            return reject(
              new InternalServerErrorException('Pas de résultat Cloudinary'),
            );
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
            durationMs: result.duration
              ? Math.round(result.duration * 1000)
              : undefined,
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

  getUploadSignature(
    ownerId: string,
    resourceType: 'image' | 'video' = 'image',
  ) {
    if (!/^[\w-]{1,128}$/.test(ownerId)) {
      throw new BadRequestException('Identifiant utilisateur invalide');
    }

    const config = cloudinary.config();
    if (!config.cloud_name || !config.api_key || !config.api_secret) {
      throw new ServiceUnavailableException(
        'Cloudinary n’est pas configuré sur le serveur.',
      );
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const folder = `planoka/${ownerId}`;
    const allowedFormats =
      resourceType === 'video' ? 'mp4,mov,webm' : 'jpg,jpeg,png,webp,avif,gif';
    const context = `ownerId=${ownerId}`;
    const signature = cloudinary.utils.api_sign_request(
      {
        allowed_formats: allowedFormats,
        context,
        folder,
        timestamp,
      },
      config.api_secret,
    );

    return {
      signature,
      timestamp,
      apiKey: config.api_key,
      cloudName: config.cloud_name,
      folder,
      resourceType,
      allowedFormats,
      context,
    };
  }

  async verifyUploadedResource(
    publicId: string,
    ownerId: string,
    expectedType: PlanMediaType,
  ): Promise<void> {
    if (!/^[\w-]{1,128}$/.test(ownerId)) {
      throw new BadRequestException('Identifiant utilisateur invalide');
    }
    const ownerPrefix = `planoka/${ownerId}/`;
    if (
      !publicId ||
      !publicId.startsWith(ownerPrefix) ||
      publicId.includes('..')
    ) {
      throw new ForbiddenException('Média non autorisé pour cet utilisateur');
    }

    const resourceType =
      expectedType === PlanMediaType.VIDEO ? 'video' : 'image';
    const allowedFormats =
      expectedType === PlanMediaType.VIDEO
        ? new Set(['mp4', 'mov', 'webm'])
        : new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif']);
    const maxBytes =
      expectedType === PlanMediaType.VIDEO
        ? 100 * 1024 * 1024
        : 10 * 1024 * 1024;

    const resource = (await cloudinary.api
      .resource(publicId, {
        resource_type: resourceType,
      })
      .catch(() => null)) as {
      format?: string;
      bytes?: number;
      duration?: number;
    } | null;

    if (!resource) {
      throw new BadRequestException(
        'Média introuvable ou type invalide sur Cloudinary',
      );
    }
    if (resource.format && !allowedFormats.has(resource.format.toLowerCase())) {
      throw new BadRequestException(
        `Format média non autorisé (${resource.format})`,
      );
    }
    if (typeof resource.bytes === 'number' && resource.bytes > maxBytes) {
      throw new BadRequestException('Fichier média trop volumineux');
    }
    if (
      expectedType === PlanMediaType.VIDEO &&
      typeof resource.duration === 'number' &&
      resource.duration > 180
    ) {
      throw new BadRequestException('Durée vidéo maximale dépassée (180s)');
    }
  }

  async deleteMedia(publicIds: string[], ownerId: string) {
    if (!/^[\w-]{1,128}$/.test(ownerId)) {
      throw new BadRequestException('Identifiant utilisateur invalide');
    }

    const ownerPrefix = `planoka/${ownerId}/`;
    if (
      publicIds.some(
        (publicId) =>
          !publicId.startsWith(ownerPrefix) || publicId.includes('..'),
      )
    ) {
      throw new ForbiddenException(
        'Vous ne pouvez supprimer que vos propres médias',
      );
    }

    const results: Array<{ publicId: string; result: string }> = [];
    for (const publicId of publicIds) {
      let destroyRes = (await cloudinary.uploader.destroy(publicId, {
        resource_type: 'image',
      })) as unknown as { result?: string };
      if (destroyRes?.result === 'not found') {
        destroyRes = (await cloudinary.uploader.destroy(publicId, {
          resource_type: 'video',
        })) as { result?: string };
      }
      results.push({ publicId, result: destroyRes?.result ?? 'unknown' });
    }
    return { deleted: results };
  }
}
