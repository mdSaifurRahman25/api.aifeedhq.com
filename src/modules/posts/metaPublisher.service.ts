import path from 'node:path';
import {
  isPublicHttpUrlSyntax,
  loadSafeMediaBuffer,
  safeFetchExternalUrl,
} from '../../core/urlSecurity.js';
import { PostStatus, PostType } from './posts.model.js';

export class MetaApiError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = 'MetaApiError';
    this.statusCode = statusCode;
  }
}

export interface MetaPublishResult {
  fbPostId: string;
  finalStatus: Extract<PostStatus, 'Scheduled' | 'Published'>;
  queuedStory?: boolean;
}

function getGraphVersion(): string {
  return process.env.META_GRAPH_API_VERSION?.trim() || 'v21.0';
}

function graphBaseUrl(): string {
  return `https://graph.facebook.com/${getGraphVersion()}`;
}

function graphVideoBaseUrl(): string {
  return `https://graph-video.facebook.com/${getGraphVersion()}`;
}

async function parseGraphResponse<T>(res: Response, action: string): Promise<T> {
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new MetaApiError(`${action} returned non-JSON response (${res.status})`, 502);
  }

  if (!res.ok || json.error) {
    const errObj = json.error as { message?: string; code?: number } | undefined;
    const msg = errObj?.message || `Meta Graph API ${action} failed (${res.status})`;
    throw new MetaApiError(msg, res.status >= 400 ? res.status : 502);
  }

  return json as T;
}

function isPublicHttpUrl(url: string): boolean {
  return isPublicHttpUrlSyntax(url);
}

/**
 * Computes native Facebook scheduling parameters (must be >= 10 minutes in the future).
 */
function resolveScheduleTiming(scheduledTime: Date): {
  isScheduled: boolean;
  unixTime?: number;
} {
  const nowMs = Date.now();
  const minScheduleMs = nowMs + 10 * 60 * 1000;
  const maxScheduleMs = nowMs + 30 * 24 * 60 * 60 * 1000;
  const targetMs = scheduledTime.getTime();

  if (targetMs >= minScheduleMs && targetMs <= maxScheduleMs) {
    return {
      isScheduled: true,
      unixTime: Math.floor(targetMs / 1000),
    };
  }
  return { isScheduled: false };
}

async function publishTextPost(params: {
  pageId: string;
  accessToken: string;
  caption: string;
  scheduledTime: Date;
}): Promise<MetaPublishResult> {
  const timing = resolveScheduleTiming(params.scheduledTime);
  const body = new URLSearchParams({
    message: params.caption,
    published: timing.isScheduled ? 'false' : 'true',
    access_token: params.accessToken,
  });
  if (timing.isScheduled && timing.unixTime) {
    body.set('scheduled_publish_time', String(timing.unixTime));
  }

  const res = await fetch(`${graphBaseUrl()}/${params.pageId}/feed`, {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(45_000),
  });
  const data = await parseGraphResponse<{ id: string }>(res, 'publishTextPost');
  return {
    fbPostId: data.id,
    finalStatus: timing.isScheduled ? 'Scheduled' : 'Published',
  };
}

async function publishImagePost(params: {
  pageId: string;
  accessToken: string;
  caption: string;
  mediaPath: string;
  mediaUrl: string;
  scheduledTime: Date;
}): Promise<MetaPublishResult> {
  const timing = resolveScheduleTiming(params.scheduledTime);
  const form = new FormData();
  form.append('caption', params.caption);
  form.append('published', timing.isScheduled ? 'false' : 'true');
  form.append('access_token', params.accessToken);
  if (timing.isScheduled && timing.unixTime) {
    form.append('scheduled_publish_time', String(timing.unixTime));
  }

  if (isPublicHttpUrl(params.mediaUrl)) {
    form.append('url', params.mediaUrl);
  } else {
    const buf = await loadSafeMediaBuffer({
      mediaPath: params.mediaPath,
      mediaUrl: params.mediaUrl,
      label: 'Facebook image post',
    });
    form.append('source', new Blob([buf]), path.basename(params.mediaPath || 'image.png'));
  }

  const res = await fetch(`${graphBaseUrl()}/${params.pageId}/photos`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(45_000),
  });
  const data = await parseGraphResponse<{ id: string; post_id?: string }>(
    res,
    'publishImagePost',
  );
  return {
    fbPostId: data.post_id || data.id,
    finalStatus: timing.isScheduled ? 'Scheduled' : 'Published',
  };
}

async function publishCarouselPost(params: {
  pageId: string;
  accessToken: string;
  caption: string;
  mediaPath: string;
  mediaUrl: string;
  mediaUrls?: string[];
  scheduledTime: Date;
}): Promise<MetaPublishResult> {
  const urls = (
    params.mediaUrls && params.mediaUrls.length > 0 ? params.mediaUrls : [params.mediaUrl]
  )
    .map((u) => u.trim())
    .filter(Boolean)
    .slice(0, 10);

  if (urls.length < 2) {
    return publishImagePost(params);
  }

  const uploadedIds: string[] = [];
  for (const url of urls) {
    const form = new FormData();
    form.append('published', 'false');
    form.append('access_token', params.accessToken);
    if (isPublicHttpUrl(url)) {
      form.append('url', url);
    } else if (params.mediaPath && url === params.mediaUrl) {
      const buf = await loadSafeMediaBuffer({
        mediaPath: params.mediaPath,
        mediaUrl: params.mediaUrl,
        label: 'Facebook carousel slide',
      });
      form.append('source', new Blob([buf]), path.basename(params.mediaPath));
    } else {
      const fetched = await safeFetchExternalUrl(url, { signal: AbortSignal.timeout(45_000) });
      if (!fetched.ok) {
        throw new MetaApiError(`Failed to fetch Facebook carousel slide (${fetched.status})`, 502);
      }
      const buf = Buffer.from(await fetched.arrayBuffer());
      form.append('source', new Blob([buf]), `slide-${uploadedIds.length + 1}.png`);
    }

    const res = await fetch(`${graphBaseUrl()}/${params.pageId}/photos`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(45_000),
    });
    const photo = await parseGraphResponse<{ id: string }>(res, 'publishCarouselChildPhoto');
    uploadedIds.push(photo.id);
  }

  const timing = resolveScheduleTiming(params.scheduledTime);
  const body = new URLSearchParams({
    message: params.caption,
    access_token: params.accessToken,
    published: timing.isScheduled ? 'false' : 'true',
  });
  if (timing.isScheduled && timing.unixTime) {
    body.set('scheduled_publish_time', String(timing.unixTime));
  }
  uploadedIds.forEach((id, idx) => {
    body.set(`attached_media[${idx}]`, JSON.stringify({ media_fbid: id }));
  });

  const feedRes = await fetch(`${graphBaseUrl()}/${params.pageId}/feed`, {
    method: 'POST',
    body,
    signal: AbortSignal.timeout(45_000),
  });
  const feedData = await parseGraphResponse<{ id: string }>(feedRes, 'publishCarouselFeedPost');
  return {
    fbPostId: feedData.id,
    finalStatus: timing.isScheduled ? 'Scheduled' : 'Published',
  };
}

async function publishReelPost(params: {
  pageId: string;
  accessToken: string;
  caption: string;
  mediaPath: string;
  mediaUrl?: string;
  scheduledTime: Date;
}): Promise<MetaPublishResult> {
  const timing = resolveScheduleTiming(params.scheduledTime);
  const videoBuffer = await loadSafeMediaBuffer({
    mediaPath: params.mediaPath,
    mediaUrl: params.mediaUrl,
    label: 'Facebook Reel',
    timeoutMs: 120_000,
  });

  // Step 1: Initialize Reel upload
  const initBody = new URLSearchParams({
    upload_phase: 'start',
    access_token: params.accessToken,
  });
  const initRes = await fetch(`${graphBaseUrl()}/${params.pageId}/video_reels`, {
    method: 'POST',
    body: initBody,
    signal: AbortSignal.timeout(45_000),
  });
  const initData = await parseGraphResponse<{ video_id: string; upload_url: string }>(
    initRes,
    'reelUploadStart',
  );

  // Step 2: Upload binary video bytes
  const uploadRes = await fetch(initData.upload_url, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${params.accessToken}`,
      offset: '0',
      file_size: String(videoBuffer.byteLength),
      'Content-Type': 'application/octet-stream',
    },
    body: videoBuffer,
    signal: AbortSignal.timeout(120_000),
  });
  await parseGraphResponse<{ success?: boolean }>(uploadRes, 'reelUploadBinary');

  // Step 3: Finish & publish/schedule
  const finishBody = new URLSearchParams({
    upload_phase: 'finish',
    video_id: initData.video_id,
    description: params.caption,
    video_state: timing.isScheduled ? 'SCHEDULED' : 'PUBLISHED',
    access_token: params.accessToken,
  });
  if (timing.isScheduled && timing.unixTime) {
    finishBody.set('scheduled_publish_time', String(timing.unixTime));
  }

  const finishRes = await fetch(`${graphBaseUrl()}/${params.pageId}/video_reels`, {
    method: 'POST',
    body: finishBody,
    signal: AbortSignal.timeout(60_000),
  });
  await parseGraphResponse<{ success?: boolean }>(finishRes, 'reelUploadFinish');

  return {
    fbPostId: initData.video_id,
    finalStatus: timing.isScheduled ? 'Scheduled' : 'Published',
  };
}

async function publishLongVideoPost(params: {
  pageId: string;
  accessToken: string;
  caption: string;
  topic: string;
  mediaPath: string;
  mediaUrl?: string;
  scheduledTime: Date;
}): Promise<MetaPublishResult> {
  const timing = resolveScheduleTiming(params.scheduledTime);
  const videoBuffer = await loadSafeMediaBuffer({
    mediaPath: params.mediaPath,
    mediaUrl: params.mediaUrl,
    label: 'Facebook Long Video',
    timeoutMs: 180_000,
  });

  const form = new FormData();
  form.append('title', params.topic.slice(0, 100));
  form.append('description', params.caption);
  form.append('published', timing.isScheduled ? 'false' : 'true');
  form.append('access_token', params.accessToken);
  if (timing.isScheduled && timing.unixTime) {
    form.append('scheduled_publish_time', String(timing.unixTime));
  }
  form.append('source', new Blob([videoBuffer]), path.basename(params.mediaPath || 'video.mp4'));

  const res = await fetch(`${graphVideoBaseUrl()}/${params.pageId}/videos`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(240_000),
  });
  const data = await parseGraphResponse<{ id: string }>(res, 'publishLongVideo');
  return {
    fbPostId: data.id,
    finalStatus: timing.isScheduled ? 'Scheduled' : 'Published',
  };
}

/**
 * Publishes a Facebook Story immediately (Meta Stories API does not support native future scheduling).
 */
export async function publishStoryLive(params: {
  pageId: string;
  accessToken: string;
  mediaPath: string;
  mediaUrl?: string;
}): Promise<MetaPublishResult> {
  const cleanTarget = (params.mediaPath || params.mediaUrl || '').split('?')[0].toLowerCase();
  const isVideo = cleanTarget.endsWith('.mp4');

  if (!isVideo) {
    const form = new FormData();
    const imgBuffer = await loadSafeMediaBuffer({
      mediaPath: params.mediaPath,
      mediaUrl: params.mediaUrl,
      label: 'Facebook Photo Story',
    });
    form.append('published', 'false');
    form.append('access_token', params.accessToken);
    form.append('source', new Blob([imgBuffer]), path.basename(params.mediaPath || 'story.jpg'));

    const photoRes = await fetch(`${graphBaseUrl()}/${params.pageId}/photos`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(45_000),
    });
    const photoData = await parseGraphResponse<{ id: string }>(
      photoRes,
      'storyUploadPhoto',
    );

    const storyRes = await fetch(`${graphBaseUrl()}/${params.pageId}/photo_stories`, {
      method: 'POST',
      body: new URLSearchParams({
        photo_id: photoData.id,
        access_token: params.accessToken,
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const storyData = await parseGraphResponse<{ post_id?: string; id?: string }>(
      storyRes,
      'publishPhotoStory',
    );
    return {
      fbPostId: storyData.post_id || storyData.id || photoData.id,
      finalStatus: 'Published',
    };
  }

  const videoBuffer = await loadSafeMediaBuffer({
    mediaPath: params.mediaPath,
    mediaUrl: params.mediaUrl,
    label: 'Facebook Video Story',
    timeoutMs: 120_000,
  });
  const initRes = await fetch(`${graphBaseUrl()}/${params.pageId}/video_stories`, {
    method: 'POST',
    body: new URLSearchParams({
      upload_phase: 'start',
      access_token: params.accessToken,
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const initData = await parseGraphResponse<{ video_id: string; upload_url: string }>(
    initRes,
    'storyVideoStart',
  );

  const uploadRes = await fetch(initData.upload_url, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${params.accessToken}`,
      offset: '0',
      file_size: String(videoBuffer.byteLength),
      'Content-Type': 'application/octet-stream',
    },
    body: videoBuffer,
    signal: AbortSignal.timeout(120_000),
  });
  await parseGraphResponse<{ success?: boolean }>(uploadRes, 'storyVideoBinary');

  const finishRes = await fetch(`${graphBaseUrl()}/${params.pageId}/video_stories`, {
    method: 'POST',
    body: new URLSearchParams({
      upload_phase: 'finish',
      video_id: initData.video_id,
      access_token: params.accessToken,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const finishData = await parseGraphResponse<{ post_id?: string }>(
    finishRes,
    'storyVideoFinish',
  );

  return {
    fbPostId: finishData.post_id || initData.video_id,
    finalStatus: 'Published',
  };
}

/**
 * Schedules or publishes a post across all supported Facebook `Post_Type` formats.
 */
export async function publishPostToMeta(params: {
  pageId: string;
  accessToken: string;
  postType: PostType;
  topic: string;
  caption: string;
  mediaPath: string;
  mediaUrl: string;
  mediaUrls?: string[];
  scheduledTime: Date;
}): Promise<MetaPublishResult> {
  if (!params.pageId || !params.accessToken) {
    throw new MetaApiError(
      'Facebook Page ID and Page Access Token must be configured in Workspace settings.',
      400,
    );
  }

  if (params.postType === 'Text') {
    return publishTextPost(params);
  }
  if (params.postType === 'Image') {
    return publishImagePost(params);
  }
  if (params.postType === 'Carousel') {
    return publishCarouselPost(params);
  }
  if (params.postType === 'Reel') {
    return publishReelPost(params);
  }
  if (params.postType === 'Long_Video') {
    return publishLongVideoPost(params);
  }

  // Story: hold in internal exact-time queue if scheduled > 2 minutes in the future.
  if (params.scheduledTime.getTime() > Date.now() + 2 * 60 * 1000) {
    return {
      fbPostId: 'story_queue',
      finalStatus: 'Scheduled',
      queuedStory: true,
    };
  }

  return publishStoryLive(params);
}

/**
 * Fetches the caption/message of an existing Facebook post for comment-reply context.
 */
export async function fetchPostCaption(
  fbPostId: string,
  accessToken: string,
): Promise<string> {
  if (!fbPostId || !accessToken) {
    return '';
  }

  try {
    const url = `${graphBaseUrl()}/${encodeURIComponent(
      fbPostId,
    )}?fields=message&access_token=${encodeURIComponent(accessToken)}`;
    const res = await fetch(url);
    const data = await parseGraphResponse<{ message?: string }>(res, 'fetchPostCaption');
    return data.message || '';
  } catch {
    return '';
  }
}

/**
 * Posts a reply to a Facebook Page comment (`POST /{comment-id}/comments`).
 */
export async function replyToComment(
  commentId: string,
  message: string,
  accessToken: string,
): Promise<string> {
  const res = await fetch(`${graphBaseUrl()}/${encodeURIComponent(commentId)}/comments`, {
    method: 'POST',
    body: new URLSearchParams({
      message,
      access_token: accessToken,
    }),
  });
  const data = await parseGraphResponse<{ id: string }>(res, 'replyToComment');
  return data.id;
}

/**
 * Sends a Messenger reply from the connected Facebook Page (`POST /{page-id}/messages`).
 */
export async function sendMessengerMessage(
  pageId: string,
  recipientId: string,
  text: string,
  accessToken: string,
): Promise<string> {
  const res = await fetch(`${graphBaseUrl()}/${encodeURIComponent(pageId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_type: 'RESPONSE',
      recipient: { id: recipientId },
      message: { text },
      access_token: accessToken,
    }),
  });
  const data = await parseGraphResponse<{ message_id?: string }>(
    res,
    'sendMessengerMessage',
  );
  return data.message_id || '';
}
