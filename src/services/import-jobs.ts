import { createHash, randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { col } from '../db';
import { ImportJob } from '../types';
import { validEmail } from '../admin-logic';
import { importRoster } from './users';
import { ApiError, NotFoundError } from './errors';

const inflight = new Map<string, Promise<void>>();
const submissions = new Set<Promise<unknown>>();
const queueLookups = new Set<Promise<void>>();
let admissionStopped = false;
let resetPaused = false;
const MAX_ACTIVE = 2, CHUNK_SIZE = 25, LEASE_MS = 15 * 60_000, RUN_MS = 5 * 60_000;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
function publicJob(job: ImportJob) {
  return { id: String(job._id), status: job.status, total: job.roster.length, processed: job.processed, result: job.result, error: job.error || null, updated_at: job.updated_at };
}
async function resolve(id: string): Promise<ImportJob> {
  if (!ObjectId.isValid(id)) throw new NotFoundError();
  const job = await col.importJobs.findOne({ _id: new ObjectId(id) });
  if (!job) throw new NotFoundError();
  return job;
}
function kick(id: string): void {
  if (admissionStopped || resetPaused || inflight.has(id) || inflight.size >= MAX_ACTIVE) return;
  const work = Promise.resolve().then(() => execute(id)).catch(() => {
    // Persisted lease/active-chunk state remains the recovery authority if even
    // error persistence fails. Never log private rosters or provider responses.
    console.error('Import job execution failed; inspect its persisted status');
  }).finally(() => { inflight.delete(id); });
  inflight.set(id, work);
}
async function execute(id: string): Promise<void> {
  const oid = new ObjectId(id), owner = randomUUID(), began = Date.now();
  const claim = await col.importJobs.updateOne({ _id: oid, status: 'queued' }, { $set: { status: 'running', lease_owner: owner, lease_until: new Date(Date.now() + LEASE_MS), updated_at: new Date() } });
  if (!claim.matchedCount) return;
  const job = await resolve(id);
  const firstIndex = new Map<string, number>();
  job.roster.forEach((r, i) => { if (!firstIndex.has(r.email)) firstIndex.set(r.email, i); });
  const filter = { _id: oid, status: 'running', lease_owner: owner };
  try {
    while (job.processed < job.roster.length) {
      const admin = ObjectId.isValid(job.actor_user_id) && await col.users.findOne({ _id: new ObjectId(job.actor_user_id) });
      if (!admin || admin.status !== 'active' || !admin.roles?.includes('system_admin')) throw new Error('Job owner is no longer an administrator');
      if (admissionStopped || resetPaused || Date.now() - began >= RUN_MS) {
        await col.importJobs.updateOne(filter, { $set: { status: 'paused', lease_until: null, updated_at: new Date() } });
        return;
      }
      // Persist uncertainty BEFORE any non-idempotent external provisioning. A
      // crashed/failed chunk needs reconciliation, never blind automatic replay.
      const marked = await col.importJobs.updateOne(filter, { $set: { active_chunk: true, lease_until: new Date(Date.now() + LEASE_MS), updated_at: new Date() } });
      if (!marked.matchedCount) return;
      const chunk = job.roster.slice(job.processed, job.processed + CHUNK_SIZE);
      const duplicates = chunk.filter((r, i) => validEmail(r.email) && firstIndex.get(r.email)! < job.processed + i);
      const unique = chunk.filter((r, i) => !validEmail(r.email) || firstIndex.get(r.email) === job.processed + i);
      const result = await importRoster(unique, { ...job.options, durable: true }, job.actor_user_id);
      result.counts.total += duplicates.length;
      result.counts.duplicate += duplicates.length;
      result.problems.push(...duplicates.map((r) => ({ email: r.email, reason: 'duplicate' })));
      for (const [key, value] of Object.entries(result.counts)) job.result.counts[key] = (job.result.counts[key] || 0) + value;
      job.result.problems.push(...result.problems);
      job.result.role = result.role;
      if (result.outcomes?.length) (job.result.outcomes ??= []).push(...result.outcomes);
      if (result.uncertain) {
        await col.importJobs.updateOne(filter, { $set: { result: job.result, status: 'needs_review', error: 'Provisioning outcome is uncertain. Reconcile recorded outcomes with local and identity-provider users; automatic replay is disabled.', lease_until: null, updated_at: new Date() } });
        return;
      }
      job.processed += chunk.length;
      const saved = await col.importJobs.updateOne(filter, { $set: { processed: job.processed, result: job.result, active_chunk: false, lease_until: new Date(Date.now() + LEASE_MS), updated_at: new Date() } });
      if (!saved.matchedCount) return;
    }
    await col.importJobs.updateOne(filter, { $set: { status: 'succeeded', lease_until: null, updated_at: new Date() } });
  } catch {
    await col.importJobs.updateOne(filter, { $set: { status: 'needs_review', error: 'A chunk could not be confirmed. Reconcile existing local and identity-provider users before creating another import.', lease_until: null, updated_at: new Date() } });
  }
}

async function admitImportMutation<T>(work: () => Promise<T>): Promise<T> {
  if (resetPaused) throw new ApiError(503, 'flash.importParseFailed');
  const pending = Promise.resolve().then(work);
  submissions.add(pending);
  try { return await pending; } finally { submissions.delete(pending); }
}

export async function createImportJob(roster: { email: string; name: string }[], options: ImportJob['options'], actorId: string, idempotencyKey: string = randomUUID()) {
  return admitImportMutation(() => createJob(roster, options, actorId, idempotencyKey));
}
function canonicalOptions(options: ImportJob['options']): ImportJob['options'] {
  // The driver serializes undefined option fields as null by default. Treat both
  // as absent, including older persisted jobs, while preserving explicit false.
  return {
    ...(options.role != null ? { role: options.role } : {}),
    ...(options.autoRule != null ? { autoRule: options.autoRule } : {}),
    ...(options.source != null ? { source: options.source } : {}),
  };
}

async function createJob(roster: { email: string; name: string }[], options: ImportJob['options'], actorId: string, idempotencyKey: string) {
  options = canonicalOptions(options);
  if (!Array.isArray(roster) || roster.length > 5000) throw new ApiError(400, 'flash.importTooManyRows', { max: 5000 });
  if (idempotencyKey.length > 200) throw new ApiError(400, 'flash.importParseFailed');
  const normalized = roster.map((r) => ({ email: String(r.email || '').trim().toLowerCase(), name: String(r.name || '').trim() }));
  // Keep the idempotency identity private, and reject reuse for another payload.
  const key = digest(`${actorId}\0${idempotencyKey}`);
  const prior = await col.importJobs.findOne({ key });
  if (prior) {
    if (JSON.stringify([prior.roster, canonicalOptions(prior.options)]) !== JSON.stringify([normalized, options])) throw new ApiError(409, 'flash.importParseFailed');
    if (prior.status === 'queued') kick(String(prior._id));
    return publicJob(prior);
  }
  const now = new Date();
  const job: ImportJob = { key, actor_user_id: actorId, roster: normalized, options, status: 'queued', processed: 0, active_chunk: false, lease_until: null, result: { counts: {}, problems: [], role: options.role || null }, created_at: now, updated_at: now };
  try {
    const result = await col.importJobs.insertOne(job);
    job._id = result.insertedId;
  } catch (err) {
    const existing = await col.importJobs.findOne({ key });
    if (!existing || JSON.stringify([existing.roster, canonicalOptions(existing.options)]) !== JSON.stringify([normalized, options])) throw err;
    return publicJob(existing);
  }
  kick(String(job._id));
  return publicJob(job);
}
export async function getImportJob(id: string) {
  let job = await resolve(id);
  if (job.status === 'running' && job.lease_until && job.lease_until.getTime() <= Date.now()) {
    await col.importJobs.updateOne({ _id: job._id, status: 'running', lease_owner: job.lease_owner, lease_until: job.lease_until }, { $set: { status: job.active_chunk ? 'needs_review' : 'paused', error: job.active_chunk ? 'Interrupted provisioning requires reconciliation; automatic replay is disabled.' : 'Worker interrupted at a confirmed checkpoint.', lease_until: null, updated_at: new Date() } });
    job = await resolve(id);
  }
  if (job.status === 'queued') kick(id);
  return publicJob(job);
}
export async function resumeImportJob(id: string, actorId: string) {
  return admitImportMutation(() => resumeJob(id, actorId));
}
async function resumeJob(id: string, actorId: string) {
  const job = await resolve(id);
  if (job.actor_user_id !== actorId || job.status !== 'paused' || job.active_chunk) throw new ApiError(409, 'flash.importParseFailed');
  await col.importJobs.updateOne({ _id: job._id, status: 'paused', active_chunk: false }, { $set: { status: 'queued', error: '', updated_at: new Date() } });
  kick(id);
  return getImportJob(id);
}

// Resets own a temporary admission fence, independent of permanent shutdown.
// Only a successful wipe/reseed may release it; failures remain fail-closed.
export async function pauseImportJobs(): Promise<() => void> {
  resetPaused = true;
  await Promise.allSettled([...submissions, ...queueLookups]);
  await Promise.all([...inflight.values()]);
  return () => { resetPaused = false; };
}

export function startImportWorker(): () => Promise<void> {
  admissionStopped = false;
  let polling: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (admissionStopped || resetPaused || polling || inflight.size >= MAX_ACTIVE) return;
    polling = col.importJobs.find({ status: 'queued' }).sort({ created_at: 1 }).limit(MAX_ACTIVE).toArray().then((jobs) => {
      if (!admissionStopped && !resetPaused) jobs.forEach((job) => kick(String(job._id)));
    }).catch(() => { console.error('Import queue unavailable'); }).finally(() => { queueLookups.delete(polling!); polling = undefined; });
    queueLookups.add(polling);
  }, 5000);
  timer.unref();
  return async () => {
    admissionStopped = true; // synchronous fence, including request-triggered kicks
    clearInterval(timer);
    await polling;
    await Promise.all([...inflight.values()]);
  };
}
