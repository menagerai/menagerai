import { parentPort, workerData } from 'node:worker_threads';
import { BSON } from 'mongodb';
import { openSqlite } from './sqlite';
import type { Collections } from './types';

const port = parentPort!;
const store = openSqlite(workerData.file);
const methods = new Set(['findOne', 'find', 'insertOne', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'aggregate', 'createIndex']);
port.on('message', async (request: { id: number; collection?: keyof Collections; method: string; payload: string }) => {
  try {
    if (request.method === 'close') {
      await store.close();
      port.postMessage({ id: request.id, value: BSON.EJSON.stringify(null) });
      port.close();
      return;
    }
    if (!request.collection || !(request.collection in store.col) || !methods.has(request.method)) throw new Error('Invalid SQLite worker operation');
    const args = BSON.EJSON.parse(request.payload);
    const collection = store.col[request.collection] as any;
    let result: any;
    if (request.method === 'find') {
      let cursor = collection.find(args.filter, args.options);
      if (args.sort) cursor = cursor.sort(args.sort);
      if (args.limit != null) cursor = cursor.limit(args.limit);
      if (args.projection) cursor = cursor.project(args.projection);
      result = await cursor.toArray();
    } else if (request.method === 'aggregate') result = await collection.aggregate(args[0]).toArray();
    else result = await collection[request.method](...args);
    port.postMessage({ id: request.id, value: BSON.EJSON.stringify(result, { relaxed: false }) });
  } catch (err) {
    port.postMessage({ id: request.id, error: (err as Error).message });
  }
});
port.postMessage({ ready: true });
