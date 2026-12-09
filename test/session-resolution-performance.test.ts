import { ObjectId } from 'mongodb';
import { beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ session: vi.fn(), remove: vi.fn(), update: vi.fn(), user: vi.fn() }));
vi.mock('../src/db', () => ({ col: {
  sessions: { findOne: h.session, deleteOne: h.remove, updateOne: h.update },
  users: { findOne: h.user },
} }));
import { loadUser } from '../src/middleware/auth';
import { config } from '../src/config';
import { evictAll } from '../src/decide';
const id = new ObjectId();
const live = () => ({ _id: 'sid', user_id: id, created_at: new Date(), last_seen_at: new Date(), expires_at: new Date(Date.now() + 3600000), absolute_expiry: new Date(Date.now() + 7200000) });
async function load() {
  const req: any = { cookies: { [config.session.cookieName]: 'sid' }, get: () => undefined };
  const next = vi.fn();
  await loadUser(req, {} as never, next);
  expect(next).toHaveBeenCalledTimes(1);
  return req;
}
beforeEach(() => { vi.clearAllMocks(); evictAll(); h.remove.mockResolvedValue({ deletedCount: 1 }); h.update.mockResolvedValue({}); });
it.each(['missing', 'revoked', 'expired'])('resolves %s sessions with one structured lookup', async status => {
  const doc = status === 'missing' ? null : status === 'revoked' ? { ...live(), revoked_at: new Date() } : { ...live(), expires_at: new Date(0) };
  h.session.mockImplementation(async query => query.revoked_at && status !== 'revoked' ? null : doc);
  const req = await load();
  expect(req.user).toBeNull();
  expect(Boolean(req.sessionRevoked)).toBe(status === 'revoked');
  expect(h.session).toHaveBeenCalledTimes(1);
  expect(h.user).not.toHaveBeenCalled();
});
it('loadUser does not trust a TTL user document after remote offboarding', async () => {
  h.session.mockResolvedValue(live());
  h.user.mockResolvedValueOnce({ _id: id, status: 'active' }).mockResolvedValue({ _id: id, status: 'disabled' });
  expect((await load()).user).toMatchObject({ status: 'active' });
  expect((await load()).user).toBeNull();
  expect(h.user).toHaveBeenCalledTimes(2);
});
