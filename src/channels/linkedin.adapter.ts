import fs from 'node:fs/promises';
import { AppError } from '../core/errors.js';
import { MetaApiError } from '../modules/posts/metaPublisher.service.js';
import {
  ChannelCredentialsCheckResult,
  ChannelPostType,
  ChannelPublishPayload,
  ChannelPublishResult,
  ChannelTarget,
  SocialChannelAdapter,
} from './types.js';

const LINKEDIN_API_BASE = 'https://api.linkedin.com';

function getLinkedInVersion(): string {
  return process.env.LINKEDIN_API_VERSION?.trim() || '202611';
}

function linkedInHeaders(accessToken: string, contentType?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'X-Restli-Protocol-Version': '2.0.0',
    'Linkedin-Version': getLinkedInVersion(),
    ...(contentType ? { 'Content-Type': contentType } : {}),
  };
}

function toAuthorUrn(externalAccountId: string): string {
  const trimmed = externalAccountId.trim();
  if (trimmed.startsWith('urn:li:')) {
    return trimmed;
  }
  return `urn:li:organization:${trimmed}`;
}

async function loadBinaryMedia(mediaPath: string, mediaUrl: string): Promise<Buffer> {
  if (mediaPath) {
    try {
      return await fs.readFile(mediaPath);
    } catch {
      // Fall back to mediaUrl fetch if file isn't local
    }
  }
  if (mediaUrl) {
    const res = await fetch(mediaUrl);
    if (!res.ok) {
      throw new AppError(
        `Failed to fetch media for LinkedIn upload (${res.status})`,
        502,
        'UPSTREAM_PROVIDER_ERROR',
      );
    }
    return Buffer.from(await res.arrayBuffer());
  }
  throw new AppError(
    'Media file or URL is required for LinkedIn media post',
    400,
    'VALIDATION_ERROR',
  );
}

async function parseLinkedInJson<T>(res: Response, action: string): Promise<T> {
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }

  if (!res.ok) {
    const msg =
      (typeof json.message === 'string' && json.message) ||
      `LinkedIn API ${action} failed (${res.status})`;
    throw new MetaApiError(msg, res.status >= 400 ? res.status : 502);
  }
  return json as T;
}

/**
 * LinkedIn Community Management / Posts API adapter (`Text`, `Image`, `Long_Video`).
 * Unsupported formats like `Story` and `Carousel` are rejected before spending quota.
 */
export class LinkedInChannelAdapter implements SocialChannelAdapter {
  readonly platform = 'linkedin' as const;
  readonly supportedPostTypes: ReadonlySet<ChannelPostType> = new Set([
    'Text',
    'Image',
    'Carousel',
    'Long_Video',
  ]);

  async validateCredentials(
    externalAccountId: string,
    accessToken: string,
  ): Promise<ChannelCredentialsCheckResult> {
    if (!externalAccountId.trim() || !accessToken.trim()) {
      throw new AppError(
        'LinkedIn Organization/Author ID and Access Token are required',
        400,
        'VALIDATION_ERROR',
      );
    }

    const res = await fetch(`${LINKEDIN_API_BASE}/v2/userinfo`, {
      headers: { Authorization: `Bearer ${accessToken.trim()}` },
    });

    if (!res.ok) {
      throw new MetaApiError(
        `LinkedIn token validation failed (${res.status})`,
        res.status >= 400 ? res.status : 401,
      );
    }

    const profile = (await res.json()) as { name?: string; sub?: string };
    return {
      valid: true,
      externalAccountId: externalAccountId.trim(),
      displayName: profile.name || externalAccountId.trim(),
    };
  }

  async publishPost(
    channel: ChannelTarget,
    accessToken: string,
    payload: ChannelPublishPayload,
  ): Promise<ChannelPublishResult> {
    if (!this.supportedPostTypes.has(payload.postType)) {
      throw new AppError(
        `LinkedIn channel does not support post type "${payload.postType}"`,
        400,
        'VALIDATION_ERROR',
      );
    }

    const author = toAuthorUrn(channel.externalAccountId);
    let mediaAssetUrn = '';
    const multiImageUrns: string[] = [];

    const uploadSingleLinkedInImage = async (imgPath: string, imgUrl: string): Promise<string> => {
      const imgBuffer = await loadBinaryMedia(imgPath, imgUrl);
      const initRes = await fetch(
        `${LINKEDIN_API_BASE}/rest/images?action=initializeUpload`,
        {
          method: 'POST',
          headers: linkedInHeaders(accessToken, 'application/json'),
          body: JSON.stringify({
            initializeUploadRequest: { owner: author },
          }),
        },
      );
      const initData = await parseLinkedInJson<{
        value?: { uploadUrl?: string; image?: string };
      }>(initRes, 'linkedinImageInit');

      const uploadUrl = initData.value?.uploadUrl;
      const urn = initData.value?.image || '';
      if (!uploadUrl || !urn) {
        throw new MetaApiError('LinkedIn image initializeUpload missing uploadUrl', 502);
      }

      const uploadRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/octet-stream',
        },
        body: new Uint8Array(imgBuffer),
      });
      if (!uploadRes.ok) {
        throw new MetaApiError(
          `LinkedIn image binary upload failed (${uploadRes.status})`,
          502,
        );
      }
      return urn;
    };

    if (payload.postType === 'Image') {
      mediaAssetUrn = await uploadSingleLinkedInImage(payload.mediaPath, payload.mediaUrl);
    } else if (payload.postType === 'Carousel') {
      const urls = (
        payload.mediaUrls && payload.mediaUrls.length > 0 ? payload.mediaUrls : [payload.mediaUrl]
      )
        .filter(Boolean)
        .slice(0, 10);
      for (const slideUrl of urls) {
        const urn = await uploadSingleLinkedInImage(
          slideUrl === payload.mediaUrl ? payload.mediaPath : '',
          slideUrl,
        );
        multiImageUrns.push(urn);
      }
    } else if (payload.postType === 'Long_Video') {
      const videoBuffer = await loadBinaryMedia(payload.mediaPath, payload.mediaUrl);
      const initRes = await fetch(
        `${LINKEDIN_API_BASE}/rest/videos?action=initializeUpload`,
        {
          method: 'POST',
          headers: linkedInHeaders(accessToken, 'application/json'),
          body: JSON.stringify({
            initializeUploadRequest: {
              owner: author,
              fileSizeBytes: videoBuffer.byteLength,
              uploadCaptions: false,
              uploadThumbnail: false,
            },
          }),
        },
      );
      const initData = await parseLinkedInJson<{
        value?: {
          video?: string;
          uploadToken?: string;
          uploadInstructions?: Array<{ uploadUrl?: string }>;
        };
      }>(initRes, 'linkedinVideoInit');

      const uploadUrl = initData.value?.uploadInstructions?.[0]?.uploadUrl;
      mediaAssetUrn = initData.value?.video || '';
      if (!uploadUrl || !mediaAssetUrn) {
        throw new MetaApiError('LinkedIn video initializeUpload missing uploadUrl', 502);
      }

      const putRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(videoBuffer),
      });
      if (!putRes.ok) {
        throw new MetaApiError(
          `LinkedIn video binary upload failed (${putRes.status})`,
          502,
        );
      }
      const etag = putRes.headers.get('etag')?.replace(/"/g, '') || 'part-1';

      const finRes = await fetch(
        `${LINKEDIN_API_BASE}/rest/videos?action=finalizeUpload`,
        {
          method: 'POST',
          headers: linkedInHeaders(accessToken, 'application/json'),
          body: JSON.stringify({
            finalizeUploadRequest: {
              video: mediaAssetUrn,
              uploadToken: initData.value?.uploadToken || '',
              uploadedPartIds: [etag],
            },
          }),
        },
      );
      await parseLinkedInJson(finRes, 'linkedinVideoFinalize');
    }

    const postBody: Record<string, unknown> = {
      author,
      commentary: payload.caption,
      visibility: 'PUBLIC',
      distribution: {
        feedDistribution: 'MAIN_FEED',
        targetEntities: [],
        thirdPartyDistributionChannels: [],
      },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    };

    if (multiImageUrns.length >= 2) {
      postBody.content = {
        multiImage: {
          images: multiImageUrns.map((id) => ({
            id,
            altText: payload.topic.slice(0, 120),
          })),
        },
      };
    } else if (multiImageUrns.length === 1) {
      postBody.content = {
        media: {
          id: multiImageUrns[0],
          title: payload.topic.slice(0, 120),
        },
      };
    } else if (mediaAssetUrn) {
      postBody.content = {
        media: {
          id: mediaAssetUrn,
          title: payload.topic.slice(0, 120),
        },
      };
    }

    const postRes = await fetch(`${LINKEDIN_API_BASE}/rest/posts`, {
      method: 'POST',
      headers: linkedInHeaders(accessToken, 'application/json'),
      body: JSON.stringify(postBody),
    });

    const data = await parseLinkedInJson<{ id?: string }>(postRes, 'linkedinPublishPost');
    const restliId = postRes.headers.get('x-restli-id') || data.id || '';
    return {
      remotePostId: restliId,
      finalStatus: 'Published',
    };
  }

  async publishStoryLive(): Promise<ChannelPublishResult> {
    throw new AppError(
      'LinkedIn channel does not support Story publishing',
      400,
      'VALIDATION_ERROR',
    );
  }

  async fetchPostCaption(remotePostId: string, accessToken: string): Promise<string> {
    if (!remotePostId || !accessToken) return '';
    try {
      const res = await fetch(
        `${LINKEDIN_API_BASE}/rest/posts/${encodeURIComponent(remotePostId)}`,
        { headers: linkedInHeaders(accessToken) },
      );
      if (!res.ok) return '';
      const data = (await res.json()) as { commentary?: string };
      return data.commentary || '';
    } catch {
      return '';
    }
  }

  async replyToComment(
    channel: ChannelTarget,
    accessToken: string,
    commentId: string,
    replyText: string,
  ): Promise<string> {
    const actor = toAuthorUrn(channel.externalAccountId);
    const res = await fetch(
      `${LINKEDIN_API_BASE}/rest/socialActions/${encodeURIComponent(commentId)}/comments`,
      {
        method: 'POST',
        headers: linkedInHeaders(accessToken, 'application/json'),
        body: JSON.stringify({
          actor,
          message: { text: replyText },
        }),
      },
    );
    const data = await parseLinkedInJson<{ id?: string }>(res, 'linkedinReplyComment');
    return res.headers.get('x-restli-id') || data.id || '';
  }

  async commentOnPost(
    channel: ChannelTarget,
    accessToken: string,
    remotePostId: string,
    commentText: string,
  ) {
    const remoteCommentId = await this.replyToComment(
      channel,
      accessToken,
      remotePostId,
      commentText,
    );
    return { remoteCommentId };
  }

  async replyToMessage(): Promise<string> {
    throw new AppError(
      'LinkedIn Community Management API does not support automated DM replies',
      400,
      'VALIDATION_ERROR',
    );
  }
}

export const linkedInAdapter = new LinkedInChannelAdapter();
