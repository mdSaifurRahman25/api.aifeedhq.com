import { ObjectId } from 'mongodb';
import { getDb } from '../config/db.js';

export type PlatformRole = 'USER' | 'PLATFORM_OPERATOR' | 'SUPER_ADMIN';

export interface PlatformUserRecord {
  id: string;
  email: string;
  name: string;
  image?: string;
  emailVerified: boolean;
  platformRole: PlatformRole;
}

const VALID_PLATFORM_ROLES = new Set<PlatformRole>([
  'USER',
  'PLATFORM_OPERATOR',
  'SUPER_ADMIN',
]);

export function normalizePlatformRole(raw: unknown): PlatformRole {
  if (typeof raw === 'string' && VALID_PLATFORM_ROLES.has(raw as PlatformRole)) {
    return raw as PlatformRole;
  }
  return 'USER';
}

function mapUserDoc(doc: Record<string, unknown>): PlatformUserRecord {
  const id =
    typeof doc.id === 'string' && doc.id
      ? doc.id
      : doc._id
        ? String(doc._id)
        : '';
  return {
    id,
    email: typeof doc.email === 'string' ? doc.email.toLowerCase() : '',
    name: typeof doc.name === 'string' ? doc.name : '',
    image: typeof doc.image === 'string' ? doc.image : '',
    emailVerified: Boolean(doc.emailVerified),
    platformRole: normalizePlatformRole(doc.platformRole),
  };
}

/**
 * Updates a Better Auth user's display name in MongoDB.
 */
export async function updatePlatformUserName(
  userId: string,
  name: string,
): Promise<void> {
  if (!userId || !name.trim()) return;
  const users = getDb().collection('user');
  const orConditions: Array<Record<string, unknown>> = [{ id: userId }];
  if (ObjectId.isValid(userId)) {
    orConditions.push({ _id: new ObjectId(userId) });
  } else {
    orConditions.push({ _id: userId });
  }
  await users.updateOne(
    { $or: orConditions },
    { $set: { name: name.trim(), updatedAt: new Date() } },
  );
}

/**
 * Looks up a Better Auth user document in MongoDB by `id` or `_id`.
 */
export async function findPlatformUserById(
  userId: string,
): Promise<PlatformUserRecord | null> {
  if (!userId) return null;
  const users = getDb().collection('user');

  const orConditions: Array<Record<string, unknown>> = [{ id: userId }];
  if (ObjectId.isValid(userId)) {
    orConditions.push({ _id: new ObjectId(userId) });
  } else {
    orConditions.push({ _id: userId });
  }

  const doc = await users.findOne({ $or: orConditions });
  if (!doc) return null;
  return mapUserDoc(doc as Record<string, unknown>);
}

/**
 * Looks up a Better Auth user document in MongoDB by email (case-insensitive).
 */
export async function findPlatformUserByEmail(
  email: string,
): Promise<PlatformUserRecord | null> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return null;

  const users = getDb().collection('user');
  const doc = await users.findOne({ email: cleanEmail });
  if (!doc) return null;
  return mapUserDoc(doc as Record<string, unknown>);
}
