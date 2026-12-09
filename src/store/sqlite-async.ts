import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { BSON } from 'mongodb';
import type { Collections, FindCursor, StoreBackend } from './types';

// One connection, owned by one worker: synchronous SQLite/JSON work never blocks
// the web event loop. BSON EJSON preserves Date/ObjectId across structured clone.
export async function openSqliteAsync(file: string): Promise<StoreBackend> {
  const compiled = path.join(__dirname, 'sqlite-worker.js');
  const source = path.join(__dirname, 'sqlite-worker.ts');
  const worker = existsSync(compiled)
    ? new Worker(compiled, { workerData: { file } })
    : new Worker(`require('tsx/cjs'); require(${JSON.stringify(source)})`, { eval: true, workerData: { file } });
  let sequence = 0, closed = false;
  let closePromise: Promise<void> | undefined;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let readyResolve!: () => void, readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const fail = (error: Error) => {
    closed = true; readyReject(error);
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  };
  worker.on('message', (message) => {
    if (message.ready) { readyResolve(); return; }
    const p = pending.get(message.id);
    if (!p) return;
    pending.delete(message.id);
    if (message.error) p.reject(new Error(message.error));
    else { try { p.resolve(BSON.EJSON.parse(message.value)); } catch (e) { p.reject(e as Error); } }
  });
  worker.on('error', fail);
  worker.on('exit', (code) => fail(new Error(`SQLite worker closed (exit ${code})`)));
  try { await ready; } catch (e) { await worker.terminate(); throw e; }
  function call(collection: keyof Collections | undefined, method: string, args: any): Promise<any> {
    if (closed || (closePromise && method !== 'close')) return Promise.reject(new Error('SQLite worker closed'));
    if (pending.size >= 2048) return Promise.reject(new Error('SQLite worker queue is full'));
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      try {
        const payload = BSON.EJSON.stringify(args, { relaxed: false });
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, collection, method, payload });
      } catch (e) { pending.delete(id); reject(e); }
    });
  }
  const names: (keyof Collections)[] = ['users', 'roles', 'apps', 'appGroups', 'emailRules', 'sessions', 'audit', 'usageDaily', 'apiKeys', 'importJobs'];
  const col = {} as Collections;
  for (const name of names) {
    const collection: any = {};
    for (const method of ['findOne', 'insertOne', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'createIndex']) collection[method] = (...args: any[]) => call(name, method, args);
    collection.find = (filter = {}, options?: any): FindCursor<any> => {
      const args: any = { filter, options };
      const cursor: FindCursor<any> = {
        sort(value) { args.sort = value; return cursor; },
        limit(value) { args.limit = value; return cursor; },
        project(value) { args.projection = value; return cursor; },
        toArray() { return call(name, 'find', args); },
      };
      return cursor;
    };
    collection.aggregate = (pipeline: any[]) => ({ toArray: () => call(name, 'aggregate', [pipeline]) });
    (col as any)[name] = collection;
  }
  return {
    col,
    ensureIndexes: async () => {},
    close() {
      if (closePromise) return closePromise;
      if (closed) return Promise.resolve();
      closePromise = call(undefined, 'close', []).finally(async () => { closed = true; await worker.terminate(); });
      return closePromise;
    },
  };
}
