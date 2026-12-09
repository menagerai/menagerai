import type Database from 'better-sqlite3';
import { ObjectId } from 'mongodb';
import type { Filter } from './mongoql';

// Only known scalar document fields can safely bypass the Mongo-like JS matcher.
// Array-membership and unknown schemas retain the correctness fallback.
const SCALARS = new Set(['_id', 'email', 'name', 'department', 'status', 'source', 'key', 'type', 'pattern', 'description', 'base_path', 'auth_mode', 'group', 'order', 'default_base_url', 'proxy_secret', 'logto_user_id', 'user_id', 'app_key', 'day', 'token_hash', 'created_at', 'updated_at', 'last_at', 'first_at', 'last_used_at', 'last_seen_at', 'expires_at', 'absolute_expiry', 'revoked_at', 'last_login_at', 'last_synced_to_logto_at', 'actor_user_id', 'action', 'target_type', 'target_id']);
export function safeField(field: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) throw new Error('Unsupported SQL field identifier');
  return field;
}
export function fieldExpr(field: string, columns: Set<string>, document = 'doc'): string {
  safeField(field);
  return field === '_id' && document === 'doc' ? 'id' : columns.has(field) && document === 'doc' ? `"${field}"` : `json_extract(${document}, '$.${field}')`;
}
function scalar(value: unknown): boolean {
  return value == null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value instanceof Date || value instanceof ObjectId;
}
function bound(value: any): any {
  if (value instanceof Date) return value.toISOString();
  if (value instanceof ObjectId) return value.toHexString();
  return typeof value === 'boolean' ? Number(value) : value;
}
export type SqlFilter = { where: string; params: any[]; exact: boolean };
export function compileFilter(filter: Filter, columns: Set<string>): SqlFilter {
  const parts: string[] = [], params: any[] = [];
  let exact = true;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or' || key === '$and') {
      if (!Array.isArray(cond)) throw new Error('Logical filter requires an array');
      const sub = cond.map((f) => compileFilter(f, columns));
      if (!sub.every((f) => f.exact)) { exact = false; continue; }
      parts.push(sub.length ? `(${sub.map((f) => `(${f.where})`).join(key === '$or' ? ' OR ' : ' AND ')})` : key === '$or' ? '0' : '1');
      params.push(...sub.flatMap((f) => f.params));
      continue;
    }
    if (!SCALARS.has(key)) { exact = false; continue; }
    const col = fieldExpr(key, columns);
    const entries = cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof ObjectId) && !Array.isArray(cond) ? Object.entries(cond) : [['$eq', cond]];
    const local: string[] = [], values: any[] = [];
    let supported = true;
    for (const [op, value] of entries) {
      if (op === '$exists') { local.push(`json_type(doc, '$.${key}') IS ${value ? 'NOT ' : ''}NULL`); continue; }
      if (op === '$in' && Array.isArray(value) && value.every(scalar)) {
        const nonNull = value.filter((v) => v != null);
        local.push(`(${nonNull.length ? `${col} IN (${nonNull.map(() => '?').join(',')})` : '0'}${value.some((v) => v == null) ? ` OR ${col} IS NULL` : ''})`);
        values.push(...nonNull.map(bound)); continue;
      }
      const operator = ({ $eq: '=', $gte: '>=', $gt: '>', $lte: '<=', $lt: '<' } as Record<string, string>)[op];
      if (!operator || !scalar(value)) { supported = false; break; }
      if (value == null && op === '$eq') local.push(`${col} IS NULL`);
      else if (value == null) { supported = false; break; }
      else { local.push(`${col} ${operator} ?`); values.push(bound(value)); }
    }
    if (!supported) { exact = false; continue; }
    parts.push(...local); params.push(...values);
  }
  return { where: parts.join(' AND ') || '1', params, exact };
}

export function sqlOrder(sort: Record<string, 1 | -1> | undefined, columns: Set<string>): string | null {
  if (!sort || !Object.keys(sort).length) return '';
  if (Object.keys(sort).some((k) => !SCALARS.has(k))) return null;
  return ' ORDER BY ' + Object.entries(sort).map(([k, d]) => `${fieldExpr(k, columns)} ${d === -1 ? 'DESC' : 'ASC'}`).join(',') + ', rowid ASC';
}
export function sqlProjection(projection: Record<string, 0 | 1> | undefined): string {
  if (!projection || !Object.keys(projection).length || Object.keys(projection).some((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))) return 'doc';
  const keys = Object.keys(projection);
  const inclusion = projection[keys.find((k) => k !== '_id') ?? keys[0]] === 1;
  if (!inclusion) return `json_remove(doc${keys.filter((k) => projection[k] === 0).map((k) => `, '$.${k}'`).join('')})`;
  const selected = keys.filter((k) => projection[k] === 1);
  if (projection._id !== 0 && !selected.includes('_id')) selected.push('_id');
  let absent = '__projection_absent__';
  while (selected.includes(absent)) absent += '_';
  const object = `json_object(${selected.map((k) => `'${k}', json(doc -> '$.${k}')`).join(',')})`;
  return `json_remove(${object}${selected.map((k) => `, CASE WHEN json_type(doc, '$.${k}') IS NULL THEN '$.${k}' ELSE '$.${absent}' END`).join('')})`;
}

// Common usage pipelines execute in SQLite rather than hydrating the raw history.
export function sqlAggregate(db: Database.Database, table: string, columns: Set<string>, pipeline: any[], objectIdFields = new Set<string>()): any[] | null {
  let i = 0;
  const filter = pipeline[0]?.$match ? compileFilter(pipeline[i++].$match, columns) : { where: '1', params: [], exact: true };
  if (!filter.exact || !pipeline[i]?.$group) return null;
  const group = pipeline[i++].$group;
  const expression = (v: any): string | null => {
    if (typeof v === 'string' && v.startsWith('$') && SCALARS.has(v.slice(1))) return fieldExpr(v.slice(1), columns);
    if (v === null) return 'NULL';
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const es = Object.entries(v).map(([k, value]) => { safeField(k); const expr = expression(value); return expr === null ? null : `'${k}', ${expr}`; });
      return es.some((x) => x === null) ? null : `json_object(${es.join(',')})`;
    }
    return null;
  };
  const id = expression(group._id);
  if (id === null) return null;
  const select = [`${id} AS "_id"`];
  for (const [name, acc] of Object.entries(group) as [string, any][]) {
    if (name === '_id') continue;
    safeField(name);
    if (acc.$sum === 1) select.push(`COUNT(*) AS "${name}"`);
    else if (acc.$max && expression(acc.$max) !== null) select.push(`MAX(${expression(acc.$max)}) AS "${name}"`);
    else if (acc.$sum && expression(acc.$sum) !== null) select.push(`SUM(COALESCE(${expression(acc.$sum)}, 0)) AS "${name}"`);
    else return null;
  }
  let tail = '';
  if (pipeline[i]?.$sort) {
    const sort = pipeline[i++].$sort;
    if (Object.keys(sort).some((k) => !(k in group))) return null;
    tail += ' ORDER BY ' + Object.entries(sort).map(([k, d]) => `"${safeField(k)}" ${d === -1 ? 'DESC' : 'ASC'}`).join(',');
  }
  if (pipeline[i]?.$limit != null) { const n = pipeline[i++].$limit; if (!Number.isSafeInteger(n) || n < 0) return null; tail += ` LIMIT ${n}`; }
  if (i !== pipeline.length) return null;
  const rows = db.prepare(`SELECT ${select.join(',')} FROM ${table} WHERE ${filter.where} GROUP BY ${id}${tail}`).all(...filter.params) as any[];
  if (group._id && typeof group._id === 'object') for (const row of rows) row._id = JSON.parse(row._id);
  // Decode using the source expression, not the output key or a hex-string guess:
  // app keys can themselves be 24-character hex strings and must stay strings.
  const revive = (value: any, expr: any): any => {
    if (typeof expr === 'string' && expr.startsWith('$') && objectIdFields.has(expr.slice(1))) {
      return typeof value === 'string' && ObjectId.isValid(value) ? new ObjectId(value) : value;
    }
    if (expr && typeof expr === 'object' && value && typeof value === 'object') {
      for (const [key, source] of Object.entries(expr)) value[key] = revive(value[key], source);
    }
    return value;
  };
  for (const row of rows) {
    row._id = revive(row._id, group._id);
    for (const [name, acc] of Object.entries(group) as [string, any][]) if (name !== '_id' && acc.$max) row[name] = revive(row[name], acc.$max);
  }
  return rows;
}
