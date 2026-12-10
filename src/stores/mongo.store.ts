import type {
  ClientRateLimitInfo,
  Options as RateLimitLibOptions,
  Store as RateLimitStore,
} from 'express-rate-limit';
import {Collection, MongoClient, MongoClientOptions} from 'mongodb';

const EXPIRATION_DATE = '$expirationDate';
const NOW = '$$NOW';
const DEFAULT_WINDOW_MS = 60 * 1000;
const DEFAULT_COLLECTION_NAME = 'expressRateRecords';
const DUPLICATE_KEY_ERROR = 11000;
const MAX_DUPLICATE_KEY_RETRIES = 5;

export interface MongoStoreOptions {
  /** MongoDB connection string. */
  uri?: string;
  /** Collection holding the counters. Defaults to `expressRateRecords`. */
  collectionName?: string;
  user?: string;
  password?: string;
  authSource?: string;
  /** Extra options passed to the MongoDB driver's MongoClient. */
  connectionOptions?: MongoClientOptions;
  /** Window length in ms. Overridden by the value express-rate-limit passes to init(). */
  windowMs?: number;
}

// Same record format as rate-limit-mongo, so existing collections keep working.
interface RateRecord {
  _id: string;
  counter: number;
  expirationDate: Date;
}

/**
 * express-rate-limit store backed by MongoDB.
 *
 * Each client key is one document `{_id, counter, expirationDate}` (the format
 * used by rate-limit-mongo). A single atomic `findOneAndUpdate` (upsert +
 * aggregation pipeline) increments the counter and starts a new window when the
 * document is missing or has expired. A TTL index on `expirationDate` removes
 * stale documents.
 */
export class MongoStore implements RateLimitStore {
  localKeys = false;

  // The live client is created lazily on first use. toJSON() keeps it out of
  // JSON.stringify(store), which the action provider uses to build its cache key.
  private client?: MongoClient;
  private windowMs: number;
  private readonly collectionName: string;
  private collectionPromise?: Promise<Collection<RateRecord>>;

  constructor(private readonly options: MongoStoreOptions = {}) {
    if (!options.uri) {
      throw new Error('uri should be set');
    }
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.collectionName = options.collectionName ?? DEFAULT_COLLECTION_NAME;
  }

  toJSON(): object {
    return {type: 'MongoStore', collectionName: this.collectionName};
  }

  init(options: RateLimitLibOptions): void {
    this.windowMs = options.windowMs;
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    const collection = await this.getCollection();
    const doc = await collection.findOne({_id: key});
    if (!doc || doc.expirationDate.getTime() <= Date.now()) {
      return undefined;
    }
    return {totalHits: doc.counter, resetTime: doc.expirationDate};
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const collection = await this.getCollection();
    const expired = {
      $or: [{$not: [EXPIRATION_DATE]}, {$lte: [EXPIRATION_DATE, NOW]}],
    };
    const update = [
      {
        $set: {
          counter: {$cond: [expired, 1, {$add: ['$counter', 1]}]},
          expirationDate: {
            $cond: [expired, {$add: [NOW, this.windowMs]}, EXPIRATION_DATE],
          },
        },
      },
    ];
    for (let attempt = 0; ; attempt++) {
      try {
        const doc = await collection.findOneAndUpdate({_id: key}, update, {
          upsert: true,
          returnDocument: 'after',
        });
        if (!doc) {
          throw new Error('MongoStore: failed to increment rate limit counter');
        }
        return {totalHits: doc.counter, resetTime: doc.expirationDate};
      } catch (err) {
        // Concurrent first upserts for the same key can collide; retry like
        // rate-limit-mongo does.
        const code = (err as {code?: number}).code;
        if (
          code !== DUPLICATE_KEY_ERROR ||
          attempt >= MAX_DUPLICATE_KEY_RETRIES
        ) {
          throw err;
        }
      }
    }
  }

  async decrement(key: string): Promise<void> {
    // express-rate-limit calls decrement() fire-and-forget (no catch), so a
    // rejection here would be an unhandled rejection. Like rate-limit-mongo
    // (whose default errorHandler is a no-op), swallow errors.
    try {
      const collection = await this.getCollection();
      await collection.updateOne({_id: key}, {$inc: {counter: -1}});
    } catch {
      // intentionally ignored
    }
  }

  async resetKey(key: string): Promise<void> {
    const collection = await this.getCollection();
    await collection.deleteOne({_id: key});
  }

  async resetAll(): Promise<void> {
    const collection = await this.getCollection();
    await collection.deleteMany({});
  }

  async shutdown(): Promise<void> {
    await this.discardClient();
  }

  // Connects once on first use and creates the TTL index once. If that fails,
  // the client is discarded so the next call makes a fresh connection attempt.
  private getCollection(): Promise<Collection<RateRecord>> {
    this.collectionPromise ??= this.createCollection().catch(async err => {
      await this.discardClient();
      throw err;
    });
    return this.collectionPromise;
  }

  private async discardClient(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.collectionPromise = undefined;
    try {
      await client?.close();
    } catch {
      // ignore errors while closing a client that never connected
    }
  }

  private async createCollection(): Promise<Collection<RateRecord>> {
    const collection = this.getClient()
      .db()
      .collection<RateRecord>(this.collectionName);
    await collection.createIndex({expirationDate: 1}, {expireAfterSeconds: 0});
    return collection;
  }

  private getClient(): MongoClient {
    if (!this.client) {
      const {uri, user, password, authSource, connectionOptions} = this.options;
      const clientOptions: MongoClientOptions = {...connectionOptions};
      if (user && password) {
        // Same defaults as rate-limit-mongo: authSource falls back to the db name.
        const dbName = (uri as string).split('/').pop();
        // An empty authSource also falls back, as in rate-limit-mongo.
        const source = authSource === '' ? undefined : authSource;
        clientOptions.authSource = source ?? dbName;
        clientOptions.auth = {username: user, password};
      }
      this.client = new MongoClient(uri as string, clientOptions);
    }
    return this.client;
  }
}
