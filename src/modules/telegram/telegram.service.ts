import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../core/errors.js';
import { getEffectiveAiPlatformSettings } from '../admin/platformSettings.service.js';
import { getTenantCreditWallet, grantPoolCredits } from '../billing/credit.service.js';
import {
  SignupBonusLock,
  TelegramBonusClaim,
  TelegramVerificationToken,
} from './telegram.model.js';

const TOKEN_TTL_MS = 30 * 60 * 1000;
const VERIFY_START_PREFIX = 'verify_';
const VERIFY_CALLBACK_PREFIX = 'vc:';

export interface TelegramConfig {
  botToken: string | null;
  botUsername: string | null;
  channelId: string;
  channelDisplayHandle: string;
  channelUrl: string;
  webhookSecret: string | null;
  isConfigured: boolean;
}

function cleanTelegramHandle(raw?: string): string {
  return (raw || '')
    .trim()
    .replace(/^https?:\/\/(www\.)?(t\.me|telegram\.me)\//i, '')
    .replace(/^@+/, '')
    .replace(/\/+.*$/, '')
    .trim();
}

function normalizeChannel(): {
  channelId: string;
  channelDisplayHandle: string;
  channelUrl: string;
} {
  const rawId = process.env.TELEGRAM_CHANNEL_ID?.trim();
  const rawUser = process.env.TELEGRAM_CHANNEL_USERNAME?.trim();
  const explicitUrl = process.env.TELEGRAM_CHANNEL_URL?.trim();
  const cleanUser = cleanTelegramHandle(rawUser);

  if (rawId && /^-?\d+$/.test(rawId)) {
    return {
      channelId: rawId,
      channelDisplayHandle: cleanUser ? `@${cleanUser}` : 'AIFeedHQ Official',
      channelUrl: explicitUrl || (cleanUser ? `https://t.me/${cleanUser}` : 'https://t.me/aifeedhq'),
    };
  }

  const clean = cleanTelegramHandle(rawId || rawUser) || 'aifeedhq';
  return {
    channelId: `@${clean}`,
    channelDisplayHandle: `@${clean}`,
    channelUrl: explicitUrl || `https://t.me/${clean}`,
  };
}

function getAppDashboardUrl(): string {
  const base = (process.env.FRONTEND_URL || process.env.APP_URL || 'https://app.aifeedhq.com')
    .trim()
    .replace(/\/+$/, '');
  return `${base}/dashboard`;
}

export function getTelegramConfig(): TelegramConfig {
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() || null;
  const botUsername = cleanTelegramHandle(process.env.TELEGRAM_BOT_USERNAME) || null;

  const ch = normalizeChannel();
  const explicitSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
  const webhookSecret = explicitSecret
    ? explicitSecret.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)
    : botToken
      ? createHmac('sha256', botToken).update('aifeedhq-telegram-webhook-v1').digest('hex').slice(0, 48)
      : null;

  return {
    botToken,
    botUsername,
    channelId: ch.channelId,
    channelDisplayHandle: ch.channelDisplayHandle,
    channelUrl: ch.channelUrl,
    webhookSecret,
    isConfigured: Boolean(botToken),
  };
}

async function callTelegramBotApi<T = unknown>(
  botToken: string,
  method: string,
  payload?: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {}),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json()) as { ok?: boolean; result?: T; description?: string };
  if (!res.ok || !data.ok) {
    throw new AppError(
      data.description || `Telegram Bot API ${method} failed (${res.status})`,
      502,
      'UPSTREAM_PROVIDER_ERROR',
    );
  }
  return data.result as T;
}

function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function hashEmail(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function getTelegramVerificationStatus(params: {
  userId: string;
  tenantId: string;
  email?: string;
}) {
  const [cfg, settings, existingClaim, walletData] = await Promise.all([
    Promise.resolve(getTelegramConfig()),
    getEffectiveAiPlatformSettings(),
    TelegramBonusClaim.findOne({ userId: params.userId }).lean(),
    getTenantCreditWallet(params.tenantId),
  ]);

  const bonusCredits = settings.creditPricing.signupBonusFreeCredits || 5;
  const emailLocked = params.email
    ? Boolean(await SignupBonusLock.findOne({ emailHash: hashEmail(params.email) }).lean())
    : false;

  let status: 'eligible' | 'claimed' | 'already_received' | 'disabled' = 'eligible';
  if (!settings.telegramVerificationForFreeCredits || bonusCredits <= 0) {
    status = 'disabled';
  } else if (existingClaim) {
    status = 'claimed';
  } else if (emailLocked) {
    status = 'already_received';
  }

  return {
    status,
    bonusCredits,
    channelUsername: cfg.channelDisplayHandle,
    channelUrl: cfg.channelUrl,
    botConfigured: cfg.isConfigured,
    claimedAt: existingClaim?.claimedAt ? existingClaim.claimedAt.toISOString() : null,
    telegramUsername: existingClaim?.telegramUsername || null,
    balance: walletData.totalBalance,
  };
}

export async function startTelegramVerification(params: {
  userId: string;
  tenantId: string;
  email?: string;
}) {
  const cfg = getTelegramConfig();
  if (!cfg.botToken) {
    throw new AppError(
      'Telegram verification bot is not configured yet. Ask Super Admin to set TELEGRAM_BOT_TOKEN.',
      503,
      'VALIDATION_ERROR',
    );
  }

  const statusInfo = await getTelegramVerificationStatus(params);
  if (statusInfo.status === 'disabled') {
    throw new AppError('Free Telegram bonus is currently disabled.', 400, 'VALIDATION_ERROR');
  }
  if (statusInfo.status === 'claimed' || statusInfo.status === 'already_received') {
    throw new AppError('Free Telegram bonus has already been claimed for this account.', 400, 'VALIDATION_ERROR');
  }

  let botUsername = cfg.botUsername;
  if (!botUsername) {
    const me = await callTelegramBotApi<{ username?: string }>(cfg.botToken, 'getMe');
    botUsername = me?.username || '';
  }
  if (!botUsername) {
    throw new AppError('Could not resolve Telegram bot username.', 502, 'UPSTREAM_PROVIDER_ERROR');
  }

  const rawToken = randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);

  await TelegramVerificationToken.create({
    userId: params.userId,
    tenantId: params.tenantId,
    tokenHash: hashToken(rawToken),
    expiresAt,
  });

  return {
    deepLink: `https://t.me/${botUsername}?start=${VERIFY_START_PREFIX}${rawToken}`,
    botUsername,
    channelUsername: cfg.channelDisplayHandle,
    channelUrl: cfg.channelUrl,
    bonusCredits: statusInfo.bonusCredits,
    expiresAt: expiresAt.toISOString(),
  };
}

interface ClaimBonusResult {
  ok: boolean;
  status: 'claimed' | 'not_member' | 'already_claimed' | 'invalid_token' | 'error';
  message: string;
  creditsGranted?: number;
}

function parseStartArg(text: string): string | null {
  const match = text.trim().match(/^\/start(?:@\w+)?(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  return (match[1] || '').trim();
}

async function claimBonusForTelegramUser(params: {
  rawToken: string;
  telegramUserId: string;
  telegramUsername: string;
  telegramFirstName: string;
  emailLookup?: (userId: string) => Promise<string>;
}): Promise<ClaimBonusResult> {
  const cfg = getTelegramConfig();
  if (!cfg.botToken) {
    return { ok: false, status: 'error', message: 'Telegram bot is not configured.' };
  }

  const tokenDoc = await TelegramVerificationToken.findOne({
    tokenHash: hashToken(params.rawToken),
  });
  if (!tokenDoc) {
    return {
      ok: false,
      status: 'invalid_token',
      message: 'Invalid or expired verification link. Request a new link from AIFeedHQ.',
    };
  }
  if (tokenDoc.usedAt) {
    return {
      ok: false,
      status: 'invalid_token',
      message: 'This verification link was already used. Generate a fresh link in your dashboard if needed.',
    };
  }
  if (tokenDoc.expiresAt.getTime() < Date.now()) {
    return {
      ok: false,
      status: 'invalid_token',
      message: 'Verification link expired. Generate a fresh link in your dashboard.',
    };
  }

  const existingByUser = await TelegramBonusClaim.findOne({ userId: tokenDoc.userId }).lean();
  if (existingByUser) {
    return {
      ok: false,
      status: 'already_claimed',
      message: 'You have already claimed your Free Telegram bonus credits.',
    };
  }
  const existingByTg = await TelegramBonusClaim.findOne({
    telegramUserId: params.telegramUserId,
  }).lean();
  if (existingByTg) {
    return {
      ok: false,
      status: 'already_claimed',
      message: 'This Telegram account has already been used to claim Free credits.',
    };
  }

  // Verify live membership in official Telegram channel
  let memberStatus = '';
  let restrictedIsMember = false;
  try {
    const member = await callTelegramBotApi<{ status?: string; is_member?: boolean }>(
      cfg.botToken,
      'getChatMember',
      {
        chat_id: cfg.channelId,
        user_id: Number(params.telegramUserId),
      },
    );
    memberStatus = String(member?.status || '').toLowerCase();
    restrictedIsMember = member?.is_member === true;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    // Telegram returns "user not found" / "PARTICIPANT_ID_INVALID" when the user has never joined
    if (/user not found|member not found|PARTICIPANT_ID_INVALID/i.test(errMsg)) {
      return {
        ok: false,
        status: 'not_member',
        message: `Please join ${cfg.channelDisplayHandle} first, then tap "Verify Membership & Claim Credits".`,
      };
    }
    console.error(
      `[Telegram] getChatMember failed (channelId=${cfg.channelId}, tgUser=${params.telegramUserId}): ${errMsg}`,
    );
    return {
      ok: false,
      status: 'error',
      message: `Could not verify membership in ${cfg.channelDisplayHandle} (${errMsg}). Please make sure the channel config is valid and the bot is Admin in the channel.`,
    };
  }

  const isMember =
    memberStatus === 'member' ||
    memberStatus === 'administrator' ||
    memberStatus === 'creator' ||
    (memberStatus === 'restricted' && restrictedIsMember);
  if (!isMember) {
    return {
      ok: false,
      status: 'not_member',
      message: `You haven't joined ${cfg.channelDisplayHandle} yet. Join the channel first, then click Verify!`,
    };
  }

  const settings = await getEffectiveAiPlatformSettings();
  const bonusCredits = settings.creditPricing.signupBonusFreeCredits || 5;

  await TelegramVerificationToken.updateOne(
    { _id: tokenDoc._id, usedAt: null },
    { $set: { usedAt: new Date(), telegramUserId: params.telegramUserId } },
  );

  try {
    await TelegramBonusClaim.create({
      userId: tokenDoc.userId,
      tenantId: tokenDoc.tenantId,
      telegramUserId: params.telegramUserId,
      telegramUsername: params.telegramUsername,
      telegramFirstName: params.telegramFirstName,
      channelId: cfg.channelId,
      creditsGranted: bonusCredits,
      claimedAt: new Date(),
    });
  } catch {
    return {
      ok: false,
      status: 'already_claimed',
      message: 'Bonus already claimed for this account or Telegram ID.',
    };
  }

  if (params.emailLookup) {
    const email = await params.emailLookup(tokenDoc.userId).catch(() => '');
    if (email) {
      await SignupBonusLock.findOneAndUpdate(
        { emailHash: hashEmail(email) },
        { $setOnInsert: { emailHash: hashEmail(email), userId: tokenDoc.userId, reason: 'telegram_bonus' } },
        { upsert: true },
      ).catch(() => undefined);
    }
  }

  await grantPoolCredits({
    tenantId: tokenDoc.tenantId,
    userId: tokenDoc.userId,
    pool: 'topup',
    type: 'telegram_bonus',
    action: 'telegram_channel_verification',
    amount: bonusCredits,
    idempotencyKey: `telegram-bonus:${tokenDoc.userId}`,
    referenceType: 'telegram',
    referenceId: params.telegramUserId,
    description: `Unlocked ${bonusCredits} Free AI credits via ${cfg.channelDisplayHandle} verification.`,
  });

  return {
    ok: true,
    status: 'claimed',
    creditsGranted: bonusCredits,
    message: `Verified! ${bonusCredits} Free AI credits have been added to your AIFeedHQ workspace.`,
  };
}

export async function handleTelegramWebhookUpdate(params: {
  secretHeader?: string;
  update: Record<string, unknown>;
  emailLookup?: (userId: string) => Promise<string>;
}): Promise<{ handled: boolean }> {
  const cfg = getTelegramConfig();
  if (!cfg.botToken || !cfg.webhookSecret) {
    throw new AppError('Telegram webhook is not configured', 503, 'VALIDATION_ERROR');
  }

  const received = params.secretHeader?.trim() || '';
  const a = Buffer.from(received);
  const b = Buffer.from(cfg.webhookSecret);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new AppError('Invalid Telegram webhook secret token', 401, 'UNAUTHORIZED');
  }

  const message = params.update.message as Record<string, unknown> | undefined;
  if (message && typeof message.text === 'string') {
    const chat = message.chat as { id?: number | string } | undefined;
    const from = message.from as { id?: number | string; username?: string; first_name?: string } | undefined;
    const startArg = parseStartArg(message.text);
    if (chat?.id && startArg !== null) {
      if (startArg.startsWith(VERIFY_START_PREFIX)) {
        const rawToken = startArg.slice(VERIFY_START_PREFIX.length).trim();
        const tgUserId = from?.id ? String(from.id) : '';
        if (rawToken && tgUserId) {
          // Immediately check membership: if already joined, grant credits right away!
          const result = await claimBonusForTelegramUser({
            rawToken,
            telegramUserId: tgUserId,
            telegramUsername: from?.username || '',
            telegramFirstName: from?.first_name || '',
            emailLookup: params.emailLookup,
          });

          if (result.ok) {
            await callTelegramBotApi(cfg.botToken, 'sendMessage', {
              chat_id: chat.id,
              parse_mode: 'HTML',
              text: `<b>Verified!</b>\n\n+${result.creditsGranted} Free AI credits have been unlocked for your AIFeedHQ workspace.`,
              reply_markup: {
                inline_keyboard: [[{ text: 'Open AIFeedHQ Dashboard', url: getAppDashboardUrl() }]],
              },
            }).catch(() => undefined);
          } else if (result.status === 'not_member') {
            await callTelegramBotApi(cfg.botToken, 'sendMessage', {
              chat_id: chat.id,
              parse_mode: 'HTML',
              text: `Welcome to <b>AIFeedHQ</b>!\n\n1. Join our official channel: <b>${escapeHtml(cfg.channelDisplayHandle)}</b>\n2. Tap <b>Verify Membership & Claim Credits</b> right after joining.`,
              reply_markup: {
                inline_keyboard: [
                  [{ text: `Join ${cfg.channelDisplayHandle}`, url: cfg.channelUrl }],
                  [
                    {
                      text: 'Verify Membership & Claim Credits',
                      callback_data: `${VERIFY_CALLBACK_PREFIX}${rawToken}`,
                    },
                  ],
                ],
              },
            }).catch(() => undefined);
          } else {
            await callTelegramBotApi(cfg.botToken, 'sendMessage', {
              chat_id: chat.id,
              text: result.message,
              reply_markup: {
                inline_keyboard: [[{ text: 'Open AIFeedHQ Dashboard', url: getAppDashboardUrl() }]],
              },
            }).catch(() => undefined);
          }
          return { handled: true };
        }
      }

      await callTelegramBotApi(cfg.botToken, 'sendMessage', {
        chat_id: chat.id,
        parse_mode: 'HTML',
        text: `Welcome to <b>AIFeedHQ Verify</b>!\n\nTo unlock your Free AI credits, click <b>Verify via Telegram</b> from your AIFeedHQ Dashboard.`,
        reply_markup: {
          inline_keyboard: [[{ text: 'Open AIFeedHQ Dashboard', url: getAppDashboardUrl() }]],
        },
      }).catch(() => undefined);
      return { handled: true };
    }
  }

  const callback = params.update.callback_query as Record<string, unknown> | undefined;
  if (callback && typeof callback.data === 'string' && callback.data.startsWith(VERIFY_CALLBACK_PREFIX)) {
    const rawToken = callback.data.slice(VERIFY_CALLBACK_PREFIX.length).trim();
    const from = callback.from as { id?: number | string; username?: string; first_name?: string } | undefined;
    const msg = callback.message as { chat?: { id?: number | string } } | undefined;
    const tgUserId = from?.id ? String(from.id) : '';
    if (!tgUserId) return { handled: false };

    const result = await claimBonusForTelegramUser({
      rawToken,
      telegramUserId: tgUserId,
      telegramUsername: from?.username || '',
      telegramFirstName: from?.first_name || '',
      emailLookup: params.emailLookup,
    });

    await callTelegramBotApi(cfg.botToken, 'answerCallbackQuery', {
      callback_query_id: String(callback.id || ''),
      text: result.message.slice(0, 190),
      show_alert: !result.ok,
    }).catch(() => undefined);

    if (msg?.chat?.id) {
      const replyMarkup = result.ok
        ? { inline_keyboard: [[{ text: 'Open AIFeedHQ Dashboard', url: getAppDashboardUrl() }]] }
        : result.status === 'not_member'
          ? {
              inline_keyboard: [
                [{ text: `Join ${cfg.channelDisplayHandle}`, url: cfg.channelUrl }],
                [
                  {
                    text: 'Verify Membership & Claim Credits',
                    callback_data: `${VERIFY_CALLBACK_PREFIX}${rawToken}`,
                  },
                ],
              ],
            }
          : undefined;
      await callTelegramBotApi(cfg.botToken, 'sendMessage', {
        chat_id: msg.chat.id,
        text: result.message,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }).catch(() => undefined);
    }
    return { handled: true };
  }

  return { handled: false };
}

export async function getAdminTelegramWebhookInfo() {
  const cfg = getTelegramConfig();
  if (!cfg.botToken) {
    return {
      configured: false,
      channelId: cfg.channelId,
      channelUsername: cfg.channelDisplayHandle,
      channelUrl: cfg.channelUrl,
      webhookInfo: null,
      channelDiagnostic: null,
    };
  }
  const info = await callTelegramBotApi<Record<string, unknown>>(cfg.botToken, 'getWebhookInfo');
  let channelDiagnostic: Record<string, unknown> = { channelId: cfg.channelId };
  try {
    const me = await callTelegramBotApi<{ id?: number; username?: string }>(cfg.botToken, 'getMe');
    channelDiagnostic.botUsername = me?.username ? `@${me.username}` : null;
    try {
      const chat = await callTelegramBotApi<{ id?: number; title?: string; username?: string; type?: string }>(
        cfg.botToken,
        'getChat',
        { chat_id: cfg.channelId },
      );
      channelDiagnostic = {
        ...channelDiagnostic,
        chatResolved: true,
        chatNumericId: chat?.id ?? null,
        chatTitle: chat?.title ?? null,
        chatUsername: chat?.username ? `@${chat.username}` : null,
        chatType: chat?.type ?? null,
      };
      if (me?.id) {
        const botMember = await callTelegramBotApi<{ status?: string }>(cfg.botToken, 'getChatMember', {
          chat_id: cfg.channelId,
          user_id: me.id,
        });
        channelDiagnostic.botStatusInChannel = botMember?.status ?? null;
      }
    } catch (chatErr) {
      channelDiagnostic.chatResolved = false;
      channelDiagnostic.channelError = chatErr instanceof Error ? chatErr.message : String(chatErr);
    }
  } catch (meErr) {
    channelDiagnostic.botError = meErr instanceof Error ? meErr.message : String(meErr);
  }

  return {
    configured: true,
    channelId: cfg.channelId,
    channelUsername: cfg.channelDisplayHandle,
    channelUrl: cfg.channelUrl,
    webhookInfo: info,
    channelDiagnostic,
  };
}

export async function registerAdminTelegramWebhook(webhookUrl: string) {
  const cfg = getTelegramConfig();
  if (!cfg.botToken || !cfg.webhookSecret) {
    throw new AppError('TELEGRAM_BOT_TOKEN is not configured', 400, 'VALIDATION_ERROR');
  }
  await callTelegramBotApi(cfg.botToken, 'setWebhook', {
    url: webhookUrl,
    secret_token: cfg.webhookSecret,
    allowed_updates: ['message', 'callback_query'],
  });
  return getAdminTelegramWebhookInfo();
}
