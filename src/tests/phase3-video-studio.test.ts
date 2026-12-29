import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { ObjectId } from 'mongodb';
import { createApp } from '../app.js';
import { closeMongoDB, connectToMongoDB, getDb } from '../config/db.js';
import { getAllowedOrigins } from '../config/env.js';
import { closeRedis } from '../config/redis.js';
import { AiCostTelemetryLog } from '../modules/admin/costTelemetry.model.js';
import { CreditTransaction, CreditWallet, Subscription, UsageLedger } from '../modules/billing/billing.model.js';
import { grantPoolCredits } from '../modules/billing/credit.service.js';
import { SocialChannel } from '../modules/channels/channels.model.js';
import {
  cleanRecordedVoiceAudio,
  renderHybridTimelineVideo,
  resolveFfmpegBinary,
} from '../modules/content/ffmpeg.service.js';
import {
  buildHyperFramesProjectFiles,
  HYPERFRAMES_TEMPLATES,
  renderHyperFramesMotionVideo,
  resolveHyperFramesTemplate,
} from '../modules/content/hyperframes.service.js';
import { PostLog } from '../modules/posts/posts.model.js';
import { drainDuePostJobs } from '../modules/posts/posts.service.js';
import { Tenant, TenantMember } from '../modules/tenants/tenants.model.js';
import { WorkspaceConfig } from '../modules/workspaces/workspaces.model.js';

const execFileAsync = promisify(execFile);

const runTag = `p3-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const createdUserIds: string[] = [];
const createdTenantIds: string[] = [];
const createdTempDirs: string[] = [];
const originalFetch = globalThis.fetch;

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFElEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC';

let server: http.Server;
let baseUrl = '';

async function apiRequest<T = Record<string, unknown>>(
  reqPath: string,
  options: {
    method?: string;
    cookie?: string;
    tenantId?: string;
    body?: unknown;
    rawBody?: Buffer;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; json: T; rawText: string; setCookies: string[] }> {
  const headers: Record<string, string> = {
    Origin: getAllowedOrigins()[0] || 'http://localhost:3000',
    ...(options.headers || {}),
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.tenantId) headers['X-Tenant-Id'] = options.tenantId;
  if (options.body !== undefined && !options.rawBody) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await originalFetch(`${baseUrl}${reqPath}`, {
    method: options.method || 'GET',
    headers,
    body: options.rawBody
      ? new Uint8Array(options.rawBody)
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined,
  });

  const rawText = await res.text();
  let json = {} as T;
  try {
    json = rawText ? (JSON.parse(rawText) as T) : ({} as T);
  } catch {
    json = {} as T;
  }
  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies = typeof getSetCookie === 'function' ? getSetCookie.call(res.headers) : [];
  return { status: res.status, json, rawText, setCookies };
}

async function signUpTestUser(label: string) {
  const email = `${runTag}-${label}@example.com`;
  const res = await apiRequest<{ user?: { id: string } }>('/api/auth/sign-up/email', {
    method: 'POST',
    body: { email, password: 'TestPassword123!', name: `${label} User` },
  });
  assert.equal(res.status, 200, `Signup failed: ${res.rawText}`);
  const id = res.json.user?.id || '';
  createdUserIds.push(id);
  const cookie = res.setCookies.map((c) => c.split(';')[0]).join('; ');
  return { id, email, cookie };
}

before(async () => {
  await connectToMongoDB();
  const app = createApp();
  server = app.listen(0);
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 5097;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  globalThis.fetch = originalFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));

  for (const dir of createdTempDirs) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  if (createdTenantIds.length > 0) {
    await AiCostTelemetryLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await PostLog.deleteMany({ tenantId: { $in: createdTenantIds } });
    await SocialChannel.deleteMany({ tenantId: { $in: createdTenantIds } });
    await WorkspaceConfig.deleteMany({ tenantId: { $in: createdTenantIds } });
    await CreditTransaction.deleteMany({ tenantId: { $in: createdTenantIds } });
    await CreditWallet.deleteMany({ tenantId: { $in: createdTenantIds } });
    await UsageLedger.deleteMany({ tenantId: { $in: createdTenantIds } });
    await Subscription.deleteMany({ tenantId: { $in: createdTenantIds } });
    await TenantMember.deleteMany({ tenantId: { $in: createdTenantIds } });
    await Tenant.deleteMany({ _id: { $in: createdTenantIds } });
  }

  if (createdUserIds.length > 0) {
    const db = getDb();
    const userObjectIds = createdUserIds
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    await db.collection('session').deleteMany({ userId: { $in: createdUserIds } });
    await db.collection('account').deleteMany({ userId: { $in: createdUserIds } });
    await db.collection('user').deleteMany({
      $or: [{ id: { $in: createdUserIds } }, { _id: { $in: userObjectIds } }],
    });
  }

  await Promise.all([closeRedis(), closeMongoDB()]);
});

test('Phase 3: FFmpeg voice cleanup & hybrid image + B-roll xfade timeline rendering', async () => {
  const ffmpeg = resolveFfmpegBinary();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-p3-ff-'));
  createdTempDirs.push(tempDir);

  const rawAudio = path.join(tempDir, 'raw-tone.wav');
  const cleanAudio = path.join(tempDir, 'clean-voice.mp3');
  const sampleImg = path.join(tempDir, 'scene.png');
  const sampleClip = path.join(tempDir, 'broll.mp4');
  const outMp4 = path.join(tempDir, 'hybrid-reel.mp4');

  await execFileAsync(ffmpeg, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=0x6366F1:s=360x640:d=0.1',
    '-frames:v',
    '1',
    sampleImg,
  ]);
  await execFileAsync(ffmpeg, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=3',
    rawAudio,
  ]);
  await execFileAsync(ffmpeg, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=0x4F39F6:s=360x640:d=2.5',
    '-pix_fmt',
    'yuv420p',
    sampleClip,
  ]);

  const cleaned = await cleanRecordedVoiceAudio({
    inputPath: rawAudio,
    outputPath: cleanAudio,
  });
  assert.ok(cleaned.durationSec >= 1.5, 'Cleaned MP3 audio must have valid duration');

  await renderHybridTimelineVideo({
    scenes: [
      { kind: 'image', filePath: sampleImg, durationSec: 2 },
      { kind: 'video', filePath: sampleClip, durationSec: 2 },
    ],
    aspectRatio: '9:16',
    audioPath: cleanAudio,
    outputPath: outMp4,
    tempDir,
    scriptText: 'Smart saving starts today.',
    subtitleStyle: 'pill',
  });

  const stat = await fs.stat(outMp4);
  assert.ok(stat.size > 5000, 'Rendered hybrid xfade MP4 must be non-empty');
});

test('Phase 3: Voice record + Gemini STT, ephemeral B-roll upload, and non-blocking hybrid background queue', async () => {
  const ffmpeg = resolveFfmpegBinary();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-p3-api-'));
  createdTempDirs.push(tempDir);

  const rawMp3Path = path.join(tempDir, 'mic.mp3');
  const clipPath = path.join(tempDir, 'clip.mp4');
  await execFileAsync(ffmpeg, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=330:duration=3',
    '-c:a',
    'libmp3lame',
    rawMp3Path,
  ]);
  await execFileAsync(ffmpeg, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=0x10B981:s=360x640:d=3',
    '-pix_fmt',
    'yuv420p',
    clipPath,
  ]);
  const rawAudioBytes = await fs.readFile(rawMp3Path);
  const clipBytes = await fs.readFile(clipPath);

  const user = await signUpTestUser('video-creator');
  const meRes = await apiRequest<{ ok: boolean; data: { tenants: Array<{ id: string }> } }>(
    '/api/v1/me',
    { cookie: user.cookie },
  );
  const tenantId = meRes.json.data.tenants[0].id;
  createdTenantIds.push(tenantId);

  await Subscription.findOneAndUpdate(
    { tenantId },
    { $set: { planCode: 'agency', status: 'active' } },
    { upsert: true },
  );
  await grantPoolCredits({
    tenantId,
    userId: user.id,
    pool: 'topup',
    type: 'admin_adjust',
    action: 'p3_seed',
    amount: 20,
    idempotencyKey: `p3-seed-${runTag}`,
    description: 'Phase 3 test seed',
  });

  const wsRes = await apiRequest<{ ok: boolean; data: { workspace: { id: string } } }>(
    '/api/v1/workspaces',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: { name: `Video WS ${runTag}`, aiBrainSource: 'in_app', aiBrainText: 'Finance tips' },
    },
  );
  assert.equal(wsRes.status, 201);
  const workspaceId = wsRes.json.data.workspace.id;

  const fbCh = await apiRequest<{ ok: boolean; data: { channel: { id: string } } }>(
    '/api/v1/channels/connect/facebook',
    {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        externalAccountId: `fb-${runTag}`,
        accessToken: 'fb-tok',
        displayName: 'FB Video Page',
      },
    },
  );
  assert.equal(fbCh.status, 201);
  const channelId = fbCh.json.data.channel.id;

  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
  process.env.GEMINI_API_KEY = 'test-gemini-stt-key';
  process.env.OPENROUTER_API_KEY = 'test-openrouter-stt-key';
  let forceGemini404 = false;
  let publishedReelCount = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(baseUrl)) {
      return originalFetch(input, init);
    }
    if (url.includes('generativelanguage.googleapis.com') && url.includes(':generateContent')) {
      if (forceGemini404) {
        return new Response(
          JSON.stringify({ error: { code: 404, message: 'Mock model deprecated' } }),
          { status: 404 },
        );
      }
      assert.ok(url.includes('gemini-3.0-flash'), `Expected gemini-3.0-flash first, got ${url}`);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      transcript: 'Save ten percent of your income before spending.',
                      suggestedCaption: 'Save 10% first every payday! #SmartMoney',
                      scenes: [
                        {
                          headline: 'Save 10% First',
                          visualPrompt: 'Coin jar on desk',
                          narration: 'Save ten percent first.',
                          durationSec: 3,
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 150 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('openrouter.ai/api/v1/chat/completions')) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  transcript: 'OpenRouter fallback transcribed audio cleanly.',
                  suggestedCaption: 'OpenRouter fallback caption #SmartMoney',
                  scenes: [
                    {
                      headline: 'Fallback Scene',
                      visualPrompt: 'Clean finance studio backdrop',
                      narration: 'OpenRouter fallback.',
                      durationSec: 3,
                    },
                  ],
                }),
              },
            },
          ],
          usage: { total_tokens: 420 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('graph.facebook.com') && url.includes('video_reels')) {
      if (String(init?.body || '').includes('upload_phase=start')) {
        return new Response(
          JSON.stringify({ video_id: 'fb-reel-vid-1', upload_url: 'https://rupload.mock/v1' }),
          { status: 200 },
        );
      }
      publishedReelCount += 1;
      return new Response(JSON.stringify({ success: true, post_id: 'fb-reel-post-1' }), {
        status: 200,
      });
    }
    if (url.includes('rupload.mock')) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    // 1. Upload & transcribe recorded mic audio
    const sttRes = await apiRequest<{
      ok: boolean;
      data: {
        audioUrl: string;
        audioPath: string;
        transcript: string;
        scenes: Array<{ headline: string }>;
      };
    }>('/api/v1/studio/video/voice-record', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        topic: 'Save 10 percent first',
        postType: 'Reel',
        audioDataUrl: `data:audio/mp3;base64,${rawAudioBytes.toString('base64')}`,
      },
    });
    assert.equal(sttRes.status, 200, sttRes.rawText);
    assert.equal(sttRes.json.data.transcript, 'Save ten percent of your income before spending.');
    assert.ok(sttRes.json.data.audioPath);

    // 2. Upload ephemeral B-roll clip
    const clipUpload = await apiRequest<{
      ok: boolean;
      data: { mediaUrl: string; mediaPath: string; durationSec: number };
    }>('/api/v1/studio/video/upload-ephemeral', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      headers: {
        'Content-Type': 'video/mp4',
        'X-Media-Kind': 'clip',
      },
      rawBody: clipBytes,
    });
    assert.equal(clipUpload.status, 201, clipUpload.rawText);

    // 3. Queue non-blocking background hybrid Reel render
    const queueRes = await apiRequest<{
      ok: boolean;
      data: { count: number; creditsCharged: number; wallet: { totalBalance: number } };
    }>('/api/v1/studio/video/queue', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        channelIds: [channelId],
        postType: 'Reel',
        topic: 'Save 10 percent first',
        caption: 'Save 10% first every payday! #SmartMoney',
        voiceSource: 'recorded',
        customAudioPath: sttRes.json.data.audioPath,
        customAudioUrl: sttRes.json.data.audioUrl,
        voiceoverScript: sttRes.json.data.transcript,
        visualMode: 'hybrid',
        scenes: [
          {
            headline: 'B-Roll Clip',
            mediaKind: 'custom_clip',
            customClipPath: clipUpload.json.data.mediaPath,
            customClipUrl: clipUpload.json.data.mediaUrl,
            durationSec: 3,
          },
        ],
        publishNow: false,
        scheduledTime: new Date(Date.now() - 5000).toISOString(),
      },
    });
    assert.equal(queueRes.status, 201, queueRes.rawText);
    assert.equal(queueRes.json.data.creditsCharged, 2);
    assert.equal(queueRes.json.data.wallet.totalBalance, 18);

    // 4. Worker executes hybrid background render & publishes
    const drained = await drainDuePostJobs(`p3-worker-${runTag}`, 5, new Date(), { tenantId });
    assert.equal(drained.published, 1);
    assert.equal(publishedReelCount, 1);

    // 5. OpenRouter audio fallback succeeds when direct Gemini STT returns 404
    forceGemini404 = true;
    const fallbackStt = await apiRequest<{
      ok: boolean;
      data: { transcript: string };
    }>('/api/v1/studio/video/voice-record', {
      method: 'POST',
      cookie: user.cookie,
      tenantId,
      body: {
        workspaceId,
        topic: 'Fallback STT Check',
        postType: 'Reel',
        audioDataUrl: `data:audio/mp3;base64,${rawAudioBytes.toString('base64')}`,
      },
    });
    assert.equal(fallbackStt.status, 200, fallbackStt.rawText);
    assert.equal(
      fallbackStt.json.data.transcript,
      'OpenRouter fallback transcribed audio cleanly.',
    );

    // 6. Workspace reelVisualStyle ('3d_presenter' & 'mixed') persists cleanly for Bulk & Sheet automation
    const patchWsRes = await apiRequest<{
      ok: boolean;
      data: { workspace: { id: string; reelVisualStyle: string } };
    }>(`/api/v1/workspaces/${workspaceId}`, {
      method: 'PUT',
      cookie: user.cookie,
      tenantId,
      body: { reelVisualStyle: 'mixed' },
    });
    assert.equal(patchWsRes.status, 200, patchWsRes.rawText);
    assert.equal(patchWsRes.json.data.workspace.reelVisualStyle, 'mixed');

    const listWsRes = await apiRequest<{
      ok: boolean;
      data: { workspaces: Array<{ id: string; reelVisualStyle: string }> };
    }>('/api/v1/workspaces', {
      method: 'GET',
      cookie: user.cookie,
      tenantId,
    });
    assert.equal(listWsRes.status, 200, listWsRes.rawText);
    assert.equal(
      listWsRes.json.data.workspaces.find((w) => w.id === workspaceId)?.reelVisualStyle,
      'mixed',
    );
  } finally {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
  }
});

test('Phase 3: HyperFrames composition builder & Motion + B-Roll MP4 render pipeline', async () => {
  const ffmpeg = resolveFfmpegBinary();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-p3-hf-'));
  createdTempDirs.push(tempDir);

  const audioMp3 = path.join(tempDir, 'voice.mp3');
  const clipMp4 = path.join(tempDir, 'broll.mp4');
  const customImg = path.join(tempDir, 'custom.png');
  const projectDir = path.join(tempDir, 'hf-inspect');
  const outMp4 = path.join(tempDir, 'hf-final.mp4');

  await fs.writeFile(customImg, Buffer.from(TINY_PNG_BASE64, 'base64'));
  await execFileAsync(ffmpeg, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2.4',
    '-c:a',
    'libmp3lame',
    audioMp3,
  ]);
  await execFileAsync(ffmpeg, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=0x4F39F6:s=360x640:d=2.5',
    '-pix_fmt',
    'yuv420p',
    clipMp4,
  ]);

  const built = await buildHyperFramesProjectFiles(
    {
      scenes: [
        {
          index: 0,
          headline: 'Smart Money Rule',
          narration: 'Save before you spend every single month.',
          durationSec: 0.9,
          mediaKind: 'custom_clip',
          clipPath: clipMp4,
          sfxKind: 'whoosh',
        },
        {
          index: 1,
          headline: 'Compound Growth',
          narration: 'Watch small habits grow faster over time.',
          durationSec: 1.5,
          mediaKind: 'custom_image',
          imagePath: customImg,
          sfxKind: 'cash',
        },
      ],
      audioPath: audioMp3,
      outputPath: outMp4,
      tempDir,
      aspectRatio: '9:16',
      resolution: '720p',
      backdropTheme: 'indigo_aurora',
      templateId: 'clean_paper_light',
      exactTimings: [
        { startSec: 0, endSec: 0.9 },
        { startSec: 0.9, endSec: 2.4 },
      ],
      subtitleStyle: 'pill',
      musicPreset: 'ambient_warm',
      topic: 'Smart Money Rule',
      skipLock: true,
    },
    projectDir,
  );

  const indexHtml = await fs.readFile(built.indexHtmlPath, 'utf8');
  assert.equal(built.template, 'clean_paper_light');
  assert.match(indexHtml, /data-composition-src="compositions\/scene-1\.html"/);
  assert.match(indexHtml, /data-start="0\.900" data-duration="1\.500"/);
  assert.match(indexHtml, /background: #FAF8F4/);
  assert.match(indexHtml, /data-track-kind="captions"/);
  assert.match(indexHtml, /audio id="voiceover"/);
  assert.equal(HYPERFRAMES_TEMPLATES.length, 8);
  const autoPicked = new Set(
    Array.from({ length: 24 }, (_, idx) => resolveHyperFramesTemplate('auto', `seed-${idx}-topic-${idx * 7}`)),
  );
  assert.ok(autoPicked.size >= 4, 'Auto template rotation should span diverse templates');
  await fs.access(path.join(projectDir, 'assets', 'vendor', 'gsap.min.js'));
  await fs.access(path.join(projectDir, 'assets', 'audio', 'sfx-whoosh.wav'));
  await fs.access(path.join(projectDir, 'assets', 'audio', 'bgm.wav'));

  const rendered = await renderHyperFramesMotionVideo({
    scenes: [
      {
        index: 0,
        headline: 'Smart Money Rule',
        narration: 'Save before you spend.',
        durationSec: 1.0,
        mediaKind: 'custom_clip',
        clipPath: clipMp4,
      },
      {
        index: 1,
        headline: 'Compound Growth',
        narration: 'Watch small habits grow.',
        durationSec: 1.4,
        mediaKind: 'custom_image',
        imagePath: customImg,
      },
    ],
    audioPath: audioMp3,
    outputPath: outMp4,
    tempDir,
    aspectRatio: '9:16',
    resolution: '720p',
    templateId: 'auto',
    templateSeed: `${runTag}:render-test`,
    exactTimings: [
      { startSec: 0, endSec: 1.0 },
      { startSec: 1.0, endSec: 2.4 },
    ],
    subtitleStyle: 'pill',
    musicPreset: 'ambient_warm',
    skipLock: true,
  });

  const stat = await fs.stat(rendered.outputPath);
  assert.ok(stat.size > 5000, 'Rendered HyperFrames MP4 must be non-empty');
});
