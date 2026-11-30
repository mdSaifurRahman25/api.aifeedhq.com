import { closeMongoDB, connectToMongoDB } from '../config/db.js';
import { validateEnv } from '../config/env.js';
import { checkFfmpegAvailable } from '../modules/content/ffmpeg.service.js';

async function main(): Promise<void> {
  console.log(`[tool] Node.js: ${process.version}`);
  const { configured, missing } = validateEnv();
  console.log(`[env] Configured keys (${configured.length}): ${configured.join(', ') || 'none'}`);
  if (missing.length > 0) {
    console.log(`[env] Missing keys (${missing.length}): ${missing.join(', ')}`);
  }

  try {
    await connectToMongoDB();
    await closeMongoDB();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[db] MongoDB connection failed: ${message}`);
  }

  const ffmpeg = await checkFfmpegAvailable();
  if (ffmpeg.available) {
    console.log(`[tool] FFmpeg: ${ffmpeg.version}`);
  } else {
    console.warn('[tool] FFmpeg: NOT FOUND on PATH (needed in Phase 3 for media rendering)');
  }
}

void main();
