import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { getActiveOverlayFonts } from '../admin/platformSettings.service.js';
import {
  buildCharacter3dConcatFile,
  type Character3dEmotion,
  type Character3dFraming,
  type Character3dId,
  type Character3dSide,
} from './character3d.service.js';
import { ReelSceneVisualEffect } from './financeLibrary.js';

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
  await execFileAsync(ffmpeg, args, {
    maxBuffer: 10 * 1024 * 1024,
    timeout: 480_000,
    killSignal: 'SIGKILL',
  });
}

function formatAssTimestamp(totalSeconds: number): string {
  const csTotal = Math.max(0, Math.round(totalSeconds * 100));
  const hours = Math.floor(csTotal / 360_000);
  const minutes = Math.floor((csTotal % 360_000) / 6_000);
  const seconds = Math.floor((csTotal % 6_000) / 100);
  const cs = csTotal % 100;

  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(
    2,
    '0',
  )}.${String(cs).padStart(2, '0')}`;
}

function stripEmojisAndHashtags(raw: string): string {
  return raw
    .replace(/#[^\s#]+/g, ' ')
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export type LongVideoSubtitleStyle = 'pill' | 'yellow' | 'outline' | 'ocean' | 'gold' | 'none';
export type LongVideoResolution = '720p' | '1080p';

export type ReelSubtitleSize = 'medium' | 'large';
export type ReelSubtitlePosition = 'bottom' | 'center' | 'top';
export type ReelSubtitleStyle = 'pill' | 'outline' | 'yellow';

export type ReelVisualMotion = 'none' | 'zoom_in' | 'zoom_out';
export type ReelEnterDirection = 'none' | 'left' | 'right' | 'top' | 'bottom';

export interface ReelColorTuning {
  brightness?: number;
  contrast?: number;
  saturation?: number;
}

export type ReelColorLook = 'original' | 'warm' | 'crisp' | 'cinematic' | 'vibrant';
export type ReelMusicPreset = 'none' | 'ambient_warm' | 'ambient_calm' | 'custom';
export type ReelMotionBackdropTheme =
  | 'indigo_aurora'
  | 'emerald_grid'
  | 'midnight_gold'
  | 'crimson_bold';

export type ReelMotionImageLayout = 'spotlight' | 'mascot';
export type ReelMotionStageMode = 'character' | 'cards';
export type ReelCharacterLayoutPreset = 'center_bottom' | 'bottom_top' | 'corner_middle';

export interface MotionGraphicRenderScene {
  badge?: string;
  headline: string;
  subtext?: string;
  metricValue?: string;
  narration: string;
  durationSec: number;
  imagePath?: string;
  halfImagePath?: string;
  talkImagePath?: string;
  imageUrl?: string;
  halfImageUrl?: string;
  talkImageUrl?: string;
  imageDataUrl?: string;
  halfImageDataUrl?: string;
  presetCharacterId?: string;
  sceneVisualId?: string;
  sceneVisualPath?: string;
  sceneVisualUrl?: string;
  sceneVisualDataUrl?: string;
  visualEffect?: ReelSceneVisualEffect;
  visualMotion?: ReelVisualMotion;
  visualEnterFrom?: ReelEnterDirection;
  charEnterFrom?: ReelEnterDirection;
  circleFrame?: boolean;
  imageLayout?: ReelMotionImageLayout;
}

export interface ReelHookOverlayOptions {
  text?: string;
  style?: 'banner' | 'pill' | 'bold';
  durationMode?: 'intro' | 'full';
}

export interface ReelWatermarkOptions {
  imagePath?: string;
  position?: 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left';
  opacity?: number;
  size?: 'small' | 'medium';
}

export interface ReelAudioMixOptions {
  voiceVolume?: number;
  musicVolume?: number;
  musicPath?: string;
  musicPreset?: ReelMusicPreset;
}

export interface ReelSubtitleSegment {
  text: string;
  startSec: number;
  endSec: number;
}

export interface ReelSubtitleOptions {
  enabled?: boolean;
  size?: ReelSubtitleSize;
  fontSizePx?: number;
  position?: ReelSubtitlePosition;
  style?: ReelSubtitleStyle;
  segments?: ReelSubtitleSegment[];
}

/**
 * Re-encodes or adjusts MP3 playback tempo uniformly using FFmpeg (0.85x to 1.25x CBR MP3).
 * Always re-encodes so VBR header estimates never cause duration drift in ffprobe/concat.
 */
export async function adjustAudioTempo(params: {
  inputPath: string;
  outputPath: string;
  speed: number;
}): Promise<string> {
  const clamped = Math.min(1.25, Math.max(0.85, params.speed));
  const needsTempo = Math.abs(clamped - 1) >= 0.01;
  const targetSameFile = params.inputPath === params.outputPath;
  const tmpOut = targetSameFile ? `${params.outputPath}.cbr.tmp.mp3` : params.outputPath;
  const args = ['-y', '-i', params.inputPath];
  if (needsTempo) {
    args.push('-filter:a', `atempo=${clamped.toFixed(2)}`);
  }
  args.push('-ar', '24000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', tmpOut);
  await runFfmpeg(args);
  if (targetSameFile) {
    await fs.rename(tmpOut, params.outputPath);
  }
  return params.outputPath;
}

/**
 * Strips leading/trailing dead air AND cloned-voice trailing breath/room-tone or hallucinated
 * post-pause speaker chatter so spoken voice + scene duration end strictly where the text ends.
 */
export async function trimSpeechClipAudio(params: {
  inputPath: string;
  outputPath: string;
  speed?: number;
  expectedText?: string;
}): Promise<string> {
  const clampedSpeed = Math.min(1.25, Math.max(0.85, params.speed ?? 1));
  const needsTempo = Math.abs(clampedSpeed - 1) >= 0.01;
  const workNormPath = `${params.outputPath}.trimnorm.mp3`;

  const filterChain = [
    'silenceremove=start_periods=1:start_duration=0:start_threshold=-36dB',
    'areverse',
    'silenceremove=start_periods=1:start_duration=0.04:start_threshold=-34dB',
    'areverse',
    ...(needsTempo ? [`atempo=${clampedSpeed.toFixed(2)}`] : []),
    'loudnorm=I=-16:TP=-1.5:LRA=9',
  ].join(',');

  await runFfmpeg([
    '-y',
    '-i',
    params.inputPath,
    '-filter:a',
    filterChain,
    '-ar',
    '24000',
    '-ac',
    '1',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '128k',
    workNormPath,
  ]);

  try {
    const bucketSec = 0.05;
    const { rmsValues, durationSec } = await extractSpeechRmsBuckets(workNormPath, bucketSec);
    if (rmsValues.length === 0 || durationSec <= 0.35) {
      await fs.rename(workNormPath, params.outputPath);
      return params.outputPath;
    }

    const sortedActive = rmsValues.filter((r) => r > 0.008).sort((a, b) => a - b);
    const p90Peak =
      sortedActive.length > 0
        ? sortedActive[Math.min(sortedActive.length - 1, Math.floor(sortedActive.length * 0.9))]
        : 0;

    if (p90Peak < 0.012) {
      await fs.rename(workNormPath, params.outputPath);
      return params.outputPath;
    }

    const noiseFloor = Math.max(0.016, p90Peak * 0.16);
    const cleanText = stripEmojisAndHashtags(params.expectedText || '');
    const words = cleanText.split(/\s+/).filter(Boolean).length;
    const chars = cleanText.replace(/\s+/g, '').length;

    // Last index with real spoken vocal energy (cuts trailing cloned breath/ambient speaker murmur)
    let lastActiveIdx = -1;
    for (let i = rmsValues.length - 1; i >= 0; i -= 1) {
      if (rmsValues[i] > noiseFloor) {
        lastActiveIdx = i;
        break;
      }
    }
    let trimEndSec = lastActiveIdx >= 0 ? (lastActiveIdx + 1) * bucketSec + 0.12 : durationSec;

    // If voice clone paused then kept speaking / hallucinating past the natural text length, stop at the pause
    if (words > 0) {
      const textExpectedMaxSec = Math.max(
        2.2,
        (Math.max(words * 0.72, chars * 0.16) + 1.35) / clampedSpeed,
      );
      const minPlausibleEndSec = Math.max(
        0.95,
        (Math.max(words * 0.26, chars * 0.06) + 0.25) / clampedSpeed,
      );
      if (trimEndSec > textExpectedMaxSec) {
        const minIdx = Math.min(rmsValues.length - 1, Math.floor(minPlausibleEndSec / bucketSec));
        const maxSearchIdx = Math.min(
          rmsValues.length - 1,
          Math.ceil((textExpectedMaxSec * 1.15) / bucketSec),
        );
        const minGapBuckets = Math.max(8, Math.round(0.45 / bucketSec));
        let quietStreak = 0;
        let gapStartIdx = -1;
        for (let i = minIdx; i <= maxSearchIdx; i += 1) {
          if (rmsValues[i] <= noiseFloor) {
            if (quietStreak === 0) gapStartIdx = i;
            quietStreak += 1;
            if (quietStreak >= minGapBuckets) {
              trimEndSec = Math.max(minPlausibleEndSec, gapStartIdx * bucketSec + 0.08);
              break;
            }
          } else {
            quietStreak = 0;
            gapStartIdx = -1;
          }
        }
        // Hard safety guard for runaway non-stop low murmur tails beyond 1.45x generous speaking window
        const hardCapSec = textExpectedMaxSec * 1.45;
        if (trimEndSec > hardCapSec) {
          trimEndSec = hardCapSec;
        }
      }
    }

    trimEndSec = Math.min(durationSec, Math.max(0.4, trimEndSec));
    if (trimEndSec < durationSec - 0.14) {
      const fadeLen = Math.min(0.05, trimEndSec * 0.1);
      const fadeStart = Math.max(0, trimEndSec - fadeLen).toFixed(3);
      await runFfmpeg([
        '-y',
        '-i',
        workNormPath,
        '-t',
        trimEndSec.toFixed(3),
        '-af',
        `afade=t=out:st=${fadeStart}:d=${fadeLen.toFixed(3)}`,
        '-ar',
        '24000',
        '-ac',
        '1',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '128k',
        params.outputPath,
      ]);
      await fs.rm(workNormPath, { force: true }).catch(() => undefined);
      return params.outputPath;
    }

    await fs.rename(workNormPath, params.outputPath);
    return params.outputPath;
  } catch {
    if (existsSync(workNormPath)) {
      await fs.rename(workNormPath, params.outputPath).catch(async () => {
        await fs.copyFile(workNormPath, params.outputPath);
      });
      await fs.rm(workNormPath, { force: true }).catch(() => undefined);
    }
    return params.outputPath;
  }
}

/**
 * Joins multiple MP3 clips cleanly with uniform loudness (`-16 LUFS`) and smooth 25ms crossfades
 * so voice volume and prosody transitions stay seamless across chunk boundaries.
 */
export async function concatAudioClips(params: {
  audioPaths: string[];
  outputPath: string;
}): Promise<string> {
  if (params.audioPaths.length === 0) {
    throw new Error('At least one audio clip is required to concatenate narration');
  }
  if (params.audioPaths.length === 1) {
    if (params.audioPaths[0] !== params.outputPath) {
      await fs.copyFile(params.audioPaths[0], params.outputPath);
    }
    return params.outputPath;
  }
  const inputArgs: string[] = [];
  const normParts: string[] = [];
  for (let i = 0; i < params.audioPaths.length; i += 1) {
    inputArgs.push('-i', params.audioPaths[i]);
    normParts.push(`[${i}:a]aresample=24000,aformat=sample_fmts=fltp:channel_layouts=mono[a${i}]`);
  }

  let prevLabel = 'a0';
  const fadeParts: string[] = [];
  for (let i = 1; i < params.audioPaths.length; i += 1) {
    const outLabel = i === params.audioPaths.length - 1 ? 'ajoined' : `amix${i}`;
    fadeParts.push(`[${prevLabel}][a${i}]acrossfade=d=0.025:c1=tri:c2=tri[${outLabel}]`);
    prevLabel = outLabel;
  }

  await runFfmpeg([
    '-y',
    ...inputArgs,
    '-filter_complex',
    `${normParts.join(';')};${fadeParts.join(';')};[${prevLabel}]loudnorm=I=-16:TP=-1.5:LRA=9[aout]`,
    '-map',
    '[aout]',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '128k',
    params.outputPath,
  ]);
  return params.outputPath;
}

/**
 * Detects natural spoken pauses inside a continuous narration MP3 using FFmpeg `silencedetect`.
 */
async function detectSpeechPauseMidpoints(
  audioPath: string,
  totalDurationSec: number,
): Promise<number[]> {
  try {
    const ffmpeg = resolveFfmpegBinary();
    const { stderr } = await execFileAsync(
      ffmpeg,
      [
        '-i',
        audioPath,
        '-af',
        'silencedetect=noise=-32dB:d=0.18',
        '-f',
        'null',
        process.platform === 'win32' ? 'NUL' : '/dev/null',
      ],
      { maxBuffer: 8 * 1024 * 1024, timeout: 45_000 },
    );

    const midpoints: number[] = [];
    let pendingStart: number | null = null;
    for (const line of (stderr || '').split(/\r?\n/)) {
      const startMatch = /silence_start:\s*([0-9.]+)/.exec(line);
      if (startMatch) {
        const s = Number.parseFloat(startMatch[1]);
        if (Number.isFinite(s)) pendingStart = s;
        continue;
      }
      const endMatch = /silence_end:\s*([0-9.]+)/.exec(line);
      if (endMatch) {
        const e = Number.parseFloat(endMatch[1]);
        if (Number.isFinite(e)) {
          const mid = pendingStart !== null ? (pendingStart + e) / 2 : e;
          if (mid > 0.25 && mid < totalDurationSec - 0.25) {
            midpoints.push(mid);
          }
        }
        pendingStart = null;
      }
    }
    return midpoints;
  } catch {
    return [];
  }
}

/**
 * Aligns an ordered list of text segments (`Reel` cards or `Long_Video` subtitle sentences) to a
 * single continuous voiceover MP3 by matching character weights to natural spoken pauses.
 */
export async function alignSegmentsToSpeechAudio(params: {
  audioPath: string;
  items: Array<{ text: string; weightHintSec?: number }>;
}): Promise<Array<{ text: string; startSec: number; endSec: number; durationSec: number }>> {
  const totalDurationSec = await getAudioDurationSec(params.audioPath);
  if (params.items.length === 0) return [];
  if (params.items.length === 1) {
    return [
      {
        text: params.items[0].text,
        startSec: 0,
        endSec: totalDurationSec,
        durationSec: totalDurationSec,
      },
    ];
  }

  const pauses = await detectSpeechPauseMidpoints(params.audioPath, totalDurationSec);
  const weights = params.items.map((item) => {
    const chars = stripEmojisAndHashtags(item.text).replace(/\s+/g, '').length;
    if (chars > 0) return chars;
    return typeof item.weightHintSec === 'number' && item.weightHintSec > 0
      ? item.weightHintSec * 12
      : 40;
  });
  const totalWeight = weights.reduce((acc, w) => acc + w, 0) || 1;

  const minSegDur = Math.min(0.45, (totalDurationSec * 0.5) / params.items.length);
  const results: Array<{ text: string; startSec: number; endSec: number; durationSec: number }> = [];
  let cursor = 0;
  let cumWeight = 0;

  for (let i = 0; i < params.items.length; i += 1) {
    cumWeight += weights[i];
    if (i === params.items.length - 1) {
      results.push({
        text: params.items[i].text,
        startSec: cursor,
        endSec: totalDurationSec,
        durationSec: Math.max(0.2, totalDurationSec - cursor),
      });
      break;
    }

    const remainingCount = params.items.length - 1 - i;
    const minAllowed = cursor + minSegDur;
    const maxAllowed = totalDurationSec - remainingCount * minSegDur;
    const rawTarget = (totalDurationSec * cumWeight) / totalWeight;
    const clampedTarget = Math.min(maxAllowed, Math.max(minAllowed, rawTarget));

    let chosenEnd = clampedTarget;
    if (pauses.length > 0) {
      const searchLo = Math.max(minAllowed, clampedTarget - 2.2);
      const searchHi = Math.min(maxAllowed, clampedTarget + 2.2);
      let bestDist = Number.POSITIVE_INFINITY;
      for (const p of pauses) {
        if (p < searchLo || p > searchHi) continue;
        const dist = Math.abs(p - clampedTarget);
        if (dist < bestDist) {
          bestDist = dist;
          chosenEnd = p;
        }
      }
    }

    results.push({
      text: params.items[i].text,
      startSec: cursor,
      endSec: chosenEnd,
      durationSec: Math.max(0.2, chosenEnd - cursor),
    });
    cursor = chosenEnd;
  }

  return results;
}

export function splitCaptionPhrasesWeighted(rawText: string): Array<{ text: string; weight: number }> {
  const cleaned = stripEmojisAndHashtags(rawText);
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const chunks: string[] = [];
  let bucket: string[] = [];
  for (const word of words) {
    const candidate = bucket.length > 0 ? `${bucket.join(' ')} ${word}` : word;
    const endsSentence = /[।?!.]$/.test(bucket[bucket.length - 1] || '');
    const shouldSplit =
      endsSentence ||
      bucket.length >= 4 ||
      (bucket.length > 0 && candidate.length > 30);
    if (shouldSplit && bucket.length > 0) {
      chunks.push(bucket.join(' '));
      bucket = [word];
    } else {
      bucket.push(word);
    }
  }
  if (bucket.length > 0) {
    chunks.push(bucket.join(' '));
  }

  return chunks.map((text) => {
    const bareLen = text.replace(/\s+/g, '').length;
    const majorPauses = (text.match(/[।?!.]/g) || []).length * 7;
    const minorPauses = (text.match(/[,;:—–-]/g) || []).length * 3.5;
    return {
      text,
      weight: Math.max(3, bareLen + majorPauses + minorPauses),
    };
  });
}

function buildAudioMixFilterGraph(params: {
  audioInputIdx: number;
  musicInputIdx: number;
  totalAudioDur: number;
  targetDurationSec?: number;
  customMusicPath: string;
  hasMusic: boolean;
  audioMix?: ReelAudioMixOptions;
  filterParts: string[];
}): string {
  const voiceVol = Math.min(1.5, Math.max(0.5, params.audioMix?.voiceVolume ?? 1));
  const musicVol = Math.min(0.6, Math.max(0.04, params.audioMix?.musicVolume ?? 0.16));
  const finalDur = Math.max(params.totalAudioDur, params.targetDurationSec ?? params.totalAudioDur);
  const needsPad = finalDur > params.totalAudioDur + 0.05;
  const padExpr = needsPad ? `,apad=whole_dur=${finalDur.toFixed(2)}` : '';

  if (params.hasMusic && params.musicInputIdx >= 0) {
    const fadeOutStart = Math.max(0, finalDur - 0.8).toFixed(2);
    const lowpassExpr = params.customMusicPath ? '' : 'lowpass=f=650,';
    params.filterParts.push(
      `[${params.audioInputIdx}:a]aresample=44100,aformat=channel_layouts=mono,volume=${voiceVol.toFixed(2)}${padExpr}[avoice]`,
    );
    params.filterParts.push(
      `[${params.musicInputIdx}:a]aresample=44100,aformat=channel_layouts=mono,${lowpassExpr}atrim=duration=${finalDur.toFixed(2)},afade=t=in:st=0:d=0.6,afade=t=out:st=${fadeOutStart}:d=0.8,volume=${musicVol.toFixed(2)}[amusic]`,
    );
    params.filterParts.push(
      '[avoice][amusic]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[aout]',
    );
    return '[aout]';
  }
  if (Math.abs(voiceVol - 1) >= 0.02 || needsPad) {
    params.filterParts.push(
      `[${params.audioInputIdx}:a]volume=${voiceVol.toFixed(2)}${padExpr}[aout]`,
    );
    return '[aout]';
  }
  return `${params.audioInputIdx}:a`;
}

function buildWatermarkOverlayFilter(params: {
  videoOutLabel: string;
  watermarkInputIdx: number;
  watermark?: ReelWatermarkOptions;
  filterParts: string[];
}): string {
  if (params.watermarkInputIdx < 0) return params.videoOutLabel;
  const wmSize = params.watermark?.size === 'medium' ? 190 : 130;
  const wmOpacity = Math.min(1, Math.max(0.2, params.watermark?.opacity ?? 0.8));
  const pos = params.watermark?.position || 'top-right';
  const overlayXY =
    pos === 'top-left'
      ? '44:64'
      : pos === 'bottom-right'
        ? 'W-w-44:H-h-170'
        : pos === 'bottom-left'
          ? '44:H-h-170'
          : 'W-w-44:64';
  params.filterParts.push(
    `[${params.watermarkInputIdx}:v]scale=${wmSize}:-1,format=rgba,colorchannelmixer=aa=${wmOpacity.toFixed(2)}[wm]`,
  );
  params.filterParts.push(`[${params.videoOutLabel}][wm]overlay=${overlayXY}[vwm]`);
  return 'vwm';
}

function appendAudioInputsForRender(params: {
  inputArgs: string[];
  nextInputIdx: number;
  totalAudioDur: number;
  watermark?: ReelWatermarkOptions;
  audioMix?: ReelAudioMixOptions;
}): {
  watermarkInputIdx: number;
  musicInputIdx: number;
  hasMusic: boolean;
  customMusicPath: string;
  nextInputIdx: number;
} {
  let idx = params.nextInputIdx;
  const hasWatermark =
    Boolean(params.watermark?.imagePath) && existsSync(params.watermark!.imagePath!);
  let watermarkInputIdx = -1;
  if (hasWatermark) {
    watermarkInputIdx = idx;
    idx += 1;
    params.inputArgs.push('-i', params.watermark!.imagePath!);
  }

  const customMusicPath =
    params.audioMix?.musicPath && existsSync(params.audioMix.musicPath)
      ? params.audioMix.musicPath
      : '';
  const musicPreset = params.audioMix?.musicPreset || (customMusicPath ? 'custom' : 'none');
  const hasMusic =
    Boolean(customMusicPath) || musicPreset === 'ambient_warm' || musicPreset === 'ambient_calm';
  let musicInputIdx = -1;
  if (customMusicPath) {
    musicInputIdx = idx;
    idx += 1;
    params.inputArgs.push('-stream_loop', '-1', '-i', customMusicPath);
  } else if (musicPreset === 'ambient_warm' || musicPreset === 'ambient_calm') {
    musicInputIdx = idx;
    idx += 1;
    const expr =
      musicPreset === 'ambient_warm'
        ? '0.16*sin(2*PI*220*t)+0.11*sin(2*PI*277.18*t)+0.09*sin(2*PI*329.63*t)'
        : '0.14*sin(2*PI*196*t)+0.11*sin(2*PI*246.94*t)+0.09*sin(2*PI*293.66*t)';
    params.inputArgs.push(
      '-f',
      'lavfi',
      '-t',
      params.totalAudioDur.toFixed(2),
      '-i',
      `aevalsrc=${expr}:s=44100`,
    );
  }

  return { watermarkInputIdx, musicInputIdx, hasMusic, customMusicPath, nextInputIdx: idx };
}

interface BackdropPalette {
  bgHex: string;
  glow1Hex: string;
  glow2Hex: string;
  accentAss: string;
  metricAss: string;
  cardFillAss: string;
}

const MOTION_BACKDROP_PALETTES: Record<ReelMotionBackdropTheme, BackdropPalette> = {
  indigo_aurora: {
    bgHex: '0x0B1026',
    glow1Hex: '0x4F39F6',
    glow2Hex: '0x7F22FE',
    accentAss: '&H00F6394F',
    metricAss: '&H001AE5FF',
    cardFillAss: '&H301E293B',
  },
  emerald_grid: {
    bgHex: '0x061A17',
    glow1Hex: '0x059669',
    glow2Hex: '0x0D9488',
    accentAss: '&H0081B910',
    metricAss: '&H001AE5FF',
    cardFillAss: '&H300F2922',
  },
  midnight_gold: {
    bgHex: '0x0F172A',
    glow1Hex: '0xD97706',
    glow2Hex: '0x4F39F6',
    accentAss: '&H0015CCFA',
    metricAss: '&H0015CCFA',
    cardFillAss: '&H301E293B',
  },
  crimson_bold: {
    bgHex: '0x1B0B14',
    glow1Hex: '0xE11D48',
    glow2Hex: '0x7C3AED',
    accentAss: '&H00481DE1',
    metricAss: '&H001AE5FF',
    cardFillAss: '&H302D1622',
  },
};

function writePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  let crc = 0xffffffff;
  for (let i = 0; i < crcInput.length; i += 1) {
    crc ^= crcInput[i];
    for (let k = 0; k < 8; k += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

async function writeTransparentRgbaPng(
  filePath: string,
  width: number,
  height: number,
): Promise<void> {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(rowLen * height, 0);
  const idatData = zlib.deflateSync(raw, { level: 1 });
  const pngBuf = Buffer.concat([
    sig,
    writePngChunk('IHDR', ihdr),
    writePngChunk('IDAT', idatData),
    writePngChunk('IEND', Buffer.alloc(0)),
  ]);
  await fs.writeFile(filePath, pngBuf);
}

/**
 * Generates a compact 540x960 RGBA sprite PNG for scene-synced ambient weather/motion FX
 * ('rain', 'money_rise', 'sparkle', 'alert_pulse') in pure Node zlib (~5ms) with zero API cost.
 */
async function writeSceneEffectSpritePng(
  filePath: string,
  effect: Exclude<ReelSceneVisualEffect, 'none'>,
): Promise<void> {
  const width = 540;
  const height = 960;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(rowLen * height, 0);

  const blendPixel = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    if (x < 0 || x >= width || y < 0 || y >= height || a <= 0) return;
    const idx = y * rowLen + 1 + x * 4;
    const oldA = raw[idx + 3];
    if (a > oldA) {
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = Math.min(255, Math.round(a));
    }
  };

  if (effect === 'rain') {
    for (let i = 0; i < 42; i += 1) {
      const bx = (i * 137 + 29) % (width - 20);
      const by = (i * 211 + 47) % (height - 60);
      const len = 34 + (i % 4) * 10;
      for (let t = 0; t < len; t += 1) {
        const px = Math.round(bx - t * 0.28);
        const py = by + t;
        const alpha = Math.round(185 * Math.sin((Math.PI * t) / len));
        blendPixel(px, py, 125, 211, 252, alpha);
        blendPixel(px + 1, py, 224, 242, 254, Math.round(alpha * 0.75));
      }
    }
  } else if (effect === 'money_rise') {
    for (let i = 0; i < 18; i += 1) {
      const cx = (i * 151 + 43) % (width - 60) + 30;
      const cy = (i * 227 + 71) % (height - 80) + 40;
      const rad = 12 + (i % 3) * 5;
      for (let dy = -rad; dy <= rad; dy += 1) {
        for (let dx = -rad; dx <= rad; dx += 1) {
          const d = Math.hypot(dx, dy);
          if (d <= rad) {
            const inner = d < rad * 0.65;
            const alpha = Math.round(((1 - d / rad) * 195 + (inner ? 35 : 0)) * 0.30);
            blendPixel(cx + dx, cy + dy, inner ? 253 : 245, inner ? 224 : 158, inner ? 71 : 11, alpha);
          }
        }
      }
    }
  } else if (effect === 'sparkle') {
    for (let i = 0; i < 24; i += 1) {
      const cx = (i * 173 + 31) % (width - 40) + 20;
      const cy = (i * 199 + 53) % (height - 40) + 20;
      const arm = 10 + (i % 3) * 4;
      for (let k = -arm; k <= arm; k += 1) {
        const a = Math.round(215 * (1 - Math.abs(k) / arm));
        blendPixel(cx + k, cy, 224, 242, 254, a);
        blendPixel(cx, cy + k, 224, 242, 254, a);
      }
      for (let dy = -3; dy <= 3; dy += 1) {
        for (let dx = -3; dx <= 3; dx += 1) {
          blendPixel(cx + dx, cy + dy, 255, 255, 255, 230);
        }
      }
    }
  } else if (effect === 'alert_pulse') {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const ex = Math.min(x, width - 1 - x) / (width * 0.14);
        const ey = Math.min(y, height - 1 - y) / (height * 0.1);
        const edge = Math.min(ex, ey);
        if (edge < 1) {
          const alpha = Math.round((1 - edge) * (1 - edge) * 135);
          blendPixel(x, y, 239, 68, 68, alpha);
        }
      }
    }
  }

  const idatData = zlib.deflateSync(raw, { level: 1 });
  const pngBuf = Buffer.concat([
    sig,
    writePngChunk('IHDR', ihdr),
    writePngChunk('IDAT', idatData),
    writePngChunk('IEND', Buffer.alloc(0)),
  ]);
  await fs.writeFile(filePath, pngBuf);
}

/**
 * Extracts raw 4.5kHz RMS energy buckets for any audio clip without spawning ffprobe.
 */
async function extractSpeechRmsBuckets(
  audioPath: string,
  bucketSec = 0.05,
): Promise<{ rmsValues: number[]; globalMax: number; durationSec: number }> {
  try {
    const sampleRate = 4500;
    const { stdout } = await execFileAsync(
      resolveFfmpegBinary(),
      ['-v', 'error', '-i', audioPath, '-vn', '-f', 's16le', '-ac', '1', '-ar', String(sampleRate), 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 24 * 1024 * 1024, timeout: 15_000 },
    );
    const totalSamples = Math.floor(stdout.length / 2);
    if (totalSamples <= 0) {
      return { rmsValues: [], globalMax: 0, durationSec: 0 };
    }

    const samplesPerBucket = Math.max(8, Math.round(sampleRate * bucketSec));
    const rmsValues: number[] = [];
    let globalMax = 0;
    for (let offset = 0; offset < totalSamples; offset += samplesPerBucket) {
      const end = Math.min(totalSamples, offset + samplesPerBucket);
      let sumSq = 0;
      for (let i = offset; i < end; i += 1) {
        const val = stdout.readInt16LE(i * 2) / 32768;
        sumSq += val * val;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, end - offset));
      rmsValues.push(rms);
      if (rms > globalMax) globalMax = rms;
    }

    return {
      rmsValues,
      globalMax,
      durationSec: totalSamples / sampleRate,
    };
  } catch {
    return { rmsValues: [], globalMax: 0, durationSec: 0 };
  }
}

/**
 * Extracts frame-aligned (~66.7ms = 2 frames @ 30fps) 3-level speech intensity buckets:
 *   0 = Closed (silence / pause), 1 = Half Open (soft/mid syllables), 2 = Full Open (peak syllables)
 */
export async function extractSpeechPoseLevels(
  audioPath: string,
  bucketSec = 2 / 30,
): Promise<Array<0 | 1 | 2>> {
  const { rmsValues, globalMax } = await extractSpeechRmsBuckets(audioPath, bucketSec);
  if (rmsValues.length === 0) return [];

  if (globalMax < 0.012) {
    return rmsValues.map(() => 0);
  }

  const thresholdLow = Math.max(0.012, globalMax * 0.12);
  const activeSorted = rmsValues.filter((r) => r > thresholdLow).sort((a, b) => a - b);
  const midHigh =
    activeSorted.length > 0
      ? activeSorted[Math.min(activeSorted.length - 1, Math.floor(activeSorted.length * 0.55))]
      : globalMax * 0.45;
  const thresholdHigh = Math.max(thresholdLow * 1.75, midHigh);

  let openStreak = 0;
  return rmsValues.map((rms) => {
    if (rms <= thresholdLow) {
      openStreak = 0;
      return 0;
    }
    openStreak += 1;
    const beat = openStreak % 4;
    if (rms >= thresholdHigh) {
      // Emphasized vocal syllable: stay primarily full-open, touch half on syllable cadence
      return beat === 0 ? 1 : 2;
    }
    // Moderate syllable: pivot gently around half-open with brief transitions
    return beat === 0 ? 0 : beat === 3 ? 2 : 1;
  });
}

export async function extractSpeechSpeakingBuckets(
  audioPath: string,
  bucketSec = 2 / 30,
): Promise<boolean[]> {
  const levels = await extractSpeechPoseLevels(audioPath, bucketSec);
  return levels.map((lvl) => lvl > 0);
}

/**
 * Crops any portrait into a crisp full-head square card (subtle 22px rounded corners + subtle ring border)
 * so hair/head at top corners is never cut off while remaining clean on mobile dark aurora stages.
 */
async function renderSquarePortraitPng(params: {
  inputPath: string;
  outputPath: string;
  size: number;
}): Promise<string> {
  const s = Math.max(240, Math.round(params.size));
  const cx = (s / 2).toFixed(1);
  const rad = 22;
  const half = s / 2 - 2;
  const box = (half - rad).toFixed(1);
  const rOuter = rad.toFixed(1);
  const rFeatherStart = (rad - 2).toFixed(1);
  const rRingInner = (rad - 7).toFixed(1);
  const sdExpr = `sqrt(pow(max(0,abs(X-${cx})-${box}),2)+pow(max(0,abs(Y-${cx})-${box}),2))`;

  const filterGraph = [
    `color=c=#0F172A:s=${s}x${s}:d=0.04,format=rgba[cbg]`,
    `[0:v]scale=${s}:${s}:force_original_aspect_ratio=increase,crop=${s}:${s}:(in_w-out_w)/2:(in_h-out_h)*0.20,format=rgba[cfg]`,
    `[cbg][cfg]overlay=0:0[comp]`,
    `[comp]geq=r='if(gt(${sdExpr},${rRingInner}),min(255,r(X,Y)*0.22+218),r(X,Y))':g='if(gt(${sdExpr},${rRingInner}),min(255,g(X,Y)*0.22+226),g(X,Y))':b='if(gt(${sdExpr},${rRingInner}),255,b(X,Y))':a='if(gt(${sdExpr},${rOuter}),0,if(gt(${sdExpr},${rFeatherStart}),255*min(1,max(0,(${rOuter}-${sdExpr})/2.0)),255))'[out]`,
  ].join(';');

  await runFfmpeg([
    '-y',
    '-i',
    params.inputPath,
    '-filter_complex',
    filterGraph,
    '-map',
    '[out]',
    '-frames:v',
    '1',
    params.outputPath,
  ]);
  return params.outputPath;
}

async function buildVoiceSyncedCharacterConcatFile(params: {
  timelineScenes: Array<{
    startSec: number;
    endSec: number;
    imagePath?: string;
    halfImagePath?: string;
    talkImagePath?: string;
  }>;
  audioPath: string;
  totalAudioDur: number;
  totalVideoDur: number;
  tempDir: string;
}): Promise<{ concatPath: string } | null> {
  const hasAnyTalking = params.timelineScenes.some(
    (s) => Boolean(s.imagePath && s.talkImagePath && existsSync(s.talkImagePath)),
  );
  if (!hasAnyTalking) return null;

  const fps = 30;
  const stepFrames = 2;
  const bucketSec = stepFrames / fps;
  const speechLevels = await extractSpeechPoseLevels(params.audioPath, bucketSec);
  const blankPng = path.join(params.tempDir, 'char-blank-520x620.png');
  await writeTransparentRgbaPng(blankPng, 520, 620);

  const entries: Array<{ file: string; frames: number }> = [];
  const pushEntry = (file: string, frames: number) => {
    if (frames <= 0) return;
    const prev = entries[entries.length - 1];
    if (prev && prev.file === file) {
      prev.frames += frames;
    } else {
      entries.push({ file, frames });
    }
  };

  const totalVideoFrames = Math.max(1, Math.round(params.totalVideoDur * fps));
  let frameCursor = 0;

  for (let sIdx = 0; sIdx < params.timelineScenes.length; sIdx += 1) {
    const sc = params.timelineScenes[sIdx];
    const sceneEndFrame =
      sIdx === params.timelineScenes.length - 1
        ? totalVideoFrames
        : Math.min(totalVideoFrames, Math.max(frameCursor, Math.round(sc.endSec * fps)));
    if (sceneEndFrame <= frameCursor) continue;

    const canTalk = Boolean(
      sc.imagePath &&
        sc.talkImagePath &&
        existsSync(sc.imagePath) &&
        existsSync(sc.talkImagePath),
    );
    if (!canTalk || !sc.imagePath || !sc.talkImagePath) {
      pushEntry(blankPng, sceneEndFrame - frameCursor);
      frameCursor = sceneEndFrame;
      continue;
    }

    const hasHalf = Boolean(sc.halfImagePath && existsSync(sc.halfImagePath));

    while (frameCursor < sceneEndFrame) {
      const sliceFrames = Math.min(stepFrames, sceneEndFrame - frameCursor);
      const midSec = (frameCursor + sliceFrames / 2) / fps;
      const bucketIdx = Math.floor(midSec / bucketSec);
      const rawLevel: 0 | 1 | 2 =
        speechLevels.length > 0
          ? speechLevels[Math.min(speechLevels.length - 1, Math.max(0, bucketIdx))] ?? 0
          : Math.floor(midSec / 0.133) % 3 === 0
            ? 0
            : 2;
      const activeLevel: 0 | 1 | 2 = midSec < params.totalAudioDur - 0.04 ? rawLevel : 0;

      let chosenFile = sc.imagePath;
      if (activeLevel === 2) {
        chosenFile = sc.talkImagePath;
      } else if (activeLevel === 1) {
        chosenFile = hasHalf && sc.halfImagePath ? sc.halfImagePath : sc.talkImagePath;
      }
      pushEntry(chosenFile, sliceFrames);
      frameCursor += sliceFrames;
    }
  }

  if (entries.length === 0) return null;

  const lines = ['ffconcat version 1.0'];
  for (const e of entries) {
    const safePath = e.file.replace(/\\/g, '/').replace(/'/g, "'\\''");
    lines.push(`file '${safePath}'`);
    lines.push(`duration ${(e.frames / fps).toFixed(6)}`);
  }
  const lastSafe = entries[entries.length - 1].file.replace(/\\/g, '/').replace(/'/g, "'\\''");
  lines.push(`file '${lastSafe}'`);

  const concatPath = path.join(params.tempDir, 'char-lip-sync.txt');
  await fs.writeFile(concatPath, `${lines.join('\n')}\n`, 'utf8');
  return { concatPath };
}

/**
 * Generates an ASS animation script containing floating glass cards, kinetic headline reveals,
 * pop-in stat counters, animated clip progress bars, and synced voiceover subtitles.
 */
export function buildMotionGraphicsAssContent(params: {
  scenes: Array<{
    badge?: string;
    headline: string;
    subtext?: string;
    metricValue?: string;
    narration: string;
    startSec: number;
    endSec: number;
    hasImage?: boolean;
    imageLayout?: ReelMotionImageLayout;
  }>;
  totalDurationSec: number;
  bengaliFont: string;
  latinFont: string;
  stageMode?: ReelMotionStageMode;
  layoutPreset?: ReelCharacterLayoutPreset;
  hasSceneVisuals?: boolean;
  backdropTheme?: ReelMotionBackdropTheme;
  subtitleOptions?: ReelSubtitleOptions;
  hookOverlay?: ReelHookOverlayOptions;
}): string {
  const theme =
    MOTION_BACKDROP_PALETTES[params.backdropTheme || 'indigo_aurora'] ||
    MOTION_BACKDROP_PALETTES.indigo_aurora;
  const stageMode: ReelMotionStageMode = params.stageMode || 'character';
  const layoutPreset: ReelCharacterLayoutPreset = params.layoutPreset || 'center_bottom';
  const dialogues: string[] = [];
  const n = params.scenes.length;

  // 1. Subtle track + active bottom video progress bar animated smoothly 0 -> 1080px
  const totalMs = Math.max(500, Math.round(params.totalDurationSec * 1000));
  const endTs = formatAssTimestamp(params.totalDurationSec);
  dialogues.push(
    `Dialogue: 0,0:00:00.00,${endTs},MotionShape,,0,0,0,,{\\an7\\pos(0,0)\\c&HFFFFFF&\\alpha&HD0&\\p1}m 0 1838 l 1080 1838 l 1080 1848 l 0 1848{\\p0}`,
  );
  dialogues.push(
    `Dialogue: 1,0:00:00.00,${endTs},MotionShape,,0,0,0,,{\\an7\\pos(0,0)\\c${theme.metricAss}\\clip(0,1836,4,1850)\\t(0,${totalMs},\\clip(0,1836,1080,1850))\\p1}m 0 1838 l 1080 1838 l 1080 1848 l 0 1848{\\p0}`,
  );

  // 2. Per-scene animated progress dots & optional card text (hidden in Clean Character Stage mode)
  for (let i = 0; i < n; i += 1) {
    const sc = params.scenes[i];
    const startTs = formatAssTimestamp(sc.startSec);
    const sceneEndTs = formatAssTimestamp(sc.endSec);
    const sceneMs = Math.max(600, Math.round((sc.endSec - sc.startSec) * 1000));
    const fillEndMs = Math.min(sceneMs - 150, 750);
    const hasSpotlight = Boolean(sc.hasImage) && sc.imageLayout !== 'mascot';
    const barRowY =
      stageMode === 'character'
        ? 92
        : hasSpotlight
          ? 220
          : 230;

    // Top step progress pills
    const barW = Math.floor(880 / Math.max(1, n)) - 12;
    for (let s = 0; s < n; s += 1) {
      const bx1 = 100 + s * (barW + 12);
      const bx2 = bx1 + barW;
      const barAlpha = s < i ? '&H20&' : s === i ? '&H00&' : '&HC8&';
      const barColor = s <= i ? theme.metricAss : '&HFFFFFF&';
      dialogues.push(
        `Dialogue: 1,${startTs},${sceneEndTs},MotionShape,,0,0,0,,{\\an7\\pos(0,0)\\c${barColor}\\alpha${barAlpha}\\p1}m ${bx1} ${barRowY} l ${bx2} ${barRowY} l ${bx2} ${barRowY + 8} l ${bx1} ${barRowY + 8}{\\p0}`,
      );
    }

    if (stageMode === 'character') {
      // Clean Character Stage: NO brown card box, NO yellow badge, NO headline/subtext text clutter!
      continue;
    }

    const cardTop = hasSpotlight ? 290 : 470;
    const cardBottom = hasSpotlight ? 1310 : 1230;

    // Floating translucent motion card rising into place
    dialogues.push(
      `Dialogue: 1,${startTs},${sceneEndTs},MotionShape,,0,0,0,,{\\an7\\move(0,48,0,0,0,320)\\fad(200,150)\\c&H1E293B&\\alpha&H48&\\bord2\\3c&HFFFFFF&\\3a&HC8&\\p1}m 76 ${cardTop} l 1004 ${cardTop} l 1004 ${cardBottom} l 76 ${cardBottom}{\\p0}`,
    );

    // Animated top accent line wiping left-to-right across card header
    dialogues.push(
      `Dialogue: 2,${startTs},${sceneEndTs},MotionShape,,0,0,0,,{\\an7\\pos(0,0)\\c${theme.metricAss}\\clip(76,${cardTop - 4},80,${cardTop + 14})\\t(60,${fillEndMs},\\clip(76,${cardTop - 4},1004,${cardTop + 14}))\\p1}m 76 ${cardTop} l 1004 ${cardTop} l 1004 ${cardTop + 10} l 76 ${cardTop + 10}{\\p0}`,
    );

    // Spring pop badge kicker
    const cleanBadge = stripEmojisAndHashtags(sc.badge || `STEP 0${i + 1}`);
    if (cleanBadge) {
      const badgeFormatted = formatAssLineWithLanguageFonts(
        cleanBadge,
        params.bengaliFont,
        params.latinFont,
      );
      const badgeY = hasSpotlight ? 360 : 560;
      dialogues.push(
        `Dialogue: 3,${startTs},${sceneEndTs},MotionBadge,,0,0,0,,{\\an5\\pos(540,${badgeY})\\fscx70\\fscy70\\t(0,220,\\fscx110\\fscy110)\\t(220,340,\\fscx100\\fscy100)\\fad(160,120)}${badgeFormatted}`,
      );
    }

    const cleanMetric = stripEmojisAndHashtags(sc.metricValue || '');
    const hasMetric = Boolean(cleanMetric);

    if (hasMetric) {
      const metricFormatted = formatAssLineWithLanguageFonts(
        cleanMetric,
        params.bengaliFont,
        params.latinFont,
      );
      const metricY = hasSpotlight ? 810 : 700;
      dialogues.push(
        `Dialogue: 3,${startTs},${sceneEndTs},MotionMetric,,0,0,0,,{\\an5\\pos(540,${metricY})\\c${theme.metricAss}\\fscx55\\fscy55\\t(80,320,\\fscx114\\fscy114)\\t(320,460,\\fscx100\\fscy100)\\fad(180,140)}${metricFormatted}`,
      );

      // Animated data bar under metric
      const dataBarY = metricY + 92;
      dialogues.push(
        `Dialogue: 2,${startTs},${sceneEndTs},MotionShape,,0,0,0,,{\\an7\\pos(0,0)\\c&HFFFFFF&\\alpha&HD0&\\p1}m 220 ${dataBarY} l 860 ${dataBarY} l 860 ${dataBarY + 14} l 220 ${dataBarY + 14}{\\p0}`,
      );
      const fillRatio = 0.55 + ((i % 3) * 0.18);
      const barEndX = Math.round(220 + 640 * Math.min(1, fillRatio));
      dialogues.push(
        `Dialogue: 3,${startTs},${sceneEndTs},MotionShape,,0,0,0,,{\\an7\\pos(0,0)\\c${theme.metricAss}\\clip(220,${dataBarY - 4},224,${dataBarY + 18})\\t(180,${Math.min(sceneMs - 100, 880)},\\clip(220,${dataBarY - 4},${barEndX},${dataBarY + 18}))\\p1}m 220 ${dataBarY} l 860 ${dataBarY} l 860 ${dataBarY + 14} l 220 ${dataBarY + 14}{\\p0}`,
      );
    }

    // Kinetic Hero Headline rising into focus
    const cleanHead = stripEmojisAndHashtags(sc.headline || '');
    if (cleanHead) {
      const headY = hasSpotlight
        ? hasMetric
          ? 1020
          : 900
        : hasMetric
          ? 935
          : 810;
      const headWrapped = wrapHeadlineLines(cleanHead, 19, 3)
        .map((line) => formatAssLineWithLanguageFonts(line, params.bengaliFont, params.latinFont))
        .join('\\N');
      dialogues.push(
        `Dialogue: 3,${startTs},${sceneEndTs},MotionHeadline,,0,0,0,,{\\an5\\move(540,${headY + 38},540,${headY},140,420)\\fad(220,140)}${headWrapped}`,
      );
    }

    // Subtext / Key Takeaway
    const cleanSub = stripEmojisAndHashtags(sc.subtext || '');
    if (cleanSub) {
      const subY = hasSpotlight
        ? hasMetric
          ? 1195
          : 1125
        : hasMetric
          ? 1120
          : 1030;
      const subWrapped = wrapHeadlineLines(cleanSub, 26, 2)
        .map((line) => formatAssLineWithLanguageFonts(line, params.bengaliFont, params.latinFont))
        .join('\\N');
      dialogues.push(
        `Dialogue: 3,${startTs},${sceneEndTs},MotionSubtext,,0,0,0,,{\\an5\\move(540,${subY + 26},540,${subY},280,560)\\fad(260,140)}${subWrapped}`,
      );
    }
  }

  // 3. Spoken Captions synced accurately to audio timestamps + optional Top Hook
  const syncedSegments =
    params.subtitleOptions?.segments && params.subtitleOptions.segments.length > 0
      ? params.subtitleOptions.segments
      : params.scenes
          .filter((s) => s.narration.trim() && s.endSec > s.startSec)
          .map((s) => ({ text: s.narration, startSec: s.startSec, endSec: s.endSec }));

  const resolvedSubtitlePos: ReelSubtitlePosition =
    stageMode === 'character'
      ? 'top'
      : params.subtitleOptions?.position || 'bottom';

  const captionAss = buildReelAssContent({
    scriptText: params.scenes.map((s) => s.narration).join(' '),
    durationSec: params.totalDurationSec,
    bengaliFont: params.bengaliFont,
    latinFont: params.latinFont,
    layoutPreset: stageMode === 'character' ? layoutPreset : undefined,
    hasSceneVisuals: params.hasSceneVisuals,
    subtitleOptions: {
      ...params.subtitleOptions,
      position: resolvedSubtitlePos,
      segments: syncedSegments,
    },
    hookOverlay: params.hookOverlay,
  });

  // Merge dialogues & Hook styles if present
  const baseStyles = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 1',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: MotionShape,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1',
    `Style: MotionBadge,${params.bengaliFont},38,&H000F172A,&H000000FF,&H0015CCFA,&HFF15CCFA,-1,0,0,0,100,100,0,0,3,12,0,5,60,60,0,1`,
    `Style: MotionMetric,${params.bengaliFont},114,&H001AE5FF,&H000000FF,&H000B1120,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,5,60,60,0,1`,
    `Style: MotionHeadline,${params.bengaliFont},74,&H00FFFFFF,&H000000FF,&H000B1120,&H80000000,-1,0,0,0,100,100,0,0,1,3,1.5,5,96,96,0,1`,
    `Style: MotionSubtext,${params.bengaliFont},46,&H00E2E8F0,&H000000FF,&H000B1120,&H80000000,0,0,0,0,100,100,0,0,1,2,1,5,104,104,0,1`,
  ];

  const extraStyles: string[] = [];
  const extraDialogues: string[] = [];
  if (captionAss) {
    for (const line of captionAss.split(/\r?\n/)) {
      if (line.startsWith('Style: ReelCaption,') || line.startsWith('Style: TopHook,')) {
        extraStyles.push(line);
      } else if (line.startsWith('Dialogue:')) {
        extraDialogues.push(line);
      }
    }
  }

  return [
    ...baseStyles,
    ...extraStyles,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...dialogues,
    ...extraDialogues,
    '',
  ].join('\n');
}

/**
 * Computes a zero-comma cubic ease-out distance curve (1 -> 0 over [startSec, startSec + dur]).
 */
function buildSceneSlideFactorExpr(startSec: number, slideDurationSec = 0.48): string {
  const s = startSec.toFixed(2);
  const e = (startSec + slideDurationSec).toFixed(2);
  const d = slideDurationSec.toFixed(2);
  return `(gte(t\\,${s})*lt(t\\,${e})*(((${d}-(t-${s}))/${d})*((${d}-(t-${s}))/${d})*((${d}-(t-${s}))/${d})))`;
}

function buildDirectionalEntryOffsets(
  entries: Array<{
    direction?: ReelEnterDirection;
    startSec: number;
    distX?: number;
    distY?: number;
  }>,
): { dxExpr: string; dyExpr: string } {
  const dxTerms: string[] = [];
  const dyTerms: string[] = [];
  for (const entry of entries) {
    const dir = entry.direction;
    if (!dir || dir === 'none') continue;
    const factor = buildSceneSlideFactorExpr(entry.startSec);
    const distX = entry.distX ?? 920;
    const distY = entry.distY ?? 840;
    if (dir === 'left') dxTerms.push(`-${distX}*${factor}`);
    else if (dir === 'right') dxTerms.push(`${distX}*${factor}`);
    else if (dir === 'top') dyTerms.push(`-${distY}*${factor}`);
    else if (dir === 'bottom') dyTerms.push(`${distY}*${factor}`);
  }
  return {
    dxExpr: dxTerms.length > 0 ? `+${dxTerms.join('+')}` : '',
    dyExpr: dyTerms.length > 0 ? `+${dyTerms.join('+')}` : '',
  };
}

/**
 * Renders a genuine 30fps 1080x1920 Motion Graphics Reel MP4 with drifting glowing aurora grid,
 * floating translucent motion cards, kinetic Bengali typography, animated data bars, and synced voice.
 */
export async function renderMotionGraphicsReel(params: {
  scenes: MotionGraphicRenderScene[];
  audioPath: string;
  sceneDurationsSec: number[];
  fixedCardDurationSec?: number;
  stageMode?: ReelMotionStageMode;
  layoutPreset?: ReelCharacterLayoutPreset;
  outputPath: string;
  tempDir: string;
  backdropTheme?: ReelMotionBackdropTheme;
  subtitleOptions?: ReelSubtitleOptions;
  hookOverlay?: ReelHookOverlayOptions;
  watermark?: ReelWatermarkOptions;
  colorLook?: ReelColorLook;
  colorTuning?: ReelColorTuning;
  audioMix?: ReelAudioMixOptions;
  fastPreset?: boolean;
}): Promise<string> {
  if (params.scenes.length === 0) {
    throw new Error('At least one motion scene is required to render Motion Graphics Reel');
  }

  const stageMode: ReelMotionStageMode = params.stageMode || 'character';
  const layoutPreset: ReelCharacterLayoutPreset = params.layoutPreset || 'center_bottom';
  const totalAudioDur = await getAudioDurationSec(params.audioPath);
  const fixedSec =
    typeof params.fixedCardDurationSec === 'number' &&
    Number.isFinite(params.fixedCardDurationSec) &&
    params.fixedCardDurationSec > 0
      ? Math.min(12, Math.max(2, params.fixedCardDurationSec))
      : 0;

  // Video length ALWAYS tracks the exact spoken voice length (zero silent trailing seconds)
  const totalVideoDur = totalAudioDur;
  let timelineScenes: Array<
    MotionGraphicRenderScene & {
      startSec: number;
      endSec: number;
      hasImage: boolean;
    }
  >;

  if (fixedSec > 0) {
    const cappedFixedSec =
      fixedSec * params.scenes.length > totalVideoDur
        ? totalVideoDur / params.scenes.length
        : fixedSec;
    timelineScenes = params.scenes.map((sc, idx) => {
      const startSec = idx * cappedFixedSec;
      const endSec =
        idx === params.scenes.length - 1
          ? totalVideoDur
          : Math.min(totalVideoDur, (idx + 1) * cappedFixedSec);
      const hasImage = Boolean(sc.imagePath && existsSync(sc.imagePath));
      return {
        ...sc,
        durationSec: Math.max(0.25, endSec - startSec),
        startSec,
        endSec,
        hasImage,
      };
    });
  } else {
    const rawDurations =
      params.sceneDurationsSec.length === params.scenes.length
        ? params.sceneDurationsSec
        : params.scenes.map((s) => s.durationSec || 5);
    const sumDur = rawDurations.reduce((acc, d) => acc + Math.max(0.5, d), 0) || totalAudioDur;
    const scaledDurations = rawDurations.map((d) => (totalAudioDur * Math.max(0.5, d)) / sumDur);

    let cursor = 0;
    timelineScenes = params.scenes.map((sc, idx) => {
      const startSec = cursor;
      const endSec = idx === params.scenes.length - 1 ? totalAudioDur : cursor + scaledDurations[idx];
      cursor = endSec;
      const hasImage = Boolean(sc.imagePath && existsSync(sc.imagePath));
      return {
        ...sc,
        durationSec: Math.max(0.25, endSec - startSec),
        startSec,
        endSec,
        hasImage,
      };
    });
  }

  const hasAnySceneVisuals = timelineScenes.some((s) =>
    Boolean(s.sceneVisualPath && existsSync(s.sceneVisualPath)),
  );
  const hasTalkingLipSync = timelineScenes.some((s) =>
    Boolean(s.imagePath && s.talkImagePath && existsSync(s.talkImagePath)),
  );

  const overlayFonts = await getActiveOverlayFonts();
  const assContent = buildMotionGraphicsAssContent({
    scenes: timelineScenes.map((s) => ({
      badge: s.badge,
      headline: s.headline,
      subtext: s.subtext,
      metricValue: s.metricValue,
      narration: s.narration,
      startSec: s.startSec,
      endSec: s.endSec,
      hasImage: s.hasImage,
      imageLayout: s.imageLayout,
    })),
    totalDurationSec: totalVideoDur,
    bengaliFont: overlayFonts.bengaliFont,
    latinFont: overlayFonts.englishFont,
    stageMode,
    layoutPreset,
    hasSceneVisuals: hasAnySceneVisuals,
    backdropTheme: params.backdropTheme,
    subtitleOptions: params.subtitleOptions,
    hookOverlay: params.hookOverlay,
  });

  const hasCirclePortrait = timelineScenes.some((s) => Boolean(s.circleFrame));
  const characterPlacement = (() => {
    if (stageMode !== 'character') {
      return {
        w: 320,
        h: 380,
        xExpr: 'W-w-68',
        yExpr: '1260-h+10*sin(2.6*t)',
      };
    }
    // Single unified Character Stage layout:
    // Top subtitles, Centered finance visual, Bottom-right presenter shrunk 15% on both W & H
    if (hasCirclePortrait) {
      return {
        w: 460,
        h: 460,
        xExpr: 'W-w-36',
        yExpr: 'H-h-115+6*sin(2.4*t)',
      };
    }
    return {
      w: 440,
      h: 525,
      xExpr: 'W-w-36',
      yExpr: 'H-h-115+6*sin(2.4*t)',
    };
  })();

  if (hasCirclePortrait) {
    const circleCache = new Map<string, Promise<string>>();
    const circleSize = Math.min(characterPlacement.w, characterPlacement.h);
    const getOrBuildCircle = (srcPath?: string): Promise<string | undefined> => {
      if (!srcPath || !existsSync(srcPath)) return Promise.resolve(undefined);
      const cached = circleCache.get(srcPath);
      if (cached) return cached;
      const outFile = path.join(
        params.tempDir,
        `square-${circleCache.size}-${circleSize}.png`,
      );
      const task = renderSquarePortraitPng({
        inputPath: srcPath,
        outputPath: outFile,
        size: circleSize,
      });
      circleCache.set(srcPath, task);
      return task;
    };

    await Promise.all(
      timelineScenes.map(async (sc) => {
        if (!sc.circleFrame) return;
        const [cClosed, cHalf, cOpen] = await Promise.all([
          getOrBuildCircle(sc.imagePath),
          getOrBuildCircle(sc.halfImagePath),
          getOrBuildCircle(sc.talkImagePath),
        ]);
        if (cClosed) sc.imagePath = cClosed;
        if (cHalf) sc.halfImagePath = cHalf;
        if (cOpen) sc.talkImagePath = cOpen;
      }),
    );
  }

  const assPath = path.join(params.tempDir, 'motion-graphics.ass');
  await fs.writeFile(assPath, assContent, 'utf8');

  const lipSyncConcat = await buildVoiceSyncedCharacterConcatFile({
    timelineScenes,
    audioPath: params.audioPath,
    totalAudioDur,
    totalVideoDur,
    tempDir: params.tempDir,
  });

  const theme =
    MOTION_BACKDROP_PALETTES[params.backdropTheme || 'indigo_aurora'] ||
    MOTION_BACKDROP_PALETTES.indigo_aurora;
  const fps = 30;
  const durStr = totalVideoDur.toFixed(2);

  // Inputs: [0]=grid base canvas, [1]=aurora glow1, [2]=aurora glow2, [3]=sparkle bokeh, [4]=voice audio, +optional watermark/music + lip-sync concat + custom card images
  const inputArgs: string[] = [
    '-f',
    'lavfi',
    '-t',
    durStr,
    '-i',
    `color=c=${theme.bgHex}:s=1080x1920:r=${fps},drawgrid=w=96:h=96:t=1:c=#FFFFFF@0.055`,
    '-f',
    'lavfi',
    '-i',
    `color=c=${theme.glow1Hex}:s=640x640:r=${fps}:d=0.05`,
    '-f',
    'lavfi',
    '-i',
    `color=c=${theme.glow2Hex}:s=480x480:r=${fps}:d=0.05`,
    '-f',
    'lavfi',
    '-i',
    `color=c=#E0F2FE:s=160x160:r=${fps}:d=0.05`,
    '-i',
    params.audioPath,
  ];
  const audioInputIdx = 4;
  const { watermarkInputIdx, musicInputIdx, hasMusic, customMusicPath, nextInputIdx } =
    appendAudioInputsForRender({
      inputArgs,
      nextInputIdx: 5,
      totalAudioDur: totalVideoDur,
      watermark: params.watermark,
      audioMix: params.audioMix,
    });

  let imgInputCursor = nextInputIdx;
  let lipSyncInputIdx = -1;
  if (lipSyncConcat) {
    lipSyncInputIdx = imgInputCursor;
    inputArgs.push('-f', 'concat', '-safe', '0', '-i', lipSyncConcat.concatPath);
    imgInputCursor += 1;
  }

  const sceneOverlaySpecs: Array<{
    sceneIdx: number;
    inputIdx: number;
    startSec: number;
    endSec: number;
    layout: ReelMotionImageLayout;
  }> = [];
  for (let i = 0; i < timelineScenes.length; i += 1) {
    const sc = timelineScenes[i];
    const handledByLipSync = Boolean(
      lipSyncConcat && sc.hasImage && sc.talkImagePath && existsSync(sc.talkImagePath),
    );
    if (sc.hasImage && sc.imagePath && !handledByLipSync) {
      inputArgs.push('-i', sc.imagePath);
      sceneOverlaySpecs.push({
        sceneIdx: i,
        inputIdx: imgInputCursor,
        startSec: sc.startSec,
        endSec: sc.endSec,
        layout: sc.imageLayout === 'mascot' ? 'mascot' : 'spotlight',
      });
      imgInputCursor += 1;
    }
  }

  // Per-scene 2D Finance / Custom Visual illustrations with individual Zoom In/Out & Slide-In direction
  const financeVisualInputs: Array<{
    inputIdx: number;
    startSec: number;
    endSec: number;
    enableExpr: string;
    motion: ReelVisualMotion;
    enterFrom: ReelEnterDirection;
  }> = [];
  for (const sc of timelineScenes) {
    if (sc.sceneVisualPath && existsSync(sc.sceneVisualPath)) {
      inputArgs.push('-i', sc.sceneVisualPath);
      financeVisualInputs.push({
        inputIdx: imgInputCursor,
        startSec: sc.startSec,
        endSec: sc.endSec,
        enableExpr: `between(t,${sc.startSec.toFixed(2)},${sc.endSec.toFixed(2)})`,
        motion: sc.visualMotion || 'none',
        enterFrom: sc.visualEnterFrom || 'none',
      });
      imgInputCursor += 1;
    }
  }

  // Scene-synced weather & motion particle FX sprites ('rain' | 'money_rise' | 'sparkle' | 'alert_pulse')
  const effectWindows = new Map<Exclude<ReelSceneVisualEffect, 'none'>, string[]>();
  for (const sc of timelineScenes) {
    if (sc.visualEffect && sc.visualEffect !== 'none') {
      const list = effectWindows.get(sc.visualEffect) || [];
      list.push(`between(t,${sc.startSec.toFixed(2)},${sc.endSec.toFixed(2)})`);
      effectWindows.set(sc.visualEffect, list);
    }
  }
  const effectOverlayInputs: Array<{
    effect: Exclude<ReelSceneVisualEffect, 'none'>;
    inputIdx: number;
    enableExpr: string;
    filePath: string;
  }> = [];
  for (const [eff, windows] of effectWindows.entries()) {
    const effPath = path.join(params.tempDir, `scene-fx-${eff}.png`);
    await writeSceneEffectSpritePng(effPath, eff);
    inputArgs.push('-i', effPath);
    effectOverlayInputs.push({
      effect: eff,
      inputIdx: imgInputCursor,
      enableExpr: windows.join('+'),
      filePath: effPath,
    });
    imgInputCursor += 1;
  }

  const filterParts: string[] = [
    "[1:v]format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='145*exp(-((X-320)*(X-320)+(Y-320)*(Y-320))/(2*112*112))',split=2[g1a][g1b]",
    '[g1a]loop=loop=-1:size=1:start=0[orbL1]',
    '[g1b]scale=380:380,loop=loop=-1:size=1:start=0[orbM1]',
    "[2:v]format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='min(255,155*exp(-((X-240)*(X-240)+(Y-240)*(Y-240))/(2*76*76))+85*exp(-((X-240)*(X-240)+(Y-240)*(Y-240))/(2*24*24)))',split=3[g2a][g2b][g2c]",
    '[g2a]loop=loop=-1:size=1:start=0[orbL2]',
    '[g2b]scale=280:280,loop=loop=-1:size=1:start=0[orbM2]',
    '[g2c]scale=170:170,loop=loop=-1:size=1:start=0[orbS1]',
    "[3:v]format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='min(255,150*exp(-((X-80)*(X-80)+(Y-80)*(Y-80))/(2*24*24))+95*exp(-((X-80)*(X-80)+(Y-80)*(Y-80))/(2*8*8)))',split=4[spA][spB][spC][spD]",
    '[spA]scale=135:135,loop=loop=-1:size=1:start=0[orbSp1]',
    '[spB]scale=96:96,loop=loop=-1:size=1:start=0[orbSp2]',
    '[spC]scale=72:72,loop=loop=-1:size=1:start=0[orbSp3]',
    '[spD]scale=52:52,loop=loop=-1:size=1:start=0[orbSp4]',
    `[0:v][orbL1]overlay=x='90+240*sin(0.55*t)':y='120+210*cos(0.45*t)':shortest=1[bg1]`,
    `[bg1][orbL2]overlay=x='320+230*cos(0.42*t)':y='960+240*sin(0.52*t)':shortest=1[bg2]`,
    `[bg2][orbM1]overlay=x='540+260*cos(0.68*t+1.1)':y='380+260*sin(0.58*t)':shortest=1[bg3]`,
    `[bg3][orbM2]overlay=x='110+220*sin(0.75*t+2.0)':y='680+280*cos(0.62*t)':shortest=1[bg4]`,
    `[bg4][orbS1]overlay=x='440+310*sin(0.92*t)':y='860+680*cos(0.48*t+0.4)':shortest=1[bg5]`,
    `[bg5][orbSp1]overlay=x='460+340*cos(0.85*t)':y='900-740*sin(0.55*t)':shortest=1[bg6]`,
    `[bg6][orbSp2]overlay=x='520+360*sin(1.05*t+1.4)':y='920+760*sin(0.62*t+1.9)':shortest=1[bg7]`,
    `[bg7][orbSp3]overlay=x='480+380*cos(1.15*t+0.7)':y='940-760*cos(0.52*t+1.1)':shortest=1[bg8]`,
    `[bg8][orbSp4]overlay=x='420+360*sin(0.95*t+2.6)':y='540+420*sin(0.82*t)':shortest=1[bg9]`,
  ];

  let videoOutLabel = 'bg9';
  const colorFilter = buildColorLookFilter(params.colorLook, params.colorTuning);
  if (colorFilter) {
    filterParts.push(`[${videoOutLabel}]${colorFilter}[vgraded]`);
    videoOutLabel = 'vgraded';
  }

  for (let eIdx = 0; eIdx < effectOverlayInputs.length; eIdx += 1) {
    const eff = effectOverlayInputs[eIdx];
    const effLabel = `fxvis${eIdx}`;
    const nextLabel = `vfx${eIdx}`;
    if (eff.effect === 'alert_pulse') {
      filterParts.push(
        `[${eff.inputIdx}:v]scale=1080:1920,format=rgba,loop=loop=-1:size=1:start=0,fps=${fps}[${effLabel}]`,
      );
      filterParts.push(
        `[${videoOutLabel}][${effLabel}]overlay=x='0':y='0':shortest=1:enable='${eff.enableExpr}'[${nextLabel}]`,
      );
    } else {
      filterParts.push(
        `[${eff.inputIdx}:v]scale=1080:1920,split=2[fxa${eIdx}][fxb${eIdx}]`,
        `[fxa${eIdx}][fxb${eIdx}]vstack,format=rgba,loop=loop=-1:size=1:start=0,fps=${fps}[${effLabel}]`,
      );
      const xExpr = eff.effect === 'sparkle' ? `-18+18*sin(1.3*t)` : '0';
      const yExpr =
        eff.effect === 'rain'
          ? `-1920+1920*(t*0.85-floor(t*0.85))`
          : eff.effect === 'money_rise'
            ? `0-1920*(t*0.24-floor(t*0.24))`
            : `0-1920*(t*0.18-floor(t*0.18))`;
      filterParts.push(
        `[${videoOutLabel}][${effLabel}]overlay=x='${xExpr}':y='${yExpr}':shortest=1:enable='${eff.enableExpr}'[${nextLabel}]`,
      );
    }
    videoOutLabel = nextLabel;
  }

  const sceneVisualPlacement = (() => {
    if (!hasTalkingLipSync) {
      return { size: 700, xExpr: '(W-w)/2+10*cos(1.4*t)', yExpr: '(H-h)/2-40+10*sin(2.1*t)' };
    }
    return { size: 620, xExpr: '(W-w)/2+10*cos(1.4*t)', yExpr: '(H-h)/2-40+11*sin(2.1*t)' };
  })();

  for (let fvIdx = 0; fvIdx < financeVisualInputs.length; fvIdx += 1) {
    const fv = financeVisualInputs[fvIdx];
    const fvLabel = `fvis${fvIdx}`;
    const nextLabel = `vfv${fvIdx}`;
    if (fv.motion !== 'none') {
      const baseMaxSize = Math.round(sceneVisualPlacement.size * 1.15);
      const baseLabel = `fvb${fvIdx}`;
      filterParts.push(
        `[${fv.inputIdx}:v]scale=${baseMaxSize}:${baseMaxSize}:force_original_aspect_ratio=decrease,format=rgba,loop=loop=-1:size=1:start=0,fps=${fps}[${baseLabel}]`,
      );
      const sStr = fv.startSec.toFixed(2);
      const eStr = fv.endSec.toFixed(2);
      const spanStr = Math.max(0.4, fv.endSec - fv.startSec).toFixed(2);
      const pExpr = `(gte(t\\,${sStr})*lt(t\\,${eStr})*((t-${sStr})/${spanStr})+gte(t\\,${eStr}))`;
      const factorExpr =
        fv.motion === 'zoom_in' ? `(0.76+0.24*${pExpr})` : `(1.00-0.24*${pExpr})`;
      filterParts.push(
        `[${baseLabel}]scale=w='trunc(iw*${factorExpr}/2)*2':h='-2':eval=frame:flags=bilinear[${fvLabel}]`,
      );
    } else {
      filterParts.push(
        `[${fv.inputIdx}:v]scale=${sceneVisualPlacement.size}:${sceneVisualPlacement.size}:force_original_aspect_ratio=decrease,format=rgba,loop=loop=-1:size=1:start=0,fps=${fps}[${fvLabel}]`,
      );
    }
    const dirOffsets = buildDirectionalEntryOffsets([
      { direction: fv.enterFrom, startSec: fv.startSec },
    ]);
    filterParts.push(
      `[${videoOutLabel}][${fvLabel}]overlay=x='${sceneVisualPlacement.xExpr}${dirOffsets.dxExpr}':y='${sceneVisualPlacement.yExpr}${dirOffsets.dyExpr}':shortest=1:enable='${fv.enableExpr}'[${nextLabel}]`,
    );
    videoOutLabel = nextLabel;
  }

  videoOutLabel = buildWatermarkOverlayFilter({
    videoOutLabel,
    watermarkInputIdx,
    watermark: params.watermark,
    filterParts,
  });

  filterParts.push(`[${videoOutLabel}]${buildAssFilterExpr(assPath)}[vass]`);
  videoOutLabel = 'vass';

  const charEntryOffsets = buildDirectionalEntryOffsets(
    timelineScenes.map((sc) => ({
      direction: sc.charEnterFrom,
      startSec: sc.startSec,
      distX: 620,
      distY: 640,
    })),
  );

  if (lipSyncInputIdx >= 0) {
    filterParts.push(
      `[${lipSyncInputIdx}:v]format=rgba,scale=${characterPlacement.w}:${characterPlacement.h}:force_original_aspect_ratio=decrease,fps=${fps}[charstream]`,
    );
    filterParts.push(
      `[${videoOutLabel}][charstream]overlay=x='${characterPlacement.xExpr}${charEntryOffsets.dxExpr}':y='${characterPlacement.yExpr}${charEntryOffsets.dyExpr}':shortest=1[vchar]`,
    );
    videoOutLabel = 'vchar';
  }

  for (const ov of sceneOverlaySpecs) {
    const isHero = stageMode === 'character';
    const maxW = isHero ? characterPlacement.w : ov.layout === 'mascot' ? 320 : 540;
    const maxH = isHero ? characterPlacement.h : ov.layout === 'mascot' ? 380 : 300;
    const scLabel = `scimg${ov.sceneIdx}`;
    const nextLabel = `vsc${ov.sceneIdx}`;
    filterParts.push(
      `[${ov.inputIdx}:v]scale=${maxW}:${maxH}:force_original_aspect_ratio=decrease,format=rgba,loop=loop=-1:size=1:start=0,fps=${fps}[${scLabel}]`,
    );
    const scEntryOffsets = buildDirectionalEntryOffsets([
      {
        direction: timelineScenes[ov.sceneIdx]?.charEnterFrom,
        startSec: ov.startSec,
        distX: 620,
        distY: 640,
      },
    ]);
    const xExpr = isHero
      ? `${characterPlacement.xExpr}${scEntryOffsets.dxExpr}`
      : ov.layout === 'mascot'
        ? 'W-w-68'
        : '(W-w)/2';
    const yExpr = isHero
      ? `${characterPlacement.yExpr}${scEntryOffsets.dyExpr}`
      : ov.layout === 'mascot'
        ? '1260-h+10*sin(2.6*t)'
        : '565-(h/2)+7*sin(2.2*t)';
    filterParts.push(
      `[${videoOutLabel}][${scLabel}]overlay=x='${xExpr}':y='${yExpr}':shortest=1:enable='between(t,${ov.startSec.toFixed(2)},${ov.endSec.toFixed(2)})'[${nextLabel}]`,
    );
    videoOutLabel = nextLabel;
  }

  filterParts.push(`[${videoOutLabel}]format=yuv420p[vout]`);
  videoOutLabel = 'vout';

  const audioMapTarget = buildAudioMixFilterGraph({
    audioInputIdx,
    musicInputIdx,
    totalAudioDur,
    targetDurationSec: totalVideoDur,
    customMusicPath,
    hasMusic,
    audioMix: params.audioMix,
    filterParts,
  });

  await fs.mkdir(path.dirname(params.outputPath), { recursive: true });
  try {
    await runFfmpeg([
      '-y',
      ...inputArgs,
      '-filter_complex',
      filterParts.join(';'),
      '-map',
      `[${videoOutLabel}]`,
      '-map',
      audioMapTarget,
      '-c:v',
      'libx264',
      '-preset',
      params.fastPreset ? 'ultrafast' : 'veryfast',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      '-t',
      durStr,
      params.outputPath,
    ]);
  } finally {
    await Promise.all([
      fs.rm(assPath, { force: true }).catch(() => undefined),
      ...effectOverlayInputs.map((eff) => fs.rm(eff.filePath, { force: true }).catch(() => undefined)),
    ]);
  }

  return params.outputPath;
}

function buildColorLookFilter(look?: ReelColorLook, tuning?: ReelColorTuning): string | null {
  const parts: string[] = [];
  switch (look) {
    case 'warm':
      parts.push('colorbalance=rs=0.05:gs=0.02:bs=-0.05,eq=saturation=1.10:contrast=1.03');
      break;
    case 'crisp':
      parts.push('eq=contrast=1.10:saturation=1.08:brightness=0.02');
      break;
    case 'cinematic':
      parts.push('colorbalance=rs=-0.02:gs=0.0:bs=0.05:rh=0.04:bh=-0.03,eq=contrast=1.12:saturation=0.92');
      break;
    case 'vibrant':
      parts.push('eq=saturation=1.24:contrast=1.06:brightness=0.01');
      break;
    default:
      break;
  }

  if (tuning) {
    const b =
      typeof tuning.brightness === 'number' && Number.isFinite(tuning.brightness)
        ? Math.min(0.35, Math.max(-0.35, tuning.brightness))
        : 0;
    const c =
      typeof tuning.contrast === 'number' && Number.isFinite(tuning.contrast)
        ? Math.min(1.5, Math.max(0.65, tuning.contrast))
        : 1;
    const s =
      typeof tuning.saturation === 'number' && Number.isFinite(tuning.saturation)
        ? Math.min(1.8, Math.max(0, tuning.saturation))
        : 1;
    if (Math.abs(b) >= 0.01 || Math.abs(c - 1) >= 0.01 || Math.abs(s - 1) >= 0.01) {
      parts.push(`eq=brightness=${b.toFixed(2)}:contrast=${c.toFixed(2)}:saturation=${s.toFixed(2)}`);
    }
  }

  return parts.length > 0 ? parts.join(',') : null;
}

interface TimedAssPhrase {
  start: number;
  end: number;
  wrapped: string;
}

function buildSyncedPhraseTimings(params: {
  scriptText: string;
  durationSec: number;
  segments?: ReelSubtitleSegment[];
  bengaliFont: string;
  latinFont: string;
  wrapChars: number;
}): TimedAssPhrase[] {
  const results: TimedAssPhrase[] = [];
  const segments: ReelSubtitleSegment[] =
    params.segments && params.segments.length > 0
      ? params.segments.filter((s) => s.text.trim() && s.endSec > s.startSec)
      : [{ text: params.scriptText, startSec: 0, endSec: params.durationSec }];

  for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
    const seg = segments[segIdx];
    const phrases = splitCaptionPhrasesWeighted(seg.text);
    if (phrases.length === 0) continue;

    const segStart = Math.max(0, seg.startSec + (segIdx === 0 ? 0.04 : 0));
    const segEnd = Math.max(segStart + 0.3, seg.endSec - 0.04);
    const segSpan = segEnd - segStart;
    const totalWeight = phrases.reduce((acc, p) => acc + p.weight, 0) || 1;

    let cursor = segStart;
    for (let i = 0; i < phrases.length; i += 1) {
      const phrase = phrases[i];
      const phraseDur = (segSpan * phrase.weight) / totalWeight;
      const start = cursor;
      const end = i === phrases.length - 1 ? segEnd : Math.min(segEnd, cursor + phraseDur);
      cursor = end;

      const wrapped = wrapHeadlineLines(phrase.text, params.wrapChars, Number.POSITIVE_INFINITY)
        .map((line) => formatAssLineWithLanguageFonts(line, params.bengaliFont, params.latinFont))
        .join('\\N');
      results.push({ start, end, wrapped });
    }
  }
  return results;
}

function buildSyncedAssDialogues(params: {
  scriptText: string;
  durationSec: number;
  segments?: ReelSubtitleSegment[];
  bengaliFont: string;
  latinFont: string;
  wrapChars: number;
  styleName: string;
}): string[] {
  return buildSyncedPhraseTimings(params).map(
    (p) =>
      `Dialogue: 0,${formatAssTimestamp(p.start)},${formatAssTimestamp(p.end)},${params.styleName},,0,0,0,,${p.wrapped}`,
  );
}

function resolveAssPalette(styleMode: string, pillOutline = 15): {
  primaryColor: string;
  outlineColor: string;
  backColor: string;
  borderStyle: number;
  outline: number;
  shadow: number;
} {
  if (styleMode === 'outline') {
    return {
      primaryColor: '&H00FFFFFF',
      outlineColor: '&H0020110B',
      backColor: '&HA020110B',
      borderStyle: 1,
      outline: 4.8,
      shadow: 2.3,
    };
  }
  if (styleMode === 'yellow') {
    return {
      primaryColor: '&H001AE5FF',
      outlineColor: '&H0020110B',
      backColor: '&HD820110B',
      borderStyle: 3,
      outline: pillOutline,
      shadow: 0,
    };
  }
  if (styleMode === 'ocean') {
    return {
      primaryColor: '&H00FEF2E0',
      outlineColor: '&H00482D0C',
      backColor: '&HD4482D0C',
      borderStyle: 3,
      outline: pillOutline,
      shadow: 0,
    };
  }
  if (styleMode === 'gold') {
    return {
      primaryColor: '&H004DD3FC',
      outlineColor: '&H003A1B09',
      backColor: '&HD83A1B09',
      borderStyle: 3,
      outline: pillOutline,
      shadow: 0,
    };
  }
  return {
    primaryColor: '&H00FFFFFF',
    outlineColor: '&H0020110B',
    backColor: '&HC820110B',
    borderStyle: 3,
    outline: pillOutline,
    shadow: 0,
  };
}

/**
 * Builds an ASS file for 1080x1920 Reels containing synced voice captions (`ReelCaption`)
 * and optional persistent/intro top hook headline (`TopHook`) with HarfBuzz Bengali shaping.
 */
export function buildReelAssContent(params: {
  scriptText: string;
  durationSec: number;
  bengaliFont: string;
  latinFont: string;
  layoutPreset?: ReelCharacterLayoutPreset;
  hasSceneVisuals?: boolean;
  subtitleOptions?: ReelSubtitleOptions;
  hookOverlay?: ReelHookOverlayOptions;
}): string {
  const subsEnabled = params.subtitleOptions?.enabled !== false;
  const dialogues: string[] = subsEnabled
    ? buildSyncedAssDialogues({
        scriptText: params.scriptText,
        durationSec: params.durationSec,
        segments: params.subtitleOptions?.segments,
        bengaliFont: params.bengaliFont,
        latinFont: params.latinFont,
        wrapChars: 19,
        styleName: 'ReelCaption',
      })
    : [];

  const hookText = stripEmojisAndHashtags(params.hookOverlay?.text || '');
  let hookStyleLine = '';
  if (hookText) {
    const hookMode = params.hookOverlay?.durationMode || 'full';
    const hookStyle = params.hookOverlay?.style || 'banner';
    const hookEnd = hookMode === 'intro' ? Math.min(params.durationSec, 4.2) : params.durationSec;

    let hPrimary = '&H00FFFFFF';
    let hOutline = '&H00D72D43';
    let hBack = '&HE6D72D43';
    let hBorder = 3;
    let hOutlineW = 16;
    let hShadow = 0;
    if (hookStyle === 'pill') {
      hPrimary = '&H001AE5FF';
      hOutline = '&H000B1120';
      hBack = '&HD80B1120';
    } else if (hookStyle === 'bold') {
      hPrimary = '&H00FFFFFF';
      hOutline = '&H00000000';
      hBack = '&HA0000000';
      hBorder = 1;
      hOutlineW = 5.5;
      hShadow = 2.4;
    }

    hookStyleLine = `Style: TopHook,${params.bengaliFont},64,${hPrimary},&H000000FF,${hOutline},${hBack},-1,0,0,0,100,100,0,0,${hBorder},${hOutlineW},${hShadow},8,72,72,115,1`;
    const wrappedHook = wrapHeadlineLines(hookText, 24, 3)
      .map((line) => formatAssLineWithLanguageFonts(line, params.bengaliFont, params.latinFont))
      .join('\\N');
    dialogues.push(
      `Dialogue: 1,${formatAssTimestamp(0)},${formatAssTimestamp(hookEnd)},TopHook,,0,0,0,,${wrappedHook}`,
    );
  }

  if (dialogues.length === 0) {
    return '';
  }

  const sizeMode = params.subtitleOptions?.size || 'large';
  const positionMode = params.subtitleOptions?.position || 'bottom';
  const styleMode = params.subtitleOptions?.style || 'pill';

  let fontSize = sizeMode === 'medium' ? 68 : 82;
  let alignment = positionMode === 'center' ? 5 : positionMode === 'top' ? 8 : 2;
  let marginV = positionMode === 'center' ? 0 : positionMode === 'top' ? 290 : 250;

  if (params.layoutPreset) {
    // Unified Character Stage: subtitles fixed cleanly in upper stage above centered finance illustration
    fontSize = sizeMode === 'medium' ? 72 : 84;
    alignment = 8;
    marginV = 290;
  } else if (positionMode === 'top') {
    fontSize = params.hasSceneVisuals ? (sizeMode === 'medium' ? 68 : 78) : sizeMode === 'medium' ? 72 : 86;
    marginV = params.hasSceneVisuals ? 290 : 560;
  }

  const explicitFontPx =
    typeof params.subtitleOptions?.fontSizePx === 'number' &&
    Number.isFinite(params.subtitleOptions.fontSizePx)
      ? Math.round(Math.min(108, Math.max(46, params.subtitleOptions.fontSizePx)))
      : 0;
  if (explicitFontPx > 0) {
    fontSize = explicitFontPx;
  }

  const palette = resolveAssPalette(styleMode, 15);

  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 1',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: ReelCaption,${params.bengaliFont},${fontSize},${palette.primaryColor},&H000000FF,${palette.outlineColor},${palette.backColor},-1,0,0,0,100,100,0,0,${palette.borderStyle},${palette.outline},${palette.shadow},${alignment},68,68,${marginV},1`,
    ...(hookStyleLine ? [hookStyleLine] : []),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...dialogues,
    '',
  ].join('\n');
}

function buildLongVideoAssHeader(params: {
  bengaliFont: string;
  subtitleStyle: LongVideoSubtitleStyle;
  resolution: LongVideoResolution;
}): string[] {
  const is1080 = params.resolution === '1080p';
  const playResX = is1080 ? 1920 : 1280;
  const playResY = is1080 ? 1080 : 720;
  const fontSize = is1080 ? 54 : 36;
  const marginH = is1080 ? 140 : 92;
  const marginV = is1080 ? 56 : 38;
  const palette = resolveAssPalette(params.subtitleStyle, is1080 ? 13 : 9);

  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    'WrapStyle: 1',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: LongCaption,${params.bengaliFont},${fontSize},${palette.primaryColor},&H000000FF,${palette.outlineColor},${palette.backColor},-1,0,0,0,100,100,0,0,${palette.borderStyle},${palette.outline},${palette.shadow},2,${marginH},${marginH},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
}

export function buildLongVideoAssContent(params: {
  scriptText: string;
  durationSec: number;
  bengaliFont: string;
  latinFont: string;
  subtitleStyle?: LongVideoSubtitleStyle;
  resolution?: LongVideoResolution;
  segments?: ReelSubtitleSegment[];
}): string {
  const styleMode = params.subtitleStyle || 'pill';
  if (styleMode === 'none') {
    return '';
  }

  const dialogues = buildSyncedAssDialogues({
    scriptText: params.scriptText,
    durationSec: params.durationSec,
    segments: params.segments,
    bengaliFont: params.bengaliFont,
    latinFont: params.latinFont,
    wrapChars: 38,
    styleName: 'LongCaption',
  });
  if (dialogues.length === 0) {
    return '';
  }

  return [
    ...buildLongVideoAssHeader({
      bengaliFont: params.bengaliFont,
      subtitleStyle: styleMode,
      resolution: params.resolution || '720p',
    }),
    ...dialogues,
    '',
  ].join('\n');
}

function buildLongVideoClipAssWindow(params: {
  phrases: TimedAssPhrase[];
  windowStartSec: number;
  windowEndSec: number;
  bengaliFont: string;
  subtitleStyle: LongVideoSubtitleStyle;
  resolution: LongVideoResolution;
}): string {
  const clipDuration = Math.max(0.1, params.windowEndSec - params.windowStartSec);
  const dialogues: string[] = [];
  for (const p of params.phrases) {
    if (p.end <= params.windowStartSec || p.start >= params.windowEndSec) continue;
    const localStart = Math.max(0, p.start - params.windowStartSec);
    const localEnd = Math.min(clipDuration, p.end - params.windowStartSec);
    if (localEnd - localStart < 0.06) continue;
    dialogues.push(
      `Dialogue: 0,${formatAssTimestamp(localStart)},${formatAssTimestamp(localEnd)},LongCaption,,0,0,0,,${p.wrapped}`,
    );
  }
  if (dialogues.length === 0) return '';

  return [
    ...buildLongVideoAssHeader({
      bengaliFont: params.bengaliFont,
      subtitleStyle: params.subtitleStyle,
      resolution: params.resolution,
    }),
    ...dialogues,
    '',
  ].join('\n');
}

function buildAssFilterExpr(assPath: string): string {
  const escapedAss = escapeFfmpegFilterPath(assPath);
  const bundledFontsDir = path.resolve(process.cwd(), 'assets', 'fonts');
  return existsSync(bundledFontsDir)
    ? `ass='${escapedAss}':fontsdir='${escapeFfmpegFilterPath(bundledFontsDir)}'`
    : `ass='${escapedAss}'`;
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

function buildLongVideoKenBurnsFilter(
  sceneIndex: number,
  totalFrames: number,
  fps: number,
  resolution: LongVideoResolution,
): string {
  const den = Math.max(1, totalFrames - 1);
  const mode = sceneIndex % 6;
  let zExpr = `1.00+0.12*on/${den}`;
  let xExpr = 'iw/2-(iw/zoom/2)';
  let yExpr = 'ih/2-(ih/zoom/2)';

  switch (mode) {
    case 0: // Zoom in smoothly toward center
      zExpr = `1.00+0.12*on/${den}`;
      break;
    case 1: // Pan left -> right
      zExpr = '1.12';
      xExpr = `(iw-iw/zoom)*(on/${den})`;
      break;
    case 2: // Zoom out smoothly from 1.12 -> 1.00
      zExpr = `1.12-0.12*on/${den}`;
      break;
    case 3: // Pan right -> left
      zExpr = '1.12';
      xExpr = `(iw-iw/zoom)*(1-on/${den})`;
      break;
    case 4: // Gentle rise (bottom -> top) + subtle zoom in
      zExpr = `1.08+0.05*on/${den}`;
      yExpr = `(ih-ih/zoom)*(1-on/${den})`;
      break;
    case 5: // Gentle tilt down (top -> bottom) + subtle zoom out
      zExpr = `1.13-0.05*on/${den}`;
      yExpr = `(ih-ih/zoom)*(on/${den})`;
      break;
    default:
      break;
  }

  const is1080 = resolution === '1080p';
  const preW = is1080 ? 2560 : 1600;
  const preH = is1080 ? 1440 : 900;
  const outW = is1080 ? 1920 : 1280;
  const outH = is1080 ? 1080 : 720;

  return `scale=${preW}:${preH}:force_original_aspect_ratio=increase,crop=${preW}:${preH},setsar=1,zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${totalFrames}:s=${outW}x${outH}:fps=${fps},format=yuv420p`;
}

/**
 * Renders a horizontal 16:9 (720p or 1080p) multi-scene `.mp4` Long Video in a single encode pass
 * (Ken Burns motion + synced Bengali subtitles per clip, then `-c:v copy` mux) with zero silent tail.
 */
export async function renderLongVideo(params: {
  scenes: Array<{ imagePath: string; durationSec: number }>;
  audioPath: string;
  outputPath: string;
  tempDir: string;
  scriptText?: string;
  subtitleStyle?: LongVideoSubtitleStyle;
  resolution?: LongVideoResolution;
  subtitleSegments?: ReelSubtitleSegment[];
}): Promise<string> {
  if (params.scenes.length === 0) {
    throw new Error('At least one scene is required to render a Long Video');
  }

  const fps = 24;
  const resolution: LongVideoResolution = params.resolution === '1080p' ? '1080p' : '720p';
  const subtitleStyle: LongVideoSubtitleStyle = params.subtitleStyle || 'pill';
  const audioDuration = await getAudioDurationSec(params.audioPath);
  const totalPlanned = params.scenes.reduce(
    (sum, s) => sum + Math.max(1, s.durationSec),
    0,
  );
  const scaleFactor = totalPlanned > 0 ? audioDuration / totalPlanned : 1;

  // Compute exact frame counts and [startSec, endSec] windows so clips & subtitles lock 1:1 to audio
  const totalFramesTarget = Math.max(fps, Math.round(audioDuration * fps));
  let allocatedFrames = 0;
  let cursorSec = 0;
  const sceneSchedule = params.scenes.map((scene, idx) => {
    const rawFrames =
      idx === params.scenes.length - 1
        ? Math.max(fps, totalFramesTarget - allocatedFrames)
        : Math.max(
            fps,
            Math.min(
              Math.max(fps, Math.round(Math.max(1, scene.durationSec) * scaleFactor * fps)),
              Math.max(fps, totalFramesTarget - allocatedFrames - (params.scenes.length - 1 - idx) * fps),
            ),
          );
    allocatedFrames += rawFrames;
    const durSec = rawFrames / fps;
    const windowStartSec = cursorSec;
    const windowEndSec = windowStartSec + durSec;
    cursorSec = windowEndSec;
    return {
      imagePath: scene.imagePath,
      frames: rawFrames,
      durSec,
      windowStartSec,
      windowEndSec,
    };
  });

  const fonts = await getActiveOverlayFonts();
  const hasSubsSource =
    subtitleStyle !== 'none' &&
    Boolean(
      params.scriptText?.trim() ||
        (params.subtitleSegments && params.subtitleSegments.length > 0),
    );
  const phraseTimings = hasSubsSource
    ? buildSyncedPhraseTimings({
        scriptText: params.scriptText || '',
        durationSec: audioDuration,
        segments: params.subtitleSegments,
        bengaliFont: fonts.bengaliFont,
        latinFont: fonts.englishFont,
        wrapChars: 38,
      })
    : [];

  // Single-pass clip encode: Ken Burns motion + per-clip shifted ASS subtitle burn
  const clipPaths: string[] = new Array(sceneSchedule.length);
  let nextClipIdx = 0;
  const workers = Math.min(3, sceneSchedule.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextClipIdx < sceneSchedule.length) {
        const idx = nextClipIdx;
        nextClipIdx += 1;
        const sc = sceneSchedule[idx];
        const clipPath = path.join(params.tempDir, `long-clip-${idx}.mp4`);
        const clipAssPath = path.join(params.tempDir, `long-clip-sub-${idx}.ass`);
        const baseVf = buildLongVideoKenBurnsFilter(idx, sc.frames, fps, resolution);
        const clipAssText =
          phraseTimings.length > 0
            ? buildLongVideoClipAssWindow({
                phrases: phraseTimings,
                windowStartSec: sc.windowStartSec,
                windowEndSec: sc.windowEndSec,
                bengaliFont: fonts.bengaliFont,
                subtitleStyle,
                resolution,
              })
            : '';

        let vf = baseVf;
        if (clipAssText) {
          await fs.writeFile(clipAssPath, clipAssText, 'utf8');
          vf = `${baseVf},${buildAssFilterExpr(clipAssPath)}`;
        }

        try {
          await runFfmpeg([
            '-y',
            '-i',
            sc.imagePath,
            '-vf',
            vf,
            '-t',
            sc.durSec.toFixed(3),
            '-r',
            String(fps),
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '21',
            '-pix_fmt',
            'yuv420p',
            '-video_track_timescale',
            '24000',
            '-an',
            clipPath,
          ]);
        } finally {
          if (clipAssText) {
            await fs.rm(clipAssPath, { force: true }).catch(() => undefined);
          }
        }
        clipPaths[idx] = clipPath;
      }
    }),
  );

  const concatClipsPath = path.join(params.tempDir, 'long-clips.txt');
  const concatLines = clipPaths.map(
    (p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`,
  );
  await fs.writeFile(concatClipsPath, concatLines.join('\n'), 'utf8');

  await fs.mkdir(path.dirname(params.outputPath), { recursive: true });
  const durStr = audioDuration.toFixed(3);

  // Instant zero-reencode video stream concat + AAC audio mux
  await runFfmpeg([
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    concatClipsPath,
    '-i',
    params.audioPath,
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    '-t',
    durStr,
    '-shortest',
    params.outputPath,
  ]);

  return params.outputPath;
}

async function getImageDimensions(imagePath: string): Promise<{ width: number; height: number }> {
  try {
    const ffprobe = resolveFfprobeBinary();
    const { stdout } = await execFileAsync(ffprobe, [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=s=x:p=0',
      imagePath,
    ]);
    const [wStr, hStr] = stdout.trim().split('x');
    const width = Number.parseInt(wStr || '', 10);
    const height = Number.parseInt(hStr || '', 10);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
  } catch {
    // Fallback to default square canvas
  }
  return { width: 1024, height: 1024 };
}

export function sanitizeHeadlineForOverlay(raw: string): string {
  const cleaned = stripEmojisAndHashtags(raw);

  if (cleaned.length <= 72) {
    return cleaned;
  }

  const clipped = cleaned.slice(0, 72);
  const lastSpace = clipped.lastIndexOf(' ');
  return (lastSpace > 24 ? clipped.slice(0, lastSpace) : clipped).trim();
}

function wrapHeadlineLines(
  text: string,
  maxCharsPerLine = 26,
  maxLines = 3,
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxCharsPerLine || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
      if (lines.length >= maxLines - 1) {
        break;
      }
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines;
}

function escapeAssText(line: string): string {
  return line.replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}');
}

const LATIN_RUN_RE =
  /([A-Za-z0-9]+(?:[A-Za-z0-9.,:%/+\-&()'" ]*[A-Za-z0-9%])?)/g;

/**
 * Formats an ASS dialogue line so Bengali script renders in `bengaliFont` (Hind Siliguri)
 * while ASCII English words and numbers switch cleanly to `latinFont` (Calibri / Carlito).
 */
export function formatAssLineWithLanguageFonts(
  line: string,
  bengaliFont: string,
  latinFont: string,
): string {
  if (!line) return '';
  let out = '';
  let lastIndex = 0;

  for (const match of line.matchAll(LATIN_RUN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out += escapeAssText(line.slice(lastIndex, idx));
    }
    const latinChunk = match[0];
    out += `{\\fn${latinFont}}${escapeAssText(latinChunk)}{\\fn${bengaliFont}}`;
    lastIndex = idx + latinChunk.length;
  }

  if (lastIndex < line.length) {
    out += escapeAssText(line.slice(lastIndex));
  }

  return out;
}

interface HeadlineOverlayTheme {
  id: string;
  position: 'bottom' | 'top';
  layout: 'full-band' | 'floating-card' | 'boxless';
  bandColor: string;
  accentColor: string;
  assPrimaryColor: string;
  assOutlineColor: string;
  outlineWidth: number;
  shadowDepth: number;
}

const HEADLINE_OVERLAY_THEMES: readonly HeadlineOverlayTheme[] = [
  {
    id: 'floating-white-indigo',
    position: 'bottom',
    layout: 'floating-card',
    bandColor: '#FFFFFF@0.95',
    accentColor: '#4F39F6@1.0',
    assPrimaryColor: '&H002A170F',
    assOutlineColor: '&H00FFFFFF',
    outlineWidth: 1.0,
    shadowDepth: 0,
  },
  {
    id: 'boxless-white-clean',
    position: 'bottom',
    layout: 'boxless',
    bandColor: '',
    accentColor: '',
    assPrimaryColor: '&H00FFFFFF',
    assOutlineColor: '&H00000000',
    outlineWidth: 4.4,
    shadowDepth: 2.8,
  },
  {
    id: 'floating-gold-crimson',
    position: 'bottom',
    layout: 'floating-card',
    bandColor: '#FACC15@0.95',
    accentColor: '#DC2626@1.0',
    assPrimaryColor: '&H000B0909',
    assOutlineColor: '&H0015CCFA',
    outlineWidth: 1.0,
    shadowDepth: 0,
  },
  {
    id: 'top-white-crimson',
    position: 'top',
    layout: 'full-band',
    bandColor: '#FFFFFF@0.96',
    accentColor: '#DC2626@1.0',
    assPrimaryColor: '&H002A170F',
    assOutlineColor: '&H00FFFFFF',
    outlineWidth: 1.0,
    shadowDepth: 0,
  },
  {
    id: 'floating-crimson-news',
    position: 'bottom',
    layout: 'floating-card',
    bandColor: '#DC2626@0.94',
    accentColor: '#FACC15@1.0',
    assPrimaryColor: '&H00FFFFFF',
    assOutlineColor: '&H001D1DE1',
    outlineWidth: 1.4,
    shadowDepth: 1.0,
  },
  {
    id: 'boxless-gold-editorial',
    position: 'bottom',
    layout: 'boxless',
    bandColor: '',
    accentColor: '',
    assPrimaryColor: '&H0015CCFA',
    assOutlineColor: '&H00000000',
    outlineWidth: 4.4,
    shadowDepth: 2.8,
  },
  {
    id: 'floating-emerald-card',
    position: 'bottom',
    layout: 'floating-card',
    bandColor: '#064E3B@0.93',
    accentColor: '#34D399@1.0',
    assPrimaryColor: '&H00FFFFFF',
    assOutlineColor: '&H003B4E06',
    outlineWidth: 1.4,
    shadowDepth: 1.0,
  },
  {
    id: 'floating-slate-sky',
    position: 'bottom',
    layout: 'floating-card',
    bandColor: '#0F172A@0.92',
    accentColor: '#38BDF8@1.0',
    assPrimaryColor: '&H00FFFFFF',
    assOutlineColor: '&H002A170F',
    outlineWidth: 1.4,
    shadowDepth: 1.0,
  },
];

let lastOverlayThemeIndex = -1;

function pickNextOverlayTheme(): HeadlineOverlayTheme {
  const candidates = HEADLINE_OVERLAY_THEMES.map((_, idx) => idx).filter(
    (idx) => idx !== lastOverlayThemeIndex,
  );
  const chosen =
    candidates[crypto.randomInt(0, candidates.length)] ?? 0;
  lastOverlayThemeIndex = chosen;
  return HEADLINE_OVERLAY_THEMES[chosen];
}

/**
 * Overlays a crisp HarfBuzz-shaped headline banner (Bengali in Hind Siliguri,
 * English/numbers in Calibri / Carlito) onto a generated image at zero extra API cost,
 * rotating across white floating cards, crimson/gold badges, slim top headers,
 * and boxless outlined typography so consecutive posts never look uniform.
 */
export async function renderImageWithHeadlineOverlay(params: {
  imagePath: string;
  headline: string;
  outputPath: string;
  tempDir: string;
}): Promise<boolean> {
  const cleanHeadline = sanitizeHeadlineForOverlay(params.headline);
  if (!cleanHeadline) {
    return false;
  }

  const { width, height } = await getImageDimensions(params.imagePath);
  const maxChars = width >= 1200 ? 28 : width <= 800 ? 18 : 22;
  const lines = wrapHeadlineLines(cleanHeadline, maxChars);
  if (lines.length === 0) {
    return false;
  }

  const theme = pickNextOverlayTheme();
  const accentH = Math.max(4, Math.round(height * 0.005));
  const textX = Math.round(width / 2);
  const filterParts: string[] = [];
  let textY = Math.round(height * 0.86);

  if (theme.layout === 'full-band') {
    const bannerRatio = lines.length >= 3 ? 0.21 : 0.17;
    const isTop = theme.position === 'top';
    const bannerY = isTop ? 0 : Math.round(height * (1 - bannerRatio));
    const bannerH = isTop ? Math.round(height * bannerRatio) : height - bannerY;
    const accentY = isTop ? bannerH - accentH : bannerY;
    textY = isTop
      ? Math.round((bannerH - accentH) / 2)
      : bannerY + Math.round(bannerH / 2);
    filterParts.push(
      `drawbox=x=0:y=${bannerY}:w=iw:h=${bannerH}:color=${theme.bandColor}:t=fill`,
      `drawbox=x=0:y=${accentY}:w=iw:h=${accentH}:color=${theme.accentColor}:t=fill`,
    );
  } else if (theme.layout === 'floating-card') {
    const cardMarginX = Math.max(24, Math.round(width * 0.055));
    const cardGapBottom = Math.max(20, Math.round(height * 0.04));
    const cardH = Math.round(height * (lines.length >= 3 ? 0.22 : 0.17));
    const cardW = width - cardMarginX * 2;
    const cardY = Math.max(0, height - cardGapBottom - cardH);
    const leftStripeW = Math.max(6, Math.round(width * 0.01));
    textY = cardY + Math.round(cardH / 2);
    filterParts.push(
      `drawbox=x=${cardMarginX}:y=${cardY}:w=${cardW}:h=${cardH}:color=${theme.bandColor}:t=fill`,
      `drawbox=x=${cardMarginX}:y=${cardY}:w=${leftStripeW}:h=${cardH}:color=${theme.accentColor}:t=fill`,
    );
  }

  const baseFont = lines.length >= 3 ? 58 : lines.length === 2 ? 72 : 86;
  const marginX =
    theme.layout === 'floating-card'
      ? Math.max(48, Math.round(width * 0.075))
      : Math.max(36, Math.round(width * 0.05));
  const longestLineChars = Math.max(...lines.map((line) => line.length));
  const availableTextWidth = Math.max(240, width - marginX * 2);
  const maxFontByWidth = Math.max(
    38,
    Math.floor(availableTextWidth / Math.max(10, longestLineChars * 0.49)),
  );
  const fontSize = Math.max(
    38,
    Math.min(Math.round(baseFont * (width / 1024)), maxFontByWidth),
  );

  const overlayFonts = await getActiveOverlayFonts();
  const bengaliFont = overlayFonts.bengaliFont;
  const latinFont = overlayFonts.englishFont;

  const assText = lines
    .map((line) => formatAssLineWithLanguageFonts(line, bengaliFont, latinFont))
    .join('\\N');
  const assContent = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 1',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Headline,${bengaliFont},${fontSize},${theme.assPrimaryColor},&H000000FF,${theme.assOutlineColor},&H80000000,-1,0,0,0,100,100,0,0,1,${theme.outlineWidth},${theme.shadowDepth},5,${marginX},${marginX},24,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    `Dialogue: 0,0:00:00.00,0:00:05.00,Headline,,0,0,0,,{\\pos(${textX},${textY})\\an5}${assText}`,
    '',
  ].join('\n');

  const assPath = path.join(params.tempDir, `headline-${Date.now()}.ass`);
  await fs.mkdir(params.tempDir, { recursive: true });
  await fs.mkdir(path.dirname(params.outputPath), { recursive: true });
  await fs.writeFile(assPath, assContent, 'utf8');

  try {
    const assFilter = buildAssFilterExpr(assPath);
    const vf = [...filterParts, assFilter].join(',');

    await runFfmpeg([
      '-y',
      '-i',
      params.imagePath,
      '-vf',
      vf,
      '-frames:v',
      '1',
      '-update',
      '1',
      params.outputPath,
    ]);
    return true;
  } finally {
    await fs.rm(assPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Cleans a user's recorded voice audio using FFmpeg highpass/afftdn noise reduction,
 * dead-air silence compression, and EBU R128 loudnorm, saving a clean MP3 file.
 */
export async function cleanRecordedVoiceAudio(params: {
  inputPath: string;
  outputPath: string;
}): Promise<{ outputPath: string; durationSec: number }> {
  await fs.mkdir(path.dirname(params.outputPath), { recursive: true });
  const primaryFilter =
    'highpass=f=80,lowpass=f=12000,afftdn=nf=-22,silenceremove=stop_periods=-1:stop_duration=0.45:stop_threshold=-38dB,loudnorm=I=-16:TP=-1.5:LRA=11';
  const fallbackFilter =
    'highpass=f=80,lowpass=f=12000,silenceremove=stop_periods=-1:stop_duration=0.45:stop_threshold=-38dB,loudnorm';

  try {
    await runFfmpeg([
      '-y',
      '-i',
      params.inputPath,
      '-af',
      primaryFilter,
      '-vn',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '128k',
      params.outputPath,
    ]);
  } catch {
    await runFfmpeg([
      '-y',
      '-i',
      params.inputPath,
      '-af',
      fallbackFilter,
      '-vn',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '128k',
      params.outputPath,
    ]);
  }

  const durationSec = await getAudioDurationSec(params.outputPath);
  return { outputPath: params.outputPath, durationSec };
}

export async function probeVideoClipDurationSec(videoPath: string): Promise<number> {
  const ffprobe = resolveFfprobeBinary();
  const { stdout } = await execFileAsync(ffprobe, [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    videoPath,
  ]);
  const parsed = Number.parseFloat(stdout.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export interface HybridSceneClipSpec {
  kind: 'image' | 'video';
  filePath: string;
  durationSec: number;
  containCard?: boolean;
}

const XFADE_TRANSITIONS = ['fade', 'smoothleft', 'wipeleft', 'dissolve', 'fadeblack'] as const;

export interface Character3dRenderSpec {
  characterId?: Character3dId;
  sceneStates: Array<{
    characterId?: Character3dId;
    emotion: Character3dEmotion;
    framing: Character3dFraming;
    side?: Character3dSide;
    headline?: string;
    subtext?: string;
    narration?: string;
  }>;
}

/**
 * Generates a clean, crisp dark studio backdrop PNG (no off-topic text/icons)
 * when a 3D presenter Reel covers non-finance topics without AI images.
 */
export async function generateNeutralStudioBackdropPng(
  filePath: string,
  variantIndex = 0,
): Promise<string> {
  const w = 720;
  const h = 1280;
  const palettes: Array<[number, number, number, number, number, number]> = [
    [15, 23, 42, 49, 46, 129],   // Deep Slate -> Royal Indigo
    [6, 40, 38, 13, 100, 92],    // Deep Pine -> Teal
    [30, 27, 75, 88, 28, 135],   // Midnight Indigo -> Violet
    [36, 22, 14, 120, 53, 15],   // Warm Obsidian -> Amber
  ];
  const [r1, g1, b1, r2, g2, b2] = palettes[Math.abs(variantIndex) % palettes.length];
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowBytes = w * 4 + 1;
  const raw = Buffer.alloc(rowBytes * h);

  for (let y = 0; y < h; y += 1) {
    const ty = y / h;
    const rowOff = y * rowBytes;
    raw[rowOff] = 0;
    const gridY = y % 72 === 0;
    for (let x = 0; x < w; x += 1) {
      const tx = x / w;
      const radial = Math.max(0, 1 - Math.hypot(tx - 0.5, ty - 0.35) * 1.35);
      const blend = ty * 0.45 + radial * 0.55;
      const gridBoost = gridY || x % 72 === 0 ? 10 : 0;
      const pOff = rowOff + 1 + x * 4;
      raw[pOff] = Math.min(255, Math.round(r1 + (r2 - r1) * blend + gridBoost));
      raw[pOff + 1] = Math.min(255, Math.round(g1 + (g2 - g1) * blend + gridBoost));
      raw[pOff + 2] = Math.min(255, Math.round(b1 + (b2 - b1) * blend + gridBoost));
      raw[pOff + 3] = 255;
    }
  }

  const idat = zlib.deflateSync(raw, { level: 1 });
  const pngBuf = Buffer.concat([
    sig,
    writePngChunk('IHDR', ihdr),
    writePngChunk('IDAT', idat),
    writePngChunk('IEND', Buffer.alloc(0)),
  ]);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, pngBuf);
  return filePath;
}

async function compositeCharacter3dAndAudioPass(params: {
  baseVideoPath: string;
  audioPath: string;
  outputPath: string;
  tempDir: string;
  aspectRatio: '9:16' | '16:9';
  dims: { width: number; height: number };
  fps: number;
  audioDuration: number;
  assPath: string;
  windows: Array<{
    startSec: number;
    endSec: number;
    characterId?: Character3dId;
    emotion: Character3dEmotion;
    framing: Character3dFraming;
    side?: Character3dSide;
    narration?: string;
  }>;
  characterId?: Character3dId;
}): Promise<string> {
  const durStr = params.audioDuration.toFixed(3);
  const concatRes = await buildCharacter3dConcatFile({
    characterId: params.characterId || 'mentor-3d',
    audioPath: params.audioPath,
    totalDurationSec: params.audioDuration,
    windows: params.windows,
    tempDir: params.tempDir,
    ffmpegBin: resolveFfmpegBinary(),
  });

  const stageExprs = params.windows
    .filter((w) => w.framing === 'stage')
    .map((w) => `between(t,${w.startSec.toFixed(3)},${w.endSec.toFixed(3)})`);
  const closeupExprs = params.windows
    .filter((w) => w.framing === 'closeup')
    .map((w) => `between(t,${w.startSec.toFixed(3)},${w.endSec.toFixed(3)})`);
  const pipLeftExprs = params.windows
    .filter((w) => w.framing === 'pip' && w.side === 'left')
    .map((w) => `between(t,${w.startSec.toFixed(3)},${w.endSec.toFixed(3)})`);
  const pipRightExprs = params.windows
    .filter((w) => w.framing === 'pip' && w.side !== 'left')
    .map((w) => `between(t,${w.startSec.toFixed(3)},${w.endSec.toFixed(3)})`);

  if (
    !concatRes ||
    (stageExprs.length === 0 &&
      closeupExprs.length === 0 &&
      pipLeftExprs.length === 0 &&
      pipRightExprs.length === 0)
  ) {
    if (params.assPath) {
      await runFfmpeg([
        '-y',
        '-i',
        params.baseVideoPath,
        '-i',
        params.audioPath,
        '-vf',
        buildAssFilterExpr(params.assPath),
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '21',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        '-t',
        durStr,
        '-shortest',
        params.outputPath,
      ]);
    } else {
      await runFfmpeg([
        '-y',
        '-i',
        params.baseVideoPath,
        '-i',
        params.audioPath,
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        '-t',
        durStr,
        '-shortest',
        params.outputPath,
      ]);
    }
    return params.outputPath;
  }

  const isVert = params.aspectRatio === '9:16';
  const stageW = isVert ? Math.round(params.dims.width * 0.56) : Math.round(params.dims.width * 0.34);
  const closeupW = isVert ? Math.round(params.dims.width * 0.86) : Math.round(params.dims.width * 0.46);
  const pipW = isVert ? Math.round(params.dims.width * 0.35) : Math.round(params.dims.width * 0.22);

  const slots: Array<{
    name: string;
    filter: string;
    xy: string;
    enableExpr: string;
  }> = [];
  if (stageExprs.length > 0) {
    slots.push({
      name: 'stage',
      filter: `scale=${stageW}:-1:flags=lanczos`,
      xy: isVert ? 'x=(W-w)/2:y=H-h-335' : 'x=W-w-56:y=H-h-36',
      enableExpr: stageExprs.join('+'),
    });
  }
  if (closeupExprs.length > 0) {
    slots.push({
      name: 'closeup',
      // Crop upper 72% (chest-to-head intimate close-up) for dramatic punchlines
      filter: `scale=${closeupW}:-1:flags=lanczos,crop=iw:trunc(ih*0.72):0:0`,
      xy: isVert ? 'x=(W-w)/2:y=H-h-330' : 'x=W-w-44:y=H-h-20',
      enableExpr: closeupExprs.join('+'),
    });
  }
  if (pipLeftExprs.length > 0) {
    slots.push({
      name: 'pipL',
      filter: `scale=${pipW}:-1:flags=lanczos`,
      xy: isVert ? 'x=28:y=H-h-345' : 'x=36:y=H-h-36',
      enableExpr: pipLeftExprs.join('+'),
    });
  }
  if (pipRightExprs.length > 0) {
    slots.push({
      name: 'pipR',
      filter: `scale=${pipW}:-1:flags=lanczos`,
      xy: isVert ? 'x=W-w-28:y=H-h-345' : 'x=W-w-36:y=H-h-36',
      enableExpr: pipRightExprs.join('+'),
    });
  }

  const filterParts: string[] = [];
  if (slots.length === 1) {
    const s = slots[0];
    filterParts.push(`[1:v]format=rgba,fps=${params.fps},${s.filter}[c_${s.name}]`);
  } else {
    const splitNames = slots.map((s) => `[csrc_${s.name}]`).join('');
    filterParts.push(`[1:v]format=rgba,fps=${params.fps},split=${slots.length}${splitNames}`);
    for (const s of slots) {
      filterParts.push(`[csrc_${s.name}]${s.filter}[c_${s.name}]`);
    }
  }

  let currentVideoPad = '[0:v]';
  for (let i = 0; i < slots.length; i += 1) {
    const s = slots[i];
    const outPad = `[v_slot_${i}]`;
    filterParts.push(
      `${currentVideoPad}[c_${s.name}]overlay=${s.xy}:eof_action=pass:enable='${s.enableExpr}'${outPad}`,
    );
    currentVideoPad = outPad;
  }

  // Dedicated Top & Bottom Dark Contrast Scrims + Animated Progress Bar (`[4:v]`)
  const scrimTopH = isVert ? 245 : 120;
  const scrimBotH = isVert ? 335 : 145;
  const barH = isVert ? 10 : 6;
  filterParts.push(
    `${currentVideoPad}drawbox=x=0:y=0:w=${params.dims.width}:h=${scrimTopH}:color=#050816@0.54:t=fill,` +
      `drawbox=x=0:y=${params.dims.height - scrimBotH}:w=${params.dims.width}:h=${scrimBotH}:color=#050816@0.78:t=fill[v_scrimmed]`,
  );
  const postBarPad = params.assPath ? '[v_barred]' : '[vout]';
  filterParts.push(
    `[v_scrimmed][4:v]overlay=x='-W+(W*min(1,t/${durStr}))':y=H-h:eof_action=pass${postBarPad}`,
  );
  currentVideoPad = postBarPad;

  if (params.assPath) {
    filterParts.push(`${currentVideoPad}${buildAssFilterExpr(params.assPath)}[vout]`);
  }

  // Pure FFmpeg studio audio mix: warm ambient pad ducked cleanly under voice + micro scene-cut chimes
  const cutTimes = params.windows
    .slice(1, 14)
    .map((w) => w.startSec)
    .filter((t) => t > 0.25 && t < params.audioDuration - 0.25);
  const chimeExpr =
    cutTimes.length > 0
      ? cutTimes
          .map(
            (tc) =>
              `if(between(t,${tc.toFixed(2)},${(tc + 0.16).toFixed(2)}),0.12*sin(2*PI*660*(t-${tc.toFixed(2)}))*exp(-16*(t-${tc.toFixed(2)})),0)`,
          )
          .join('+')
      : '0';
  const ambientExpr = `0.038*(sin(2*PI*130.81*t)+0.65*sin(2*PI*196.00*t)+0.45*sin(2*PI*261.63*t))+(${chimeExpr})`;

  filterParts.push(`[2:a]aresample=44100,asplit=2[voice_main][voice_sc]`);
  filterParts.push(`[3:a]lowpass=f=850[bed_lp]`);
  filterParts.push(
    `[bed_lp][voice_sc]sidechaincompress=threshold=0.035:ratio=5:attack=40:release=320[bed_ducked]`,
  );
  filterParts.push(`[voice_main][bed_ducked]amix=inputs=2:duration=first:normalize=0[aout]`);

  await runFfmpeg([
    '-y',
    '-i',
    params.baseVideoPath,
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    concatRes.concatPath,
    '-i',
    params.audioPath,
    '-f',
    'lavfi',
    '-t',
    durStr,
    '-i',
    `aevalsrc='${ambientExpr}':d=${durStr}:s=44100`,
    '-f',
    'lavfi',
    '-t',
    durStr,
    '-i',
    `color=c=#4F39F6:s=${params.dims.width}x${barH}:r=${params.fps}`,
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '21',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    '-t',
    durStr,
    params.outputPath,
  ]);

  return params.outputPath;
}

/**
 * Renders either vertical (9:16) Reel or horizontal (16:9) Long_Video from a mixed timeline
 * of AI/custom images and user B-roll video clips, applying Ken Burns motion, normalized scaling,
 * smooth `xfade` transitions, optional 3D presenter stage/PiP overlay, synced subtitles, and voice muxing.
 */
export async function renderHybridTimelineVideo(params: {
  scenes: HybridSceneClipSpec[];
  aspectRatio: '9:16' | '16:9';
  resolution?: LongVideoResolution;
  audioPath: string;
  outputPath: string;
  tempDir: string;
  scriptText?: string;
  subtitleStyle?: LongVideoSubtitleStyle;
  subtitleSegments?: ReelSubtitleSegment[];
  character3d?: Character3dRenderSpec;
}): Promise<string> {
  if (params.scenes.length === 0) {
    throw new Error('At least one visual scene is required to render video');
  }

  const fps = 24;
  const dims =
    params.aspectRatio === '9:16'
      ? { width: 1080, height: 1920 }
      : params.resolution === '1080p'
        ? { width: 1920, height: 1080 }
        : { width: 1280, height: 720 };

  const audioDuration = await getAudioDurationSec(params.audioPath);
  const totalPlanned = params.scenes.reduce((sum, s) => sum + Math.max(1.2, s.durationSec), 0) || audioDuration;
  const scaleFactor = totalPlanned > 0 ? audioDuration / totalPlanned : 1;

  const useXfade = params.scenes.length >= 2 && params.scenes.length <= 12;
  const xfadeDur = useXfade ? 0.35 : 0;

  let cursor = 0;
  const schedule = params.scenes.map((sc, idx) => {
    const targetDur = Math.max(1.5, Math.max(1.2, sc.durationSec) * scaleFactor);
    const startSec = cursor;
    cursor += targetDur;
    const endSec = idx === params.scenes.length - 1 ? audioDuration : cursor;
    const encodeDur =
      useXfade && idx < params.scenes.length - 1 ? targetDur + xfadeDur : Math.max(1.5, endSec - startSec);
    return {
      ...sc,
      encodeDur,
      displayDur: Math.max(1.5, endSec - startSec),
      startSec,
      endSec,
    };
  });

  const clipPaths: string[] = [];
  for (let idx = 0; idx < schedule.length; idx += 1) {
    const sc = schedule[idx];
    const clipPath = path.join(params.tempDir, `hybrid-clip-${idx}.mp4`);
    if (sc.kind === 'video') {
      await runFfmpeg([
        '-y',
        '-stream_loop',
        '-1',
        '-i',
        sc.filePath,
        '-t',
        sc.encodeDur.toFixed(3),
        '-vf',
        `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=increase,crop=${dims.width}:${dims.height},setsar=1,fps=${fps},format=yuv420p`,
        '-r',
        String(fps),
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '21',
        '-an',
        clipPath,
      ]);
    } else {
      const frames = Math.max(fps, Math.round(sc.encodeDur * fps));
      const zoomExpr =
        idx % 2 === 0
          ? `min(zoom+0.0012,1.16)`
          : `if(lte(zoom,1.0),1.16,max(1.001,zoom-0.0012))`;
      const vf = sc.containCard
        ? `scale=${Math.round(dims.width * 0.88)}:${Math.round(dims.height * 0.56)}:force_original_aspect_ratio=decrease,pad=${dims.width}:${dims.height}:(ow-iw)/2:${params.aspectRatio === '9:16' ? '320' : '(oh-ih)/2'}:color=#0F172A,setsar=1,scale=${dims.width * 2}:${dims.height * 2},zoompan=z='min(zoom+0.0008,1.08)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${dims.width}x${dims.height}:fps=${fps},format=yuv420p`
        : `scale=${dims.width * 2}:${dims.height * 2}:force_original_aspect_ratio=increase,crop=${dims.width * 2}:${dims.height * 2},zoompan=z='${zoomExpr}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${dims.width}x${dims.height}:fps=${fps},format=yuv420p`;
      await runFfmpeg([
        '-y',
        '-i',
        sc.filePath,
        '-vf',
        vf,
        '-t',
        sc.encodeDur.toFixed(3),
        '-r',
        String(fps),
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '21',
        '-an',
        clipPath,
      ]);
    }
    clipPaths.push(clipPath);
  }

  const fonts = await getActiveOverlayFonts();
  const subtitleStyle = params.subtitleStyle || 'pill';
  const hasSubsSource =
    subtitleStyle !== 'none' &&
    Boolean(params.scriptText?.trim() || (params.subtitleSegments && params.subtitleSegments.length > 0));

  let assPath = '';
  const has3d = Boolean(params.character3d && params.character3d.sceneStates.length > 0);
  if (hasSubsSource) {
    let assText =
      params.aspectRatio === '9:16'
        ? buildReelAssContent({
            scriptText: params.scriptText || '',
            durationSec: audioDuration,
            bengaliFont: fonts.bengaliFont,
            latinFont: fonts.englishFont,
            subtitleOptions: {
              style: subtitleStyle === 'yellow' ? 'yellow' : subtitleStyle === 'outline' ? 'outline' : 'pill',
              segments: params.subtitleSegments,
            },
          })
        : buildLongVideoAssContent({
            scriptText: params.scriptText || '',
            durationSec: audioDuration,
            bengaliFont: fonts.bengaliFont,
            latinFont: fonts.englishFont,
            subtitleStyle,
            resolution: params.resolution || '720p',
            segments: params.subtitleSegments,
          });

    if (has3d && params.character3d) {
      if (params.aspectRatio === '9:16') {
        // Keep bottom ReelCaption inside the bottom 335px dark scrim safely below the character
        assText = assText.replace(/(Style: ReelCaption,[^,]+,\d+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,[^,]+,2,68,68,)\d+/, '$1135');
      }
      const headStyle =
        params.aspectRatio === '9:16'
          ? `Style: SceneHeadline,${fonts.bengaliFont},58,&H00FFFFFF,&H000000FF,&H00312E81,&HD81E1B4B,-1,0,0,0,100,100,0,0,3,16,0,8,56,56,78,1`
          : `Style: SceneHeadline,${fonts.bengaliFont},42,&H00FFFFFF,&H000000FF,&H00312E81,&HD81E1B4B,-1,0,0,0,100,100,0,0,3,12,0,8,48,48,36,1`;
      const calloutStyle =
        params.aspectRatio === '9:16'
          ? `Style: SideCallout,${fonts.bengaliFont},46,&H001AE5FF,&H000000FF,&H000B1120,&HDC0B1120,-1,0,0,0,100,100,0,0,3,14,0,5,40,40,0,1`
          : `Style: SideCallout,${fonts.bengaliFont},34,&H001AE5FF,&H000000FF,&H000B1120,&HDC0B1120,-1,0,0,0,100,100,0,0,3,10,0,5,32,32,0,1`;
      assText = assText.replace(
        '[Events]',
        `${headStyle}\n${calloutStyle}\n\n[Events]`,
      );

      const topX = Math.round(dims.width / 2);
      const topY = params.aspectRatio === '9:16' ? 78 : 38;
      const calloutY = params.aspectRatio === '9:16' ? 1140 : 480;
      const titleLines: string[] = [];

      for (let i = 0; i < schedule.length; i += 1) {
        const scState = params.character3d.sceneStates[i];
        const headline = (scState?.headline || '').trim();
        const tStart = formatAssTimestamp(schedule[i].startSec);
        const tEnd = formatAssTimestamp(schedule[i].endSec);

        if (headline) {
          const wrapped = wrapHeadlineLines(headline, params.aspectRatio === '9:16' ? 22 : 34, 2)
            .map((line) => formatAssLineWithLanguageFonts(line, fonts.bengaliFont, fonts.englishFont))
            .join('\\N');
          titleLines.push(
            `Dialogue: 2,${tStart},${tEnd},SceneHeadline,,0,0,0,,{\\an8\\pos(${topX},${topY})\\fad(220,180)}${wrapped}`,
          );
        }

        // Dynamic opposite-side floating callout card on PiP scenes for extra animation energy
        const calloutText = (scState?.subtext || '').trim();
        if (calloutText && scState?.framing === 'pip' && params.aspectRatio === '9:16') {
          const callX = scState.side === 'left' ? 745 : 335;
          const wrappedCall = wrapHeadlineLines(calloutText, 16, 3)
            .map((line) => formatAssLineWithLanguageFonts(line, fonts.bengaliFont, fonts.englishFont))
            .join('\\N');
          titleLines.push(
            `Dialogue: 2,${tStart},${tEnd},SideCallout,,0,0,0,,{\\an5\\pos(${callX},${calloutY})\\fad(280,200)}${wrappedCall}`,
          );
        }
      }
      if (titleLines.length > 0) {
        assText = `${assText.trimEnd()}\n${titleLines.join('\n')}\n`;
      }
    }

    assPath = path.join(params.tempDir, 'hybrid-subs.ass');
    await fs.writeFile(assPath, assText, 'utf8');
  }

  await fs.mkdir(path.dirname(params.outputPath), { recursive: true });
  const durStr = audioDuration.toFixed(3);
  const baseVideoTarget = has3d
    ? path.join(params.tempDir, 'hybrid-3d-base.mp4')
    : params.outputPath;

  try {
    if (useXfade && clipPaths.length >= 2) {
      const inputArgs: string[] = [];
      for (const cp of clipPaths) {
        inputArgs.push('-i', cp);
      }
      if (!has3d) {
        inputArgs.push('-i', params.audioPath);
      }
      const audioIdx = clipPaths.length;

      const filterSteps: string[] = [];
      let prevLabel = '[0:v]';
      let offsetCursor = 0;
      for (let i = 1; i < clipPaths.length; i += 1) {
        offsetCursor += schedule[i - 1].displayDur;
        const offset = Math.max(0.2, offsetCursor);
        const trans = XFADE_TRANSITIONS[(i - 1) % XFADE_TRANSITIONS.length];
        const isLast = i === clipPaths.length - 1;
        const outLabel = isLast && (!assPath || has3d) ? '[vout]' : `[vx${i}]`;
        filterSteps.push(
          `${prevLabel}[${i}:v]xfade=transition=${trans}:duration=${xfadeDur.toFixed(2)}:offset=${offset.toFixed(3)}${outLabel}`,
        );
        prevLabel = outLabel;
      }

      if (assPath && !has3d) {
        filterSteps.push(`${prevLabel}${buildAssFilterExpr(assPath)}[vout]`);
      }

      if (has3d) {
        await runFfmpeg([
          '-y',
          ...inputArgs,
          '-filter_complex',
          filterSteps.join(';'),
          '-map',
          '[vout]',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-an',
          '-t',
          durStr,
          baseVideoTarget,
        ]);
      } else {
        await runFfmpeg([
          '-y',
          ...inputArgs,
          '-filter_complex',
          filterSteps.join(';'),
          '-map',
          '[vout]',
          '-map',
          `${audioIdx}:a`,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '21',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          '-t',
          durStr,
          '-shortest',
          baseVideoTarget,
        ]);
      }
    } else {
      // Single clip or >12 clips: concat base timeline
      const concatPath = path.join(params.tempDir, 'hybrid-concat.txt');
      const lines = clipPaths.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
      await fs.writeFile(concatPath, lines.join('\n'), 'utf8');

      if (has3d) {
        await runFfmpeg([
          '-y',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          concatPath,
          '-c:v',
          'copy',
          '-an',
          '-t',
          durStr,
          baseVideoTarget,
        ]);
      } else if (assPath) {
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
          buildAssFilterExpr(assPath),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '21',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          '-t',
          durStr,
          '-shortest',
          baseVideoTarget,
        ]);
      } else {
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
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          '-t',
          durStr,
          '-shortest',
          baseVideoTarget,
        ]);
      }
    }

    if (has3d && params.character3d) {
      await compositeCharacter3dAndAudioPass({
        baseVideoPath: baseVideoTarget,
        audioPath: params.audioPath,
        outputPath: params.outputPath,
        tempDir: params.tempDir,
        aspectRatio: params.aspectRatio,
        dims,
        fps,
        audioDuration,
        assPath,
        characterId: params.character3d.characterId,
        windows: schedule.map((sc, idx) => ({
          startSec: sc.startSec,
          endSec: sc.endSec,
          characterId: params.character3d!.sceneStates[idx]?.characterId || params.character3d!.characterId,
          emotion: params.character3d!.sceneStates[idx]?.emotion || 'explaining',
          framing: params.character3d!.sceneStates[idx]?.framing || 'stage',
          side: params.character3d!.sceneStates[idx]?.side || 'center',
          narration: params.character3d!.sceneStates[idx]?.narration,
        })),
      });
    }

    return params.outputPath;
  } finally {
    if (has3d) {
      await fs.rm(baseVideoTarget, { force: true }).catch(() => undefined);
    }
    if (assPath) {
      await fs.rm(assPath, { force: true }).catch(() => undefined);
    }
  }
}
