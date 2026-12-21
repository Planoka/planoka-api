import {
  BadRequestException,
  Body,
  Controller,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator';
import { DeleteMediaDto } from './dto/delete-media.dto';
import { UploadSignatureDto } from './dto/upload-signature.dto';
import { MediaService } from './media.service';

const allowedMimeTypes = new Set([
  'image/avif',
  'image/gif',
  'image/heic',
  'image/heif',
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
  'video/quicktime',
  'video/webm',
]);

function hasValidMediaSignature(file: Express.Multer.File): boolean {
  const header = file.buffer.subarray(0, 12);
  const mimeType = file.mimetype.toLowerCase();

  if (mimeType === 'image/jpeg') {
    return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return header
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mimeType === 'image/gif') {
    const signature = header.subarray(0, 6).toString('ascii');
    return signature === 'GIF87a' || signature === 'GIF89a';
  }
  if (mimeType === 'image/webp') {
    return (
      header.subarray(0, 4).toString('ascii') === 'RIFF' &&
      header.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mimeType.startsWith('image/') || mimeType.startsWith('video/')) {
    return (
      header.subarray(4, 8).toString('ascii') === 'ftyp' ||
      header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
    );
  }
  return false;
}

@ApiTags('media')
@ApiBearerAuth('Clerk JWT')
@Controller('upload')
export class MediaController {
  constructor(private readonly mediaService: MediaService) {}

  @Post()
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 100 * 1024 * 1024, files: 1 },
      fileFilter: (_request, file, callback) => {
        if (!allowedMimeTypes.has(file.mimetype.toLowerCase())) {
          callback(
            new BadRequestException('Type de fichier non pris en charge'),
            false,
          );
          return;
        }
        callback(null, true);
      },
    }),
  )
  async uploadFile(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: { clerkId: string },
  ) {
    if (!file) {
      throw new BadRequestException('Aucun fichier fourni');
    }
    if (!hasValidMediaSignature(file)) {
      throw new BadRequestException(
        'Le contenu du fichier ne correspond pas à son type déclaré',
      );
    }

    return this.mediaService.uploadMedia(file, user.clerkId);
  }

  @Post('signature')
  getUploadSignature(
    @Body() body: UploadSignatureDto,
    @CurrentUser() user: { clerkId: string },
  ) {
    return this.mediaService.getUploadSignature(
      user.clerkId,
      body?.resourceType ?? 'image',
    );
  }

  @Post('delete')
  async deleteMedia(
    @Body() body: DeleteMediaDto,
    @CurrentUser() user: { clerkId: string },
  ) {
    return this.mediaService.deleteMedia(body.publicIds, user.clerkId);
  }
}
