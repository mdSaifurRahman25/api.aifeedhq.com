import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { getActiveOverlayFonts } from '../admin/platformSettings.service.js';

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
    timeout: 240_000,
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

/**
 * Builds an ASS subtitle file tuned for 1080x1920 vertical Reels using HarfBuzz-shaped
 * Bengali font (`Hind Siliguri`) and Latin/numeric font (`Calibri` / `Carlito`).
 */
export function buildReelAssContent(params: {
  scriptText: string;
  durationSec: number;
  bengaliFont: string;
  latinFont: string;
}): string {
  const cleaned = stripEmojisAndHashtags(params.scriptText);
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return '';
  }

  const chunks: string[] = [];
  let bucket: string[] = [];
  for (const word of words) {
    const candidate = bucket.length > 0 ? `${bucket.join(' ')} ${word}` : word;
    if (bucket.length >= 4 || (bucket.length > 0 && candidate.length > 34)) {
      chunks.push(bucket.join(' '));
      bucket = [word];
    } else {
      bucket.push(word);
    }
  }
  if (bucket.length > 0) {
    chunks.push(bucket.join(' '));
  }

  const sliceSec = Math.max(0.8, params.durationSec / chunks.length);
  const dialogues = chunks.map((chunk, idx) => {
    const start = idx * sliceSec;
    const end = idx === chunks.length - 1 ? params.durationSec : (idx + 1) * sliceSec;
    const wrapped = wrapHeadlineLines(chunk, 20, Number.POSITIVE_INFINITY)
      .map((line) => formatAssLineWithLanguageFonts(line, params.bengaliFont, params.latinFont))
      .join('\\N');
    return `Dialogue: 0,${formatAssTimestamp(start)},${formatAssTimestamp(end)},ReelCaption,,0,0,0,,${wrapped}`;
  });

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
    `Style: ReelCaption,${params.bengaliFont},70,&H00FFFFFF,&H000000FF,&H000B1120,&HA00B1120,-1,0,0,0,100,100,0,0,1,4.2,1.8,2,72,72,220,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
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
 * Renders a vertical 1080x1920 (9:16) Reel `.mp4` with scene visuals, voiceover audio,
 * and HarfBuzz-shaped Bengali (`Hind Siliguri`) + Latin (`Calibri` / `Carlito`) ASS captions.
 */
export async function renderReelVideo(params: {
  imagePaths: string[];
  audioPath: string;
  subtitlesText: string;
  outputPath: string;
  tempDir: string;
  sceneDurationsSec?: number[];
  fastPreset?: boolean;
}): Promise<string> {
  if (params.imagePaths.length === 0) {
    throw new Error('At least one image is required to render a Reel');
  }

  const durationSec = await getAudioDurationSec(params.audioPath);
  const perImageSec = Math.max(2, durationSec / params.imagePaths.length);
  const rawWeights =
    Array.isArray(params.sceneDurationsSec) &&
    params.sceneDurationsSec.length === params.imagePaths.length
      ? params.sceneDurationsSec.map((d) => (typeof d === 'number' && d > 0 ? d : 1))
      : null;
  const totalWeight = rawWeights ? rawWeights.reduce((acc, w) => acc + w, 0) : 0;

  const scenes = params.imagePaths.map((imagePath, idx) => ({
    imagePath,
    durationSec:
      rawWeights && totalWeight > 0
        ? Math.max(1.5, (durationSec * rawWeights[idx]) / totalWeight)
        : perImageSec,
  }));

  const concatPath = path.join(params.tempDir, 'reel-concat.txt');
  await writeConcatFile(scenes, concatPath);

  const overlayFonts = await getActiveOverlayFonts();
  const assContent = buildReelAssContent({
    scriptText: params.subtitlesText,
    durationSec,
    bengaliFont: overlayFonts.bengaliFont,
    latinFont: overlayFonts.englishFont,
  });
  const assPath = path.join(params.tempDir, 'reel-captions.ass');
  let vf =
    'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,format=yuv420p';

  if (assContent) {
    await fs.writeFile(assPath, assContent, 'utf8');
    vf += `,${buildAssFilterExpr(assPath)}`;
  }

  await fs.mkdir(path.dirname(params.outputPath), { recursive: true });
  try {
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
      params.fastPreset ? 'ultrafast' : 'veryfast',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      '-shortest',
      params.outputPath,
    ]);
  } finally {
    await fs.rm(assPath, { force: true }).catch(() => undefined);
  }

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
