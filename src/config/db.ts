import 'dotenv/config';
import { Db, MongoClient } from 'mongodb';
import mongoose from 'mongoose';

const dbName = process.env.MONGODB_DB_NAME || 'workflow';

let client: MongoClient | null = null;
let database: Db | null = null;
let connected = false;

function getMongoUri(): string {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI is not set in backend/.env');
  }
  return uri;
}

function ensureClient(): { client: MongoClient; db: Db } {
  if (!client || !database) {
    client = new MongoClient(getMongoUri(), {
      serverSelectionTimeoutMS: 5000,
    });
    database = client.db(dbName);
  }

  return { client, db: database };
}

async function migrateMultiPageIndexesAndBackfill(db: Db): Promise<void> {
  try {
    const wsCollection = db.collection('workspace_configs');
    const wsExists = await db.listCollections({ name: 'workspace_configs' }).hasNext();
    if (wsExists) {
      const indexes = await wsCollection.indexes();
      const legacyUserUnique = indexes.find(
        (idx) => idx.name === 'userId_1' && idx.unique === true,
      );
      if (legacyUserUnique) {
        await wsCollection.dropIndex('userId_1');
        console.log('[db] Dropped legacy unique userId_1 index for multi-page support');
      }
    }

    const postCollection = db.collection('post_logs');
    const postExists = await db.listCollections({ name: 'post_logs' }).hasNext();
    if (postExists) {
      const postIndexes = await postCollection.indexes();
      const legacyPostUnique = postIndexes.find((idx) => idx.name === 'userId_1_postId_1');
      if (legacyPostUnique) {
        await postCollection.dropIndex('userId_1_postId_1');
        console.log('[db] Dropped legacy userId_1_postId_1 index on post_logs');
      }
    }

    // Backfill workspaceId & fbPageId onto legacy PostLog / InteractionLog records.
    const workspaces = await wsCollection.find({}).sort({ createdAt: 1 }).toArray();
    const firstWorkspaceByUser = new Map<string, { id: string; fbPageId: string }>();
    for (const ws of workspaces) {
      const userId = String(ws.userId || '');
      if (userId && !firstWorkspaceByUser.has(userId)) {
        firstWorkspaceByUser.set(userId, {
          id: ws._id.toString(),
          fbPageId: typeof ws.fbPageId === 'string' ? ws.fbPageId : '',
        });
      }
    }

    for (const [userId, info] of firstWorkspaceByUser.entries()) {
      await postCollection.updateMany(
        { userId, $or: [{ workspaceId: { $exists: false } }, { workspaceId: '' }] },
        { $set: { workspaceId: info.id, fbPageId: info.fbPageId } },
      );
      await db.collection('interaction_logs').updateMany(
        { userId, $or: [{ workspaceId: { $exists: false } }, { workspaceId: '' }] },
        { $set: { workspaceId: info.id, fbPageId: info.fbPageId } },
      );
    }

    if (postExists) {
      const postIndexes2 = await postCollection.indexes();
      const legacyWsPostUnique = postIndexes2.find(
        (idx) => idx.name === 'workspaceId_1_postId_1',
      );
      if (legacyWsPostUnique) {
        await postCollection.dropIndex('workspaceId_1_postId_1');
        console.log('[db] Dropped workspaceId_1_postId_1 index for multi-channel support');
      }
      await postCollection.createIndex(
        { workspaceId: 1, channelId: 1, postId: 1 },
        { unique: true },
      );
    }

    // Backfill personal Tenants and `tenantId` onto legacy WorkspaceConfig / logs.
    const { backfillLegacyTenantRecords } = await import(
      '../modules/tenants/tenants.service.js'
    );
    await backfillLegacyTenantRecords();

    const { backfillSocialChannelsFromWorkspaces } = await import(
      '../modules/channels/channels.service.js'
    );
    await backfillSocialChannelsFromWorkspaces();

    const { ensureDefaultPlans } = await import('../modules/billing/quota.service.js');
    await ensureDefaultPlans();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[db] Multi-page/tenant migration warning:', msg);
  }
}

/**
 * Returns the shared `MongoClient` instance (lazily initialized).
 */
export function getMongoClient(): MongoClient {
  return ensureClient().client;
}

/**
 * Returns the shared MongoDB `Db` instance (lazily initialized).
 */
export function getDb(): Db {
  return ensureClient().db;
}

/**
 * Connects both the native `MongoClient` (for Better Auth) and Mongoose (for app models).
 */
export async function connectToMongoDB(): Promise<Db> {
  const uri = getMongoUri();
  const { client: mongoClient, db } = ensureClient();

  if (!connected) {
    await Promise.all([
      mongoClient.connect(),
      mongoose.connect(uri, {
        dbName,
        serverSelectionTimeoutMS: 5000,
      }),
    ]);
    await migrateMultiPageIndexesAndBackfill(db);
    connected = true;
    console.log(`Connected to MongoDB & Mongoose database "${dbName}"`);
  }

  return db;
}

/**
 * Returns whether MongoDB and Mongoose have completed an active connection.
 */
export function isDbConnected(): boolean {
  return connected && mongoose.connection.readyState === 1;
}

/**
 * Closes active MongoDB and Mongoose connections cleanly on shutdown.
 */
export async function closeMongoDB(): Promise<void> {
  await Promise.all([
    client ? client.close() : Promise.resolve(),
    mongoose.connection.readyState !== 0 ? mongoose.disconnect() : Promise.resolve(),
  ]);
  client = null;
  database = null;
  connected = false;
}
