import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  cursorStateDbPath,
  ensureLocalCursorAccount,
  hasOfficialCursorSession,
  isLocalAccountAuth,
  localAccountToken,
  readLocalAccountEnabled,
  writeLocalAccountEnabled,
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

test('local account token is exact and distinct from real Cursor auth', () => {
  const token = localAccountToken();
  assert.equal(isLocalAccountAuth({ authorization: `Bearer ${token}` }), true);
  assert.equal(isLocalAccountAuth({ authorization: 'Bearer cursor-magpie-local' }), false);
  assert.equal(isLocalAccountAuth({ authorization: 'Bearer real-token' }), false);
  assert.equal(isLocalAccountAuth({}), false);
  assert.equal(hasOfficialCursorSession({ authorization: 'Bearer real-token-value-1234567890' }), true);
  assert.equal(hasOfficialCursorSession({ authorization: `Bearer ${token}` }), false);
  assert.equal(hasOfficialCursorSession({}), false);
});

test('ensureLocalCursorAccount seeds only an unauthenticated Cursor state database', testCtx => {
  const fresh = makeDb(testCtx);
  assert.deepEqual(ensureLocalCursorAccount({ stateDbPath: fresh, force: true }), {
    changed: true,
    reason: 'seeded',
  });
  assert.equal(values(fresh)['cursorAuth/accessToken'], localAccountToken());
  assert.equal(values(fresh)['cursorAuth/stripeMembershipType'], 'free');
  assert.deepEqual(ensureLocalCursorAccount({ stateDbPath: fresh, force: true }), {
    changed: false,
    reason: 'already-local',
  });

  const real = makeDb(testCtx, { 'cursorAuth/accessToken': 'real-cursor-token' });
  assert.deepEqual(ensureLocalCursorAccount({ stateDbPath: real, force: true }), {
    changed: false,
    reason: 'real-account-present',
  });
  assert.equal(values(real)['cursorAuth/accessToken'], 'real-cursor-token');
});

test('local account settings default on, persist off/on, and resolve platform paths', testCtx => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-local-setting-'));
  testCtx.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(readLocalAccountEnabled({ rootDir: root }), true);
  writeLocalAccountEnabled(root, false);
  assert.equal(readLocalAccountEnabled({ rootDir: root }), false);
  writeLocalAccountEnabled(root, true);
  assert.equal(readLocalAccountEnabled({ rootDir: root }), true);
  assert.match(cursorStateDbPath({ platform: 'win32', homeDir: 'C:/home', env: {} }), /Cursor[\\/]User/);
  assert.match(cursorStateDbPath({ platform: 'darwin', homeDir: '/home', env: {} }), /Library/);
});
