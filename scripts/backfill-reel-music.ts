import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { MusicService } from '../src/modules/music/music.service';

async function main() {
  const includeVideos = process.argv.includes('--include-videos');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['log', 'warn', 'error'],
  });
  try {
    const music = app.get(MusicService);
    const result = await music.assignMusicToEligibleReels({
      includeVideos,
      limit: 500,
    });
    console.log(
      `Attribution musique Reels terminée : scanned=${result.scanned}, updated=${result.updated}`,
    );
  } finally {
    await app.close();
  }
}

void main();
