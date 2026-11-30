import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  cursorStateDbPath,
  ensureLocalCursorAccount,
  isLocalBridgeAuth,
  localAccountToken,
} from '../lib/local-account.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

function makeDb(testCtx, rows = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-local-account-'));
  testCtx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.vscdb');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  const write = db.prepare('INSERT INTO ItemTable(key, value) VALUES(?, ?)');
  for (const [key, value] of Object.entries(rows)) write.run(key, value);
  db.close();
  return file;
}

function values(file) {
  const db = new DatabaseSync(file);
  const rows = db.prepare('SELECT key, CAST(value AS TEXT) AS value FROM ItemTable').all();
  db.close();
  return Object.fromEntries(rows.map(row => [row.key, row.value]));
}

test('local bridge auth matches only synthetic bridge tokens, never real or reverse-proxy tokens', () => {
  const token = localAccountToken();
  assert.equal(isLocalBridgeAuth({ authorization: `Bearer ${token}` }), true);
  assert.equal(isLocalBridgeAuth({ authorization: 'Bearer cursor-magpie-local' }), true);
  assert.equal(isLocalBridgeAuth({ authorization: 'Bearer real-cursor-jwt-token' }), false);
  assert.equal(isLocalBridgeAuth({ authorization: 'Bearer sk-proxy-short' }), false);
  assert.equal(isLocalBridgeAuth({}), false);
});

test('ensureLocalCursorAccount seeds only minimal tokens on unauthenticated db and spares real or proxy logins', testCtx => {
  const fresh = makeDb(testCtx);
  assert.deepEqual(ensureLocalCursorAccount({ stateDbPath: fresh }), {
    changed: true,
    reason: 'seeded',
  });
  const seeded = values(fresh);
  assert.equal(seeded['cursorAuth/accessToken'], localAccountToken());
  assert.equal(seeded['cursorAuth/refreshToken'], localAccountToken());
  assert.equal('cursorAuth/stripeMembershipType' in seeded, false);
  assert.equal('cursorAuth/cachedEmail' in seeded, false);
  assert.deepEqual(ensureLocalCursorAccount({ stateDbPath: fresh }), {
    changed: false,
    reason: 'already-local',
  });

  const realJwt = makeDb(testCtx, { 'cursorAuth/accessToken': 'real-cursor-token' });
  assert.deepEqual(ensureLocalCursorAccount({ stateDbPath: realJwt }), {
    changed: false,
    reason: 'real-account-present',
  });
  assert.equal(values(realJwt)['cursorAuth/accessToken'], 'real-cursor-token');

  const encrypted = makeDb(testCtx, {
    'cursorAuth/accessToken': 'cursor-safe-storage:v1:encrypted-blob',
  });
  assert.deepEqual(ensureLocalCursorAccount({ stateDbPath: encrypted }), {
    changed: false,
    reason: 'real-account-present',
  });

  const proxyToken = makeDb(testCtx, { 'cursorAuth/refreshToken': 'proxy-refresh-only' });
  assert.deepEqual(ensureLocalCursorAccount({ stateDbPath: proxyToken }), {
    changed: false,
    reason: 'real-account-present',
  });

  assert.deepEqual(ensureLocalCursorAccount({ stateDbPath: fresh, enabled: false }), {
    changed: false,
    reason: 'disabled',
  });
  assert.match(cursorStateDbPath({ platform: 'win32', homeDir: 'C:/home', env: {} }), /Cursor[\\/]User/);
  assert.match(cursorStateDbPath({ platform: 'darwin', homeDir: '/home', env: {} }), /Library/);
});
