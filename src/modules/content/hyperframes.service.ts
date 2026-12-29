import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { acquireDistributedLock, releaseDistributedLock } from '../../core/locks.js';
import {
  alignSegmentsToSpeechAudio,
  getAudioDurationSec,
  type HybridSceneClipSpec,
  type LongVideoResolution,
  type LongVideoSubtitleStyle,
  type ReelColorLook,
  type ReelEnterDirection,
  type ReelMotionBackdropTheme,
  type ReelMusicPreset,
  type ReelSubtitlePosition,
  type ReelSubtitleSegment,
  type ReelSubtitleStyle,
  type ReelVisualMotion,
  renderHybridTimelineVideo,
  resolveFfmpegBinary,
  splitCaptionPhrasesWeighted,
} from './ffmpeg.service.js';

const execFileAsync = promisify(execFile);

const HYPERFRAMES_LOCK_KEY = 'lock:hyperframes:render';
const HYPERFRAMES_LOCK_TTL_SEC = 360;
const HYPERFRAMES_LOCK_MAX_WAIT_MS = 420_000;
const HYPERFRAMES_RENDER_TIMEOUT_MS = 330_000;

export const HYPERFRAMES_TEMPLATES = [
  'editorial_bold',
  'glass_spotlight',
  'bento_stat_card',
  'cinematic_fullbleed',
  'clean_paper_light',
  'kinetic_big_type',
  'split_story_vertical',
  'minimal_rail_badge',
] as const;

export type HyperFramesTemplateVariant = (typeof HYPERFRAMES_TEMPLATES)[number];
export type HyperFramesTemplateId = 'auto' | HyperFramesTemplateVariant;

export function resolveHyperFramesTemplate(
  requested?: HyperFramesTemplateId | string | null,
  seed?: string,
): HyperFramesTemplateVariant {
  if (
    requested &&
    requested !== 'auto' &&
    (HYPERFRAMES_TEMPLATES as readonly string[]).includes(requested)
  ) {
    return requested as HyperFramesTemplateVariant;
  }
  const digest = createHash('sha256')
    .update(seed || `${Date.now()}-${randomUUID()}`)
    .digest();
  return HYPERFRAMES_TEMPLATES[digest[0] % HYPERFRAMES_TEMPLATES.length];
}

export interface HyperFramesMotionSceneInput {
  index: number;
  headline: string;
  narration: string;
  durationSec: number;
  mediaKind: '2d' | 'ai_image' | 'custom_image' | 'custom_clip';
  imagePath?: string;
  clipPath?: string;
  presenterImagePath?: string;
  badgeText?: string;
  sfxKind?: 'whoosh' | 'pop' | 'cash' | 'alert' | 'none';
  visualMotion?: ReelVisualMotion;
  enterDirection?: ReelEnterDirection;
}

export interface HyperFramesRenderParams {
  scenes: HyperFramesMotionSceneInput[];
  audioPath: string;
  outputPath: string;
  tempDir: string;
  aspectRatio: '9:16' | '16:9';
  resolution?: LongVideoResolution;
  fps?: number;
  templateId?: HyperFramesTemplateId;
  templateSeed?: string;
  exactTimings?: Array<{ startSec: number; endSec: number }>;
  backdropTheme?: ReelMotionBackdropTheme;
  colorLook?: ReelColorLook;
  subtitleStyle?: ReelSubtitleStyle | LongVideoSubtitleStyle;
  subtitlePosition?: ReelSubtitlePosition;
  musicPreset?: ReelMusicPreset;
  customMusicPath?: string;
  topic?: string;
  brandName?: string;
  logoPath?: string;
  skipLock?: boolean;
}

interface AlignedSceneTiming extends HyperFramesMotionSceneInput {
  startSec: number;
  endSec: number;
  durationSec: number;
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildPcm16MonoWavBuffer(samples: Float32Array, sampleRate = 44100): Buffer {
  const dataLength = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataLength);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataLength, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataLength, 40);

  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buffer.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buffer;
}

function generateProceduralSfxWav(kind: 'whoosh' | 'pop' | 'cash' | 'alert'): Buffer {
  const sr = 44100;
  if (kind === 'pop') {
    const len = Math.round(sr * 0.14);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      const env = Math.exp(-t * 28);
      const freq = 520 + 620 * Math.exp(-t * 35);
      out[i] = Math.sin(2 * Math.PI * freq * t) * env * 0.48;
    }
    return buildPcm16MonoWavBuffer(out, sr);
  }
  if (kind === 'cash') {
    const len = Math.round(sr * 0.38);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      const env1 = Math.exp(-t * 16);
      const env2 = t > 0.08 ? Math.exp(-(t - 0.08) * 14) : 0;
      const s1 = Math.sin(2 * Math.PI * 1318.5 * t) * env1;
      const s2 = Math.sin(2 * Math.PI * 1760 * Math.max(0, t - 0.08)) * env2;
      out[i] = (s1 * 0.38 + s2 * 0.45) * 0.6;
    }
    return buildPcm16MonoWavBuffer(out, sr);
  }
  if (kind === 'alert') {
    const len = Math.round(sr * 0.32);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      const t = i / sr;
      const env = Math.exp(-t * 12);
      const s = Math.sin(2 * Math.PI * 880 * t) + 0.5 * Math.sin(2 * Math.PI * 1318.5 * t);
      out[i] = s * env * 0.32;
    }
    return buildPcm16MonoWavBuffer(out, sr);
  }

  const len = Math.round(sr * 0.32);
  const out = new Float32Array(len);
  let lp = 0;
  let seed = 1337;
  for (let i = 0; i < len; i += 1) {
    const progress = i / len;
    const env = Math.sin(Math.PI * progress);
    seed = (seed * 16807) % 2147483647;
    const noise = (seed / 2147483647) * 2 - 1;
    const cutoff = 0.05 + 0.16 * Math.sin(Math.PI * progress);
    lp = lp + cutoff * (noise - lp);
    out[i] = lp * env * 0.65;
  }
  return buildPcm16MonoWavBuffer(out, sr);
}

function generateProceduralBgmWav(durationSec: number, calm = false): Buffer {
  const sr = 22050;
  const totalSec = Math.max(2, Math.min(180, Math.ceil(durationSec)));
  const len = totalSec * sr;
  const out = new Float32Array(len);
  const chords = calm
    ? [
        [220.0, 261.63, 329.63],
        [174.61, 220.0, 261.63],
        [196.0, 246.94, 293.66],
        [164.81, 196.0, 246.94],
      ]
    : [
        [196.0, 246.94, 293.66, 392.0],
        [220.0, 261.63, 329.63, 440.0],
        [174.61, 220.0, 261.63, 349.23],
        [196.0, 246.94, 293.66, 392.0],
      ];

  const barDur = 2.0;
  for (let i = 0; i < len; i += 1) {
    const t = i / sr;
    const chordIdx = Math.floor(t / barDur) % chords.length;
    const barPos = (t % barDur) / barDur;
    const barEnv = 0.65 + 0.35 * Math.sin(Math.PI * barPos);
    const fadeIn = Math.min(1, t / 0.8);
    const fadeOut = Math.min(1, (totalSec - t) / 0.8);
    let mix = 0;
    for (const freq of chords[chordIdx]) {
      mix += Math.sin(2 * Math.PI * freq * t);
    }
    out[i] = (mix / chords[chordIdx].length) * 0.24 * barEnv * fadeIn * fadeOut;
  }
  return buildPcm16MonoWavBuffer(out, sr);
}

interface PaletteConfig {
  isLight?: boolean;
  bg: string;
  surface: string;
  textPrimary: string;
  textShadow: string;
  glowPrimary: string;
  glowSecondary: string;
  accent: string;
  accentSoft: string;
  badgeBg: string;
  badgeText: string;
  borderSubtle: string;
  gridColor: string;
}

function getTemplatePalette(
  template: HyperFramesTemplateVariant,
  backdropTheme?: ReelMotionBackdropTheme,
): PaletteConfig {
  if (template === 'clean_paper_light') {
    return {
      isLight: true,
      bg: '#FAF8F4',
      surface: '#FFFFFF',
      textPrimary: '#0F172A',
      textShadow: 'none',
      glowPrimary: 'rgba(79, 57, 246, 0.12)',
      glowSecondary: 'rgba(14, 165, 233, 0.10)',
      accent: '#4F39F6',
      accentSoft: 'rgba(79, 57, 246, 0.10)',
      badgeBg: '#EEF2FF',
      badgeText: '#3730A3',
      borderSubtle: 'rgba(15, 23, 42, 0.12)',
      gridColor: 'rgba(15, 23, 42, 0.04)',
    };
  }
  if (template === 'bento_stat_card' || backdropTheme === 'emerald_grid') {
    return {
      bg: '#041410',
      surface: 'rgba(6, 36, 28, 0.84)',
      textPrimary: '#FFFFFF',
      textShadow: '0 6px 24px rgba(0, 0, 0, 0.55)',
      glowPrimary: 'rgba(16, 185, 129, 0.32)',
      glowSecondary: 'rgba(52, 211, 153, 0.18)',
      accent: '#10B981',
      accentSoft: 'rgba(16, 185, 129, 0.16)',
      badgeBg: 'rgba(16, 185, 129, 0.2)',
      badgeText: '#6EE7B7',
      borderSubtle: 'rgba(167, 243, 208, 0.20)',
      gridColor: 'rgba(16, 185, 129, 0.07)',
    };
  }
  if (template === 'kinetic_big_type' || backdropTheme === 'crimson_bold') {
    return {
      bg: '#16070B',
      surface: 'rgba(34, 10, 17, 0.82)',
      textPrimary: '#FFFFFF',
      textShadow: '0 6px 24px rgba(0, 0, 0, 0.55)',
      glowPrimary: 'rgba(244, 63, 94, 0.34)',
      glowSecondary: 'rgba(251, 113, 133, 0.2)',
      accent: '#F43F5E',
      accentSoft: 'rgba(244, 63, 94, 0.16)',
      badgeBg: 'rgba(244, 63, 94, 0.22)',
      badgeText: '#FDA4AF',
      borderSubtle: 'rgba(253, 164, 175, 0.22)',
      gridColor: 'rgba(244, 63, 94, 0.06)',
    };
  }
  if (template === 'editorial_bold' || backdropTheme === 'midnight_gold') {
    return {
      bg: '#0C1220',
      surface: 'rgba(17, 24, 39, 0.86)',
      textPrimary: '#F8FAFC',
      textShadow: '0 6px 24px rgba(0, 0, 0, 0.55)',
      glowPrimary: 'rgba(245, 158, 11, 0.26)',
      glowSecondary: 'rgba(59, 130, 246, 0.16)',
      accent: '#F59E0B',
      accentSoft: 'rgba(245, 158, 11, 0.16)',
      badgeBg: 'rgba(245, 158, 11, 0.18)',
      badgeText: '#FDE68A',
      borderSubtle: 'rgba(255, 255, 255, 0.14)',
      gridColor: 'rgba(255, 255, 255, 0.04)',
    };
  }
  if (template === 'split_story_vertical') {
    return {
      bg: '#08131F',
      surface: '#0F1E31',
      textPrimary: '#F8FAFC',
      textShadow: '0 4px 18px rgba(0, 0, 0, 0.48)',
      glowPrimary: 'rgba(14, 165, 233, 0.30)',
      glowSecondary: 'rgba(56, 189, 248, 0.18)',
      accent: '#38BDF8',
      accentSoft: 'rgba(56, 189, 248, 0.16)',
      badgeBg: 'rgba(56, 189, 248, 0.20)',
      badgeText: '#BAE6FD',
      borderSubtle: 'rgba(186, 230, 253, 0.20)',
      gridColor: 'rgba(56, 189, 248, 0.05)',
    };
  }
  if (template === 'minimal_rail_badge') {
    return {
      bg: '#0F172A',
      surface: 'rgba(30, 41, 59, 0.78)',
      textPrimary: '#F8FAFC',
      textShadow: '0 4px 16px rgba(0, 0, 0, 0.45)',
      glowPrimary: 'rgba(129, 140, 248, 0.24)',
      glowSecondary: 'rgba(16, 185, 129, 0.14)',
      accent: '#818CF8',
      accentSoft: 'rgba(129, 140, 248, 0.16)',
      badgeBg: 'rgba(129, 140, 248, 0.18)',
      badgeText: '#E0E7FF',
      borderSubtle: 'rgba(255, 255, 255, 0.14)',
      gridColor: 'rgba(255, 255, 255, 0.03)',
    };
  }

  return {
    bg: '#070B14',
    surface: 'rgba(15, 23, 42, 0.76)',
    textPrimary: '#FFFFFF',
    textShadow: '0 6px 24px rgba(0, 0, 0, 0.55)',
    glowPrimary: 'rgba(79, 57, 246, 0.38)',
    glowSecondary: 'rgba(56, 189, 248, 0.20)',
    accent: '#6366F1',
    accentSoft: 'rgba(79, 57, 246, 0.18)',
    badgeBg: 'rgba(99, 102, 241, 0.22)',
    badgeText: '#C7D2FE',
    borderSubtle: 'rgba(255, 255, 255, 0.16)',
    gridColor: 'rgba(99, 102, 241, 0.07)',
  };
}

function buildProgressChrome(params: {
  template: HyperFramesTemplateVariant;
  sceneIdx: number;
  totalScenes: number;
  palette: PaletteConfig;
  isPortrait: boolean;
  hasLogo: boolean;
}): string {
  const { template, sceneIdx, totalScenes, palette, isPortrait, hasLogo } = params;
  const pct = Math.round(((sceneIdx + 1) / Math.max(1, totalScenes)) * 100);

  if (template === 'minimal_rail_badge') {
    const dots = Array.from({ length: totalScenes })
      .map((_, i) => {
        const active = i === sceneIdx;
        const done = i < sceneIdx;
        return `<div style="width:${active ? 10 : 6}px;height:${active ? 26 : 6}px;border-radius:99px;background:${active || done ? palette.accent : 'rgba(255,255,255,0.22)'};"></div>`;
      })
      .join('');
    return `<div style="position:absolute;right:20px;top:50%;transform:translateY(-50%);display:flex;flex-direction:column;align-items:center;gap:8px;z-index:22;">${dots}</div>`;
  }

  if (template === 'editorial_bold' || template === 'cinematic_fullbleed') {
    return `<div style="position:absolute;left:36px;right:36px;bottom:${isPortrait ? 30 : 18}px;height:4px;border-radius:99px;background:${palette.borderSubtle};z-index:22;overflow:hidden;">
      <div style="width:${pct}%;height:100%;background:${palette.accent};border-radius:99px;"></div>
    </div>`;
  }

  if (template === 'bento_stat_card' || template === 'split_story_vertical') {
    const numStr = String(sceneIdx + 1).padStart(2, '0');
    const totStr = String(totalScenes).padStart(2, '0');
    return `<div style="position:absolute;top:${isPortrait ? 28 : 20}px;left:32px;z-index:22;padding:6px 14px;border-radius:10px;background:${palette.surface};border:1px solid ${palette.borderSubtle};color:${palette.textPrimary};font-size:15px;font-weight:700;letter-spacing:0.06em;">${numStr} / ${totStr}</div>`;
  }

  if (template === 'kinetic_big_type') {
    return '';
  }

  const bars = Array.from({ length: totalScenes })
    .map((_, idx) => {
      const done = idx <= sceneIdx;
      return `<div class="seg" style="background:${done ? palette.accent : palette.isLight ? 'rgba(15,23,42,0.12)' : 'rgba(255,255,255,0.16)'};"></div>`;
    })
    .join('');

  return `<div style="position:absolute;top:${isPortrait ? 34 : 24}px;left:36px;right:${hasLogo ? 190 : 36}px;display:flex;gap:8px;z-index:20;">${bars}</div>`;
}

function buildSceneHtml(params: {
  scene: AlignedSceneTiming;
  sceneIdx: number;
  totalScenes: number;
  width: number;
  height: number;
  isPortrait: boolean;
  template: HyperFramesTemplateVariant;
  palette: PaletteConfig;
  mediaRelSrc: string | null;
  mediaType: 'video' | 'image' | 'graphic' | 'none';
  presenterRelSrc: string | null;
  logoRelSrc: string | null;
}): string {
  const {
    scene,
    sceneIdx,
    totalScenes,
    width,
    height,
    isPortrait,
    template,
    palette,
    mediaRelSrc,
    mediaType,
    presenterRelSrc,
    logoRelSrc,
  } = params;
  const clipId = `scene-${sceneIdx + 1}`;
  const dur = Math.max(0.8, scene.durationSec);
  const stepNum = String(sceneIdx + 1).padStart(2, '0');
  const badge = escapeHtml(scene.badgeText || `POINT ${stepNum}`);
  const headline = escapeHtml(scene.headline || scene.narration.slice(0, 68));
  const enterDir =
    scene.enterDirection ||
    (template === 'editorial_bold'
      ? 'left'
      : template === 'kinetic_big_type'
        ? 'top'
        : sceneIdx % 2 === 0
          ? 'bottom'
          : 'right');
  const enterX = enterDir === 'left' ? -52 : enterDir === 'right' ? 52 : 0;
  const enterY = enterDir === 'top' ? -46 : enterDir === 'bottom' ? 46 : 16;
  const zoomStart = scene.visualMotion === 'zoom_out' ? 1.1 : 1.0;
  const zoomEnd =
    scene.visualMotion === 'zoom_out' ? 1.0 : scene.visualMotion === 'none' ? 1.02 : 1.09;

  const progressChrome = buildProgressChrome({
    template,
    sceneIdx,
    totalScenes,
    palette,
    isPortrait,
    hasLogo: Boolean(logoRelSrc),
  });

  const isSplit = template === 'split_story_vertical';
  const isFullbleed = template === 'cinematic_fullbleed';
  const isKinetic = template === 'kinetic_big_type';
  const isEditorial = template === 'editorial_bold';
  const isMinimalRail = template === 'minimal_rail_badge';
  const isBento = template === 'bento_stat_card';

  const cardWidth = isKinetic
    ? isPortrait
      ? 230
      : 210
    : isPortrait
      ? Math.round(width * (isEditorial || isBento ? 0.88 : 0.84))
      : Math.round(width * 0.54);
  const cardHeight = isKinetic
    ? isPortrait
      ? 230
      : 210
    : isPortrait
      ? Math.round(height * (isEditorial ? 0.42 : 0.43))
      : Math.round(height * 0.62);

  const headFontPx = isKinetic
    ? isPortrait
      ? 46
      : 40
    : isEditorial
      ? isPortrait
        ? 42
        : 36
      : isPortrait
        ? 36
        : 32;
  const badgeFontPx = isPortrait ? 18 : 16;

  let mediaMarkup = '';
  if (mediaType === 'video' && mediaRelSrc) {
    mediaMarkup = `<div class="media-box">
      <video id="media-${clipId}" src="../${mediaRelSrc}" muted playsinline preload="auto" data-start="0" data-duration="${dur.toFixed(3)}" style="width:100%;height:100%;object-fit:cover;display:block;"></video>
      <div class="media-vignette"></div>
    </div>`;
  } else if (mediaType === 'image' && mediaRelSrc) {
    mediaMarkup = `<div class="media-box">
      <img id="media-${clipId}" src="../${mediaRelSrc}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;" />
      <div class="media-shine"></div>
    </div>`;
  } else if (mediaType === 'graphic' && mediaRelSrc) {
    mediaMarkup = `<div class="media-box graphic-bg">
      <div class="graphic-orb"></div>
      <img id="media-${clipId}" src="../${mediaRelSrc}" alt="" style="max-width:78%;max-height:78%;object-fit:contain;filter:drop-shadow(0 18px 34px rgba(0,0,0,0.42));" />
    </div>`;
  } else {
    mediaMarkup = `<div class="media-box graphic-bg">
      <div class="graphic-orb"></div>
      <div class="abstract-core">${stepNum}</div>
    </div>`;
  }

  const presenterMarkup = presenterRelSrc
    ? `<div class="presenter-pip"><img src="../${presenterRelSrc}" alt="" style="width:100%;height:100%;object-fit:cover;" /></div>`
    : '';

  const logoMarkup = logoRelSrc
    ? `<div class="brand-logo"><img src="../${logoRelSrc}" alt="" style="max-height:34px;max-width:124px;object-fit:contain;display:block;" /></div>`
    : '';

  // Template-specific stage HTML structure
  let stageInner = '';
  if (isFullbleed) {
    const bgMedia =
      mediaType === 'video' && mediaRelSrc
        ? `<video id="media-${clipId}" src="../${mediaRelSrc}" muted playsinline preload="auto" data-start="0" data-duration="${dur.toFixed(3)}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0.56;"></video>`
        : mediaRelSrc
          ? `<img id="media-${clipId}" src="../${mediaRelSrc}" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:${mediaType === 'graphic' ? 'contain' : 'cover'};opacity:${mediaType === 'graphic' ? 0.34 : 0.56};" />`
          : '';
    stageInner = `
      ${bgMedia}
      <div style="position:absolute;inset:0;background:linear-gradient(180deg, rgba(2,6,23,0.28) 0%, rgba(2,6,23,0.68) 55%, rgba(2,6,23,0.92) 100%);"></div>
      <div style="position:relative;z-index:10;height:100%;display:flex;flex-direction:column;justify-content:center;align-items:flex-start;padding:${isPortrait ? '90px 44px 230px 44px' : '64px 72px 150px 72px'};gap:16px;">
        <div class="pill" id="pill-${clipId}">${badge}</div>
        <h1 class="headline" id="head-${clipId}" style="text-align:left;max-width:${isPortrait ? '96%' : '76%'};">${headline}</h1>
        <div style="width:72px;height:5px;border-radius:99px;background:${palette.accent};"></div>
      </div>`;
  } else if (isSplit) {
    const topH = isPortrait ? Math.round(height * 0.5) : Math.round(height * 0.54);
    stageInner = `
      <div style="position:relative;z-index:10;height:100%;display:flex;flex-direction:column;">
        <div id="visual-${clipId}" style="width:100%;height:${topH}px;overflow:hidden;border-bottom:3px solid ${palette.accent};background:${palette.surface};display:flex;align-items:center;justify-content:center;">
          ${mediaMarkup.replace(/class="media-box[^"]*"/, 'style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;position:relative;"')}
        </div>
        <div style="flex:1;padding:${isPortrait ? '36px 40px 210px 40px' : '28px 56px 130px 56px'};display:flex;flex-direction:column;justify-content:flex-start;align-items:flex-start;gap:12px;">
          <div class="pill" id="pill-${clipId}">${badge}</div>
          <h1 class="headline" id="head-${clipId}" style="text-align:left;">${headline}</h1>
        </div>
      </div>`;
  } else {
    const alignLeft = isEditorial || isMinimalRail;
    stageInner = `
      <div class="stage-wrap" style="${alignLeft ? 'align-items:flex-start;' : ''}">
        <div class="copy-col" style="${alignLeft ? `align-items:flex-start;text-align:left;max-width:${isPortrait ? '94%' : '42%'};` : ''}">
          ${isMinimalRail ? `<div style="position:absolute;top:-24px;left:-4px;font-size:108px;font-weight:700;color:${palette.accentSoft};line-height:1;pointer-events:none;">${stepNum}</div>` : ''}
          <div class="pill" id="pill-${clipId}">${badge}</div>
          <h1 class="headline" id="head-${clipId}">${headline}</h1>
          ${isEditorial ? `<div style="width:64px;height:4px;border-radius:99px;background:${palette.accent};"></div>` : ''}
        </div>
        <div id="visual-${clipId}" style="${alignLeft && isPortrait ? 'align-self:center;' : ''}">
          ${mediaMarkup}
        </div>
      </div>`;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  @font-face {
    font-family: 'AIFeedSans';
    src: url('../assets/fonts/HindSiliguri-SemiBold.ttf') format('truetype');
    font-weight: 600;
  }
  @font-face {
    font-family: 'AIFeedSans';
    src: url('../assets/fonts/HindSiliguri-Bold.ttf') format('truetype');
    font-weight: 700;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    background: ${palette.bg};
    font-family: 'AIFeedSans', 'Hind Siliguri', 'Noto Sans Bengali', system-ui, sans-serif;
    color: ${palette.textPrimary};
  }
  .scene-root {
    position: relative;
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    background:
      radial-gradient(circle at ${isEditorial ? '82% 18%' : '24% 22%'}, ${palette.glowPrimary}, transparent 54%),
      radial-gradient(circle at ${isEditorial ? '18% 82%' : '80% 78%'}, ${palette.glowSecondary}, transparent 52%),
      ${palette.bg};
  }
  .grid-bg {
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(to right, ${palette.gridColor} 1px, transparent 1px),
      linear-gradient(to bottom, ${palette.gridColor} 1px, transparent 1px);
    background-size: 40px 40px;
    opacity: ${palette.isLight ? 0.85 : 0.7};
  }
  .seg {
    flex: 1;
    height: 5px;
    border-radius: 999px;
  }
  .brand-logo {
    position: absolute;
    top: ${isPortrait ? 24 : 18}px;
    right: 32px;
    z-index: 25;
    padding: 6px 12px;
    border-radius: 12px;
    background: ${palette.surface};
    border: 1px solid ${palette.borderSubtle};
  }
  .stage-wrap {
    position: relative;
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: ${isPortrait ? (isKinetic ? 'column-reverse' : 'column') : 'row'};
    align-items: center;
    justify-content: center;
    gap: ${isPortrait ? 26 : 44}px;
    padding: ${isPortrait ? '88px 42px 215px 42px' : '64px 56px 125px 56px'};
    z-index: 10;
  }
  .copy-col {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: ${isPortrait ? 'center' : 'flex-start'};
    text-align: ${isPortrait ? 'center' : 'left'};
    max-width: ${isPortrait ? Math.round(width * 0.88) : Math.round(width * 0.38)}px;
    gap: 14px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 7px 16px;
    border-radius: ${isBento ? '10px' : '999px'};
    background: ${palette.badgeBg};
    border: 1px solid ${palette.accent};
    color: ${palette.badgeText};
    font-size: ${badgeFontPx}px;
    font-weight: 700;
    letter-spacing: 0.04em;
  }
  .headline {
    font-size: ${headFontPx}px;
    line-height: 1.24;
    font-weight: 700;
    color: ${palette.textPrimary};
    text-shadow: ${palette.textShadow};
  }
  .media-box {
    position: relative;
    width: ${cardWidth}px;
    height: ${cardHeight}px;
    border-radius: ${isKinetic ? '999px' : isBento ? '18px' : '24px'};
    overflow: hidden;
    border: 1.5px solid ${palette.borderSubtle};
    box-shadow: ${palette.isLight ? '0 22px 48px rgba(15, 23, 42, 0.12)' : `0 28px 65px rgba(0, 0, 0, 0.56), 0 0 0 1px ${palette.accentSoft}`};
    background: ${palette.surface};
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .media-vignette {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, rgba(7,11,20,0.06) 0%, rgba(7,11,20,0.42) 100%);
    pointer-events: none;
  }
  .media-shine {
    position: absolute;
    inset: 0;
    background: linear-gradient(135deg, rgba(255,255,255,0.12) 0%, transparent 45%);
    pointer-events: none;
  }
  .graphic-orb {
    position: absolute;
    width: 68%;
    height: 68%;
    border-radius: 999px;
    background: radial-gradient(circle, ${palette.glowPrimary}, transparent 70%);
  }
  .abstract-core {
    position: relative;
    font-size: 64px;
    font-weight: 700;
    color: ${palette.accent};
  }
  .presenter-pip {
    position: absolute;
    right: 34px;
    bottom: ${isPortrait ? 205 : 124}px;
    width: ${isPortrait ? 128 : 120}px;
    height: ${isPortrait ? 128 : 120}px;
    border-radius: 22px;
    overflow: hidden;
    border: 2.5px solid ${palette.accent};
    box-shadow: 0 16px 36px rgba(0, 0, 0, 0.48);
    z-index: 22;
  }
</style>
<script src="../assets/vendor/gsap.min.js"></script>
</head>
<body>
  <div id="${clipId}" class="scene-root" data-composition-id="${clipId}" data-start="0" data-duration="${dur.toFixed(3)}">
    ${isFullbleed || isSplit ? '' : '<div class="grid-bg"></div>'}
    ${progressChrome}
    ${logoMarkup}
    ${stageInner}
    ${presenterMarkup}
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    (function () {
      const tl = gsap.timeline({ paused: true });
      const pill = document.getElementById('pill-${clipId}');
      if (pill) tl.fromTo(pill, { opacity: 0, y: -14 }, { opacity: 1, y: 0, duration: 0.30, ease: 'power2.out' }, 0);
      const head = document.getElementById('head-${clipId}');
      if (head) tl.fromTo(head, { opacity: 0, x: ${enterX}, y: ${enterY} }, { opacity: 1, x: 0, y: 0, duration: 0.44, ease: 'power3.out' }, 0.06);
      const vis = document.getElementById('visual-${clipId}');
      if (vis) tl.fromTo(vis, { opacity: 0, scale: 0.93, y: 20 }, { opacity: 1, scale: 1, y: 0, duration: 0.48, ease: 'power3.out' }, 0.10);
      const mediaEl = document.getElementById('media-${clipId}');
      if (mediaEl && mediaEl.tagName === 'IMG') {
        tl.fromTo(mediaEl, { scale: ${zoomStart} }, { scale: ${zoomEnd}, duration: ${Math.max(0.5, dur - 0.15).toFixed(3)}, ease: 'none' }, 0.10);
      }
      tl.set({}, {}, ${dur.toFixed(3)});
      window.__timelines['${clipId}'] = tl;
    })();
  </script>
</body>
</html>`;
}

function buildCaptionsHtml(params: {
  segments: ReelSubtitleSegment[];
  width: number;
  height: number;
  isPortrait: boolean;
  totalDurationSec: number;
  subtitleStyle?: ReelSubtitleStyle | LongVideoSubtitleStyle;
  subtitlePosition?: ReelSubtitlePosition;
  accentColor: string;
  isLightPalette?: boolean;
}): string {
  const {
    segments,
    width,
    height,
    isPortrait,
    totalDurationSec,
    subtitleStyle,
    subtitlePosition,
    accentColor,
    isLightPalette,
  } = params;
  const posCss =
    subtitlePosition === 'top'
      ? `top: ${isPortrait ? 86 : 44}px;`
      : subtitlePosition === 'center'
        ? `top: 50%; transform: translateY(-50%);`
        : `bottom: ${isPortrait ? 86 : 40}px;`;

  let boxCss = isLightPalette
    ? 'background: rgba(15, 23, 42, 0.92); border: 1.5px solid rgba(15, 23, 42, 0.25); color: #FFFFFF; box-shadow: 0 12px 26px rgba(15, 23, 42, 0.22);'
    : 'background: rgba(15, 23, 42, 0.88); border: 1.5px solid rgba(255,255,255,0.18); color: #FFFFFF; box-shadow: 0 12px 30px rgba(0,0,0,0.45);';

  if (subtitleStyle === 'yellow' || subtitleStyle === 'gold') {
    boxCss =
      'background: rgba(234, 179, 8, 0.96); border: 2px solid #FEF08A; color: #0F172A; box-shadow: 0 12px 28px rgba(0,0,0,0.38);';
  } else if (subtitleStyle === 'outline') {
    boxCss =
      'background: transparent; border: none; color: #FFFFFF; -webkit-text-stroke: 1.5px #020617; text-shadow: 0 4px 16px rgba(0,0,0,0.92);';
  } else if (subtitleStyle === 'ocean') {
    boxCss = `background: rgba(14, 116, 144, 0.92); border: 1.5px solid ${accentColor}; color: #F0F9FF; box-shadow: 0 12px 28px rgba(0,0,0,0.42);`;
  }

  const fontSizePx = isPortrait ? 33 : 29;
  const itemsMarkup = segments
    .map(
      (seg, idx) =>
        `<div class="cap-item" id="cap-${idx}" style="opacity:0;"><span class="cap-pill">${escapeHtml(seg.text)}</span></div>`,
    )
    .join('\n      ');

  const animLines = segments
    .map((seg, idx) => {
      const start = Math.max(0, seg.startSec);
      const dur = Math.max(0.22, seg.endSec - seg.startSec);
      const fadeOutStart = Math.max(start + 0.08, start + dur - 0.08);
      return `
      tl.fromTo('#cap-${idx}', { opacity: 0, y: 10 }, { opacity: 1, y: 0, duration: 0.10, ease: 'power2.out' }, ${start.toFixed(3)});
      tl.to('#cap-${idx}', { opacity: 0, duration: 0.08, ease: 'power1.in' }, ${fadeOutStart.toFixed(3)});`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  @font-face {
    font-family: 'AIFeedSans';
    src: url('../assets/fonts/HindSiliguri-Bold.ttf') format('truetype');
    font-weight: 700;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px;
    height: ${height}px;
    background: transparent;
    overflow: hidden;
    font-family: 'AIFeedSans', 'Hind Siliguri', 'Noto Sans Bengali', system-ui, sans-serif;
  }
  .cap-stage {
    position: relative;
    width: ${width}px;
    height: ${height}px;
  }
  .cap-item {
    position: absolute;
    left: 38px;
    right: 38px;
    ${posCss}
    display: flex;
    justify-content: center;
    text-align: center;
    pointer-events: none;
  }
  .cap-pill {
    display: inline-block;
    max-width: ${Math.round(width * 0.88)}px;
    padding: 10px 22px;
    border-radius: 14px;
    font-size: ${fontSizePx}px;
    line-height: 1.3;
    font-weight: 700;
    ${boxCss}
  }
</style>
<script src="../assets/vendor/gsap.min.js"></script>
</head>
<body>
  <div id="captions" class="cap-stage" data-composition-id="captions" data-start="0" data-duration="${totalDurationSec.toFixed(3)}">
    ${itemsMarkup}
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    (function () {
      const tl = gsap.timeline({ paused: true });${animLines}
      tl.set({}, {}, ${totalDurationSec.toFixed(3)});
      window.__timelines['captions'] = tl;
    })();
  </script>
</body>
</html>`;
}

/**
 * Splits each scene's narration into crisp 3-5 word phrase chunks strictly bounded
 * inside that scene's exact [startSec, endSec] speech window so captions never spill across scenes.
 */
function buildSceneLockedSubtitleSegments(
  alignedScenes: AlignedSceneTiming[],
): ReelSubtitleSegment[] {
  const segments: ReelSubtitleSegment[] = [];
  for (const sc of alignedScenes) {
    const raw = String(sc.narration || '').trim();
    if (!raw) continue;
    const phrases = splitCaptionPhrasesWeighted(raw);
    if (phrases.length <= 1) {
      segments.push({
        text: raw,
        startSec: sc.startSec,
        endSec: sc.endSec,
      });
      continue;
    }
    const totalWeight = phrases.reduce((s, p) => s + p.weight, 0) || 1;
    const sceneDur = Math.max(0.4, sc.endSec - sc.startSec);
    let cursor = sc.startSec;
    for (let i = 0; i < phrases.length; i += 1) {
      const isLast = i === phrases.length - 1;
      const chunkDur = isLast
        ? Math.max(0.25, sc.endSec - cursor)
        : Math.max(0.35, (sceneDur * phrases[i].weight) / totalWeight);
      const endSec = isLast ? sc.endSec : Math.min(sc.endSec, cursor + chunkDur);
      segments.push({
        text: phrases[i].text,
        startSec: cursor,
        endSec,
      });
      cursor = endSec;
    }
  }
  return segments;
}

export interface BuiltHyperFramesProject {
  projectDir: string;
  indexHtmlPath: string;
  template: HyperFramesTemplateVariant;
  alignedScenes: AlignedSceneTiming[];
  totalDurationSec: number;
  width: number;
  height: number;
}

/**
 * Generates an offline, self-contained HyperFrames HTML5/GSAP project directory
 * with 8 distinct visual layout templates, phrase-locked captions, procedural SFX/BGM, and bundled fonts.
 */
export async function buildHyperFramesProjectFiles(
  params: HyperFramesRenderParams,
  projectDir: string,
): Promise<BuiltHyperFramesProject> {
  if (!params.scenes.length) {
    throw new Error('At least one scene is required for HyperFrames rendering');
  }

  const isPortrait = params.aspectRatio === '9:16';
  const resolution = params.resolution === '1080p' ? '1080p' : '720p';
  const width = isPortrait ? (resolution === '1080p' ? 1080 : 720) : resolution === '1080p' ? 1920 : 1280;
  const height = isPortrait ? (resolution === '1080p' ? 1920 : 1280) : resolution === '1080p' ? 1080 : 720;
  const fps = Math.max(15, Math.min(30, Number(params.fps || 24)));

  const resolvedTemplate = resolveHyperFramesTemplate(
    params.templateId,
    params.templateSeed || `${params.topic || ''}:${Date.now()}`,
  );

  const compositionsDir = path.join(projectDir, 'compositions');
  const vendorDir = path.join(projectDir, 'assets', 'vendor');
  const fontsDir = path.join(projectDir, 'assets', 'fonts');
  const mediaDir = path.join(projectDir, 'assets', 'media');
  const audioDir = path.join(projectDir, 'assets', 'audio');

  await Promise.all([
    fs.mkdir(compositionsDir, { recursive: true }),
    fs.mkdir(vendorDir, { recursive: true }),
    fs.mkdir(fontsDir, { recursive: true }),
    fs.mkdir(mediaDir, { recursive: true }),
    fs.mkdir(audioDir, { recursive: true }),
  ]);

  const gsapSrc = path.resolve(
    process.cwd(),
    'node_modules',
    'hyperframes',
    'dist',
    'vendor',
    'npm',
    'gsap@3.14.2',
    'dist',
    'gsap.min.js',
  );
  await fs.copyFile(gsapSrc, path.join(vendorDir, 'gsap.min.js'));

  const fontFiles = ['HindSiliguri-SemiBold.ttf', 'HindSiliguri-Bold.ttf'];
  for (const fontName of fontFiles) {
    const srcFont = path.resolve(process.cwd(), 'assets', 'fonts', fontName);
    await fs.copyFile(srcFont, path.join(fontsDir, fontName)).catch(() => undefined);
  }

  const totalDurationSec = Math.max(1.5, await getAudioDurationSec(params.audioPath));
  const hasExactTimings =
    Array.isArray(params.exactTimings) && params.exactTimings.length === params.scenes.length;

  let alignedScenes: AlignedSceneTiming[];
  if (hasExactTimings) {
    alignedScenes = params.scenes.map((sc, idx) => {
      const slot = params.exactTimings![idx];
      const isLast = idx === params.scenes.length - 1;
      const startSec = Math.max(0, slot.startSec);
      const endSec = isLast ? totalDurationSec : Math.min(totalDurationSec, slot.endSec);
      return {
        ...sc,
        startSec,
        endSec,
        durationSec: Math.max(0.4, endSec - startSec),
      };
    });
  } else {
    const aligned = await alignSegmentsToSpeechAudio({
      audioPath: params.audioPath,
      items: params.scenes.map((sc) => ({
        text: sc.narration || sc.headline || 'Scene',
        weightHintSec: sc.durationSec,
      })),
    });
    alignedScenes = params.scenes.map((sc, idx) => {
      const slot = aligned[idx];
      return {
        ...sc,
        startSec: slot ? slot.startSec : 0,
        endSec: slot ? slot.endSec : totalDurationSec,
        durationSec: slot ? Math.max(0.6, slot.durationSec) : Math.max(0.6, sc.durationSec),
      };
    });
  }

  const voiceExt = path.extname(params.audioPath) || '.mp3';
  const voiceRel = `assets/audio/voiceover${voiceExt}`;
  await fs.copyFile(params.audioPath, path.join(projectDir, voiceRel));

  const sfxKinds: Array<'whoosh' | 'pop' | 'cash' | 'alert'> = ['whoosh', 'pop', 'cash', 'alert'];
  await Promise.all(
    sfxKinds.map((kind) =>
      fs.writeFile(path.join(audioDir, `sfx-${kind}.wav`), generateProceduralSfxWav(kind)),
    ),
  );

  let bgmRel: string | null = null;
  if (params.musicPreset && params.musicPreset !== 'none') {
    if (params.musicPreset === 'custom' && params.customMusicPath) {
      const bgmExt = path.extname(params.customMusicPath) || '.mp3';
      bgmRel = `assets/audio/bgm${bgmExt}`;
      await fs.copyFile(params.customMusicPath, path.join(projectDir, bgmRel)).catch(() => {
        bgmRel = null;
      });
    }
    if (!bgmRel) {
      bgmRel = 'assets/audio/bgm.wav';
      await fs.writeFile(
        path.join(audioDir, 'bgm.wav'),
        generateProceduralBgmWav(totalDurationSec, params.musicPreset === 'ambient_calm'),
      );
    }
  }

  let logoRelSrc: string | null = null;
  if (params.logoPath) {
    const ext = path.extname(params.logoPath) || '.png';
    logoRelSrc = `assets/media/brand-logo${ext}`;
    await fs.copyFile(params.logoPath, path.join(projectDir, logoRelSrc)).catch(() => {
      logoRelSrc = null;
    });
  }

  const palette = getTemplatePalette(resolvedTemplate, params.backdropTheme);

  const sceneClipTags: string[] = [];
  const sfxAudioTags: string[] = [];

  for (let idx = 0; idx < alignedScenes.length; idx += 1) {
    const sc = alignedScenes[idx];
    let mediaRelSrc: string | null = null;
    let mediaType: 'video' | 'image' | 'graphic' | 'none' = 'none';

    if (sc.clipPath) {
      const ext = path.extname(sc.clipPath) || '.mp4';
      const rel = `assets/media/scene-${idx}${ext}`;
      await fs.copyFile(sc.clipPath, path.join(projectDir, rel)).catch(() => undefined);
      mediaRelSrc = rel;
      mediaType = 'video';
    } else if (sc.imagePath) {
      const ext = path.extname(sc.imagePath) || '.png';
      const rel = `assets/media/scene-${idx}${ext}`;
      await fs.copyFile(sc.imagePath, path.join(projectDir, rel)).catch(() => undefined);
      mediaRelSrc = rel;
      mediaType = sc.mediaKind === '2d' ? 'graphic' : 'image';
    }

    let presenterRelSrc: string | null = null;
    if (sc.presenterImagePath) {
      const ext = path.extname(sc.presenterImagePath) || '.png';
      const rel = `assets/media/presenter-${idx}${ext}`;
      await fs.copyFile(sc.presenterImagePath, path.join(projectDir, rel)).catch(() => undefined);
      presenterRelSrc = rel;
    }

    const sceneHtml = buildSceneHtml({
      scene: sc,
      sceneIdx: idx,
      totalScenes: alignedScenes.length,
      width,
      height,
      isPortrait,
      template: resolvedTemplate,
      palette,
      mediaRelSrc,
      mediaType,
      presenterRelSrc,
      logoRelSrc,
    });
    const sceneFileRel = `compositions/scene-${idx + 1}.html`;
    await fs.writeFile(path.join(projectDir, sceneFileRel), sceneHtml, 'utf8');

    sceneClipTags.push(
      `    <div class="clip" data-start="${sc.startSec.toFixed(3)}" data-duration="${sc.durationSec.toFixed(3)}" data-composition-src="${sceneFileRel}"></div>`,
    );

    const sfxKind = sc.sfxKind || (idx === 0 ? 'whoosh' : idx % 2 === 0 ? 'pop' : 'whoosh');
    if (sfxKind !== 'none' && sc.startSec + 0.35 <= totalDurationSec) {
      sfxAudioTags.push(
        `    <audio id="sfx-${idx}" src="assets/audio/sfx-${sfxKind}.wav" data-start="${sc.startSec.toFixed(3)}" data-duration="0.320" volume="0.22"></audio>`,
      );
    }
  }

  let captionsTrackTag = '';
  if (params.subtitleStyle !== 'none') {
    const subtitleSegments = buildSceneLockedSubtitleSegments(alignedScenes);
    if (subtitleSegments.length > 0) {
      const captionsHtml = buildCaptionsHtml({
        segments: subtitleSegments,
        width,
        height,
        isPortrait,
        totalDurationSec,
        subtitleStyle: params.subtitleStyle,
        subtitlePosition: params.subtitlePosition,
        accentColor: palette.accent,
        isLightPalette: palette.isLight,
      });
      await fs.writeFile(path.join(compositionsDir, 'captions.html'), captionsHtml, 'utf8');
      captionsTrackTag = `    <div class="clip" data-track-kind="captions" data-start="0" data-duration="${totalDurationSec.toFixed(3)}" data-composition-src="compositions/captions.html"></div>`;
    }
  }

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(params.topic || 'AIFeedHQ Motion Video')}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${width}px; height: ${height}px; overflow: hidden; background: ${palette.bg}; }
  #root { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; }
  .clip { position: absolute; inset: 0; width: 100%; height: 100%; }
</style>
<script src="assets/vendor/gsap.min.js"></script>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="${totalDurationSec.toFixed(3)}" data-width="${width}" data-height="${height}" data-fps="${fps}">
${sceneClipTags.join('\n')}
${captionsTrackTag}
    <audio id="voiceover" src="${voiceRel}" data-start="0" data-duration="${totalDurationSec.toFixed(3)}" volume="1.0"></audio>
${bgmRel ? `    <audio id="bgm" src="${bgmRel}" data-start="0" data-duration="${totalDurationSec.toFixed(3)}" volume="0.14" data-duck-to="0.06" data-duck-trigger="voiceover"></audio>\n` : ''}${sfxAudioTags.join('\n')}
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines['main'] = gsap.timeline({ paused: true });
  </script>
</body>
</html>`;

  const indexHtmlPath = path.join(projectDir, 'index.html');
  await fs.writeFile(indexHtmlPath, indexHtml, 'utf8');

  return {
    projectDir,
    indexHtmlPath,
    template: resolvedTemplate,
    alignedScenes,
    totalDurationSec,
    width,
    height,
  };
}

async function acquireHyperFramesRenderLock(ownerId: string): Promise<boolean> {
  const deadline = Date.now() + HYPERFRAMES_LOCK_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    const acquired = await acquireDistributedLock(
      HYPERFRAMES_LOCK_KEY,
      ownerId,
      HYPERFRAMES_LOCK_TTL_SEC,
    );
    if (acquired) return true;
    await sleep(2500);
  }
  return false;
}

/**
 * Renders a HyperFrames Motion + B-Roll video using headless Chromium (`hyperframes render`)
 * guarded by a strict Redis concurrency-1 lock so shared VPS CPUs never thrash.
 * Automatically falls back to FFmpeg `renderHybridTimelineVideo` if headless Chrome is unavailable.
 */
export async function renderHyperFramesMotionVideo(params: HyperFramesRenderParams): Promise<{
  outputPath: string;
  engine: 'hyperframes' | 'ffmpeg_fallback';
  template: HyperFramesTemplateVariant;
  durationSec: number;
}> {
  const projectDir = path.join(params.tempDir, `hf-project-${randomUUID()}`);
  const built = await buildHyperFramesProjectFiles(params, projectDir);
  const lockOwner = `hf-${randomUUID()}`;
  let locked = false;

  try {
    if (!params.skipLock) {
      locked = await acquireHyperFramesRenderLock(lockOwner);
      if (!locked) {
        throw new Error('HyperFrames render worker busy timeout');
      }
    }

    const cliEntry = path.resolve(
      process.cwd(),
      'node_modules',
      'hyperframes',
      'bin',
      'hyperframes.mjs',
    );
    const args = [
      cliEntry,
      'render',
      projectDir,
      '-o',
      params.outputPath,
      '--fps',
      String(Math.max(15, Math.min(30, Number(params.fps || 24)))),
      '--quality',
      'looks',
      '--low-memory-mode',
      '--frames-cache-dir',
      'off',
      '--quiet',
    ];
    if (process.platform === 'linux' && process.env.HYPERFRAMES_BROWSER_GPU !== 'true') {
      args.push('--no-browser-gpu');
    }

    try {
      await execFileAsync(process.execPath, args, {
        cwd: process.cwd(),
        timeout: HYPERFRAMES_RENDER_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
      });
      await fs.access(params.outputPath);
      return {
        outputPath: params.outputPath,
        engine: 'hyperframes',
        template: built.template,
        durationSec: built.totalDurationSec,
      };
    } catch (hfErr) {
      console.warn(
        '[HyperFrames] Headless CLI render fell back to FFmpeg hybrid timeline:',
        hfErr instanceof Error ? hfErr.message : String(hfErr),
      );
    }

    const fallbackScenes: HybridSceneClipSpec[] = [];
    for (const sc of built.alignedScenes) {
      if (sc.clipPath) {
        fallbackScenes.push({
          kind: 'video',
          filePath: sc.clipPath,
          durationSec: sc.durationSec,
        });
      } else if (sc.imagePath) {
        fallbackScenes.push({
          kind: 'image',
          filePath: sc.imagePath,
          durationSec: sc.durationSec,
          containCard: sc.mediaKind === '2d',
        });
      }
    }
    if (fallbackScenes.length === 0) {
      throw new Error('No fallback visual scenes available after HyperFrames error');
    }

    const mappedSubtitleStyle: LongVideoSubtitleStyle =
      params.subtitleStyle === 'none'
        ? 'none'
        : params.subtitleStyle === 'yellow' || params.subtitleStyle === 'gold'
          ? 'yellow'
          : params.subtitleStyle === 'outline'
            ? 'outline'
            : params.subtitleStyle === 'ocean'
              ? 'ocean'
              : 'pill';

    await renderHybridTimelineVideo({
      scenes: fallbackScenes,
      aspectRatio: params.aspectRatio,
      resolution: params.resolution || '720p',
      audioPath: params.audioPath,
      outputPath: params.outputPath,
      tempDir: params.tempDir,
      subtitleStyle: mappedSubtitleStyle,
      subtitleSegments: buildSceneLockedSubtitleSegments(built.alignedScenes),
    });

    return {
      outputPath: params.outputPath,
      engine: 'ffmpeg_fallback',
      template: built.template,
      durationSec: built.totalDurationSec,
    };
  } finally {
    if (locked) {
      await releaseDistributedLock(HYPERFRAMES_LOCK_KEY, lockOwner).catch(() => undefined);
    }
    await fs.rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface HyperFramesCarouselSlideInput {
  index: number;
  headline: string;
  bodyText?: string;
  badgeText?: string;
  graphicPath?: string;
  customImagePath?: string;
}

export interface HyperFramesCarouselRenderParams {
  topic: string;
  aspectRatio: '4:5' | '1:1' | '9:16';
  slides: HyperFramesCarouselSlideInput[];
  outputDir: string;
  templateId?: HyperFramesTemplateId;
  templateSeed?: string;
  backdropTheme?: ReelMotionBackdropTheme;
  logoPath?: string;
  skipLock?: boolean;
}

function buildSmartCarouselSlideHtml(params: {
  slide: HyperFramesCarouselSlideInput;
  slideIdx: number;
  totalSlides: number;
  width: number;
  height: number;
  template: HyperFramesTemplateVariant;
  palette: PaletteConfig;
  mediaRelSrc: string | null;
  mediaIsPhoto: boolean;
  logoRelSrc: string | null;
  isBengali: boolean;
}): string {
  const {
    slide,
    slideIdx,
    totalSlides,
    width,
    height,
    template,
    palette,
    mediaRelSrc,
    mediaIsPhoto,
    logoRelSrc,
    isBengali,
  } = params;

  const isCover = slideIdx === 0;
  const isLast = slideIdx === totalSlides - 1;
  const stepNum = String(slideIdx + 1).padStart(2, '0');
  const totalStr = String(totalSlides).padStart(2, '0');
  const defaultBadge = isCover
    ? isBengali
      ? 'মূল বিষয়'
      : 'COVER GUIDE'
    : isLast
      ? isBengali
        ? `শেষ ধাপ · ${stepNum}/${totalStr}`
        : `KEY TAKEAWAY · ${stepNum}/${totalStr}`
      : isBengali
        ? `পয়েন্ট ${stepNum} / ${totalStr}`
        : `STEP ${stepNum} / ${totalStr}`;
  const badge = escapeHtml(slide.badgeText?.trim() || defaultBadge);
  const headline = escapeHtml((slide.headline || `Slide ${slideIdx + 1}`).trim());
  const body = escapeHtml((slide.bodyText || '').trim());
  const footerCta = isLast
    ? isBengali
      ? 'পোস্টটি সেভ ও শেয়ার করুন ★'
      : 'Save & Share This Guide ★'
    : isBengali
      ? 'পরের স্লাইড দেখুন →'
      : 'Swipe to Continue →';

  const isSquare = width === height;
  const isLight = Boolean(palette.isLight);
  const isEditorial = template === 'editorial_bold';
  const isBento = template === 'bento_stat_card';
  const isSplit = template === 'split_story_vertical';
  const isFullbleed = template === 'cinematic_fullbleed';
  const isKinetic = template === 'kinetic_big_type';
  const isMinimalRail = template === 'minimal_rail_badge';

  const headSizePx = isCover
    ? headline.length > 52
      ? 54
      : 66
    : headline.length > 55
      ? 42
      : isSquare
        ? 46
        : 52;
  const bodySizePx = isSquare ? 26 : 30;
  const graphicBoxH = isSquare ? 290 : height >= 1600 ? 520 : 390;

  const dotStrip = Array.from({ length: totalSlides }, (_, idx) => {
    const active = idx === slideIdx;
    return `<span style="display:inline-block;height:8px;width:${active ? '34px' : '10px'};border-radius:999px;background:${active ? palette.accent : isLight ? 'rgba(15,23,42,0.18)' : 'rgba(255,255,255,0.22)'};"></span>`;
  }).join('');

  const topSegments = Array.from({ length: totalSlides }, (_, idx) => {
    const done = idx <= slideIdx;
    return `<div style="flex:1;height:5px;border-radius:999px;background:${done ? palette.accent : isLight ? 'rgba(15,23,42,0.14)' : 'rgba(255,255,255,0.18)'};"></div>`;
  }).join('');

  const mediaBlock = mediaRelSrc
    ? isFullbleed && mediaIsPhoto
      ? ''
      : `<div class="media-card">
          ${
            mediaIsPhoto
              ? `<img src="../${mediaRelSrc}" class="media-photo" alt="" />`
              : `<img src="../${mediaRelSrc}" class="media-graphic" alt="" />`
          }
        </div>`
    : `<div class="media-card media-num-card">
        <div class="big-num">${stepNum}</div>
      </div>`;

  const fullbleedBg =
    isFullbleed && mediaRelSrc && mediaIsPhoto
      ? `<img src="../${mediaRelSrc}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0.42;" alt="" />
         <div style="position:absolute;inset:0;background:linear-gradient(180deg, rgba(7,11,20,0.45) 0%, rgba(7,11,20,0.88) 78%);"></div>`
      : '';

  const splitTopTint = isSplit
    ? `<div style="position:absolute;left:0;right:0;bottom:0;height:44%;background:${isLight ? '#FFFFFF' : 'rgba(15,23,42,0.92)'};border-top:2px solid ${palette.accent};"></div>`
    : '';

  const railChrome = isMinimalRail
    ? `<div style="position:absolute;left:28px;top:90px;bottom:90px;width:4px;border-radius:999px;background:${palette.gridColor};overflow:hidden;">
         <div style="width:100%;height:${Math.round(((slideIdx + 1) / totalSlides) * 100)}%;background:${palette.accent};border-radius:999px;"></div>
       </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<style>
  @font-face { font-family: 'HindSiliguriLocal'; src: url('../assets/fonts/HindSiliguri-SemiBold.ttf') format('truetype'); font-weight: 600; }
  @font-face { font-family: 'HindSiliguriLocal'; src: url('../assets/fonts/HindSiliguri-Bold.ttf') format('truetype'); font-weight: 700; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${width}px; height: ${height}px; overflow: hidden;
    background: ${palette.bg};
    color: ${palette.textPrimary};
    font-family: 'HindSiliguriLocal', 'Hind Siliguri', 'Noto Sans Bengali', 'Inter', system-ui, sans-serif;
  }
  .stage {
    position: relative; width: ${width}px; height: ${height}px; overflow: hidden;
    background:
      radial-gradient(circle at 18% 16%, ${palette.glowPrimary} 0%, transparent 52%),
      radial-gradient(circle at 86% 84%, ${palette.glowSecondary} 0%, transparent 52%),
      ${palette.bg};
    padding: ${isSquare ? 56 : 64}px ${isMinimalRail ? 76 : 64}px;
    display: flex; flex-direction: column; justify-content: space-between;
  }
  .grid {
    position: absolute; inset: 0; pointer-events: none;
    background-image:
      ${
        isLight
          ? `radial-gradient(${palette.gridColor} 1.5px, transparent 1.5px)`
          : `linear-gradient(to right, ${palette.gridColor} 1px, transparent 1px), linear-gradient(to bottom, ${palette.gridColor} 1px, transparent 1px)`
      };
    background-size: ${isLight ? '32px 32px' : '48px 48px'};
  }
  .topbar {
    position: relative; z-index: 3; display: flex; align-items: center; justify-content: space-between; gap: 18px;
  }
  .seg-row { flex: 1; display: flex; gap: 8px; align-items: center; }
  .logo-box {
    background: ${isLight ? 'rgba(255,255,255,0.94)' : 'rgba(15,23,42,0.82)'};
    border: 1.5px solid ${palette.borderSubtle};
    border-radius: 14px; padding: 8px 16px; display: flex; align-items: center;
  }
  .logo-img { max-height: 44px; max-width: 150px; object-fit: contain; }
  .content {
    position: relative; z-index: 3; flex: 1;
    display: flex; flex-direction: column; justify-content: center;
    gap: ${isSquare ? 24 : 32}px;
    text-align: ${isEditorial || isMinimalRail || isBento ? 'left' : 'center'};
    align-items: ${isEditorial || isMinimalRail || isBento ? 'flex-start' : 'center'};
  }
  .badge {
    display: inline-block;
    padding: 10px 24px; border-radius: 999px;
    background: ${palette.badgeBg}; color: ${palette.badgeText};
    border: 1.5px solid ${palette.accent};
    font-size: 23px; font-weight: 700; letter-spacing: 0.04em;
  }
  .headline {
    font-size: ${headSizePx}px; font-weight: 700; line-height: 1.24;
    color: ${palette.textPrimary};
    ${palette.textShadow !== 'none' ? `text-shadow: ${palette.textShadow};` : ''}
    overflow-wrap: break-word; max-width: 100%;
  }
  .body-card {
    width: 100%;
    padding: 24px 28px;
    border-radius: ${isBento ? 24 : 20}px;
    background: ${palette.surface};
    border: ${isBento ? `2px solid ${palette.accent}` : `1.5px solid ${palette.borderSubtle}`};
    font-size: ${bodySizePx}px; font-weight: 600; line-height: 1.48;
    color: ${isLight ? '#334155' : 'rgba(241,245,249,0.92)'};
    text-align: ${isEditorial || isMinimalRail || isBento ? 'left' : 'center'};
  }
  .media-card {
    width: ${isKinetic ? `${Math.round(graphicBoxH * 0.92)}px` : '100%'};
    height: ${graphicBoxH}px;
    border-radius: ${isKinetic ? '999px' : isBento ? '28px' : '24px'};
    background: ${palette.surface};
    border: ${isBento ? `2px solid ${palette.accent}` : `1.5px solid ${palette.borderSubtle}`};
    box-shadow: ${isLight ? '0 18px 44px rgba(15,23,42,0.08)' : '0 22px 54px rgba(0,0,0,0.42)'};
    display: flex; align-items: center; justify-content: center;
    overflow: hidden;
  }
  .media-graphic { max-width: 78%; max-height: 82%; object-fit: contain; }
  .media-photo { width: 100%; height: 100%; object-fit: cover; }
  .media-num-card { background: ${palette.accentSoft}; border: 2px solid ${palette.accent}; }
  .big-num { font-size: 118px; font-weight: 700; color: ${palette.accent}; letter-spacing: -0.04em; }
  .footer {
    position: relative; z-index: 3; display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding-top: 16px; border-top: 1px solid ${palette.borderSubtle};
  }
  .dots { display: flex; align-items: center; gap: 8px; }
  .cta { font-size: 23px; font-weight: 700; color: ${palette.accent}; }
</style>
</head>
<body>
  <div id="root" class="stage" data-composition-id="slide-${slideIdx + 1}" data-start="0" data-duration="1.000" data-width="${width}" data-height="${height}" data-fps="24">
    <div class="grid"></div>
    ${fullbleedBg}
    ${splitTopTint}
    ${railChrome}
    <div class="topbar">
      <div class="seg-row">${topSegments}</div>
      ${logoRelSrc ? `<div class="logo-box"><img src="../${logoRelSrc}" class="logo-img" alt="Logo" /></div>` : ''}
    </div>
    <div class="content">
      <span class="badge">${badge}</span>
      <h1 class="headline">${headline}</h1>
      ${mediaBlock}
      ${body ? `<div class="body-card">${body}</div>` : ''}
    </div>
    <div class="footer">
      <div class="dots">${dotStrip}</div>
      <div class="cta">${escapeHtml(footerCta)}</div>
    </div>
  </div>
</body>
</html>`;
}

async function renderCarouselSlideFfmpegFallback(params: {
  width: number;
  height: number;
  bgHex: string;
  outPath: string;
}): Promise<void> {
  const ffmpeg = resolveFfmpegBinary();
  await execFileAsync(ffmpeg, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${params.bgHex}:s=${params.width}x${params.height}`,
    '-frames:v',
    '1',
    params.outPath,
  ]);
}

/**
 * Renders 1..10 crisp static PNG carousel slides via HyperFrames headless Chromium snapshot
 * (`$0` image API cost) with 8 distinct templates and bundled Bengali/Latin typography.
 */
export async function renderHyperFramesCarouselSlides(
  params: HyperFramesCarouselRenderParams,
): Promise<{
  slidePaths: string[];
  template: HyperFramesTemplateVariant;
  engine: 'hyperframes_snapshot' | 'ffmpeg_fallback';
}> {
  if (!params.slides.length) {
    throw new Error('At least one carousel slide is required');
  }

  const width = 1080;
  const height =
    params.aspectRatio === '1:1'
      ? 1080
      : params.aspectRatio === '9:16'
        ? 1920
        : 1350;

  const resolvedTemplate = resolveHyperFramesTemplate(
    params.templateId || 'auto',
    params.templateSeed || `${params.topic}:${Date.now()}`,
  );
  const palette = getTemplatePalette(resolvedTemplate, params.backdropTheme);
  const hasBengali = /[\u0980-\u09FF]/.test(
    `${params.topic} ${params.slides.map((s) => `${s.headline} ${s.bodyText || ''}`).join(' ')}`,
  );

  await fs.mkdir(params.outputDir, { recursive: true });
  const projectDir = await fs.mkdtemp(
    path.join(path.dirname(params.outputDir), 'hf-car-'),
  );
  const snapDir = path.join(projectDir, 'snaps');
  const compositionsDir = path.join(projectDir, 'compositions');
  const vendorDir = path.join(projectDir, 'assets', 'vendor');
  const fontsDir = path.join(projectDir, 'assets', 'fonts');
  const mediaDir = path.join(projectDir, 'assets', 'media');

  let lockOwner = '';
  let locked = false;

  try {
    if (!params.skipLock) {
      lockOwner = `hf-car-${randomUUID().slice(0, 8)}`;
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        locked = await acquireDistributedLock(HYPERFRAMES_LOCK_KEY, lockOwner, 180);
        if (locked) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (!locked) {
        throw new Error('HyperFrames carousel renderer busy timeout');
      }
    }

    await Promise.all([
      fs.mkdir(compositionsDir, { recursive: true }),
      fs.mkdir(vendorDir, { recursive: true }),
      fs.mkdir(fontsDir, { recursive: true }),
      fs.mkdir(mediaDir, { recursive: true }),
      fs.mkdir(snapDir, { recursive: true }),
    ]);

    const gsapSrc = path.resolve(
      process.cwd(),
      'node_modules',
      'hyperframes',
      'dist',
      'vendor',
      'npm',
      'gsap@3.14.2',
      'dist',
      'gsap.min.js',
    );
    await fs.copyFile(gsapSrc, path.join(vendorDir, 'gsap.min.js')).catch(() => undefined);

    for (const fontName of ['HindSiliguri-SemiBold.ttf', 'HindSiliguri-Bold.ttf']) {
      const srcFont = path.resolve(process.cwd(), 'assets', 'fonts', fontName);
      await fs.copyFile(srcFont, path.join(fontsDir, fontName)).catch(() => undefined);
    }

    let logoRelSrc: string | null = null;
    if (params.logoPath) {
      const ext = path.extname(params.logoPath) || '.png';
      logoRelSrc = `assets/media/brand-logo${ext}`;
      await fs.copyFile(params.logoPath, path.join(projectDir, logoRelSrc)).catch(() => {
        logoRelSrc = null;
      });
    }

    const clipTags: string[] = [];
    const snapAtSeconds: string[] = [];

    for (let idx = 0; idx < params.slides.length; idx += 1) {
      const slide = params.slides[idx];
      let mediaRelSrc: string | null = null;
      let mediaIsPhoto = false;

      if (slide.customImagePath) {
        const ext = path.extname(slide.customImagePath) || '.png';
        const rel = `assets/media/slide-${idx}${ext}`;
        await fs.copyFile(slide.customImagePath, path.join(projectDir, rel)).catch(() => undefined);
        mediaRelSrc = rel;
        mediaIsPhoto = true;
      } else if (slide.graphicPath) {
        const ext = path.extname(slide.graphicPath) || '.svg';
        const rel = `assets/media/slide-${idx}${ext}`;
        await fs.copyFile(slide.graphicPath, path.join(projectDir, rel)).catch(() => undefined);
        mediaRelSrc = rel;
        mediaIsPhoto = false;
      }

      const slideHtml = buildSmartCarouselSlideHtml({
        slide,
        slideIdx: idx,
        totalSlides: params.slides.length,
        width,
        height,
        template: resolvedTemplate,
        palette,
        mediaRelSrc,
        mediaIsPhoto,
        logoRelSrc,
        isBengali: hasBengali,
      });

      const compRel = `compositions/slide-${idx + 1}.html`;
      await fs.writeFile(path.join(projectDir, compRel), slideHtml, 'utf8');
      clipTags.push(
        `    <div class="clip" data-start="${idx.toFixed(3)}" data-duration="1.000" data-composition-src="${compRel}"></div>`,
      );
      snapAtSeconds.push(`${idx}.5`);
    }

    const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(params.topic || 'AIFeedHQ Smart Carousel')}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${width}px; height: ${height}px; overflow: hidden; background: ${palette.bg}; }
  #root { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; }
  .clip { position: absolute; inset: 0; width: 100%; height: 100%; }
</style>
<script src="assets/vendor/gsap.min.js"></script>
</head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="${params.slides.length.toFixed(3)}" data-width="${width}" data-height="${height}" data-fps="24">
${clipTags.join('\n')}
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines['main'] = gsap.timeline({ paused: true });
  </script>
</body>
</html>`;

    await fs.writeFile(path.join(projectDir, 'index.html'), indexHtml, 'utf8');

    const cliEntry = path.resolve(
      process.cwd(),
      'node_modules',
      'hyperframes',
      'bin',
      'hyperframes.mjs',
    );
    const args = [
      cliEntry,
      'snapshot',
      projectDir,
      '-o',
      snapDir,
      '--at',
      snapAtSeconds.join(','),
      '--no-end',
      '--keep',
    ];
    if (process.platform === 'linux' && process.env.HYPERFRAMES_BROWSER_GPU !== 'true') {
      args.push('--no-browser-gpu');
    }

    const outPaths: string[] = [];
    try {
      await execFileAsync(process.execPath, args, {
        cwd: process.cwd(),
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      for (let idx = 0; idx < params.slides.length; idx += 1) {
        const expectedSnap = path.join(snapDir, `at-${snapAtSeconds[idx]}s.png`);
        const destPath = path.join(params.outputDir, `slide-${idx}.png`);
        await fs.copyFile(expectedSnap, destPath);
        outPaths.push(destPath);
      }
      return {
        slidePaths: outPaths,
        template: resolvedTemplate,
        engine: 'hyperframes_snapshot',
      };
    } catch (snapErr) {
      console.warn(
        '[HyperFrames Carousel] Snapshot fell back to FFmpeg cards:',
        snapErr instanceof Error ? snapErr.message : String(snapErr),
      );
      const fallbackPaths: string[] = [];
      const bgHex = `0x${palette.bg.replace('#', '')}`;
      for (let idx = 0; idx < params.slides.length; idx += 1) {
        const destPath = path.join(params.outputDir, `slide-${idx}.png`);
        await renderCarouselSlideFfmpegFallback({
          width,
          height,
          bgHex,
          outPath: destPath,
        });
        fallbackPaths.push(destPath);
      }
      return {
        slidePaths: fallbackPaths,
        template: resolvedTemplate,
        engine: 'ffmpeg_fallback',
      };
    }
  } finally {
    if (locked) {
      await releaseDistributedLock(HYPERFRAMES_LOCK_KEY, lockOwner).catch(() => undefined);
    }
    await fs.rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
