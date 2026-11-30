import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function findWingetBinary(binaryName: 'ffmpeg.exe' | 'ffprobe.exe'): string | null {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;

  const wingetLinks = path.join(localAppData, 'Microsoft', 'WinGet', 'Links', binaryName);
  if (existsSync(wingetLinks)) {
    return wingetLinks;
  }

  const packagesDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
  if (!existsSync(packagesDir)) return null;

  try {
    const entries = readdirSync(packagesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('Gyan.FFmpeg')) continue;
      const subDirs = readdirSync(path.join(packagesDir, entry.name), { withFileTypes: true });
      for (const sub of subDirs) {
        if (!sub.isDirectory()) continue;
        const candidate = path.join(packagesDir, entry.name, sub.name, 'bin', binaryName);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function resolveFfmpegBinary(): string {
  if (process.env.FFMPEG_PATH?.trim()) {
    return process.env.FFMPEG_PATH.trim();
  }
  if (process.platform === 'win32') {
    const wingetBin = findWingetBinary('ffmpeg.exe');
    if (wingetBin) return wingetBin;
  }
  return 'ffmpeg';
}

export function resolveFfprobeBinary(): string {
  if (process.env.FFPROBE_PATH?.trim()) {
    return process.env.FFPROBE_PATH.trim();
  }
  if (process.platform === 'win32') {
    const wingetBin = findWingetBinary('ffprobe.exe');
    if (wingetBin) return wingetBin;
  }
  return 'ffprobe';
}

export async function checkFfmpegAvailable(): Promise<{
  available: boolean;
  version?: string;
  binaryPath: string;
}> {
  const binaryPath = resolveFfmpegBinary();
  try {
    const { stdout } = await execFileAsync(binaryPath, ['-version']);
    const version = stdout.split(/\r?\n/)[0]?.trim() || 'ffmpeg available';
    return { available: true, version, binaryPath };
  } catch {
    return { available: false, binaryPath };
  }
}

export async function getAudioDurationSec(audioPath: string): Promise<number> {
  const ffprobe = resolveFfprobeBinary();
  const { stdout } = await execFileAsync(ffprobe, [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    audioPath,
  ]);
  const parsed = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 10;
  }
  return parsed;
}

function formatSrtTimestamp(totalSeconds: number): string {
  const msTotal = Math.max(0, Math.round(totalSeconds * 1000));
  const hours = Math.floor(msTotal / 3_600_000);
  const minutes = Math.floor((msTotal % 3_600_000) / 60_000);
  const seconds = Math.floor((msTotal % 60_000) / 1000);
  const ms = msTotal % 1000;

  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(
    seconds,
  ).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * Splits script narration into timed `.srt` cues spanning `durationSec`.
 */
export function buildSrtContent(scriptText: string, durationSec: number): string {
  const words = scriptText.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return '';
  }

  const chunkSize = 6;
  const chunks: string[] = [];
  for (let i = 0; i < words.length; i += chunkSize) {
    chunks.push(words.slice(i, i + chunkSize).join(' '));
  }

  const sliceSec = Math.max(1, durationSec / chunks.length);
  return chunks
    .map((chunk, idx) => {
      const start = idx * sliceSec;
      const end = idx === chunks.length - 1 ? durationSec : (idx + 1) * sliceSec;
      return `${idx + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${chunk}\n`;
    })
    .join('\n');
}

function escapeFfmpegFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

async function writeConcatFile(
  scenes: Array<{ imagePath: string; durationSec: number }>,
  concatFilePath: string,
): Promise<void> {
  const lines: string[] = [];
  for (const scene of scenes) {
    const safePath = scene.imagePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
    lines.push(`file '${safePath}'`);
    lines.push(`duration ${Math.max(1, scene.durationSec).toFixed(2)}`);
  }
  const last = scenes[scenes.length - 1];
  if (last) {
    const safeLast = last.imagePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
    lines.push(`file '${safeLast}'`);
  }
  await fs.writeFile(concatFilePath, lines.join('\n'), 'utf8');
}

async function runFfmpeg(args: string[]): Promise<void> {
  const ffmpeg = resolveFfmpegBinary();
  await execFileAsync(ffmpeg, args, { maxBuffer: 10 * 1024 * 1024 });
}

/**
 * Renders a vertical 1080x1920 (9:16) Reel `.mp4` with scene visuals, voiceover audio, and burned-in captions.
 */
export async function renderReelVideo(params: {
  imagePaths: string[];
  audioPath: string;
  subtitlesText: string;
  outputPath: string;
  tempDir: string;
}): Promise<string> {
  if (params.imagePaths.length === 0) {
    throw new Error('At least one image is required to render a Reel');
  }

  const durationSec = await getAudioDurationSec(params.audioPath);
  const perImageSec = Math.max(2, durationSec / params.imagePaths.length);
  const scenes = params.imagePaths.map((imagePath) => ({
    imagePath,
    durationSec: perImageSec,
  }));

  const concatPath = path.join(params.tempDir, 'reel-concat.txt');
  await writeConcatFile(scenes, concatPath);

  const srtContent = buildSrtContent(params.subtitlesText, durationSec);
  const srtPath = path.join(params.tempDir, 'reel-captions.srt');
  let vf =
    'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,format=yuv420p';

  if (srtContent) {
    await fs.writeFile(srtPath, srtContent, 'utf8');
    const escapedSrt = escapeFfmpegFilterPath(srtPath);
    vf += `,subtitles='${escapedSrt}':force_style='FontName=Arial,FontSize=18,PrimaryColour=&H00FFFFFF,OutlineColour=&H00211A31,Outline=2,Alignment=2,MarginV=90'`;
  }

  await fs.mkdir(path.dirname(params.outputPath), { recursive: true });
  await runFfmpeg([
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    concatPath,
    '-i',
    params.audioPath,
    '-vf',
    vf,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    '-shortest',
    params.outputPath,
  ]);

  return params.outputPath;
}

/**
 * Renders a 1080x1920 (9:16) Facebook Story as either a <15s `.mp4` clip or a vertical `.jpg`.
 */
export async function renderStoryMedia(params: {
  imagePath: string;
  audioPath?: string;
  outputPath: string;
}): Promise<string> {
  await fs.mkdir(path.dirname(params.outputPath), { recursive: true });
  const scaleFilter =
    'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,format=yuv420p';

  if (params.audioPath) {
    const audioDur = await getAudioDurationSec(params.audioPath);
    const storyDuration = Math.min(14.5, Math.max(3, audioDur));
    await runFfmpeg([
      '-y',
      '-loop',
      '1',
      '-i',
      params.imagePath,
      '-i',
      params.audioPath,
      '-t',
      storyDuration.toFixed(2),
      '-vf',
      scaleFilter,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      '-shortest',
      params.outputPath,
    ]);
    return params.outputPath;
  }

  await runFfmpeg([
    '-y',
    '-i',
    params.imagePath,
    '-vf',
    'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920',
    '-q:v',
    '2',
    params.outputPath,
  ]);
  return params.outputPath;
}

/**
 * Renders a horizontal 1920x1080 (16:9) multi-scene `.mp4` Long Video with voiceover audio.
 */
export async function renderLongVideo(params: {
  scenes: Array<{ imagePath: string; durationSec: number }>;
  audioPath: string;
  outputPath: string;
  tempDir: string;
}): Promise<string> {
  if (params.scenes.length === 0) {
    throw new Error('At least one scene is required to render a Long Video');
  }

  const audioDuration = await getAudioDurationSec(params.audioPath);
  const totalPlanned = params.scenes.reduce(
    (sum, s) => sum + Math.max(1, s.durationSec),
    0,
  );
  const scaleFactor = totalPlanned > 0 ? audioDuration / totalPlanned : 1;

  const adjustedScenes = params.scenes.map((scene) => ({
    imagePath: scene.imagePath,
    durationSec: Math.max(1.5, scene.durationSec * scaleFactor),
  }));

  const concatPath = path.join(params.tempDir, 'long-concat.txt');
  await writeConcatFile(adjustedScenes, concatPath);

  await fs.mkdir(path.dirname(params.outputPath), { recursive: true });
  await runFfmpeg([
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    concatPath,
    '-i',
    params.audioPath,
    '-vf',
    'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,format=yuv420p',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    '-shortest',
    params.outputPath,
  ]);

  return params.outputPath;
}
