import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { AppError } from '../../core/errors.js';
import { getActiveTtsConfig } from '../admin/platformSettings.service.js';
import { PostType } from '../posts/posts.model.js';
import {
  extractWorkspaceVoiceSampleBinary,
  IWorkspaceConfig,
  WorkspaceConfig,
  WorkspaceVoiceMode,
} from '../workspaces/workspaces.model.js';
import {
  concatAudioClips,
  getAudioDurationSec,
  resolveFfmpegBinary,
  trimSpeechClipAudio,
} from './ffmpeg.service.js';

const execFileAsync = promisify(execFile);
const DEFAULT_ZEOTOOL_BASE_URL = 'https://zeotool.com/api/public/v1';

export type TtsProvider = 'elevenlabs' | 'kokoro' | 'zeotool' | 'edge-tts';

export interface TtsResult {
  filePath: string;
  provider: TtsProvider;
  voice?: string;
  usedFallback?: boolean;
}

export interface TtsOverrideConfig {
  ttsProvider?: TtsProvider;
  ttsEdgeVoice?: string;
  ttsKokoroVoice?: string;
  ttsElevenLabsVoiceId?: string;
  ttsElevenLabsModelId?: string;
  ttsZeoToolVoiceId?: string;
  ttsZeoToolModelId?: string;
}

export interface CustomerPlatformVoiceOption {
  id: string;
  name: string;
  gender: string;
  locale: string;
  description: string;
  isDefault: boolean;
}

export interface CustomerPlatformVoiceCatalog {
  engineLabel: string;
  supportsCustomCloning: boolean;
  defaultVoiceId: string;
  voices: CustomerPlatformVoiceOption[];
}

export interface ZeoToolVoiceItem {
  voice_id: string;
  name: string;
  gender: string;
  age: string;
  accent: string;
  languages: string[];
}

export interface ZeoToolClonedVoiceItem {
  id: string;
  voice_id: string;
  voice_name: string;
  description: string;
  language: string;
  restricted: boolean;
  created_at: string;
}

export function getAvailableTtsProvider(): TtsProvider {
  if (process.env.ZEOTOOL_API_KEY?.trim()) return 'zeotool';
  if (process.env.ELEVENLABS_API_KEY?.trim()) return 'elevenlabs';
  return 'edge-tts';
}

export function resolveEdgeVoiceForText(
  text: string,
  preferredVoice?: string,
): string {
  const configured = preferredVoice?.trim() || process.env.EDGE_TTS_VOICE?.trim() || '';
  const hasBengali = /[\u0980-\u09FF]/.test(text);
  if (hasBengali) {
    return configured.startsWith('bn-') ? configured : 'bn-BD-PradeepNeural';
  }
  if (configured && !configured.startsWith('bn-')) {
    return configured;
  }
  return 'en-US-AriaNeural';
}

function parseClampedEnvFloat(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

const KOKORO_VOICE_CATALOG: ReadonlyArray<Omit<CustomerPlatformVoiceOption, 'isDefault'>> = [
  { id: 'af_heart', name: 'Heart (US English Female · Natural)', gender: 'Female', locale: 'en-US', description: 'Warm expressive Kokoro-82M neural narrator ($0)' },
  { id: 'af_bella', name: 'Bella (US English Female · Crisp)', gender: 'Female', locale: 'en-US', description: 'Clear storytelling US female voice ($0)' },
  { id: 'af_nova', name: 'Nova (US English Female · Modern)', gender: 'Female', locale: 'en-US', description: 'Upbeat SaaS & tech presenter voice ($0)' },
  { id: 'af_sky', name: 'Sky (US English Female · Bright)', gender: 'Female', locale: 'en-US', description: 'Bright social reel voice ($0)' },
  { id: 'am_michael', name: 'Michael (US English Male · Authority)', gender: 'Male', locale: 'en-US', description: 'Deep finance & documentary male narrator ($0)' },
  { id: 'am_adam', name: 'Adam (US English Male · Conversational)', gender: 'Male', locale: 'en-US', description: 'Steady explanatory US male voice ($0)' },
  { id: 'am_fenrir', name: 'Fenrir (US English Male · Energetic)', gender: 'Male', locale: 'en-US', description: 'High-energy social hook voice ($0)' },
  { id: 'am_liam', name: 'Liam (US English Male · Friendly)', gender: 'Male', locale: 'en-US', description: 'Clean educational narrator ($0)' },
  { id: 'bf_emma', name: 'Emma (UK English Female)', gender: 'Female', locale: 'en-GB', description: 'Polished British narrator ($0)' },
  { id: 'bm_george', name: 'George (UK English Male)', gender: 'Male', locale: 'en-GB', description: 'Classic British documentary voice ($0)' },
  { id: 'bm_daniel', name: 'Daniel (UK English Male · Modern)', gender: 'Male', locale: 'en-GB', description: 'Sharp tech & business UK voice ($0)' },
  { id: 'hm_omega', name: 'Omega (Hindi Male)', gender: 'Male', locale: 'hi-IN', description: 'Kokoro-82M Hindi male voice ($0)' },
  { id: 'hf_alpha', name: 'Alpha (Hindi Female)', gender: 'Female', locale: 'hi-IN', description: 'Kokoro-82M Hindi female voice ($0)' },
  { id: 'ef_dora', name: 'Dora (Spanish Female)', gender: 'Female', locale: 'es', description: 'Kokoro-82M Spanish voice ($0)' },
  { id: 'ff_siwis', name: 'Siwis (French Female)', gender: 'Female', locale: 'fr-FR', description: 'Kokoro-82M French voice ($0)' },
  { id: 'jf_alpha', name: 'Alpha (Japanese Female)', gender: 'Female', locale: 'ja', description: 'Kokoro-82M Japanese voice ($0)' },
  { id: 'zf_xiaoxiao', name: 'Xiaoxiao (Mandarin Female)', gender: 'Female', locale: 'zh-CN', description: 'Kokoro-82M Mandarin voice ($0)' },
];

export function resolveKokoroModelFiles(): { modelPath: string; voicesPath: string; ready: boolean } {
  const cacheRoot = path.join(os.homedir(), '.cache', 'hyperframes', 'tts');
  const modelPath = process.env.KOKORO_MODEL_PATH?.trim() || path.join(cacheRoot, 'models', 'kokoro-v1.0.onnx');
  const voicesPath = process.env.KOKORO_VOICES_PATH?.trim() || path.join(cacheRoot, 'voices', 'voices-v1.0.bin');
  return { modelPath, voicesPath, ready: existsSync(modelPath) && existsSync(voicesPath) };
}

function resolveKokoroPythonBinary(): string | null {
  const configured = process.env.KOKORO_PYTHON_PATH?.trim();
  if (configured && existsSync(configured)) return configured;

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const winCandidates = [
      path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
      path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
      'C:\\Python312\\python.exe',
    ];
    for (const c of winCandidates) {
      if (c && existsSync(c)) return c;
    }
  } else {
    for (const linuxBin of ['/opt/kokoro-venv/bin/python', '/usr/bin/python3', 'python3']) {
      if (linuxBin === 'python3' || existsSync(linuxBin)) return linuxBin;
    }
  }
  return null;
}

async function synthesizeWithKokoro(params: {
  text: string;
  outputPath: string;
  voice: string;
  speed?: number;
}): Promise<boolean> {
  const pythonBin = resolveKokoroPythonBinary();
  const models = resolveKokoroModelFiles();
  const scriptPath = path.resolve(process.cwd(), 'assets', 'scripts', 'kokoro_tts.py');
  if (!pythonBin || !models.ready || !existsSync(scriptPath)) {
    return false;
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-kokoro-'));
  const textFile = path.join(tempDir, 'script.txt');
  const wavFile = path.join(tempDir, 'voice.wav');
  try {
    await fs.writeFile(textFile, params.text, 'utf8');
    await execFileAsync(
      pythonBin,
      [
        scriptPath,
        '--text-file',
        textFile,
        '--out-wav',
        wavFile,
        '--voice',
        params.voice || 'af_heart',
        '--speed',
        String(params.speed ?? 1.0),
      ],
      {
        env: {
          ...process.env,
          KOKORO_MODEL_PATH: models.modelPath,
          KOKORO_VOICES_PATH: models.voicesPath,
        },
        timeout: 120_000,
      },
    );
    const ffmpegBin = resolveFfmpegBinary();
    await execFileAsync(
      ffmpegBin,
      ['-y', '-i', wavFile, '-ar', '44100', '-ac', '2', '-c:a', 'libmp3lame', '-b:a', '128k', params.outputPath],
      { timeout: 60_000 },
    );
    return true;
  } catch (err) {
    console.warn('[tts:kokoro] Kokoro-82M synthesis failed, falling back:', err instanceof Error ? err.message : err);
    return false;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function synthesizeWithElevenLabs(params: {
  text: string;
  outputPath: string;
  voiceId: string;
  modelId: string;
}): Promise<void> {
  const apiKey = process.env.ELEVENLABS_API_KEY!.trim();
  const voiceId =
    params.voiceId.trim() || process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM';
  const modelId =
    params.modelId.trim() || process.env.ELEVENLABS_MODEL_ID || 'eleven_v3';

  const chunks = splitTextIntoSpeechChunks(params.text, 1800);
  const synthesizeChunk = async (chunkText: string): Promise<Buffer> => {
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'xi-api-key': apiKey,
        },
        body: JSON.stringify({
          text: chunkText,
          model_id: modelId,
          output_format: 'mp3_44100_128',
        }),
        signal: AbortSignal.timeout(90_000),
      },
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`ElevenLabs TTS error (${res.status}): ${errText.slice(0, 300)}`);
    }

    return Buffer.from(await res.arrayBuffer());
  };

  if (chunks.length === 1) {
    await fs.writeFile(params.outputPath, await synthesizeChunk(chunks[0]));
    return;
  }

  await synthesizeChunkedMp3({
    chunks,
    outputPath: params.outputPath,
    synthesizeChunk,
  });
}

function getZeoToolBaseUrl(): string {
  return (
    process.env.ZEOTOOL_BASE_URL?.trim().replace(/\/+$/, '') ||
    DEFAULT_ZEOTOOL_BASE_URL
  );
}

function resolveZeoToolAssetUrl(rawUrl: string): string {
  const customBase = process.env.ZEOTOOL_BASE_URL?.trim();
  if (!customBase) return rawUrl;
  try {
    const parsedAsset = new URL(rawUrl);
    if (
      parsedAsset.hostname === 'zeotool.com' ||
      parsedAsset.hostname === 'www.zeotool.com'
    ) {
      const proxyOrigin = new URL(customBase).origin;
      return `${proxyOrigin}${parsedAsset.pathname}${parsedAsset.search}${parsedAsset.hash}`;
    }
  } catch {
    // Keep original URL if parsing fails
  }
  return rawUrl;
}

function formatNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const c = cause as {
      code?: string;
      errno?: number | string;
      message?: string;
      hostname?: string;
      address?: string;
      port?: number;
    };
    const parts = [
      err.message,
      c.code ? `code=${c.code}` : '',
      c.message && c.message !== err.message ? c.message : '',
      c.hostname ? `host=${c.hostname}` : '',
      c.address ? `addr=${c.address}${c.port ? `:${c.port}` : ''}` : '',
    ].filter(Boolean);
    return parts.join(' | ');
  }
  return err.message;
}

function requestViaNodeHttp(
  targetUrl: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  },
  redirectCount = 0,
): Promise<{ status: number; bodyBuffer: Buffer }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const transport = parsed.protocol === 'http:' ? http : https;
    const req = transport.request(
      parsed,
      {
        method: options.method || 'GET',
        headers: options.headers,
        family: 4,
        timeout: options.timeoutMs ?? 60_000,
      },
      (res) => {
        const status = res.statusCode ?? 500;
        if (
          status >= 300 &&
          status < 400 &&
          res.headers.location &&
          redirectCount < 3
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, parsed).toString();
          resolve(requestViaNodeHttp(nextUrl, options, redirectCount + 1));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status, bodyBuffer: Buffer.concat(chunks) });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout after ${options.timeoutMs ?? 60_000}ms`));
    });
    req.on('error', reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

async function fetchWithNodeIpv4Fallback(
  url: string,
  init: RequestInit & { timeoutMs?: number },
): Promise<{ status: number; bodyBuffer: Buffer }> {
  try {
    const res = await fetch(url, {
      ...init,
      signal: init.signal || AbortSignal.timeout(init.timeoutMs ?? 60_000),
    });
    const bodyBuffer = Buffer.from(await res.arrayBuffer());
    return { status: res.status, bodyBuffer };
  } catch (fetchErr) {
    try {
      return await requestViaNodeHttp(url, {
        method: init.method || 'GET',
        headers: {
          'User-Agent': 'AIFeedHQ-Server/1.0',
          ...((init.headers as Record<string, string> | undefined) || {}),
        },
        body: typeof init.body === 'string' ? init.body : undefined,
        timeoutMs: init.timeoutMs ?? 60_000,
      });
    } catch (httpsErr) {
      throw new AppError(
        `Could not reach ZeoTool API: fetch(${formatNetworkError(fetchErr)}) | ipv4(${formatNetworkError(httpsErr)})`,
        502,
        'UPSTREAM_PROVIDER_ERROR',
      );
    }
  }
}

async function zeoToolFetchJson<T>(
  endpointPath: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const apiKey = (process.env.ZEOTOOL_API_KEY || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .trim();
  if (!apiKey) {
    throw new AppError(
      'ZEOTOOL_API_KEY is not configured on the server.',
      400,
      'VALIDATION_ERROR',
    );
  }

  const url = `${getZeoToolBaseUrl()}${endpointPath}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json',
    'User-Agent': 'AIFeedHQ-Server/1.0',
    ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    ...((init.headers as Record<string, string> | undefined) || {}),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await fetchWithNodeIpv4Fallback(url, {
      ...init,
      headers,
      timeoutMs: init.timeoutMs ?? 115_000,
    });

    if (res.status === 429 && attempt === 0) {
      await new Promise((r) => setTimeout(r, 2500));
      continue;
    }

    const rawText = res.bodyBuffer.toString('utf8');
    let parsed: {
      success?: boolean;
      data?: T;
      error?: { code?: string; message?: string };
    } = {};
    try {
      parsed = JSON.parse(rawText) as typeof parsed;
    } catch {
      parsed = {};
    }

    const okStatus = res.status >= 200 && res.status < 300;
    if (!okStatus || parsed.success === false || !parsed.data) {
      const code = parsed.error?.code ? `[${parsed.error.code}] ` : '';
      const msg = parsed.error?.message || rawText.slice(0, 300) || `HTTP ${res.status}`;
      const status = res.status >= 400 && res.status < 500 ? res.status : 502;
      throw new AppError(
        `ZeoTool API error (${res.status}): ${code}${msg}`,
        status,
        res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM_PROVIDER_ERROR',
      );
    }

    return parsed.data;
  }

  throw new AppError(
    'ZeoTool API rate limit exceeded after retry.',
    429,
    'RATE_LIMITED',
  );
}

export function splitTextIntoSpeechChunks(text: string, maxChars = 1600): string[] {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return [trimmed];

  const sentences = trimmed.split(/(?<=[।.!?])\s+/);
  const chunks: string[] = [];
  let current = '';

  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let i = 0; i < sentence.length; i += maxChars) {
        chunks.push(sentence.slice(i, i + maxChars));
      }
      continue;
    }

    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length > maxChars) {
      if (current) chunks.push(current);
      current = sentence;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks.length > 0 ? chunks : [trimmed.slice(0, maxChars)];
}

async function synthesizeChunkedMp3(params: {
  chunks: string[];
  outputPath: string;
  synthesizeChunk: (chunkText: string, partOutputPath: string) => Promise<Buffer | void>;
}): Promise<void> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-tts-chunks-'));
  try {
    const partPaths: string[] = [];
    for (let i = 0; i < params.chunks.length; i += 1) {
      const rawPartPath = path.join(tempDir, `part-raw-${i}.mp3`);
      const trimmedPartPath = path.join(tempDir, `part-${i}.mp3`);
      const buf = await params.synthesizeChunk(params.chunks[i], rawPartPath);
      if (buf) {
        await fs.writeFile(rawPartPath, buf);
      }
      await trimSpeechClipAudio({
        inputPath: rawPartPath,
        outputPath: trimmedPartPath,
        expectedText: params.chunks[i],
      });
      partPaths.push(trimmedPartPath);
    }

    await concatAudioClips({
      audioPaths: partPaths,
      outputPath: params.outputPath,
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function synthesizeZeoToolChunkBuffer(params: {
  text: string;
  voiceId: string;
  modelId: string;
}): Promise<Buffer> {
  const hasBengali = /[\u0980-\u09FF]/.test(params.text);
  const payload: Record<string, unknown> = {
    voice_id: params.voiceId,
    text: params.text,
    model: params.modelId,
    ...(hasBengali ? { language_code: 'bn' } : {}),
    stability: parseClampedEnvFloat(process.env.ZEOTOOL_STABILITY, 0.68, 0, 1),
    similarity_boost: parseClampedEnvFloat(process.env.ZEOTOOL_SIMILARITY_BOOST, 0.78, 0, 1),
    style: parseClampedEnvFloat(process.env.ZEOTOOL_STYLE, 0.15, 0, 1),
  };

  const data = await zeoToolFetchJson<{ audio_url?: string }>('/text-to-speech', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

  const audioUrl = data.audio_url?.trim();
  if (!audioUrl) {
    throw new AppError(
      'ZeoTool text-to-speech did not return an audio_url',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  const audioRes = await fetchWithNodeIpv4Fallback(
    resolveZeoToolAssetUrl(audioUrl),
    { timeoutMs: 60_000 },
  );
  if (audioRes.status < 200 || audioRes.status >= 300) {
    throw new AppError(
      `Failed to download ZeoTool audio (${audioRes.status})`,
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }
  return audioRes.bodyBuffer;
}

async function synthesizeWithZeoTool(params: {
  text: string;
  outputPath: string;
  voiceId: string;
  modelId: string;
}): Promise<void> {
  const voiceId =
    params.voiceId.trim() ||
    process.env.ZEOTOOL_VOICE_ID?.trim() ||
    '21m00Tcm4TlvDq8ikWAM';
  const modelId =
    params.modelId.trim() ||
    process.env.ZEOTOOL_TTS_MODEL?.trim() ||
    'eleven_v4';

  // ZeoTool /v1/text-to-speech supports up to 5000 chars per call; use large 4000-char segments
  // to preserve consistent prosody and tone, with automatic 2000-char retry if a large call times out.
  const primaryChunks = splitTextIntoSpeechChunks(params.text, 4000);
  const fetchSegmentBuffer = async (chunkText: string): Promise<Buffer> =>
    synthesizeZeoToolChunkBuffer({
      text: chunkText,
      voiceId,
      modelId,
    });

  if (primaryChunks.length === 1) {
    try {
      const buf = await fetchSegmentBuffer(primaryChunks[0]);
      await fs.writeFile(params.outputPath, buf);
      return;
    } catch (err) {
      if (primaryChunks[0].length <= 2100) {
        throw err;
      }
      console.warn(
        '[tts:zeotool] Single large synthesis failed; retrying in 2000-char chunks:',
        err instanceof Error ? err.message : err,
      );
      await synthesizeChunkedMp3({
        chunks: splitTextIntoSpeechChunks(primaryChunks[0], 2000),
        outputPath: params.outputPath,
        synthesizeChunk: fetchSegmentBuffer,
      });
      return;
    }
  }

  await synthesizeChunkedMp3({
    chunks: primaryChunks,
    outputPath: params.outputPath,
    synthesizeChunk: fetchSegmentBuffer,
  });
}

/**
 * Lists available ElevenLabs voices from ZeoTool (free, zero credits used).
 */
export async function listZeoToolVoices(params?: {
  language?: string;
  search?: string;
  limit?: number;
}): Promise<{ total: number; count: number; voices: ZeoToolVoiceItem[] }> {
  const qs = new URLSearchParams();
  if (params?.language?.trim()) qs.set('language', params.language.trim());
  if (params?.search?.trim()) qs.set('search', params.search.trim());
  if (typeof params?.limit === 'number' && Number.isFinite(params.limit)) {
    qs.set('limit', String(Math.min(1000, Math.max(1, Math.round(params.limit)))));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const data = await zeoToolFetchJson<{
    total?: number;
    count?: number;
    voices?: ZeoToolVoiceItem[];
  }>(`/voices${suffix}`, { method: 'GET' });

  const voices = Array.isArray(data.voices) ? data.voices : [];
  return {
    total: typeof data.total === 'number' ? data.total : voices.length,
    count: typeof data.count === 'number' ? data.count : voices.length,
    voices,
  };
}

/**
 * Lists account-owned cloned voices from ZeoTool (`GET /v1/voice-clones`).
 */
export async function listZeoToolClonedVoices(): Promise<ZeoToolClonedVoiceItem[]> {
  const data = await zeoToolFetchJson<{ voices?: ZeoToolClonedVoiceItem[] }>(
    '/voice-clones',
    { method: 'GET' },
  );
  return Array.isArray(data.voices) ? data.voices : [];
}

async function synthesizeSingleEdgeTtsChunk(
  text: string,
  outputPath: string,
  voice: string,
): Promise<void> {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

  const outputDir = path.dirname(outputPath);
  const { audioFilePath } = await tts.toFile(outputDir, text);
  if (path.resolve(audioFilePath) !== path.resolve(outputPath)) {
    await fs.rename(audioFilePath, outputPath);
  }
}

async function synthesizeWithEdgeTts(
  text: string,
  outputPath: string,
  voice: string,
): Promise<void> {
  const chunks = splitTextIntoSpeechChunks(text, 2200);
  if (chunks.length === 1) {
    await synthesizeSingleEdgeTtsChunk(chunks[0], outputPath, voice);
    return;
  }

  await synthesizeChunkedMp3({
    chunks,
    outputPath,
    synthesizeChunk: async (chunkText, partOutputPath) => {
      const chunkDir = path.dirname(partOutputPath);
      const chunkSubDir = path.join(chunkDir, path.basename(partOutputPath, '.mp3'));
      await fs.mkdir(chunkSubDir, { recursive: true });
      const rawChunkFile = path.join(chunkSubDir, 'audio.mp3');
      await synthesizeSingleEdgeTtsChunk(chunkText, rawChunkFile, voice);
      await fs.rename(rawChunkFile, partOutputPath);
    },
  });
}

/**
 * Synthesizes speech audio (`.mp3`) using the active Super Admin provider (`edge-tts`,
 * `fish-audio`, or `elevenlabs`), gracefully falling back to Bangladeshi Edge-TTS if a
 * commercial provider key is not configured yet.
 */
export async function synthesizeSpeech(
  text: string,
  outputPath: string,
  overrideConfig?: TtsOverrideConfig,
): Promise<TtsResult> {
  const cleanText = text.trim();
  if (!cleanText) {
    throw new Error('Cannot synthesize empty voiceover text');
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const storedConfig = await getActiveTtsConfig();
  const effective = {
    ttsProvider: overrideConfig?.ttsProvider || storedConfig.ttsProvider,
    ttsEdgeVoice: overrideConfig?.ttsEdgeVoice || storedConfig.ttsEdgeVoice,
    ttsKokoroVoice:
      overrideConfig?.ttsKokoroVoice ?? storedConfig.ttsKokoroVoice,
    ttsElevenLabsVoiceId:
      overrideConfig?.ttsElevenLabsVoiceId ?? storedConfig.ttsElevenLabsVoiceId,
    ttsElevenLabsModelId:
      overrideConfig?.ttsElevenLabsModelId || storedConfig.ttsElevenLabsModelId,
    ttsZeoToolVoiceId:
      overrideConfig?.ttsZeoToolVoiceId ?? storedConfig.ttsZeoToolVoiceId,
    ttsZeoToolModelId:
      overrideConfig?.ttsZeoToolModelId || storedConfig.ttsZeoToolModelId,
  };

  if (effective.ttsProvider === 'kokoro') {
    const hasBengali = /[\u0980-\u09FF]/.test(cleanText);
    if (hasBengali) {
      console.info(
        '[tts:kokoro] Bengali script detected; Kokoro-82M has no Bengali voice, routing cleanly to Bangladeshi Edge-TTS.',
      );
      const bnEdgeVoice = resolveEdgeVoiceForText(cleanText, effective.ttsEdgeVoice);
      await synthesizeWithEdgeTts(cleanText, outputPath, bnEdgeVoice);
      return {
        filePath: outputPath,
        provider: 'edge-tts',
        voice: bnEdgeVoice,
        usedFallback: true,
      };
    }
    const kokoroVoice = effective.ttsKokoroVoice || process.env.KOKORO_VOICE?.trim() || 'af_heart';
    const kokoroOk = await synthesizeWithKokoro({
      text: cleanText,
      outputPath,
      voice: kokoroVoice,
    });
    if (kokoroOk) {
      return {
        filePath: outputPath,
        provider: 'kokoro',
        voice: kokoroVoice,
        usedFallback: false,
      };
    }
    console.warn(
      '[tts:kokoro] Kokoro-82M runtime/models unavailable on host; falling back cleanly to Edge-TTS.',
    );
  }

  if (effective.ttsProvider === 'zeotool') {
    if (process.env.ZEOTOOL_API_KEY?.trim()) {
      const voiceId =
        effective.ttsZeoToolVoiceId ||
        process.env.ZEOTOOL_VOICE_ID?.trim() ||
        '21m00Tcm4TlvDq8ikWAM';
      await synthesizeWithZeoTool({
        text: cleanText,
        outputPath,
        voiceId,
        modelId: effective.ttsZeoToolModelId,
      });
      return {
        filePath: outputPath,
        provider: 'zeotool',
        voice: voiceId,
        usedFallback: false,
      };
    }
    console.warn(
      '[tts] ZeoTool is selected, but ZEOTOOL_API_KEY is not configured; falling back to Bangladeshi Edge-TTS.',
    );
  }

  if (effective.ttsProvider === 'elevenlabs') {
    if (process.env.ELEVENLABS_API_KEY?.trim()) {
      const voiceId =
        effective.ttsElevenLabsVoiceId ||
        process.env.ELEVENLABS_VOICE_ID ||
        '21m00Tcm4TlvDq8ikWAM';
      await synthesizeWithElevenLabs({
        text: cleanText,
        outputPath,
        voiceId,
        modelId: effective.ttsElevenLabsModelId,
      });
      return {
        filePath: outputPath,
        provider: 'elevenlabs',
        voice: voiceId,
        usedFallback: false,
      };
    }
    console.warn(
      '[tts] ElevenLabs is selected, but ELEVENLABS_API_KEY is not configured; falling back to Bangladeshi Edge-TTS.',
    );
  }

  const edgeVoice = resolveEdgeVoiceForText(cleanText, effective.ttsEdgeVoice);
  await synthesizeWithEdgeTts(cleanText, outputPath, edgeVoice);

  return {
    filePath: outputPath,
    provider: 'edge-tts',
    voice: edgeVoice,
    usedFallback: effective.ttsProvider !== 'edge-tts',
  };
}

function selectCloningProvider(
  preferredProvider: TtsProvider,
): 'zeotool' | 'elevenlabs' | null {
  const hasZeo = Boolean(process.env.ZEOTOOL_API_KEY?.trim());
  const hasEl = Boolean(process.env.ELEVENLABS_API_KEY?.trim());
  if (preferredProvider === 'zeotool' && hasZeo) return 'zeotool';
  if (preferredProvider === 'elevenlabs' && hasEl) return 'elevenlabs';
  if (hasZeo) return 'zeotool';
  if (hasEl) return 'elevenlabs';
  return null;
}

async function cloneOnElevenLabs(params: {
  title: string;
  audioBuffer: Buffer;
  fileName: string;
  mimeType: string;
}): Promise<string> {
  const apiKey = process.env.ELEVENLABS_API_KEY!.trim();
  const form = new FormData();
  form.append('name', params.title.slice(0, 80));
  form.append('description', 'AIFeedHQ Brand Voice');
  form.append(
    'files',
    new Blob([new Uint8Array(params.audioBuffer)], { type: params.mimeType }),
    params.fileName,
  );

  const res = await fetch('https://api.elevenlabs.io/v1/voices/add', {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      Accept: 'application/json',
    },
    body: form,
    signal: AbortSignal.timeout(60_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.warn(`[tts:clone] ElevenLabs clone failed (${res.status}): ${errText.slice(0, 300)}`);
    throw new AppError(
      'Voice training could not be completed right now. Please try again shortly.',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  const data = (await res.json()) as { voice_id?: string };
  const voiceId = (data.voice_id || '').trim();
  if (!voiceId) {
    throw new AppError(
      'Voice training did not return a valid voice profile.',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }
  return voiceId;
}

function isWavBuffer(buf: Buffer): boolean {
  return (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  );
}

export async function convertAudioBufferToPlayableMp3(params: {
  audioBuffer: Buffer;
  fileName: string;
}): Promise<{ buffer: Buffer; ext: '.mp3'; contentType: 'audio/mpeg'; cleanFileName: string } | null> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-voice-mp3-'));
  try {
    const ext = path.extname(params.fileName || '') || '.audio';
    const inPath = path.join(tempDir, `input${ext}`);
    const outPath = path.join(tempDir, 'brand-voice.mp3');
    await fs.writeFile(inPath, params.audioBuffer);
    await execFileAsync(resolveFfmpegBinary(), [
      '-y',
      '-i',
      inPath,
      '-t',
      '58',
      '-ac',
      '1',
      '-ar',
      '24000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '96k',
      outPath,
    ]);
    const mp3Buf = await fs.readFile(outPath);
    if (mp3Buf.byteLength >= 1024 && mp3Buf.byteLength <= 10 * 1024 * 1024) {
      return {
        buffer: mp3Buf,
        ext: '.mp3',
        contentType: 'audio/mpeg',
        cleanFileName: 'brand-voice.mp3',
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function getZeoToolAudioJobsPath(suffix = ''): string {
  const base = getZeoToolBaseUrl();
  if (base.endsWith('/api/public/v1')) {
    return `/audio-jobs${suffix}`;
  }
  return `/api/public/v1/audio-jobs${suffix}`;
}

const ZEOTOOL_CLONE_MAX_SECONDS = 28;

async function normalizeSampleToWavBase64(params: {
  audioBuffer: Buffer;
  fileName: string;
  trimSilence?: boolean;
  sampleRate?: 24000 | 44100;
  normalizeLoudness?: boolean;
  maxSeconds?: number;
}): Promise<{ base64: string; durationSec: number; rawDurationSec: number }> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-zt-wav-'));
  const targetRate = params.sampleRate ?? 24000;
  const applyLoudnorm = params.normalizeLoudness ?? true;
  const maxSeconds = Math.min(29, Math.max(15, params.maxSeconds ?? ZEOTOOL_CLONE_MAX_SECONDS));

  const renderWav = async (
    inPath: string,
    outPath: string,
    withSilenceTrim: boolean,
  ): Promise<{ buf: Buffer; dur: number }> => {
    const filters: string[] = ['highpass=f=75'];
    if (applyLoudnorm) {
      // Broadcast speech normalization (-16 LUFS) ensures quiet laptop/phone recordings
      // have consistent speech energy before silence trimming and AI voice cloning.
      filters.push('loudnorm=I=-16:TP=-1.5:LRA=11');
    }
    if (withSilenceTrim) {
      // Run silence trimming AFTER loudnorm so quiet syllables are never chopped out,
      // while dead pauses (>0.45s below -38dB) are cleanly compacted.
      filters.push(
        'silenceremove=start_periods=1:start_duration=0.1:start_threshold=-38dB:stop_periods=-1:stop_duration=0.45:stop_threshold=-38dB',
      );
    }

    await execFileAsync(resolveFfmpegBinary(), [
      '-y',
      '-i',
      inPath,
      '-ac',
      '1',
      '-ar',
      String(targetRate),
      '-af',
      filters.join(','),
      '-t',
      String(maxSeconds),
      '-c:a',
      'pcm_s16le',
      '-f',
      'wav',
      outPath,
    ]);

    const buf = await fs.readFile(outPath);
    const dur = await getAudioDurationSec(outPath).catch(() => 0);
    return { buf, dur };
  };

  try {
    const ext = path.extname(params.fileName || '') || '.audio';
    const inPath = path.join(tempDir, `input${ext}`);
    await fs.writeFile(inPath, params.audioBuffer);

    const measuredDur = await getAudioDurationSec(inPath).catch(() => 0);
    if (measuredDur > 0.5 && measuredDur < 14.5) {
      throw new AppError(
        `Voice sample is too short (${Math.floor(measuredDur)}s). Please provide 15–60 seconds of clear speech.`,
        400,
        'VALIDATION_ERROR',
      );
    }

    let chosen = await renderWav(
      inPath,
      path.join(tempDir, 'sample-primary.wav'),
      Boolean(params.trimSilence),
    );

    // If silence trimming reduced total duration under 15.2s on a >=15s recording,
    // automatically fall back to the untrimmed loudnorm WAV so ZeoTool never sees a <15s clip.
    if (params.trimSilence && chosen.dur < 15.2 && measuredDur >= 14.5) {
      console.warn(
        `[tts:clone] Trimmed audio fell to ${chosen.dur.toFixed(1)}s (raw=${measuredDur.toFixed(1)}s); falling back to untrimmed loudnorm WAV`,
      );
      chosen = await renderWav(
        inPath,
        path.join(tempDir, 'sample-untrimmed.wav'),
        false,
      );
    }

    if (chosen.buf.byteLength < 1024 && isWavBuffer(params.audioBuffer) && params.audioBuffer.byteLength <= 10 * 1024 * 1024) {
      return {
        base64: params.audioBuffer.toString('base64'),
        durationSec: measuredDur,
        rawDurationSec: measuredDur,
      };
    }

    // If 44.1kHz WAV somehow exceeds 10MB (unlikely at <=45s mono), retry at 24kHz
    if (chosen.buf.byteLength > 10 * 1024 * 1024) {
      const fallback24kPath = path.join(tempDir, 'sample-24k.wav');
      await execFileAsync(resolveFfmpegBinary(), [
        '-y',
        '-i',
        inPath,
        '-ac',
        '1',
        '-ar',
        '24000',
        '-af',
        'highpass=f=75,loudnorm=I=-16:TP=-1.5:LRA=11',
        '-t',
        String(maxSeconds),
        '-c:a',
        'pcm_s16le',
        '-f',
        'wav',
        fallback24kPath,
      ]);
      const buf24 = await fs.readFile(fallback24kPath);
      const dur24 = await getAudioDurationSec(fallback24kPath).catch(() => measuredDur);
      if (buf24.byteLength > 10 * 1024 * 1024) {
        throw new AppError(
          'Normalized WAV voice sample exceeds 10MB limit.',
          400,
          'VALIDATION_ERROR',
        );
      }
      return {
        base64: buf24.toString('base64'),
        durationSec: dur24,
        rawDurationSec: measuredDur,
      };
    }

    return {
      base64: chosen.buf.toString('base64'),
      durationSec: chosen.dur || measuredDur,
      rawDurationSec: measuredDur,
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (isWavBuffer(params.audioBuffer) && params.audioBuffer.byteLength <= 10 * 1024 * 1024) {
      return {
        base64: params.audioBuffer.toString('base64'),
        durationSec: 0,
        rawDurationSec: 0,
      };
    }
    throw err;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function isolateVoiceWithZeoTool(wavBase64: string): Promise<{
  buffer: Buffer;
  fileName: string;
}> {
  const startData = await zeoToolFetchJson<{ task_id?: string }>(
    getZeoToolAudioJobsPath(),
    {
      method: 'POST',
      timeoutMs: 65_000,
      body: JSON.stringify({
        tool: 'voice_isolator',
        audio_base64: wavBase64,
        filename: 'sample.wav',
      }),
    },
  );

  const taskId = (startData.task_id || '').trim();
  if (!taskId) {
    throw new AppError(
      'Voice isolator did not return a job ID.',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  for (let pollIdx = 0; pollIdx < 22; pollIdx += 1) {
    if (pollIdx > 0) {
      await new Promise((resolve) => setTimeout(resolve, 4000));
    }
    const statusData = await zeoToolFetchJson<{
      status?: string;
      audio_url?: string;
      error?: string;
    }>(getZeoToolAudioJobsPath(`/${encodeURIComponent(taskId)}`), {
      method: 'GET',
      timeoutMs: 30_000,
    });

    const status = (statusData.status || '').toLowerCase();
    if (status === 'completed' && statusData.audio_url?.trim()) {
      const downloadUrl = resolveZeoToolAssetUrl(statusData.audio_url.trim());
      const dlRes = await fetchWithNodeIpv4Fallback(downloadUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'AIFeedHQ-Server/1.0' },
        timeoutMs: 45_000,
      });
      if (dlRes.status < 200 || dlRes.status >= 300 || dlRes.bodyBuffer.byteLength < 1024) {
        throw new AppError(
          `Failed to download isolated voice audio (${dlRes.status}).`,
          502,
          'UPSTREAM_PROVIDER_ERROR',
        );
      }
      const lowerUrl = downloadUrl.toLowerCase();
      const fileName = lowerUrl.includes('.wav')
        ? 'isolated.wav'
        : lowerUrl.includes('.m4a')
          ? 'isolated.m4a'
          : 'isolated.mp3';
      return { buffer: dlRes.bodyBuffer, fileName };
    }

    if (status === 'failed' || status === 'error') {
      throw new AppError(
        statusData.error || 'Voice isolator job failed.',
        502,
        'UPSTREAM_PROVIDER_ERROR',
      );
    }
  }

  throw new AppError(
    'Voice isolator timed out while cleaning background noise.',
    504,
    'UPSTREAM_PROVIDER_ERROR',
  );
}

function sanitizeVoiceEngineMessage(rawMsg: string): string {
  return rawMsg
    .replace(/zeotool/gi, 'Voice Engine')
    .replace(/elevenlabs/gi, 'Voice Engine')
    .replace(/fish[\s_-]*audio/gi, 'Voice Engine')
    .trim();
}

async function cloneOnZeoTool(params: {
  title: string;
  audioBuffer: Buffer;
  fileName: string;
  mimeType: string;
}): Promise<string> {
  // Stage 1 WAV: Broadcast-loudness (-16 LUFS) + gentle pause compaction at 24kHz mono PCM,
  // capped strictly to 28s because ZeoTool's upstream voice cloner rejects clips over 30s.
  const conditioned = await normalizeSampleToWavBase64({
    audioBuffer: params.audioBuffer,
    fileName: params.fileName,
    trimSilence: true,
    sampleRate: 24000,
    normalizeLoudness: true,
    maxSeconds: ZEOTOOL_CLONE_MAX_SECONDS,
  });
  console.info(
    `[tts:clone] Prepared broadcast WAV: raw=${conditioned.rawDurationSec.toFixed(1)}s, final=${conditioned.durationSec.toFixed(1)}s, b64Len=${conditioned.base64.length}`,
  );

  const attemptClone = async (
    wavB64: string,
    opts: { removeNoise: boolean; language?: string },
  ): Promise<string> => {
    const payload: Record<string, unknown> = {
      voice_name: params.title.slice(0, 80),
      audio_base64: wavB64,
      description: 'AIFeedHQ Brand Voice',
      remove_noise: opts.removeNoise,
    };
    if (opts.language) {
      payload.language = opts.language;
    }

    const data = await zeoToolFetchJson<{ voice_id?: string; id?: string }>(
      '/voice-clones',
      {
        method: 'POST',
        timeoutMs: 65_000,
        body: JSON.stringify(payload),
      },
    );
    const voiceId = (data.voice_id || data.id || '').trim();
    if (!voiceId) {
      throw new AppError(
        'Voice training did not return a valid voice profile.',
        502,
        'UPSTREAM_PROVIDER_ERROR',
      );
    }
    return voiceId;
  };

  const isRetryableCloneFailure = (err: unknown): boolean => {
    const msg = err instanceof Error ? err.message : String(err || '');
    return /GENERATION_FAILED|cleaner recording|502/i.test(msg);
  };

  try {
    // Stage 1: Direct clone with broadcast-normalized 44.1kHz WAV (zero extra isolator credits)
    try {
      return await attemptClone(conditioned.base64, { removeNoise: true, language: 'bn' });
    } catch (firstErr) {
      if (!isRetryableCloneFailure(firstErr)) throw firstErr;
      console.warn(
        '[tts:clone] Stage 1 (conditioned + remove_noise=true + bn) failed:',
        firstErr instanceof Error ? firstErr.message : firstErr,
      );
    }

    // Stage 2: Direct clone without ZeoTool's internal denoiser & auto-detect language
    // (avoids upstream denoiser/language-tag edge-case rejections on already-conditioned speech)
    try {
      return await attemptClone(conditioned.base64, { removeNoise: false });
    } catch (secondErr) {
      if (!isRetryableCloneFailure(secondErr)) throw secondErr;
      console.warn(
        '[tts:clone] Stage 2 (conditioned + remove_noise=false + auto-lang) failed:',
        secondErr instanceof Error ? secondErr.message : secondErr,
      );
    }

    // Stage 3: Full AI Voice Isolator rescue -> re-normalize isolated voice to -16 LUFS -> clone
    let isolatedWavBase64: string | null = null;
    try {
      const isolatorInput = await normalizeSampleToWavBase64({
        audioBuffer: params.audioBuffer,
        fileName: params.fileName,
        trimSilence: false,
        sampleRate: 24000,
        normalizeLoudness: true,
        maxSeconds: ZEOTOOL_CLONE_MAX_SECONDS,
      });
      const isolatedAudio = await isolateVoiceWithZeoTool(isolatorInput.base64);
      const conditionedIso = await normalizeSampleToWavBase64({
        audioBuffer: isolatedAudio.buffer,
        fileName: isolatedAudio.fileName,
        trimSilence: true,
        sampleRate: 24000,
        normalizeLoudness: true,
        maxSeconds: ZEOTOOL_CLONE_MAX_SECONDS,
      });
      isolatedWavBase64 = conditionedIso.base64;
      console.info(
        `[tts:clone] Stage 3 AI Voice Isolator succeeded: final=${conditionedIso.durationSec.toFixed(1)}s`,
      );
    } catch (isoErr) {
      console.warn(
        '[tts:clone] Stage 3 AI Voice Isolator rescue failed:',
        isoErr instanceof Error ? isoErr.message : isoErr,
      );
    }

    if (isolatedWavBase64) {
      try {
        return await attemptClone(isolatedWavBase64, { removeNoise: false });
      } catch (isoCloneErr) {
        if (!isRetryableCloneFailure(isoCloneErr)) throw isoCloneErr;
        console.warn(
          '[tts:clone] Stage 3a (isolated + remove_noise=false) failed; trying remove_noise=true:',
          isoCloneErr instanceof Error ? isoCloneErr.message : isoCloneErr,
        );
        return await attemptClone(isolatedWavBase64, { removeNoise: true });
      }
    }

    // Final fallback if isolator was unavailable: try untrimmed broadcast WAV
    const untrimmed = await normalizeSampleToWavBase64({
      audioBuffer: params.audioBuffer,
      fileName: params.fileName,
      trimSilence: false,
      sampleRate: 24000,
      normalizeLoudness: true,
    });
    return await attemptClone(untrimmed.base64, { removeNoise: false });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err || '');
    console.warn('[tts:clone] ZeoTool clone failed:', rawMsg);
    if (/15[\s\u2013-]+60|too short/i.test(rawMsg)) {
      throw new AppError(
        'Please provide 15–60 seconds of clear speech (recommended 20–45s) and try again.',
        400,
        'VALIDATION_ERROR',
      );
    }
    if (err instanceof AppError) {
      throw new AppError(
        sanitizeVoiceEngineMessage(err.message) ||
          'Voice training failed. Please check the audio quality and try again.',
        err.statusCode,
        err.code,
      );
    }
    throw new AppError(
      sanitizeVoiceEngineMessage(rawMsg) ||
        'Voice training could not be completed right now. Please upload or record 15–60 seconds of clear speech and try again.',
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }
}

/**
 * Clones a user-uploaded audio sample onto whichever backend voice engine is active/available
 * in Super Admin settings without exposing vendor names to tenants.
 */
export async function cloneVoiceFromAudioBuffer(params: {
  title: string;
  audioBuffer: Buffer;
  fileName: string;
  mimeType: string;
  targetProvider?: 'zeotool' | 'elevenlabs';
}): Promise<{ provider: 'zeotool' | 'elevenlabs'; voiceId: string }> {
  const active = await getActiveTtsConfig();
  const provider =
    params.targetProvider || selectCloningProvider(active.ttsProvider);

  if (!provider) {
    throw new AppError(
      'Custom voice training is currently unavailable on this server. Your sample was saved cleanly.',
      503,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }

  if (provider === 'zeotool') {
    const voiceId = await cloneOnZeoTool(params);
    return { provider: 'zeotool', voiceId };
  }

  const voiceId = await cloneOnElevenLabs(params);
  return { provider: 'elevenlabs', voiceId };
}

async function loadSampleAudioBuffer(
  sampleUrl: string,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const cleanUrl = sampleUrl.trim();
  const uploadsMarker = '/uploads/voices/';
  const markerIndex = cleanUrl.indexOf(uploadsMarker);
  if (markerIndex !== -1) {
    const fileName = path.basename(cleanUrl.slice(markerIndex + uploadsMarker.length));
    if (fileName) {
      const localPath = path.resolve(process.cwd(), 'uploads', 'voices', fileName);
      try {
        const buffer = await fs.readFile(localPath);
        const ext = path.extname(fileName).toLowerCase();
        const mimeType =
          ext === '.wav'
            ? 'audio/wav'
            : ext === '.m4a'
              ? 'audio/mp4'
              : ext === '.ogg'
                ? 'audio/ogg'
                : 'audio/mpeg';
        return { buffer, mimeType };
      } catch {
        // Fall through to remote fetch if the local file is not on disk (e.g. R2 worker)
      }
    }
  }

  const res = await fetch(cleanUrl, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch saved voice sample (${res.status})`);
  }
  return {
    buffer: Buffer.from(await res.arrayBuffer()),
    mimeType: res.headers.get('content-type') || 'audio/mpeg',
  };
}

const VOICE_SYNC_FAILURE_COOLDOWN_MS = 30 * 60 * 1000;
const failedVoiceSyncCooldowns = new Map<string, number>();

export function clearWorkspaceVoiceSyncCooldown(workspaceId: string): void {
  const prefix = `${workspaceId}:`;
  for (const key of failedVoiceSyncCooldowns.keys()) {
    if (key.startsWith(prefix)) {
      failedVoiceSyncCooldowns.delete(key);
    }
  }
}

async function syncWorkspaceVoiceToProvider(
  workspace: IWorkspaceConfig,
  provider: 'zeotool' | 'elevenlabs',
): Promise<string | null> {
  if (!workspace.voiceSampleUrl?.trim() && !workspace.voiceSampleContentType?.trim()) {
    return null;
  }
  const cooldownKey = `${workspace._id.toString()}:${provider}`;
  const retryAfter = failedVoiceSyncCooldowns.get(cooldownKey);
  if (retryAfter && Date.now() < retryAfter) {
    return null;
  }

  try {
    let buffer: Buffer;
    let mimeType: string;

    const storedDoc = await WorkspaceConfig.findById(workspace._id)
      .select('+voiceSampleData voiceSampleContentType')
      .lean<Pick<IWorkspaceConfig, 'voiceSampleData' | 'voiceSampleContentType'>>();
    const storedBin = extractWorkspaceVoiceSampleBinary(storedDoc);

    if (storedBin) {
      buffer = storedBin.buffer;
      mimeType = storedBin.contentType;
    } else if (workspace.voiceSampleUrl?.trim()) {
      const loaded = await loadSampleAudioBuffer(workspace.voiceSampleUrl);
      buffer = loaded.buffer;
      mimeType = loaded.mimeType;
    } else {
      return null;
    }

    const cloned = await cloneVoiceFromAudioBuffer({
      title: workspace.voiceName || workspace.name || `ws-${crypto.randomUUID().slice(0, 6)}`,
      audioBuffer: buffer,
      fileName: 'brand-voice.mp3',
      mimeType,
      targetProvider: provider,
    });
    const field = provider === 'zeotool' ? 'voiceZeoToolId' : 'voiceElevenLabsId';
    await WorkspaceConfig.findByIdAndUpdate(workspace._id, {
      $set: { [field]: cloned.voiceId, voiceStatus: 'ready', voiceError: '' },
    });
    failedVoiceSyncCooldowns.delete(cooldownKey);
    return cloned.voiceId;
  } catch (err) {
    failedVoiceSyncCooldowns.set(
      cooldownKey,
      Date.now() + VOICE_SYNC_FAILURE_COOLDOWN_MS,
    );
    console.warn('[tts:workspace] Cross-engine sync skipped (cooldown 30m):', err instanceof Error ? err.message : err);
    return null;
  }
}

const VOICE_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
const customerVoiceCatalogCache = new Map<
  string,
  { expiresAt: number; payload: CustomerPlatformVoiceCatalog }
>();

const EDGE_FALLBACK_VOICES: ReadonlyArray<Omit<CustomerPlatformVoiceOption, 'isDefault'>> = [
  {
    id: 'bn-BD-PradeepNeural',
    name: 'Pradeep (Bangladeshi Male)',
    gender: 'Male',
    locale: 'bn-BD',
    description: 'Clear Dhaka Bangladeshi male narrator for Reels & explainers',
  },
  {
    id: 'bn-BD-NabanitaNeural',
    name: 'Nabanita (Bangladeshi Female)',
    gender: 'Female',
    locale: 'bn-BD',
    description: 'Warm conversational Dhaka female narrator',
  },
  {
    id: 'en-US-AriaNeural',
    name: 'Aria (English Natural)',
    gender: 'Female',
    locale: 'en-US',
    description: 'Natural conversational English presenter voice',
  },
];

function resolveEffectiveEngineForActiveConfig(active: {
  ttsProvider: TtsProvider;
}): TtsProvider {
  if (active.ttsProvider === 'zeotool' && process.env.ZEOTOOL_API_KEY?.trim()) {
    return 'zeotool';
  }
  if (active.ttsProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY?.trim()) {
    return 'elevenlabs';
  }
  if (active.ttsProvider === 'kokoro' && resolveKokoroModelFiles().ready) {
    return 'kokoro';
  }
  return 'edge-tts';
}

function finalizeCustomerVoiceCatalog(params: {
  engineLabel: string;
  supportsCustomCloning: boolean;
  defaultVoiceId: string;
  rawVoices: Array<Omit<CustomerPlatformVoiceOption, 'isDefault'>>;
}): CustomerPlatformVoiceCatalog {
  const seen = new Set<string>();
  const deduped: CustomerPlatformVoiceOption[] = [];
  const defaultId = params.defaultVoiceId.trim();

  for (const voice of params.rawVoices) {
    const id = voice.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push({
      ...voice,
      id,
      isDefault: Boolean(defaultId && id === defaultId),
    });
  }

  if (defaultId && !seen.has(defaultId)) {
    deduped.unshift({
      id: defaultId,
      name: 'AIFeedHQ Default Voice',
      gender: 'Balanced',
      locale: 'bn',
      description: 'Recommended platform voice configured by your administrator',
      isDefault: true,
    });
  }

  deduped.sort((a, b) => {
    const defDiff = Number(b.isDefault) - Number(a.isDefault);
    if (defDiff !== 0) return defDiff;
    const aBn = a.locale.toLowerCase().includes('bn') ? 1 : 0;
    const bBn = b.locale.toLowerCase().includes('bn') ? 1 : 0;
    return bBn - aBn;
  });
  return {
    engineLabel: params.engineLabel,
    supportsCustomCloning: params.supportsCustomCloning,
    defaultVoiceId: defaultId,
    voices: deduped,
  };
}

/**
 * Lists white-labeled preset voices for whichever TTS engine Super Admin has activated.
 * Never exposes internal vendor names or other tenants' private cloned voices.
 */
export async function listCustomerPlatformVoices(params?: {
  search?: string;
}): Promise<CustomerPlatformVoiceCatalog> {
  const active = await getActiveTtsConfig();
  const effectiveEngine = resolveEffectiveEngineForActiveConfig(active);
  const supportsCustomCloning = Boolean(selectCloningProvider(active.ttsProvider));
  const defaultVoiceId =
    effectiveEngine === 'zeotool'
      ? active.ttsZeoToolVoiceId?.trim() || process.env.ZEOTOOL_VOICE_ID?.trim() || '21m00Tcm4TlvDq8ikWAM'
      : effectiveEngine === 'elevenlabs'
        ? active.ttsElevenLabsVoiceId?.trim() || process.env.ELEVENLABS_VOICE_ID?.trim() || '21m00Tcm4TlvDq8ikWAM'
        : effectiveEngine === 'kokoro'
          ? active.ttsKokoroVoice?.trim() || process.env.KOKORO_VOICE?.trim() || 'af_heart'
          : active.ttsEdgeVoice?.trim() || 'bn-BD-PradeepNeural';

  const cacheKey = `${effectiveEngine}:${defaultVoiceId}:${supportsCustomCloning ? '1' : '0'}`;
  const cached = customerVoiceCatalogCache.get(cacheKey);
  let catalog: CustomerPlatformVoiceCatalog | null =
    cached && cached.expiresAt > Date.now() ? cached.payload : null;

  if (!catalog) {
    let rawVoices: Array<Omit<CustomerPlatformVoiceOption, 'isDefault'>> = [];

    if (effectiveEngine === 'zeotool') {
      try {
        const bnRes = await listZeoToolVoices({ language: 'bn', limit: 60 });
        const collected = [...bnRes.voices];
        if (collected.length < 15) {
          const globalRes = await listZeoToolVoices({ limit: 40 });
          collected.push(...globalRes.voices);
        }
        rawVoices = collected.map((v) => ({
          id: v.voice_id,
          name: v.name || 'AIFeedHQ Host',
          gender: v.gender || 'Balanced',
          locale:
            Array.isArray(v.languages) && v.languages.length > 0
              ? v.languages.slice(0, 3).join(', ')
              : v.accent || 'bn',
          description:
            [v.gender, v.age, v.accent].filter(Boolean).join(' · ') ||
            'Studio neural presenter voice',
        }));
      } catch (err) {
        console.warn('[tts:catalog] ZeoTool preset fetch failed:', err instanceof Error ? err.message : err);
      }
    } else if (effectiveEngine === 'elevenlabs') {
      try {
        const res = await fetch('https://api.elevenlabs.io/v1/voices', {
          headers: {
            'xi-api-key': process.env.ELEVENLABS_API_KEY!.trim(),
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(20_000),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            voices?: Array<{
              voice_id?: string;
              name?: string;
              category?: string;
              labels?: Record<string, string>;
            }>;
          };
          rawVoices = (Array.isArray(data.voices) ? data.voices : [])
            .slice(0, 60)
            .map((v) => ({
              id: v.voice_id || '',
              name: v.name || 'AIFeedHQ Host',
              gender: v.labels?.gender || 'Balanced',
              locale: v.labels?.language || v.labels?.accent || 'Multilingual',
              description:
                [v.labels?.gender, v.labels?.age, v.labels?.accent, v.labels?.description]
                  .filter(Boolean)
                  .join(' · ') ||
                v.category ||
                'Studio neural presenter voice',
            }));
        }
      } catch (err) {
        console.warn('[tts:catalog] ElevenLabs voice list failed:', err instanceof Error ? err.message : err);
      }
    } else if (effectiveEngine === 'kokoro') {
      rawVoices = [...KOKORO_VOICE_CATALOG];
    } else {
      rawVoices = [...EDGE_FALLBACK_VOICES];
    }

    catalog = finalizeCustomerVoiceCatalog({
      engineLabel: effectiveEngine === 'edge-tts' ? 'AIFeedHQ Standard' : 'AIFeedHQ Neural',
      supportsCustomCloning,
      defaultVoiceId,
      rawVoices,
    });
    customerVoiceCatalogCache.set(cacheKey, {
      expiresAt: Date.now() + VOICE_CATALOG_CACHE_TTL_MS,
      payload: catalog,
    });
  }

  const query = params?.search?.trim().toLowerCase() || '';
  if (!query) {
    return catalog;
  }

  return {
    ...catalog,
    voices: catalog.voices.filter(
      (v) =>
        v.isDefault ||
        v.name.toLowerCase().includes(query) ||
        v.gender.toLowerCase().includes(query) ||
        v.locale.toLowerCase().includes(query) ||
        v.description.toLowerCase().includes(query),
    ),
  };
}

const VOICEOVER_POST_TYPES = new Set<PostType>(['Reel', 'Story', 'Long_Video']);

export function resolveEffectiveWorkspaceVoiceMode(
  workspace: IWorkspaceConfig | null | undefined,
): WorkspaceVoiceMode {
  if (!workspace) return 'platform_default';
  const hasCustomVoice = Boolean(
    workspace.voiceElevenLabsId?.trim() ||
      workspace.voiceZeoToolId?.trim() ||
      workspace.voiceSampleUrl?.trim(),
  );
  if (
    workspace.voiceMode === 'platform_default' ||
    workspace.voiceMode === 'catalog_preset' ||
    workspace.voiceMode === 'cloned_brand'
  ) {
    if (workspace.voiceMode === 'cloned_brand' && !hasCustomVoice) {
      return 'platform_default';
    }
    return workspace.voiceMode;
  }
  return hasCustomVoice ? 'cloned_brand' : 'platform_default';
}

function buildCatalogPresetOverride(
  activeProvider: TtsProvider,
  presetVoiceId: string | undefined,
): TtsOverrideConfig | undefined {
  const cleanId = presetVoiceId?.trim() || '';
  if (!cleanId) return undefined;

  const isEdgeVoiceId = cleanId.endsWith('Neural') && /^[a-z]{2}-[A-Z]{2}-/.test(cleanId);
  const isKokoroVoiceId = KOKORO_VOICE_CATALOG.some((v) => v.id === cleanId);

  if (activeProvider === 'edge-tts') {
    return isEdgeVoiceId ? { ttsProvider: 'edge-tts', ttsEdgeVoice: cleanId } : undefined;
  }
  if (activeProvider === 'kokoro') {
    return isKokoroVoiceId ? { ttsProvider: 'kokoro', ttsKokoroVoice: cleanId } : undefined;
  }
  if (isEdgeVoiceId || isKokoroVoiceId) {
    // Graceful fallback to Super Admin default if engine changed from Edge/Kokoro to neural provider
    return undefined;
  }
  if (activeProvider === 'zeotool') {
    return { ttsProvider: 'zeotool', ttsZeoToolVoiceId: cleanId };
  }
  if (activeProvider === 'elevenlabs') {
    return { ttsProvider: 'elevenlabs', ttsElevenLabsVoiceId: cleanId };
  }
  return undefined;
}

export async function buildWorkspaceVoicePreviewOverride(params: {
  workspace: IWorkspaceConfig;
  mode?: WorkspaceVoiceMode;
  catalogVoiceId?: string;
}): Promise<TtsOverrideConfig | undefined> {
  const active = await getActiveTtsConfig();
  const mode = params.mode || resolveEffectiveWorkspaceVoiceMode(params.workspace);

  if (mode === 'platform_default') {
    return undefined;
  }
  if (mode === 'catalog_preset') {
    return buildCatalogPresetOverride(
      active.ttsProvider,
      params.catalogVoiceId ?? params.workspace.selectedPlatformVoiceId,
    );
  }
  return resolveClonedWorkspaceVoiceOverride(params.workspace, active.ttsProvider);
}

async function resolveClonedWorkspaceVoiceOverride(
  workspace: IWorkspaceConfig,
  activeProvider: TtsProvider,
): Promise<TtsOverrideConfig | undefined> {
  if (activeProvider === 'zeotool' && process.env.ZEOTOOL_API_KEY?.trim()) {
    const voiceId =
      workspace.voiceZeoToolId?.trim() ||
      (await syncWorkspaceVoiceToProvider(workspace, 'zeotool'));
    if (voiceId) {
      return {
        ttsProvider: 'zeotool',
        ttsZeoToolVoiceId: voiceId,
      };
    }
  }

  if (activeProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY?.trim()) {
    const voiceId =
      workspace.voiceElevenLabsId?.trim() ||
      (await syncWorkspaceVoiceToProvider(workspace, 'elevenlabs'));
    if (voiceId) {
      return {
        ttsProvider: 'elevenlabs',
        ttsElevenLabsVoiceId: voiceId,
      };
    }
  }

  // Only honor legacy cross-vendor workspace clones when Super Admin is on free Edge-TTS/Kokoro;
  // when Super Admin explicitly selects ZeoTool / ElevenLabs, never hijack it
  // with a different vendor's stored workspace voice ID.
  if (activeProvider === 'edge-tts' || activeProvider === 'kokoro') {
    if (workspace.voiceZeoToolId?.trim() && process.env.ZEOTOOL_API_KEY?.trim()) {
      return {
        ttsProvider: 'zeotool',
        ttsZeoToolVoiceId: workspace.voiceZeoToolId.trim(),
      };
    }
    if (workspace.voiceElevenLabsId?.trim() && process.env.ELEVENLABS_API_KEY?.trim()) {
      return {
        ttsProvider: 'elevenlabs',
        ttsElevenLabsVoiceId: workspace.voiceElevenLabsId.trim(),
      };
    }
  }

  return undefined;
}

/**
 * Resolves a workspace's voice selection (`platform_default`, `catalog_preset`, or
 * `cloned_brand`) for whichever TTS engine Super Admin has currently activated.
 * Immediately returns `undefined` for non-audio post types (`Text`, `Image`, `Carousel`)
 * so image/text posts never trigger audio sync work.
 */
export async function resolveWorkspaceVoiceOverride(
  workspace: IWorkspaceConfig | null | undefined,
  postType?: PostType,
): Promise<TtsOverrideConfig | undefined> {
  if (!workspace) return undefined;
  if (postType && !VOICEOVER_POST_TYPES.has(postType)) return undefined;

  const active = await getActiveTtsConfig();
  const effectiveMode = resolveEffectiveWorkspaceVoiceMode(workspace);

  if (effectiveMode === 'platform_default') {
    return undefined;
  }

  if (effectiveMode === 'catalog_preset') {
    return buildCatalogPresetOverride(
      active.ttsProvider,
      workspace.selectedPlatformVoiceId,
    );
  }

  return resolveClonedWorkspaceVoiceOverride(workspace, active.ttsProvider);
}
