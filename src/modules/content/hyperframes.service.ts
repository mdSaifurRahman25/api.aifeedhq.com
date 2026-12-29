import { randomUUID } from 'node:crypto';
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
} from './ffmpeg.service.js';

const execFileAsync = promisify(execFile);

const HYPERFRAMES_LOCK_KEY = 'lock:hyperframes:render';
const HYPERFRAMES_LOCK_TTL_SEC = 360;
const HYPERFRAMES_LOCK_MAX_WAIT_MS = 420_000;
const HYPERFRAMES_RENDER_TIMEOUT_MS = 330_000;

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
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(1, 22); // mono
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

  // whoosh
  const len = Math.round(sr * 0.32);
  const out = new Float32Array(len);
  let lp = 0;
  let seed = 1337;
  for (let i = 0; i < len; i += 1) {
    const t = i / sr;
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
  bg: string;
  glowPrimary: string;
  glowSecondary: string;
  accent: string;
  accentSoft: string;
  badgeBg: string;
  badgeText: string;
  gridColor: string;
}

function getThemePalette(theme?: ReelMotionBackdropTheme): PaletteConfig {
  switch (theme) {
    case 'emerald_grid':
      return {
        bg: '#041410',
        glowPrimary: 'rgba(16, 185, 129, 0.34)',
        glowSecondary: 'rgba(52, 211, 153, 0.2)',
        accent: '#10B981',
        accentSoft: 'rgba(16, 185, 129, 0.16)',
        badgeBg: 'rgba(16, 185, 129, 0.2)',
        badgeText: '#6EE7B7',
        gridColor: 'rgba(16, 185, 129, 0.08)',
      };
    case 'midnight_gold':
      return {
        bg: '#160D06',
        glowPrimary: 'rgba(245, 158, 11, 0.34)',
        glowSecondary: 'rgba(249, 115, 22, 0.22)',
        accent: '#F59E0B',
        accentSoft: 'rgba(245, 158, 11, 0.16)',
        badgeBg: 'rgba(245, 158, 11, 0.2)',
        badgeText: '#FDE68A',
        gridColor: 'rgba(245, 158, 11, 0.08)',
      };
    case 'crimson_bold':
      return {
        bg: '#16070B',
        glowPrimary: 'rgba(244, 63, 94, 0.34)',
        glowSecondary: 'rgba(251, 113, 133, 0.2)',
        accent: '#F43F5E',
        accentSoft: 'rgba(244, 63, 94, 0.16)',
        badgeBg: 'rgba(244, 63, 94, 0.2)',
        badgeText: '#FDA4AF',
        gridColor: 'rgba(244, 63, 94, 0.08)',
      };
    case 'indigo_aurora':
    default:
      return {
        bg: '#070B14',
        glowPrimary: 'rgba(79, 57, 246, 0.38)',
        glowSecondary: 'rgba(56, 189, 248, 0.2)',
        accent: '#6366F1',
        accentSoft: 'rgba(79, 57, 246, 0.18)',
        badgeBg: 'rgba(99, 102, 241, 0.22)',
        badgeText: '#C7D2FE',
        gridColor: 'rgba(99, 102, 241, 0.08)',
      };
  }
}

function buildSceneHtml(params: {
  scene: AlignedSceneTiming;
  sceneIdx: number;
  totalScenes: number;
  width: number;
  height: number;
  isPortrait: boolean;
  palette: PaletteConfig;
  mediaRelSrc: string | null;
  mediaType: 'video' | 'image' | 'graphic' | 'none';
  presenterRelSrc: string | null;
  logoRelSrc: string | null;
}): string {
  const { scene, sceneIdx, totalScenes, width, height, isPortrait, palette, mediaRelSrc, mediaType, presenterRelSrc, logoRelSrc } = params;
  const clipId = `scene-${sceneIdx + 1}`;
  const dur = Math.max(0.8, scene.durationSec);
  const badge = escapeHtml(scene.badgeText || `PART ${sceneIdx + 1} / ${totalScenes}`);
  const headline = escapeHtml(scene.headline || scene.narration.slice(0, 68));
  const enterDir = scene.enterDirection || (sceneIdx % 2 === 0 ? 'bottom' : 'right');
  const enterX = enterDir === 'left' ? -48 : enterDir === 'right' ? 48 : 0;
  const enterY = enterDir === 'top' ? -42 : enterDir === 'bottom' ? 42 : 18;
  const zoomStart = scene.visualMotion === 'zoom_out' ? 1.1 : 1.0;
  const zoomEnd = scene.visualMotion === 'zoom_out' ? 1.0 : scene.visualMotion === 'none' ? 1.02 : 1.09;

  const progressBars = Array.from({ length: totalScenes })
    .map((_, idx) => {
      const done = idx <= sceneIdx;
      return `<div class="seg" style="background:${done ? palette.accent : 'rgba(255,255,255,0.16)'};"></div>`;
    })
    .join('');

  const cardWidth = isPortrait ? Math.round(width * 0.86) : Math.round(width * 0.56);
  const cardHeight = isPortrait ? Math.round(height * 0.44) : Math.round(height * 0.62);
  const headFontPx = isPortrait ? 38 : 34;
  const badgeFontPx = isPortrait ? 20 : 18;

  let mediaMarkup = '';
  if (mediaType === 'video' && mediaRelSrc) {
    mediaMarkup = `<div class="broll-frame">
      <video id="media-${clipId}" src="../${mediaRelSrc}" muted playsinline preload="auto" data-start="0" data-duration="${dur.toFixed(3)}" style="width:100%;height:100%;object-fit:cover;display:block;"></video>
      <div class="broll-vignette"></div>
    </div>`;
  } else if (mediaType === 'image' && mediaRelSrc) {
    mediaMarkup = `<div class="visual-card">
      <img id="media-${clipId}" src="../${mediaRelSrc}" alt="" style="width:100%;height:100%;object-fit:cover;display:block;" />
      <div class="card-shine"></div>
    </div>`;
  } else if (mediaType === 'graphic' && mediaRelSrc) {
    mediaMarkup = `<div class="graphic-stage">
      <div class="graphic-orb"></div>
      <img id="media-${clipId}" src="../${mediaRelSrc}" alt="" style="max-width:78%;max-height:78%;object-fit:contain;filter:drop-shadow(0 20px 38px rgba(0,0,0,0.5));" />
    </div>`;
  } else {
    mediaMarkup = `<div class="graphic-stage">
      <div class="graphic-orb"></div>
      <div class="abstract-ring"></div>
      <div class="abstract-core">${sceneIdx + 1}</div>
    </div>`;
  }

  const presenterMarkup = presenterRelSrc
    ? `<div class="presenter-pip"><img src="../${presenterRelSrc}" alt="" style="width:100%;height:100%;object-fit:cover;" /></div>`
    : '';

  const logoMarkup = logoRelSrc
    ? `<div class="brand-logo"><img src="../${logoRelSrc}" alt="" style="max-height:36px;max-width:130px;object-fit:contain;display:block;" /></div>`
    : '';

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
    color: #F8FAFC;
  }
  .scene-root {
    position: relative;
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    background:
      radial-gradient(circle at 24% 22%, ${palette.glowPrimary}, transparent 54%),
      radial-gradient(circle at 80% 78%, ${palette.glowSecondary}, transparent 52%),
      ${palette.bg};
  }
  .grid-bg {
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(to right, ${palette.gridColor} 1px, transparent 1px),
      linear-gradient(to bottom, ${palette.gridColor} 1px, transparent 1px);
    background-size: 40px 40px;
    opacity: 0.7;
  }
  .progress-row {
    position: absolute;
    top: ${isPortrait ? 34 : 24}px;
    left: 36px;
    right: ${logoRelSrc ? 190 : 36}px;
    display: flex;
    gap: 8px;
    z-index: 20;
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
    background: rgba(15, 23, 42, 0.72);
    border: 1px solid rgba(255,255,255,0.14);
  }
  .stage-wrap {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: ${isPortrait ? 'column' : 'row'};
    align-items: center;
    justify-content: center;
    gap: ${isPortrait ? 28 : 44}px;
    padding: ${isPortrait ? '88px 42px 210px 42px' : '64px 56px 120px 56px'};
    z-index: 10;
  }
  .copy-col {
    display: flex;
    flex-direction: column;
    align-items: ${isPortrait ? 'center' : 'flex-start'};
    text-align: ${isPortrait ? 'center' : 'left'};
    max-width: ${isPortrait ? Math.round(width * 0.88) : Math.round(width * 0.36)}px;
    gap: 14px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 18px;
    border-radius: 999px;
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
    color: #FFFFFF;
    text-shadow: 0 6px 24px rgba(0, 0, 0, 0.55);
  }
  .broll-frame, .visual-card, .graphic-stage {
    position: relative;
    width: ${cardWidth}px;
    height: ${cardHeight}px;
    border-radius: 24px;
    overflow: hidden;
    border: 1.5px solid rgba(255, 255, 255, 0.16);
    box-shadow: 0 28px 65px rgba(0, 0, 0, 0.58), 0 0 0 1px ${palette.accentSoft};
    background: rgba(15, 23, 42, 0.72);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .broll-vignette {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, rgba(7,11,20,0.08) 0%, rgba(7,11,20,0.45) 100%);
    pointer-events: none;
  }
  .card-shine {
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
  .abstract-ring {
    width: 180px;
    height: 180px;
    border-radius: 999px;
    border: 4px solid ${palette.accent};
    box-shadow: 0 0 42px ${palette.glowPrimary};
  }
  .abstract-core {
    position: absolute;
    font-size: 64px;
    font-weight: 700;
    color: #FFFFFF;
  }
  .presenter-pip {
    position: absolute;
    right: 34px;
    bottom: ${isPortrait ? 200 : 124}px;
    width: ${isPortrait ? 132 : 124}px;
    height: ${isPortrait ? 132 : 124}px;
    border-radius: 22px;
    overflow: hidden;
    border: 2.5px solid ${palette.accent};
    box-shadow: 0 16px 36px rgba(0, 0, 0, 0.55);
    z-index: 22;
  }
</style>
<script src="../assets/vendor/gsap.min.js"></script>
</head>
<body>
  <div id="${clipId}" class="scene-root" data-composition-id="${clipId}" data-start="0" data-duration="${dur.toFixed(3)}">
    <div class="grid-bg"></div>
    <div class="progress-row">${progressBars}</div>
    ${logoMarkup}
    <div class="stage-wrap">
      <div class="copy-col">
        <div class="pill" id="pill-${clipId}">${badge}</div>
        <h1 class="headline" id="head-${clipId}">${headline}</h1>
      </div>
      <div id="visual-${clipId}">
        ${mediaMarkup}
      </div>
    </div>
    ${presenterMarkup}
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    (function () {
      const tl = gsap.timeline({ paused: true });
      tl.fromTo('#pill-${clipId}', { opacity: 0, y: -16 }, { opacity: 1, y: 0, duration: 0.34, ease: 'power2.out' }, 0);
      tl.fromTo('#head-${clipId}', { opacity: 0, x: ${enterX}, y: ${enterY} }, { opacity: 1, x: 0, y: 0, duration: 0.48, ease: 'power3.out' }, 0.08);
      tl.fromTo('#visual-${clipId}', { opacity: 0, scale: 0.94, y: 24 }, { opacity: 1, scale: 1, y: 0, duration: 0.52, ease: 'power3.out' }, 0.12);
      const mediaEl = document.getElementById('media-${clipId}');
      if (mediaEl && mediaEl.tagName === 'IMG') {
        tl.fromTo(mediaEl, { scale: ${zoomStart} }, { scale: ${zoomEnd}, duration: ${Math.max(0.5, dur - 0.15).toFixed(3)}, ease: 'none' }, 0.12);
      }
      tl.to('#pill-${clipId}', { opacity: 0.95, duration: ${dur.toFixed(3)} }, 0);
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
}): string {
  const { segments, width, height, isPortrait, totalDurationSec, subtitleStyle, subtitlePosition, accentColor } = params;
  const posCss =
    subtitlePosition === 'top'
      ? `top: ${isPortrait ? 86 : 44}px;`
      : subtitlePosition === 'center'
        ? `top: 50%; transform: translateY(-50%);`
        : `bottom: ${isPortrait ? 92 : 42}px;`;

  let boxCss =
    'background: rgba(15, 23, 42, 0.86); border: 1.5px solid rgba(255,255,255,0.18); color: #FFFFFF; box-shadow: 0 12px 30px rgba(0,0,0,0.45);';
  if (subtitleStyle === 'yellow' || subtitleStyle === 'gold') {
    boxCss =
      'background: rgba(234, 179, 8, 0.94); border: 2px solid #FEF08A; color: #0F172A; box-shadow: 0 12px 28px rgba(0,0,0,0.42);';
  } else if (subtitleStyle === 'outline') {
    boxCss =
      'background: transparent; border: none; color: #FFFFFF; -webkit-text-stroke: 1.5px #020617; text-shadow: 0 4px 16px rgba(0,0,0,0.92);';
  } else if (subtitleStyle === 'ocean') {
    boxCss = `background: rgba(14, 116, 144, 0.9); border: 1.5px solid ${accentColor}; color: #F0F9FF; box-shadow: 0 12px 28px rgba(0,0,0,0.45);`;
  }

  const fontSizePx = isPortrait ? 34 : 30;
  const itemsMarkup = segments
    .map(
      (seg, idx) =>
        `<div class="cap-item" id="cap-${idx}" style="opacity:0;"><span class="cap-pill">${escapeHtml(seg.text)}</span></div>`,
    )
    .join('\n      ');

  const animLines = segments
    .map((seg, idx) => {
      const start = Math.max(0, seg.startSec);
      const dur = Math.max(0.25, seg.endSec - seg.startSec);
      const fadeOutStart = Math.max(start + 0.1, start + dur - 0.12);
      return `
      tl.fromTo('#cap-${idx}', { opacity: 0, y: 12 }, { opacity: 1, y: 0, duration: 0.14, ease: 'power2.out' }, ${start.toFixed(3)});
      tl.to('#cap-${idx}', { opacity: 0, duration: 0.12, ease: 'power1.in' }, ${fadeOutStart.toFixed(3)});`;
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
    left: 42px;
    right: 42px;
    ${posCss}
    display: flex;
    justify-content: center;
    text-align: center;
    pointer-events: none;
  }
  .cap-pill {
    display: inline-block;
    max-width: ${Math.round(width * 0.88)}px;
    padding: 12px 24px;
    border-radius: 16px;
    font-size: ${fontSizePx}px;
    line-height: 1.32;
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

export interface BuiltHyperFramesProject {
  projectDir: string;
  indexHtmlPath: string;
  alignedScenes: AlignedSceneTiming[];
  totalDurationSec: number;
  width: number;
  height: number;
}

/**
 * Generates an offline, self-contained HyperFrames HTML5/GSAP project directory
 * with bundled fonts, procedural SFX/BGM WAV assets, B-roll clips, and caption tracks.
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

  // Copy bundled local GSAP runtime + fonts (zero network fetches inside headless Chrome)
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

  // Align scenes tightly to spoken audio duration so footage never outlasts speech
  const totalDurationSec = Math.max(1.5, await getAudioDurationSec(params.audioPath));
  const aligned = await alignSegmentsToSpeechAudio({
    audioPath: params.audioPath,
    items: params.scenes.map((sc) => ({
      text: sc.narration || sc.headline || 'Scene',
      weightHintSec: sc.durationSec,
    })),
  });

  const alignedScenes: AlignedSceneTiming[] = params.scenes.map((sc, idx) => {
    const slot = aligned[idx];
    return {
      ...sc,
      startSec: slot ? slot.startSec : 0,
      endSec: slot ? slot.endSec : totalDurationSec,
      durationSec: slot ? Math.max(0.8, slot.durationSec) : Math.max(0.8, sc.durationSec),
    };
  });

  // Copy voiceover audio
  const voiceExt = path.extname(params.audioPath) || '.mp3';
  const voiceRel = `assets/audio/voiceover${voiceExt}`;
  await fs.copyFile(params.audioPath, path.join(projectDir, voiceRel));

  // Generate procedural WAV SFX + optional ambient BGM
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

  const palette = getThemePalette(params.backdropTheme);

  // Copy per-scene media assets and render scene HTML files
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

  // Captions track synced to speech segments
  let captionsTrackTag = '';
  if (params.subtitleStyle !== 'none') {
    const subtitleSegments: ReelSubtitleSegment[] = alignedScenes
      .filter((s) => String(s.narration || '').trim().length > 0)
      .map((s) => ({
        text: s.narration.trim(),
        startSec: s.startSec,
        endSec: s.endSec,
      }));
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
      });
      await fs.writeFile(path.join(compositionsDir, 'captions.html'), captionsHtml, 'utf8');
      captionsTrackTag = `    <div class="clip" data-track-kind="captions" data-start="0" data-duration="${totalDurationSec.toFixed(3)}" data-composition-src="compositions/captions.html"></div>`;
    }
  }

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${escapeHtml(params.topic || 'AIFeedHQ HyperFrames Video')}</title>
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
      subtitleSegments: built.alignedScenes.map((s) => ({
        text: s.narration,
        startSec: s.startSec,
        endSec: s.endSec,
      })),
    });

    return {
      outputPath: params.outputPath,
      engine: 'ffmpeg_fallback',
      durationSec: built.totalDurationSec,
    };
  } finally {
    if (locked) {
      await releaseDistributedLock(HYPERFRAMES_LOCK_KEY, lockOwner).catch(() => undefined);
    }
    await fs.rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
