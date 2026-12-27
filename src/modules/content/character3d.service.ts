/**
 * Stylized 3D Presenter Service (Phase 1 MVP).
 *
 * Keeps VPS CPU/memory overhead minimal by pairing pre-baked transparent 3D character sprites
 * (`assets/characters/<id>/`) with pure-FFmpeg 8kHz spectral viseme extraction so production
 * workers never spawn a headless browser/WebGL context.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type Character3dId = 'mentor-3d' | 'creator-3d' | 'advisor-3d';
export type Character3dEmotion = 'explaining' | 'happy' | 'thinking' | 'alert' | 'chuckle';
export type Character3dGesture = 'explain' | 'idle' | 'point' | 'think' | 'laugh';
export type Character3dFraming = 'stage' | 'closeup' | 'pip' | 'cutaway';
export type Character3dSide = 'center' | 'left' | 'right';
export type Character3dViseme = 'sil' | 'pp' | 'aa' | 'ee' | 'oo';

export interface Character3dCatalogEntry {
  id: Character3dId;
  displayName: string;
  roleLabel: string;
  tagline: string;
  glbPublicPath: string;
  spriteDir: string;
}

export const CHARACTER_3D_CATALOG: Record<Character3dId, Character3dCatalogEntry> = {
  'mentor-3d': {
    id: 'mentor-3d',
    displayName: 'Smart 3D Presenter',
    roleLabel: 'Main Host (Indigo Blazer)',
    tagline: 'Expressive host in tailored blazer & shirt with audio-driven lip-sync',
    glbPublicPath: '/characters/mentor-3d.glb',
    spriteDir: path.resolve(process.cwd(), 'assets', 'characters', 'mentor-3d'),
  },
  'creator-3d': {
    id: 'creator-3d',
    displayName: 'Tech & Story Creator',
    roleLabel: 'Tech / Demo Co-Host (Hoodie + Glasses)',
    tagline: 'Energetic creator in emerald hoodie & glasses for app/mobile/product demos',
    glbPublicPath: '/characters/creator-3d.glb',
    spriteDir: path.resolve(process.cwd(), 'assets', 'characters', 'creator-3d'),
  },
  'advisor-3d': {
    id: 'advisor-3d',
    displayName: 'Friendly Advisor Host',
    roleLabel: 'Advisor / Co-Host (Teal Jacket)',
    tagline: 'Warm articulate advisor in teal jacket & coral scarf for Q&A and storytelling',
    glbPublicPath: '/characters/advisor-3d.glb',
    spriteDir: path.resolve(process.cwd(), 'assets', 'characters', 'advisor-3d'),
  },
};

export function listCharacter3dCatalog(): Character3dCatalogEntry[] {
  return Object.values(CHARACTER_3D_CATALOG);
}

export function normalizeCharacter3dId(raw?: string): Character3dId {
  if (raw === 'creator-3d' || raw === 'advisor-3d' || raw === 'mentor-3d') {
    return raw;
  }
  return 'mentor-3d';
}

const VALID_EMOTIONS = new Set<Character3dEmotion>([
  'explaining',
  'happy',
  'thinking',
  'alert',
  'chuckle',
]);

const GESTURE_TO_STATE: Record<Character3dGesture, Character3dEmotion> = {
  explain: 'explaining',
  idle: 'happy',
  point: 'alert',
  think: 'thinking',
  laugh: 'chuckle',
};

const STATE_TO_DEFAULT_GESTURE: Record<Character3dEmotion, Character3dGesture> = {
  explaining: 'explain',
  happy: 'idle',
  thinking: 'think',
  alert: 'point',
  chuckle: 'laugh',
};

export function resolveCharacter3dSpriteDir(characterId: Character3dId = 'mentor-3d'): string {
  const safeId = normalizeCharacter3dId(characterId);
  return CHARACTER_3D_CATALOG[safeId].spriteDir;
}

/**
 * Assigns dynamic multi-character cast & camera choreography across ordered story scenes
 * so viewers see character switching, side-to-side PiP moves, and visual cutaways cleanly.
 */
export function inferSceneChoreography(
  sceneIndex: number,
  totalScenes: number,
): {
  characterId: Character3dId;
  framing: Character3dFraming;
  side: Character3dSide;
} {
  if (sceneIndex === 0) {
    return { characterId: 'mentor-3d', framing: 'stage', side: 'center' };
  }
  if (totalScenes > 2 && sceneIndex === totalScenes - 1) {
    return { characterId: 'mentor-3d', framing: 'stage', side: 'center' };
  }
  const beat = sceneIndex % 4;
  if (beat === 1) {
    return { characterId: 'creator-3d', framing: 'pip', side: 'right' };
  }
  if (beat === 2) {
    return { characterId: 'creator-3d', framing: 'cutaway', side: 'center' };
  }
  if (beat === 3) {
    return { characterId: 'advisor-3d', framing: 'pip', side: 'left' };
  }
  return { characterId: 'mentor-3d', framing: 'pip', side: 'right' };
}

/**
 * AI Auto-Director: routes each story beat's spoken text to the best-fitting
 * 3D cast host, emotion/gesture, camera framing, and left/right stage placement.
 */
export function direct3dSceneBeat(
  text: string,
  sceneIndex: number,
  totalScenes: number,
): {
  characterId: Character3dId;
  emotion: Character3dEmotion;
  gesture: Character3dGesture;
  framing: Character3dFraming;
  side: Character3dSide;
} {
  const { emotion, gesture } = inferCharacter3dEmotionAndGesture(text, sceneIndex);
  const base = inferSceneChoreography(sceneIndex, totalScenes);

  if (sceneIndex === 0 || (totalScenes > 2 && sceneIndex === totalScenes - 1)) {
    return { ...base, characterId: 'mentor-3d', emotion, gesture, framing: 'stage', side: 'center' };
  }

  const lower = (text || '').toLowerCase();
  if (/দেখুন|উদাহরণ|স্ক্রিন|দৃশ্য|চার্ট|example|screen|demo|look at|watch/.test(lower)) {
    return {
      characterId: base.characterId,
      emotion,
      gesture,
      framing: 'cutaway',
      side: 'center',
    };
  }
  if (
    lower.includes('?') ||
    lower.includes('!') ||
    /গুরুত্বপূর্ণ|সতর্ক|রহস্য|আসল|secret|important|truth|must|wait/.test(lower)
  ) {
    const pickedChar: Character3dId =
      sceneIndex % 2 === 1 ? 'advisor-3d' : 'mentor-3d';
    return {
      characterId: pickedChar,
      emotion,
      gesture,
      framing: 'closeup',
      side: 'center',
    };
  }
  if (
    /ফোন|মোবাইল|অ্যাপ|সেটিং|কম্পিউটার|অনলাইন|ডিজিটাল|গ্যাজেট|phone|mobile|app|tech|gadget|setting|software|ai/.test(
      lower,
    )
  ) {
    return {
      characterId: 'creator-3d',
      emotion,
      gesture,
      framing: 'pip',
      side: sceneIndex % 2 === 1 ? 'right' : 'left',
    };
  }
  if (
    /সতর্ক|ভুল|টিপস|পরামর্শ|হিসাব|বাজেট|সঞ্চয়|সঞ্চয়|টাকা|warning|mistake|advice|budget|save|finance|tip/.test(
      lower,
    )
  ) {
    return {
      characterId: 'advisor-3d',
      emotion,
      gesture,
      framing: 'pip',
      side: sceneIndex % 2 === 0 ? 'left' : 'right',
    };
  }

  return {
    ...base,
    emotion,
    gesture,
  };
}

/**
 * Chooses `'3d_presenter'` vs `'2d_animation'` cleanly when a workspace runs in `'mixed'` mode,
 * alternating against the previous Reel style to avoid streaks while leaning toward topic fit.
 */
export function chooseMixedReelVisualStyle(params: {
  topic: string;
  previousWas3d?: boolean | null;
  tieBreakerSeed?: string;
}): '2d_animation' | '3d_presenter' {
  if (params.previousWas3d === true) {
    return '2d_animation';
  }
  if (params.previousWas3d === false) {
    return '3d_presenter';
  }

  const lower = (params.topic || '').toLowerCase();
  if (/কেন|কীভাবে|কিভাবে|গল্প|টিপস|ভুল|গাইড|story|how|guide|tip|mistake|tutorial/.test(lower)) {
    return '3d_presenter';
  }
  if (/%|৫০-৩০-২০|ফর্মুলা|রিটার্ন|formula|percent|stats|checklist/.test(lower)) {
    return '2d_animation';
  }

  const seed = params.tieBreakerSeed || params.topic || '';
  let sum = 0;
  for (let i = 0; i < seed.length; i += 1) {
    sum += seed.charCodeAt(i);
  }
  return sum % 2 === 0 ? '3d_presenter' : '2d_animation';
}

/**
 * Infers expressive 3D emotional state & body gesture from scene narration/headline
 * when the user leaves auto-detect or wants scene-by-scene organic variety.
 */
export function inferCharacter3dEmotionAndGesture(
  text: string,
  sceneIndex: number,
  explicitEmotion?: string,
  explicitGesture?: string,
): { emotion: Character3dEmotion; gesture: Character3dGesture } {
  if (explicitEmotion && VALID_EMOTIONS.has(explicitEmotion as Character3dEmotion)) {
    const emotion = explicitEmotion as Character3dEmotion;
    const gesture =
      explicitGesture && explicitGesture in GESTURE_TO_STATE
        ? (explicitGesture as Character3dGesture)
        : STATE_TO_DEFAULT_GESTURE[emotion];
    return { emotion, gesture };
  }

  if (explicitGesture && explicitGesture in GESTURE_TO_STATE) {
    const gesture = explicitGesture as Character3dGesture;
    return { emotion: GESTURE_TO_STATE[gesture], gesture };
  }

  const lower = (text || '').toLowerCase();
  if (
    lower.includes('?') ||
    /কেন|কিভাবে|কীভাবে|ভাবুন|প্রশ্ন|how|why|think|wonder|secret/.test(lower)
  ) {
    return { emotion: 'thinking', gesture: 'think' };
  }
  if (
    lower.includes('!') ||
    /সতর্ক|ভুল|ক্ষতি|বিপদ|ট্র্যাপ|avoid|mistake|warning|trap|never|alert|risk/.test(lower)
  ) {
    return { emotion: 'alert', gesture: 'point' };
  }
  if (/মজা|হাসি|হাহা|গল্প|joke|funny|laugh|chuckle|smile/.test(lower)) {
    return { emotion: 'chuckle', gesture: 'laugh' };
  }
  if (
    sceneIndex === 0 ||
    /স্বাগত|লাভ|সাফল্য|ধন্যবাদ|সুখ|profit|success|happy|win|grow|bonus/.test(lower)
  ) {
    return { emotion: sceneIndex === 0 ? 'happy' : 'happy', gesture: 'idle' };
  }

  return { emotion: 'explaining', gesture: 'explain' };
}

function resolveFfmpegBin(): string {
  const configured = process.env.FFMPEG_PATH?.trim();
  return configured || 'ffmpeg';
}

export interface PhoneticSubtitleHint {
  startSec: number;
  endSec: number;
  text: string;
}

function resolvePhoneticBiasForText(text: string): Character3dViseme | null {
  const lower = (text || '').toLowerCase();
  const roundCount = (lower.match(/[oouuোৌুূওউঊ]/g) || []).length;
  const eeCount = (lower.match(/[eeiiিীেৈইঈএ]/g) || []).length;
  const aaCount = (lower.match(/[aaাআ]/g) || []).length;
  if (roundCount > eeCount + 1 && roundCount > aaCount) return 'oo';
  if (eeCount > aaCount + 1) return 'ee';
  if (aaCount > 0) return 'aa';
  return null;
}

export interface SpeechPerformanceFrame {
  viseme: Character3dViseme;
  energyLevel: 0 | 1 | 2;
}

/**
 * Extracts 15fps (`bucketSec = 1/15`) acoustic viseme + vocal energy level (`0=pause, 1=normal, 2=peak`)
 * from any voice file so body gestures, head nods, and mouth visemes react together to real speech cadence.
 */
export async function extractSpeechPerformanceTimeline(
  audioPath: string,
  bucketSec = 1 / 15,
  ffmpegBin?: string,
  subtitleHints?: PhoneticSubtitleHint[],
): Promise<SpeechPerformanceFrame[]> {
  try {
    const sampleRate = 8000;
    const { stdout } = await execFileAsync(
      ffmpegBin?.trim() || resolveFfmpegBin(),
      ['-v', 'error', '-i', audioPath, '-vn', '-f', 's16le', '-ac', '1', '-ar', String(sampleRate), 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 15_000 },
    );

    const totalSamples = Math.floor(stdout.length / 2);
    if (totalSamples <= 0) return [];

    const samplesPerBucket = Math.max(16, Math.round(sampleRate * bucketSec));
    const features: Array<{ rms: number; lowRatio: number; highRatio: number; zcr: number }> = [];
    let globalMaxRms = 0;

    for (let offset = 0; offset < totalSamples; offset += samplesPerBucket) {
      const end = Math.min(totalSamples, offset + samplesPerBucket);
      const count = Math.max(1, end - offset);
      let sumSq = 0;
      let sumLowSq = 0;
      let sumHighSq = 0;
      let zcrCount = 0;
      let prev = 0;
      const ring = [0, 0, 0, 0, 0, 0];

      for (let i = offset; i < end; i += 1) {
        const s = stdout.readInt16LE(i * 2) / 32768;
        sumSq += s * s;

        const idx = (i - offset) % 6;
        ring[idx] = s;
        const low = (ring[0] + ring[1] + ring[2] + ring[3] + ring[4] + ring[5]) / 6;
        sumLowSq += low * low;

        const diff = s - prev;
        sumHighSq += diff * diff;

        if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) {
          zcrCount += 1;
        }
        prev = s;
      }

      const rms = Math.sqrt(sumSq / count);
      const lowRms = Math.sqrt(sumLowSq / count);
      const highRms = Math.sqrt(sumHighSq / count);
      const lowRatio = rms > 1e-5 ? lowRms / rms : 0;
      const highRatio = rms > 1e-5 ? highRms / rms : 0;
      const zcr = zcrCount / count;

      features.push({ rms, lowRatio, highRatio, zcr });
      if (rms > globalMaxRms) globalMaxRms = rms;
    }

    if (globalMaxRms < 0.012) {
      return features.map(() => ({ viseme: 'sil', energyLevel: 0 }));
    }

    const silenceFloor = Math.max(0.012, globalMaxRms * 0.11);
    const activeVals = features
      .filter((f) => f.rms > silenceFloor)
      .map((f) => f.rms)
      .sort((a, b) => a - b);
    const midThreshold =
      activeVals.length > 0
        ? activeVals[Math.min(activeVals.length - 1, Math.floor(activeVals.length * 0.45))]
        : globalMaxRms * 0.35;
    const peakThreshold =
      activeVals.length > 0
        ? activeVals[Math.min(activeVals.length - 1, Math.floor(activeVals.length * 0.72))]
        : globalMaxRms * 0.62;

    let openStreak = 0;
    return features.map((f, idx) => {
      if (f.rms <= silenceFloor) {
        openStreak = 0;
        return { viseme: 'sil' as Character3dViseme, energyLevel: 0 as const };
      }
      openStreak += 1;
      const energyLevel: 1 | 2 = f.rms >= peakThreshold ? 2 : 1;

      const t = idx * bucketSec;
      const hint = subtitleHints?.find((h) => t >= h.startSec && t < h.endSec);
      const phoneticBias = hint ? resolvePhoneticBiasForText(hint.text) : null;

      let viseme: Character3dViseme;
      if (openStreak % 6 === 0 && f.rms < midThreshold * 1.3) {
        viseme = 'pp';
      } else if (f.rms < midThreshold * 0.72) {
        viseme = 'pp';
      } else if (f.zcr > 0.33 || f.highRatio > 0.62) {
        viseme = 'ee';
      } else if (f.lowRatio > 0.76 && f.highRatio < 0.38) {
        viseme = 'oo';
      } else if (phoneticBias && openStreak % 3 === 1) {
        viseme = phoneticBias;
      } else {
        viseme = openStreak % 5 === 4 ? 'ee' : 'aa';
      }

      return { viseme, energyLevel };
    });
  } catch {
    return [];
  }
}

export async function extractSpeechVisemeTimeline(
  audioPath: string,
  bucketSec = 1 / 15,
  ffmpegBin?: string,
  subtitleHints?: PhoneticSubtitleHint[],
): Promise<Character3dViseme[]> {
  const perf = await extractSpeechPerformanceTimeline(
    audioPath,
    bucketSec,
    ffmpegBin,
    subtitleHints,
  );
  return perf.map((p) => p.viseme);
}

export interface Character3dTimelineWindow {
  startSec: number;
  endSec: number;
  characterId?: Character3dId;
  emotion: Character3dEmotion;
  framing: Character3dFraming;
  side?: Character3dSide;
  narration?: string;
}

export interface Character3dConcatResult {
  concatPath: string;
  fps: number;
  totalDurationSec: number;
  frameCount: number;
}

function escapeConcatFilePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
}

/**
 * Generates an FFmpeg `concat` demuxer script mapping every audio-synced 15fps bucket
 * to its matching pre-baked 3D character transparent sprite `(emotion, phase, viseme)`
 * with organic ping-pong body motion + periodic natural blinking.
 */
export async function buildCharacter3dConcatFile(params: {
  characterId?: Character3dId;
  audioPath: string;
  totalDurationSec: number;
  windows: Character3dTimelineWindow[];
  tempDir: string;
  ffmpegBin?: string;
}): Promise<Character3dConcatResult | null> {
  const defaultCharacterId = normalizeCharacter3dId(params.characterId);
  const defaultSpriteDir = resolveCharacter3dSpriteDir(defaultCharacterId);
  if (!existsSync(path.join(defaultSpriteDir, 'explaining_p0_sil.png'))) {
    return null;
  }

  const fps = 15;
  const bucketSec = 1 / fps;
  const hints: PhoneticSubtitleHint[] = params.windows
    .filter((w) => w.narration && w.narration.trim().length > 0)
    .map((w) => ({
      startSec: w.startSec,
      endSec: w.endSec,
      text: w.narration!.trim(),
    }));
  const perfFrames = await extractSpeechPerformanceTimeline(
    params.audioPath,
    bucketSec,
    params.ffmpegBin,
    hints.length > 0 ? hints : undefined,
  );
  const totalFrames = Math.max(
    perfFrames.length,
    Math.ceil(Math.max(1, params.totalDurationSec) * fps),
  );

  // Audio-energy-driven 6-keyframe gesture state machine (pause -> soft talk -> vocal peak)
  const softGestureCycle = [1, 1, 2, 2, 5, 5];
  const peakGestureCycle = [3, 3, 4, 4, 3, 5];
  const frameFiles: string[] = [];
  let gestureHoldIdx = 0;
  let silenceRun = 0;

  for (let i = 0; i < totalFrames; i += 1) {
    const t = i * bucketSec;
    const win =
      params.windows.find((w) => t >= w.startSec && t < w.endSec) ||
      params.windows[params.windows.length - 1] || {
        startSec: 0,
        endSec: params.totalDurationSec,
        characterId: defaultCharacterId,
        emotion: 'explaining' as Character3dEmotion,
        framing: 'stage' as Character3dFraming,
        side: 'center' as Character3dSide,
      };

    const charDir = resolveCharacter3dSpriteDir(win.characterId || defaultCharacterId);
    const framePerf = perfFrames[i] || { viseme: 'sil' as Character3dViseme, energyLevel: 0 as const };
    const viseme = framePerf.viseme;

    let phase = 0;
    if (framePerf.energyLevel === 0) {
      silenceRun += 1;
      // Only relax fully to calm rest p0 when pause exceeds ~0.2s so quick syllables don't jitter
      phase = silenceRun >= 3 ? 0 : 5;
    } else {
      silenceRun = 0;
      gestureHoldIdx += 1;
      phase =
        framePerf.energyLevel === 2
          ? peakGestureCycle[gestureHoldIdx % peakGestureCycle.length]
          : softGestureCycle[gestureHoldIdx % softGestureCycle.length];
    }

    // Natural eye blink ~every 3.5 seconds during brief pauses or low movement
    const isBlink = i > 6 && i % 52 === 0 && (viseme === 'sil' || viseme === 'pp');

    const candidate = isBlink
      ? path.join(charDir, `${win.emotion}_blink.png`)
      : path.join(charDir, `${win.emotion}_p${phase}_${viseme}.png`);
    const fallback = path.join(charDir, `${win.emotion}_p0_sil.png`);
    const rootFallback = path.join(defaultSpriteDir, 'explaining_p0_sil.png');
    frameFiles.push(
      existsSync(candidate) ? candidate : existsSync(fallback) ? fallback : rootFallback,
    );
  }

  if (frameFiles.length === 0) return null;

  // Run-length compress adjacent identical sprites so FFmpeg concat executes swiftly
  const lines: string[] = [];
  let runStart = 0;
  for (let i = 1; i <= frameFiles.length; i += 1) {
    if (i === frameFiles.length || frameFiles[i] !== frameFiles[runStart]) {
      const count = i - runStart;
      const dur = (count * bucketSec).toFixed(4);
      lines.push(`file '${escapeConcatFilePath(frameFiles[runStart])}'`);
      lines.push(`duration ${dur}`);
      runStart = i;
    }
  }
  // FFmpeg concat spec requires trailing `file` entry without duration for final frame hold
  lines.push(`file '${escapeConcatFilePath(frameFiles[frameFiles.length - 1])}'`);

  const concatPath = path.join(params.tempDir, 'character-3d-frames.txt');
  await fs.writeFile(concatPath, lines.join('\n'), 'utf8');

  return {
    concatPath,
    fps,
    totalDurationSec: frameFiles.length * bucketSec,
    frameCount: frameFiles.length,
  };
}
