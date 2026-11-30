import crypto from 'node:crypto';

/**
 * Verifies Meta Webhook `X-Hub-Signature-256` against the raw request body using HMAC-SHA256.
 */
export function verifyMetaSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) {
    return false;
  }

  const expectedPrefix = 'sha256=';
  if (!signatureHeader.startsWith(expectedPrefix)) {
    return false;
  }

  const expectedDigest = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');
  const receivedHex = signatureHeader.slice(expectedPrefix.length).trim();

  const expectedBuf = Buffer.from(expectedDigest, 'utf8');
  const receivedBuf = Buffer.from(receivedHex, 'utf8');

  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}
