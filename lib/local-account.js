import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

export const LOCAL_TOKEN_SUBJECT = 'local|magpie_bridge';
export const LOCAL_TOKEN_ISSUER = 'magpie-cursor-bridge';

function encodeSegment(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** Build a deterministic synthetic session token used only when Cursor has no login at all. */
export function localAccountToken() {
  return [
    encodeSegment({ alg: 'HS256', typ: 'JWT' }),
    encodeSegment({
      sub: LOCAL_TOKEN_SUBJECT,
      iss: LOCAL_TOKEN_ISSUER,
      type: 'session',
      scope: 'openid profile email',
      exp: 4070908800,
    }),
    'local',
  ].join('.');
}

function decodeJwtClaims(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Return `true` only for bridge-owned synthetic auth tokens, never real or reverse-proxy sessions. */
export function isLocalBridgeAuth(headers = {}) {
  const auth = String(headers.authorization || '').trim();
  if (!auth) return false;
  if (auth === 'Bearer cursor-magpie-local' || auth.includes('cursor-byok-local')) {
    return true;
  }
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  if (!match) return false;
  const claims = decodeJwtClaims(match[1].trim());
  if (!claims) return false;
  return (
    claims.iss === LOCAL_TOKEN_ISSUER ||
    claims.sub === LOCAL_TOKEN_SUBJECT ||
    claims.sub === 'cursor-magpie-local'
  );
}

/** Resolve Cursor's VS Code state database path on the current platform. */
export function cursorStateDbPath({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(configHome, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

function requireNodeSqlite() {
  try {
    return createRequire(import.meta.url)('node:sqlite');
  } catch {
    return null;
  }
}

function readItem(database, key) {
  try {
    const row = database
      .prepare('SELECT CAST(value AS TEXT) AS itemValue FROM ItemTable WHERE key = ?')
      .get(key);
    return typeof row?.itemValue === 'string' ? row.itemValue.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Seed Cursor's `cursorAuth/accessToken` and `cursorAuth/refreshToken` only when Cursor
 * has no login session at all. Never overwrites existing Cursor or reverse-proxy sessions.
 */
export function ensureLocalCursorAccount({
  stateDbPath = cursorStateDbPath(),
  token = localAccountToken(),
  enabled = true,
} = {}) {
  if (!enabled) return { changed: false, reason: 'disabled' };
  if (!stateDbPath || !fs.existsSync(stateDbPath)) {
    return { changed: false, reason: 'missing-state-db' };
  }
  const { DatabaseSync } = requireNodeSqlite() || {};
  if (!DatabaseSync) {
    return { changed: false, reason: 'sqlite-unavailable' };
  }
  let database;
  try {
    database = new DatabaseSync(stateDbPath, { timeout: 5000 });
    database.exec(
      'CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)'
    );
    const existingAccess = readItem(database, 'cursorAuth/accessToken');
    const existingRefresh = readItem(database, 'cursorAuth/refreshToken');
    if (
      (existingAccess && existingAccess !== token) ||
      (existingRefresh && existingRefresh !== token)
    ) {
      return { changed: false, reason: 'real-account-present' };
    }
    const entries = [
      ['cursorAuth/accessToken', token],
      ['cursorAuth/refreshToken', token],
    ];
    let changed = false;
    const write = database.prepare('INSERT OR REPLACE INTO ItemTable(key, value) VALUES(?, ?)');
    database.exec('BEGIN IMMEDIATE');
    try {
      for (const [key, value] of entries) {
        if (readItem(database, key) === value) continue;
        write.run(key, value);
        changed = true;
      }
      database.exec('COMMIT');
    } catch (error) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // Preserve original write error.
      }
      throw error;
    }
    return { changed, reason: changed ? 'seeded' : 'already-local' };
  } finally {
    try {
      database?.close();
    } catch {
      // Ignore close races.
    }
  }
}
