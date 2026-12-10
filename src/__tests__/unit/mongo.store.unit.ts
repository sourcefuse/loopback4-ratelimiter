import {expect} from '@loopback/testlab';
import type {Options} from 'express-rate-limit';
import {MongoClient} from 'mongodb';
import net from 'node:net';
import {MongoStore} from '../../stores';

// These tests need a real MongoDB (4.2+). Set RATELIMIT_TEST_MONGO_URI, e.g.
// mongodb://127.0.0.1:27017/ratelimit_test. They are skipped when it is unset.
const uri = process.env.RATELIMIT_TEST_MONGO_URI;
const COLLECTION = 'mongo_store_unit';
const WINDOW_MS = 60000;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function startProxy(
  port: number,
  host: string,
  targetPort: number,
): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => {
      const upstream = net.connect(targetPort, host);
      socket.pipe(upstream).pipe(socket);
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

(uri ? describe : describe.skip)('MongoStore', () => {
  let store: MongoStore;
  let admin: MongoClient;

  before(async () => {
    admin = await MongoClient.connect(uri as string);
  });
  after(async () => {
    await admin.close();
  });
  beforeEach(async () => {
    await admin.db().collection(COLLECTION).deleteMany({});
    store = new MongoStore({uri, collectionName: COLLECTION});
    store.init({windowMs: WINDOW_MS} as Options);
  });
  afterEach(async () => {
    await store.shutdown();
  });

  it('is not a local-key store', () => {
    expect(store.localKeys).false();
  });

  it('counts hits and keeps the same reset time within a window', async () => {
    const first = await store.increment('a');
    const second = await store.increment('a');
    expect(first.totalHits).equal(1);
    expect(second.totalHits).equal(2);
    expect(second.resetTime).eql(first.resetTime);
    expect(second.resetTime!.getTime() - Date.now()).lessThanOrEqual(WINDOW_MS);
  });

  it('keeps separate counters per key', async () => {
    await store.increment('a');
    await store.increment('a');
    expect((await store.increment('b')).totalHits).equal(1);
  });

  it('counts concurrent increments atomically', async () => {
    const results = await Promise.all(
      Array.from({length: 20}, () => store.increment('c')),
    );
    const hits = results.map(r => r.totalHits).sort((x, y) => x - y);
    expect(hits).eql(Array.from({length: 20}, (_, i) => i + 1));
  });

  it('get returns the current state or undefined', async () => {
    expect(await store.get('g')).undefined();
    await store.increment('g');
    expect((await store.get('g'))?.totalHits).equal(1);
  });

  it('decrements the counter', async () => {
    await store.increment('d');
    await store.increment('d');
    await store.decrement('d');
    expect((await store.get('d'))?.totalHits).equal(1);
  });

  it('resetKey and resetAll clear counters', async () => {
    await store.increment('x');
    await store.increment('y');
    await store.resetKey('x');
    expect(await store.get('x')).undefined();
    expect((await store.get('y'))?.totalHits).equal(1);
    await store.resetAll();
    expect(await store.get('y')).undefined();
  });

  it('starts a new window after expiry', async () => {
    await store.increment('e');
    await store.increment('e');
    // Force the window to be expired instead of waiting for it.
    await records().updateOne(
      {_id: 'e'},
      {$set: {expirationDate: new Date(0)}},
    );
    const next = await store.increment('e');
    expect(next.totalHits).equal(1);
    expect(next.resetTime!.getTime()).greaterThan(Date.now());
    expect((await records().findOne({_id: 'e'}))?.counter).equal(1);
  });

  it('continues an existing rate-limit-mongo record', async () => {
    const expirationDate = new Date(Date.now() + 60000);
    await records().insertOne({_id: 'old', counter: 2, expirationDate});
    const next = await store.increment('old');
    expect(next.totalHits).equal(3);
    expect(next.resetTime).eql(expirationDate);
    expect(await records().findOne({_id: 'old'})).eql({
      _id: 'old',
      counter: 3,
      expirationDate,
    });
  });

  it('restarts an existing record whose expirationDate has passed', async () => {
    await records().insertOne({
      _id: 'stale',
      counter: 9,
      expirationDate: new Date(Date.now() - 1000),
    });
    const next = await store.increment('stale');
    expect(next.totalHits).equal(1);
    expect(next.resetTime!.getTime()).greaterThan(Date.now());
  });

  it('writes {_id, counter, expirationDate} with an expirationDate_1 TTL index', async () => {
    await store.increment('i');
    const doc = await records().findOne({_id: 'i'});
    expect(Object.keys(doc ?? {}).sort()).eql([
      '_id',
      'counter',
      'expirationDate',
    ]);
    const indexes = await records().indexes();
    const ttl = indexes.find(i => i.name === 'expirationDate_1');
    expect(ttl?.key).eql({expirationDate: 1});
    expect(ttl?.expireAfterSeconds).equal(0);
  });

  it('does not serialise the live client', async () => {
    await store.increment('j');
    expect(() => JSON.stringify({store})).not.throw();
  });

  it('requires a uri', () => {
    expect(() => new MongoStore({})).throw(/uri should be set/);
  });

  it('does not reject decrement when mongo is unreachable', async () => {
    const down = new MongoStore({
      uri: `mongodb://127.0.0.1:${await freePort()}/ratelimit_test`,
      collectionName: COLLECTION,
      connectionOptions: {serverSelectionTimeoutMS: 300},
    });
    try {
      await expect(down.decrement('z')).fulfilled();
    } finally {
      await down.shutdown();
    }
  });

  it('reconnects after a failed connection attempt', async () => {
    // Reserve a free port, then point the store at it while nothing listens.
    const port = await freePort();
    const target = new URL(uri as string);
    const flaky = new MongoStore({
      uri: `mongodb://127.0.0.1:${port}/ratelimit_test`,
      collectionName: COLLECTION,
      connectionOptions: {serverSelectionTimeoutMS: 300},
    });
    flaky.init({windowMs: WINDOW_MS} as Options);
    let proxy: net.Server | undefined;
    try {
      await expect(flaky.increment('r')).rejected();
      // Mongo "comes back": a proxy starts listening on that port.
      proxy = await startProxy(port, target.hostname, Number(target.port));
      const result = await flaky.increment('r');
      expect(result.totalHits).equal(1);
    } finally {
      await flaky.shutdown();
      proxy?.close();
    }
  });

  function records() {
    return admin
      .db()
      .collection<{_id: string; counter: number; expirationDate: Date}>(
        COLLECTION,
      );
  }
});
