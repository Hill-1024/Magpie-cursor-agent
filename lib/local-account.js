import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { atomicWrite } from './settings.js';

export const LOCAL_ACCOUNT = Object.freeze({
  authId: 'cursor-magpie-local',
  userId: 1,
  email: 'cursor@magpie.local',
  firstName: 'Magpie',
  lastName: 'Local',
  teamId: 900001,
  teamName: 'Magpie Local',
  membershipType: 'free',
  subscriptionStatus: 'inactive',
});

export const LOCAL_MODEL_CREDENTIAL = 'cursor-magpie-local';
export const LOCAL_ACCOUNT_SETTING = 'cursorBridge.localAccount';
export const LOCAL_ACCOUNT_DEFAULT = true;
const LOCAL_ACCOUNT_RECHECK_MS = 30_000;
let lastAccountState = null;
let nextAccountCheckAt = 0;

const LOCAL_TOKEN_SUBJECT = LOCAL_ACCOUNT.authId;

function encodeSegment(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** Build a deterministic synthetic session token for local-only Cursor account mode. */
export function localAccountToken() {
  return [
    encodeSegment({ alg: 'HS256', typ: 'JWT' }),
    encodeSegment({
      sub: LOCAL_TOKEN_SUBJECT,
      email: LOCAL_ACCOUNT.email,
      type: 'session',
      iss: 'magpie-cursor-bridge',
      scope: 'openid profile email',
      exp: 4070908800,
    }),
    LOCAL_TOKEN_SUBJECT,
  ].join('.');
}

/** Return `true` when an official-looking (non-local) Cursor session is already present. */
export function hasOfficialCursorSession(headers = {}) {
  const match = /^Bearer\s+(.+)$/i.exec(String(headers.authorization || '').trim());
  if (!match || isLocalCursorCredential(headers)) return false;
  const token = match[1].trim();
  if (!token || token.length > 8192) return false;
  return token.split('.').length >= 3 || /^[a-zA-Z0-9_-]{20,}$/.test(token);
}

function tokenSubject(token) {
  const match = /^Bearer\s+(.+)$/i.exec(String(token || '').trim());
  if (!match) return null;
  const parts = match[1].split('.');
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload?.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

/** Return `true` only for the bridge's own synthetic Cursor session token. */
export function isLocalAccountAuth(headers = {}) {
  return tokenSubject(headers.authorization) === LOCAL_TOKEN_SUBJECT;
}

/** Return `true` for the bridge's local model credential or exact local session token. */
export function isLocalCursorCredential(headers = {}) {
  if (isLocalAccountAuth(headers)) return true;
  const auth = String(headers.authorization || '').trim();
  return auth === `Bearer ${LOCAL_MODEL_CREDENTIAL}` || auth.includes('cursor-byok-local');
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
 * Seed Cursor's local account only when it has no real access token.
 * Never overwrite an existing Cursor login. Returns whether state changed.
 */
export function ensureLocalCursorAccount({
  stateDbPath = cursorStateDbPath(),
  token = localAccountToken(),
  enabled = true,
  force = false,
} = {}) {
  if (!enabled) return { changed: false, reason: 'disabled' };
  const now = Date.now();
  if (
    !force &&
    lastAccountState?.stateDbPath === stateDbPath &&
    lastAccountState?.token === token &&
    now < nextAccountCheckAt
  ) {
    return lastAccountState.result;
  }
  if (!stateDbPath || !fs.existsSync(stateDbPath)) {
    const result = { changed: false, reason: 'missing-state-db' };
    lastAccountState = { stateDbPath, token, result };
    nextAccountCheckAt = now + LOCAL_ACCOUNT_RECHECK_MS;
    return result;
  }
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = requireNodeSqlite() || {});
  } catch {
    const result = { changed: false, reason: 'sqlite-unavailable' };
    lastAccountState = { stateDbPath, token, result };
    nextAccountCheckAt = now + LOCAL_ACCOUNT_RECHECK_MS;
    return result;
  }
  if (!DatabaseSync) {
    const result = { changed: false, reason: 'sqlite-unavailable' };
    lastAccountState = { stateDbPath, token, result };
    nextAccountCheckAt = now + LOCAL_ACCOUNT_RECHECK_MS;
    return result;
  }
  let database;
  try {
    database = new DatabaseSync(stateDbPath, { timeout: 5000 });
    database.exec(
      'CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)'
    );
    const existing = readItem(database, 'cursorAuth/accessToken');
    if (existing && existing !== token) {
      const result = { changed: false, reason: 'real-account-present' };
      lastAccountState = { stateDbPath, token, result };
      nextAccountCheckAt = now + LOCAL_ACCOUNT_RECHECK_MS;
      return result;
    }
    const entries = [
      ['cursorAuth/accessToken', token],
      ['cursorAuth/refreshToken', token],
      ['cursorAuth/cachedEmail', LOCAL_ACCOUNT.email],
      ['cursorAuth/cachedSignUpType', 'Google'],
      ['cursorAuth/stripeMembershipAuthId', LOCAL_ACCOUNT.authId],
      ['cursorAuth/stripeMembershipType', LOCAL_ACCOUNT.membershipType],
      ['cursorAuth/stripeSubscriptionStatus', LOCAL_ACCOUNT.subscriptionStatus],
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
        // Preserve the original write failure.
      }
      throw error;
    }
    const result = { changed, reason: changed ? 'seeded' : 'already-local' };
    lastAccountState = { stateDbPath, token, result };
    nextAccountCheckAt = now + LOCAL_ACCOUNT_RECHECK_MS;
    return result;
  } finally {
    try {
      database?.close();
    } catch {
      // Ignore close races.
    }
  }
}

/** Clear the process-local credential probe cache (used after the setting changes). */
export function invalidateLocalAccountProbe() {
  lastAccountState = null;
  nextAccountCheckAt = 0;
}

/** Read the bridge-local account switch; defaults to enabled for subscription-free Cursor use. */
export function readLocalAccountEnabled({ rootDir, settingsPath = '' } = {}) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(rootDir, 'settings.json'), 'utf8'));
    if (typeof record?.localAccount === 'boolean') return record.localAccount;
  } catch {
    // Missing settings falls through to the default.
  }
  if (settingsPath) {
    try {
      const settings = parseSettingsJsonc(fs.readFileSync(settingsPath, 'utf8'));
      if (typeof settings?.[LOCAL_ACCOUNT_SETTING] === 'boolean') {
        return settings[LOCAL_ACCOUNT_SETTING];
      }
    } catch {
      // Ignore absent or malformed Cursor settings.
    }
  }
  return LOCAL_ACCOUNT_DEFAULT;
}

/** Persist the local-account switch without changing real Cursor authentication. */
export function writeLocalAccountEnabled(rootDir, enabled) {
  const filePath = path.join(rootDir, 'settings.json');
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    current = {};
  }
  const next = { ...(current || {}), localAccount: Boolean(enabled) };
  atomicWrite(filePath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

function parseSettingsJsonc(text) {
  try {
    return JSON.parse(text);
  } catch {
    // The service normally receives clean JSON; tolerate trailing commas/comments here.
    const stripped = String(text)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(stripped);
  }
}

function requireNodeSqlite() {
  try {
    return createRequire(import.meta.url)('node:sqlite');
  } catch {
    return null;
  }
}

/** Build local-only account responses for Cursor's probers. */
export function buildLocalAccountData(now = Date.now()) {
  const cycleMs = 30 * 24 * 60 * 60 * 1000;
  return {
    email: {
      email: LOCAL_ACCOUNT.email,
      signUpType: 3,
    },
    userMeta: {
      email: LOCAL_ACCOUNT.email,
      signUpType: 3,
      userId: LOCAL_ACCOUNT.userId,
    },
    me: {
      authId: LOCAL_ACCOUNT.authId,
      userId: LOCAL_ACCOUNT.userId,
      email: LOCAL_ACCOUNT.email,
      firstName: LOCAL_ACCOUNT.firstName,
      lastName: LOCAL_ACCOUNT.lastName,
      teamId: LOCAL_ACCOUNT.teamId,
      teamName: LOCAL_ACCOUNT.teamName,
      createdAt: new Date(now).toISOString(),
      isEnterpriseUser: false,
      emailDomainType: 'personal',
      country: 'US',
      isTeamAdmin: false,
    },
    userProfile: {
      publicVisibilityAllowed: false,
      maxVisibility: 'PRIVATE',
    },
    usage: {
      billingCycleStart: now - cycleMs,
      billingCycleEnd: now + 3650 * 24 * 60 * 60 * 1000,
      planUsage: {
        totalSpend: 0,
        includedSpend: 0,
        bonusSpend: 0,
        remaining: 0,
        limit: 0,
        remainingBonus: false,
        autoSpend: 0,
        apiSpend: 0,
        autoPercentUsed: 0,
        apiPercentUsed: 0,
        totalPercentUsed: 0,
      },
      spendLimitUsage: {
        totalSpend: 0,
        individualUsed: 0,
        individualRemaining: 0,
        limitType: 'local',
      },
      displayThreshold: 1,
      enabled: false,
      displayMessage: 'Magpie local models are billed by your Magpie gateway.',
      autoModelSelectedDisplayMessage: 'Magpie local routing',
      namedModelSelectedDisplayMessage: 'Magpie local model',
    },
    usageLimit: {
      usageLimitPolicyStatus: {
        isInSlowPool: false,
        features: {},
        canConfigureSpendLimit: false,
        hasPendingRequest: false,
        allowedModelIds: [],
        allowedModelTags: [],
      },
    },
    stripeProfile: {
      membershipType: LOCAL_ACCOUNT.membershipType,
      individualMembershipType: LOCAL_ACCOUNT.membershipType,
      subscriptionStatus: LOCAL_ACCOUNT.subscriptionStatus,
      lastPaymentFailed: false,
      pendingCancellationDate: null,
      daysRemainingOnTrial: 0,
      paymentId: LOCAL_ACCOUNT.authId,
      isTeamMember: false,
      isLocalMagpie: true,
    },
  };
}
