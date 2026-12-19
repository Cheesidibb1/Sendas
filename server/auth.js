'use strict';
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { db } = require('./db');

// scrypt runs on the libuv threadpool, so hashing never blocks the event loop.
const scrypt = promisify(crypto.scrypt);
const SESSION_MS = 30 * 24 * 3600 * 1000;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
async function verifyPassword(pw, stored) {
  const [alg, saltHex, keyHex] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const key = await scrypt(pw, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const want = Buffer.from(keyHex, 'hex');
  return key.length === want.length && crypto.timingSafeEqual(key, want);
}
const DUMMY = hashPassword('dummy-password-for-timing');

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(sha(token), userId, Date.now() + SESSION_MS);
  return token;
}
function userForToken(token) {
  if (!token) return null;
  return db.prepare(`SELECT u.id,u.username,u.is_admin,u.blur_enabled,u.blur_radius_m,u.default_visibility
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?`).get(sha(token), Date.now()) || null;
}
function destroySession(token) { if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(token)); }

// Cross-process fixed-window throttle (state lives in SQLite so every cluster worker agrees).
function throttle(key, limit, windowMs) {
  const now = Date.now();
  const row = db.prepare('SELECT count,reset_at FROM throttle WHERE key=?').get(key);
  if (!row || row.reset_at < now) { db.prepare('INSERT OR REPLACE INTO throttle(key,count,reset_at) VALUES(?,?,?)').run(key, 1, now + windowMs); return true; }
  if (row.count >= limit) return false;
  db.prepare('UPDATE throttle SET count=count+1 WHERE key=?').run(key);
  return true;
}
function sweep() {
  const now = Date.now();
  db.prepare('DELETE FROM sessions WHERE expires_at<?').run(now);
  db.prepare('DELETE FROM throttle WHERE reset_at<?').run(now);
}

module.exports = { hashPassword, verifyPassword, DUMMY, createSession, userForToken, destroySession, throttle, sweep };
