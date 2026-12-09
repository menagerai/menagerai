import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ObjectId } from 'mongodb';
import { openSqliteAsync } from '../src/store/sqlite-async';
import type { StoreBackend } from '../src/store/types';

let backend: StoreBackend | undefined;
let directory: string | undefined;
afterEach(async () => { await backend?.close(); backend = undefined; if (directory) rmSync(directory, { recursive: true, force: true }); directory = undefined; });

describe('SQLite worker execution', () => {
  it('preserves BSON/date types, cursors and lifecycle across the worker boundary', async () => {
    backend = await openSqliteAsync(':memory:');
    await backend.col.users.createIndex({ email: 1 }, { unique: true });
    const when = new Date('2026-12-09T00:00:00Z');
    const result = await backend.col.users.insertOne({ email: 'worker@example.test', created_at: when, name: null });
    expect(result.insertedId).toBeInstanceOf(ObjectId);
    const rows = await backend.col.users.find({ _id: result.insertedId }).sort({ created_at: -1 }).limit(1).project({ email: 1, created_at: 1, name: 1 }).toArray();
    expect(rows[0]._id).toBeInstanceOf(ObjectId);
    expect(rows[0].created_at).toBeInstanceOf(Date);
    expect(rows[0].name).toBeNull();
    await expect(backend.col.users.insertOne({ email: 'worker@example.test' })).rejects.toThrow();
    await backend.close();
    await expect(backend.col.users.findOne({})).rejects.toThrow(/closed/i);
  });

  it('keeps web timers responsive while SQLite waits on a writer lock', async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'menagerai-worker-'));
    const file = path.join(directory, 'test.db');
    backend = await openSqliteAsync(file);
    const holder = new Database(file);
    holder.exec('BEGIN IMMEDIATE');
    let released = false;
    const timer = setTimeout(() => { holder.exec('COMMIT'); released = true; }, 50);
    try {
      await backend.col.users.insertOne({ email: 'responsive@example.test' });
      expect(released).toBe(true);
    } finally { clearTimeout(timer); if (holder.inTransaction) holder.exec('ROLLBACK'); holder.close(); }
  });
});
