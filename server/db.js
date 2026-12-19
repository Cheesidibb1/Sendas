'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = process.env.SENDAS_DATA || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// Each cluster process opens its own connection; WAL lets many readers run alongside one writer.
const db = new DatabaseSync(path.join(DATA_DIR, 'sendas.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pw_hash TEXT NOT NULL,
  blur_enabled INTEGER NOT NULL DEFAULT 1,
  blur_radius_m INTEGER NOT NULL DEFAULT 200,
  default_visibility TEXT NOT NULL DEFAULT 'public',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS rides (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sport TEXT NOT NULL DEFAULT 'road',
  started_at TEXT,
  distance_m INTEGER NOT NULL,
  moving_s INTEGER,
  elapsed_s INTEGER,
  elev_gain_m INTEGER,
  avg_speed_ms REAL,
  max_speed_ms REAL,
  avg_hr INTEGER,
  calories INTEGER,
  source TEXT NOT NULL DEFAULT 'file',
  visibility TEXT NOT NULL DEFAULT 'public',
  blur_enabled INTEGER NOT NULL DEFAULT 1,
  blur_radius_m INTEGER NOT NULL DEFAULT 200,
  route_json TEXT,
  preview_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rides_feed ON rides(visibility, created_at DESC);
CREATE INDEX IF NOT EXISTS rides_user ON rides(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS throttle (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
`);

// Lightweight migrations for databases created before these columns existed.
const cols = (t) => db.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name);
if (!cols('users').includes('is_admin')) db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
if (!cols('rides').includes('featured')) db.exec('ALTER TABLE rides ADD COLUMN featured INTEGER NOT NULL DEFAULT 0');
db.exec('CREATE INDEX IF NOT EXISTS rides_featured ON rides(featured, created_at DESC)');

module.exports = { db, DATA_DIR };
