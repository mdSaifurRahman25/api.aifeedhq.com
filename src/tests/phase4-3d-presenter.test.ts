import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import {
  buildCharacter3dConcatFile,
  CHARACTER_3D_CATALOG,
  chooseMixedReelVisualStyle,
  direct3dSceneBeat,
  extractSpeechPerformanceTimeline,
  extractSpeechVisemeTimeline,
  inferCharacter3dEmotionAndGesture,
  inferSceneChoreography,
  listCharacter3dCatalog,
  resolveCharacter3dSpriteDir,
} from '../modules/content/character3d.service.js';
import { matchFinanceSceneStrict } from '../modules/content/financeLibrary.js';
import {
  generateNeutralStudioBackdropPng,
  renderHybridTimelineVideo,
  resolveFfmpegBinary,
} from '../modules/content/ffmpeg.service.js';
import { publishPostToMeta } from '../modules/posts/metaPublisher.service.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

after(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('3D character catalog, 240 baked sprites across 3 cast rigs, and multi-scene choreography', async () => {
  const catalog = listCharacter3dCatalog();
  assert.equal(catalog.length, 3);
  for (const id of ['mentor-3d', 'creator-3d', 'advisor-3d'] as const) {
    const entry = CHARACTER_3D_CATALOG[id];
    assert.equal(entry.id, id);
    const spriteDir = resolveCharacter3dSpriteDir(id);
    const files = await fs.readdir(spriteDir);
    assert.ok(files.includes('manifest.json'), `${id} manifest.json must exist`);
    assert.ok(files.includes('happy_p0_aa.png'), `${id} happy_p0_aa.png must exist`);
    assert.ok(files.includes('explaining_blink.png'), `${id} explaining_blink.png must exist`);
    assert.ok(files.length >= 155, `Expected >= 155 6-phase sprites in ${id}, found ${files.length}`);
  }

  // Strict topic relevance guard: non-finance topics must NOT trigger random FDR bank vault fallback
  const ecomMatch = matchFinanceSceneStrict('হোমমেড কেক ও পাস্তা রেসিপি বানানোর নিয়ম', 2);
  assert.equal(ecomMatch.matched, false);
  const finMatch = matchFinanceSceneStrict('প্রতি মাসে এফডিআর এবং টাকা জমানো শিখুন', 0);
  assert.equal(finMatch.matched, true);

  assert.deepEqual(inferSceneChoreography(0, 4), {
    characterId: 'mentor-3d',
    framing: 'stage',
    side: 'center',
  });
  assert.deepEqual(inferSceneChoreography(1, 4), {
    characterId: 'creator-3d',
    framing: 'pip',
    side: 'right',
  });
  assert.deepEqual(inferSceneChoreography(2, 4), {
    characterId: 'creator-3d',
    framing: 'cutaway',
    side: 'center',
  });

  // Phase 3 AI Auto-Director topic/narration routing
  const mobileBeat = direct3dSceneBeat('কিভাবে মোবাইল ফোন সেটিংস অপটিমাইজ করবেন', 1, 5);
  assert.equal(mobileBeat.characterId, 'creator-3d');
  assert.equal(mobileBeat.framing, 'pip');

  const adviceBeat = direct3dSceneBeat('মাসিক বাজেট ও সঞ্চয় করার সঠিক পরামর্শ', 3, 5);
  assert.equal(adviceBeat.characterId, 'advisor-3d');
  assert.equal(adviceBeat.framing, 'pip');

  const demoBeat = direct3dSceneBeat('উদাহরণ হিসেবে নিচের স্ক্রিনটি দেখুন', 2, 5);
  assert.equal(demoBeat.framing, 'cutaway');

  const punchBeat = direct3dSceneBeat('কেন মানুষ এখানে সবচেয়ে বড় ভুল করে?', 2, 5);
  assert.equal(punchBeat.framing, 'closeup');

  // Natural 2D + 3D Mix alternation & topic matching
  assert.equal(
    chooseMixedReelVisualStyle({ topic: 'বাজেট টিপস', previousWas3d: true }),
    '2d_animation',
  );
  assert.equal(
    chooseMixedReelVisualStyle({ topic: 'বাজেট টিপস', previousWas3d: false }),
    '3d_presenter',
  );
  assert.equal(
    chooseMixedReelVisualStyle({ topic: 'কীভাবে মোবাইল ব্যবহার করবেন', previousWas3d: null }),
    '3d_presenter',
  );

  assert.deepEqual(
    inferCharacter3dEmotionAndGesture('কেন মানুষ টাকা হারায়?', 1),
    { emotion: 'thinking', gesture: 'think' },
  );
  assert.deepEqual(
    inferCharacter3dEmotionAndGesture('এই ভুল কখনো করবেন না সতর্ক থাকুন!', 2),
    { emotion: 'alert', gesture: 'point' },
  );
  assert.deepEqual(
    inferCharacter3dEmotionAndGesture('হাসির একটি মজার গল্প শুনি', 3),
    { emotion: 'chuckle', gesture: 'laugh' },
  );
});

test('FFmpeg 8kHz viseme extraction & full 9:16 3D stage/PiP/cutaway Reel render', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aifeedhq-3d-test-'));
  tempDirs.push(dir);

  const ffmpeg = resolveFfmpegBinary();
  const audioPath = path.join(dir, 'speech-sim.wav');
  const img1 = path.join(dir, 'scene1.png');
  const img2 = path.join(dir, 'scene2.png');
  const img3 = path.join(dir, 'scene3.png');
  const outMp4 = path.join(dir, 'reel-3d.mp4');

  await Promise.all([
    execFileAsync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=#312e81:s=360x640', '-frames:v', '1', img1]),
    execFileAsync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=#064e3b:s=360x640', '-frames:v', '1', img2]),
    execFileAsync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'color=c=#78350f:s=360x640', '-frames:v', '1', img3]),
  ]);

  // Synthesize a 4.5s speech-like modulated tone + silence gap
  await execFileAsync(
    ffmpeg,
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'aevalsrc=0.45*sin(2*PI*220*t)*(0.5+0.5*sin(2*PI*4*t))*gt(mod(t\\,1.5)\\,0.2):d=4.5:s=16000',
      audioPath,
    ],
    { timeout: 15_000 },
  );

  const perfFrames = await extractSpeechPerformanceTimeline(audioPath, 1 / 15, ffmpeg, [
    { startSec: 0, endSec: 2.2, text: 'সবাই ভালো থাকুন ও শিখুন' },
    { startSec: 2.2, endSec: 4.5, text: 'স্মার্ট বাজেট ও সেভিংস গাইড' },
  ]);
  const visemes = await extractSpeechVisemeTimeline(audioPath, 1 / 15, ffmpeg, [
    { startSec: 0, endSec: 2.2, text: 'সবাই ভালো থাকুন ও শিখুন' },
    { startSec: 2.2, endSec: 4.5, text: 'স্মার্ট বাজেট ও সেভিংস গাইড' },
  ]);
  assert.ok(perfFrames.some((f) => f.energyLevel === 0), 'Expected pause energyLevel=0');
  assert.ok(perfFrames.some((f) => f.energyLevel === 2), 'Expected peak energyLevel=2');
  assert.ok(visemes.length >= 60, `Expected ~68 visemes, got ${visemes.length}`);
  assert.ok(visemes.includes('sil'), 'Expected silence visemes in gap');
  assert.ok(
    visemes.some((v) => v !== 'sil'),
    'Expected active mouth visemes during vocal tone',
  );

  const concatRes = await buildCharacter3dConcatFile({
    characterId: 'mentor-3d',
    audioPath,
    totalDurationSec: 4.5,
    windows: [
      { startSec: 0, endSec: 1.5, characterId: 'mentor-3d', emotion: 'happy', framing: 'stage', side: 'center' },
      { startSec: 1.5, endSec: 3.0, characterId: 'creator-3d', emotion: 'alert', framing: 'pip', side: 'left' },
      { startSec: 3.0, endSec: 4.5, characterId: 'advisor-3d', emotion: 'thinking', framing: 'pip', side: 'right' },
    ],
    tempDir: dir,
    ffmpegBin: ffmpeg,
  });
  assert.ok(concatRes !== null, 'Concat demuxer plan must build cleanly');
  const concatBody = await fs.readFile(concatRes.concatPath, 'utf8');
  assert.ok(concatBody.includes('mentor-3d'), 'Must include mentor-3d sprite paths');
  assert.ok(concatBody.includes('creator-3d'), 'Must switch to creator-3d sprite paths');
  assert.ok(concatBody.includes('advisor-3d'), 'Must switch to advisor-3d sprite paths');

  const neutralBackdrop = path.join(dir, 'neutral-studio.png');
  await generateNeutralStudioBackdropPng(neutralBackdrop, 0);

  const rendered = await renderHybridTimelineVideo({
    scenes: [
      { kind: 'image', filePath: neutralBackdrop, durationSec: 1.5 },
      { kind: 'image', filePath: img2, durationSec: 1.5, containCard: true },
      { kind: 'image', filePath: img3, durationSec: 1.5 },
    ],
    aspectRatio: '9:16',
    audioPath,
    outputPath: outMp4,
    tempDir: dir,
    scriptText: 'স্বাগতম! আজ শিখব কীভাবে সঠিকভাবে বাজেট করবেন।',
    subtitleStyle: 'pill',
    character3d: {
      characterId: 'mentor-3d',
      sceneStates: [
        { characterId: 'mentor-3d', emotion: 'happy', framing: 'stage', side: 'center', headline: 'ধাপ ১: শুরু' },
        { characterId: 'creator-3d', emotion: 'alert', framing: 'pip', side: 'left', headline: 'ধাপ ২: ডেমো', subtext: 'বাজেট সেটিংস দেখুন' },
        { characterId: 'advisor-3d', emotion: 'thinking', framing: 'closeup', side: 'center', headline: 'ধাপ ৩: মূল সূত্র' },
      ],
    },
  });

  const stat = await fs.stat(rendered);
  assert.ok(stat.size > 15_000, `Expected non-trivial rendered MP4 (>15KB), got ${stat.size} bytes`);
});

test('Facebook Reel & Long_Video publish cleanly when media is stored remotely (mediaUrl only, empty mediaPath)', async () => {
  const originalFetch = globalThis.fetch;
  let uploadedBinarySize = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://cdn.example.com/reel-3d.mp4') {
      return new Response(Buffer.from('fake-mp4-video-stream'), {
        status: 200,
        headers: { 'Content-Type': 'video/mp4' },
      });
    }
    if (url.includes('graph.facebook.com') && url.includes('video_reels')) {
      if (String(init?.body || '').includes('upload_phase=start')) {
        return new Response(
          JSON.stringify({ video_id: 'fb-reel-r2-1', upload_url: 'https://rupload.facebook.test/upload' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url === 'https://rupload.facebook.test/upload') {
      const body = init?.body as Buffer | Uint8Array | undefined;
      uploadedBinarySize = body ? body.byteLength : 0;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ id: 'fb-long-r2-1' }), { status: 200 });
  }) as typeof fetch;

  try {
    const reelRes = await publishPostToMeta({
      pageId: '123456',
      accessToken: 'test-token',
      postType: 'Reel',
      topic: 'R2 URL Reel Test',
      caption: 'R2 hosted Reel test caption',
      mediaPath: '',
      mediaUrl: 'https://cdn.example.com/reel-3d.mp4',
      scheduledTime: new Date(Date.now() - 5000),
    });
    assert.equal(reelRes.fbPostId, 'fb-reel-r2-1');
    assert.equal(reelRes.finalStatus, 'Published');
    assert.equal(uploadedBinarySize, Buffer.byteLength('fake-mp4-video-stream'));

    const longRes = await publishPostToMeta({
      pageId: '123456',
      accessToken: 'test-token',
      postType: 'Long_Video',
      topic: 'R2 URL Long Video Test',
      caption: 'R2 hosted Long Video test caption',
      mediaPath: '',
      mediaUrl: 'https://cdn.example.com/reel-3d.mp4',
      scheduledTime: new Date(Date.now() - 5000),
    });
    assert.equal(longRes.fbPostId, 'fb-long-r2-1');
    assert.equal(longRes.finalStatus, 'Published');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
