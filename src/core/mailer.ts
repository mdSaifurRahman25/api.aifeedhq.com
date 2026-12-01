import nodemailer, { Transporter } from 'nodemailer';

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
}

export interface MailPayload {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

let customMailerHandler: ((payload: MailPayload) => Promise<void>) | null = null;
let cachedTransporterKey = '';
let cachedTransporter: Transporter | null = null;

/**
 * Allows integration tests to intercept outgoing SMTP emails without external network calls.
 */
export function setTestMailerHandler(
  handler: ((payload: MailPayload) => Promise<void>) | null,
): void {
  customMailerHandler = handler;
}

export function getSmtpConfig(): SmtpConfig | null {
  const host = process.env.SMTP_HOST?.trim() || '';
  if (!host) {
    return null;
  }

  const port = Number(process.env.SMTP_PORT) || 587;
  const secureRaw = process.env.SMTP_SECURE?.trim().toLowerCase();
  const secure = secureRaw === 'true' || port === 465;
  const user = process.env.SMTP_USER?.trim() || '';
  const pass = process.env.SMTP_PASS?.trim() || '';
  const from =
    process.env.SMTP_FROM?.trim() ||
    (user ? `AIFeedHQ <${user}>` : 'AIFeedHQ <no-reply@aifeedhq.com>');

  return { host, port, secure, user, pass, from };
}

export function isSmtpConfigured(): boolean {
  return Boolean(getSmtpConfig());
}

function getOrCreateTransporter(cfg: SmtpConfig): Transporter {
  const key = `${cfg.host}:${cfg.port}:${cfg.secure}:${cfg.user}`;
  if (cachedTransporter && cachedTransporterKey === key) {
    return cachedTransporter;
  }

  cachedTransporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    ...(cfg.user ? { auth: { user: cfg.user, pass: cfg.pass } } : {}),
  });
  cachedTransporterKey = key;
  return cachedTransporter;
}

/**
 * Returns true for RFC-2606 / synthetic test domains so automated tests and fake emails
 * never trigger real SMTP deliveries or bounce spam.
 */
export function isNonDeliverableTestEmail(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex === -1) return true;
  const domain = normalized.slice(atIndex + 1);
  return (
    domain === 'example.com' ||
    domain === 'example.org' ||
    domain === 'example.net' ||
    domain === 'localhost' ||
    domain.endsWith('.test') ||
    domain.endsWith('.invalid') ||
    domain.endsWith('.localhost') ||
    domain.endsWith('.example') ||
    domain.endsWith('.local')
  );
}

/**
 * Sends a transactional email via configured SMTP server.
 * Skips real SMTP in test mode or for synthetic `.test`/`example.*` domains,
 * and returns cleanly when `SMTP_HOST` is omitted.
 */
export async function sendMail(payload: MailPayload): Promise<{ sent: boolean; mode: 'smtp' | 'test' | 'skipped' }> {
  if (customMailerHandler) {
    await customMailerHandler(payload);
    return { sent: true, mode: 'test' };
  }

  if (isNonDeliverableTestEmail(payload.to) || process.env.NODE_ENV === 'test') {
    return { sent: false, mode: 'skipped' };
  }

  const cfg = getSmtpConfig();
  if (!cfg) {
    if (process.env.NODE_ENV !== 'test') {
      console.warn('[mailer] SMTP_HOST is not configured; skipped outbound email delivery.');
    }
    return { sent: false, mode: 'skipped' };
  }

  const transporter = getOrCreateTransporter(cfg);
  await transporter.sendMail({
    from: cfg.from,
    to: payload.to,
    subject: payload.subject,
    text: payload.text,
    html: payload.html || payload.text,
  });

  return { sent: true, mode: 'smtp' };
}

export type OtpEmailType = 'email-verification' | 'sign-in' | 'forget-password' | 'change-email';

/**
 * Sends a 6-digit Better Auth OTP code via SMTP.
 */
export async function sendOtpEmail(params: {
  to: string;
  otp: string;
  type: OtpEmailType;
}): Promise<void> {
  const titleMap: Record<OtpEmailType, string> = {
    'email-verification': 'Verify your AIFeedHQ email',
    'sign-in': 'Your AIFeedHQ sign-in code',
    'forget-password': 'Reset your AIFeedHQ password',
    'change-email': 'Verify your new email address',
  };

  const leadMap: Record<OtpEmailType, string> = {
    'email-verification': 'Use the 6-digit verification code below to confirm your email address:',
    'sign-in': 'Use the 6-digit one-time code below to sign in to your AIFeedHQ account:',
    'forget-password': 'Use the 6-digit code below to reset your AIFeedHQ password:',
    'change-email': 'Use the 6-digit code below to confirm your new email address:',
  };

  const subject = `${params.otp} — ${titleMap[params.type] || 'AIFeedHQ Verification Code'}`;
  const text = `${leadMap[params.type]}\n\n${params.otp}\n\nThis code expires in 10 minutes. If you did not request it, you can ignore this email.`;
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; border: 1px solid #e5e7eb; border-radius: 12px;">
      <h2 style="margin: 0 0 12px; color: #111827; font-size: 20px;">${titleMap[params.type]}</h2>
      <p style="margin: 0 0 20px; color: #4b5563; font-size: 14px; line-height: 1.5;">${leadMap[params.type]}</p>
      <div style="background: #f3f4f6; border-radius: 10px; padding: 16px; text-align: center; font-size: 28px; font-weight: 800; letter-spacing: 6px; color: #111827; font-family: monospace;">
        ${params.otp}
      </div>
      <p style="margin: 20px 0 0; color: #6b7280; font-size: 12px;">This code expires in 10 minutes. If you did not request this email, please ignore it.</p>
    </div>
  `.trim();

  await sendMail({
    to: params.to,
    subject,
    text,
    html,
  });
}
