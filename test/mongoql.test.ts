import { afterEach, describe, expect, it } from 'vitest';
import { applyUpdate, buildUpsertDoc } from '../src/store/mongoql';

// The SQLite backend applies Mongo-style update documents to plain JS objects.
// A dotted key must never walk into, or replace, an object's prototype.
describe('mongoql update paths — prototype pollution guard', () => {
  afterEach(() => { delete (Object.prototype as Record<string, unknown>).polluted; });

  const unsafe = ['__proto__.polluted', 'constructor.prototype.polluted', 'a.__proto__.polluted', '__proto__'];

  it.each(unsafe)('$set rejects %s', (key) => {
    expect(() => applyUpdate({}, { $set: { [key]: 1 } })).toThrow(/unsafe/i);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it.each(['$push', '$addToSet', '$pull', '$inc'])('%s rejects __proto__', (op) => {
    const doc = {};
    expect(() => applyUpdate(doc, { [op]: JSON.parse('{"__proto__": 1}') })).toThrow(/unsafe/i);
    expect(Object.getPrototypeOf(doc)).toBe(Object.prototype);
  });

  it('$setOnInsert on upsert rejects unsafe paths', () => {
    expect(() => buildUpsertDoc({}, { $setOnInsert: JSON.parse('{"__proto__.polluted": 1}') })).toThrow(/unsafe/i);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('still applies ordinary dotted paths', () => {
    const doc: Record<string, any> = { a: { b: 1 } };
    applyUpdate(doc, { $set: { 'a.c': 2, 'x.y': 3 }, $inc: { n: 1 } });
    expect(doc).toEqual({ a: { b: 1, c: 2 }, x: { y: 3 }, n: 1 });
  });
});
