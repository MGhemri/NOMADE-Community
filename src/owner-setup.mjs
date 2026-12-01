import {createHash, randomBytes, scryptSync, timingSafeEqual} from 'node:crypto';

// Durable, atomic first-run owner setup state machine (aimh_owner_setup).
// Reuses aimh_admin_sessions, owner-factor (TOTP) and owner-passkeys (WebAuthn):
// no parallel auth stack, no anonymous takeover, single-use setup link with
// atomic FOR UPDATE claim, permanent lock after completion unless explicit
// owner-local --recovery is invoked on the server.

const sha256 = s => createHash('sha256').update(s).digest('hex');
const tokenRe = /^[A-Za-z0-9_-]{32,128}$/;
const labelRe = /^[\p{L}\p{N} ._-]{1,64}$/u;
const SCRYPT_OPTS = {N: 16384, r: 8, p: 1};

function safeEqHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const derived = scryptSync(password, salt, 64, SCRYPT_OPTS).toString('hex');
  return {salt, hash: derived};
}

export function formatTotpUri(totpKeyBase64Url, label = 'owner') {
  const buf = Buffer.from(totpKeyBase64Url, 'base64url');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, v = 0, base32 = '';
  for (const b of buf) {
    v = (v << 8) | b;
    bits += 8;
    while (bits >= 5) { base32 += alphabet[(v >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) base32 += alphabet[(v << (5 - bits)) & 31];
  const account = encodeURIComponent(label || 'owner');
  return {base32, uri: `otpauth://totp/NOMADE:${account}?secret=${base32}&issuer=NOMADE`};
}

export async function issueSetupToken(pool, {ttlSeconds = 1800, recovery = false, clock = Date.now} = {}) {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86400) throw Error('Invalid setup TTL');
  const now = Math.floor(clock() / 1000);
  const token = randomBytes(32).toString('base64url');
  const tokenHash = sha256(token);
  const expiresAt = now + ttlSeconds;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query("INSERT IGNORE INTO aimh_owner_setup (id, state) VALUES (1, 'pending')");
    const rows = await conn.query('SELECT state FROM aimh_owner_setup WHERE id=1 FOR UPDATE');
    const state = rows[0]?.state ?? 'pending';
    if (state === 'completed' && !recovery) {
      await conn.rollback();
      throw Error('Setup already completed; pass --recovery for explicit owner reset');
    }
    // Recovery always re-verifies TOTP: the key may have been rotated after a lost device,
    // so the previous verification milestone never carries over.
    await conn.query(
      "UPDATE aimh_owner_setup SET state='pending', token_hash=?, token_expires_at=?, claimed_session_hash=NULL, claimed_at=NULL" +
        (recovery ? ', totp_verified_at=NULL' : '') + ' WHERE id=1',
      [tokenHash, expiresAt]
    );
    await conn.commit();
    return {token, expiresAt};
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

export async function claimSetupToken(pool, {token, sessionToken, sessionTtl = 1800, clock = Date.now}) {
  if (typeof token !== 'string' || !tokenRe.test(token) || typeof sessionToken !== 'string' || !tokenRe.test(sessionToken)) return false;
  const now = Math.floor(clock() / 1000);
  const expectedHash = sha256(token);
  const sessionHash = sha256(sessionToken);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const rows = await conn.query('SELECT state, token_hash, token_expires_at FROM aimh_owner_setup WHERE id=1 FOR UPDATE');
    const row = rows[0];
    if (!row || row.state !== 'pending' || !row.token_hash || !safeEqHex(row.token_hash, expectedHash) || Number(row.token_expires_at) <= now) {
      await conn.rollback();
      return false;
    }
    await conn.query(
      "UPDATE aimh_owner_setup SET state='claimed', token_hash=NULL, token_expires_at=NULL, claimed_session_hash=?, claimed_at=? WHERE id=1",
      [sessionHash, now]
    );
    await conn.query('INSERT INTO aimh_admin_sessions(session_hash, expires_at) VALUES(?, ?)', [sessionHash, now + sessionTtl]);
    await conn.commit();
    return true;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

export async function getSetupState(pool, {sessionToken = null} = {}) {
  let rows;
  try {
    rows = await pool.query('SELECT state, claimed_session_hash, owner_label, password_hash, totp_verified_at, completed_at FROM aimh_owner_setup WHERE id=1');
  } catch (e) {
    // Graceful fallback if migration 011 was not applied yet (e.g. legacy unit test schemas).
    if (e?.code === 'ER_NO_SUCH_TABLE') return {available: false, state: 'completed', isSetupSession: false};
    throw e;
  }
  const row = rows[0];
  if (!row) return {available: true, state: 'pending', isSetupSession: false, hasPassword: false, totpVerified: false};
  const isSetupSession = Boolean(
    row.state === 'claimed' && sessionToken && row.claimed_session_hash && safeEqHex(row.claimed_session_hash, sha256(sessionToken))
  );
  return {
    available: true,
    state: row.state,
    isSetupSession,
    ownerLabel: row.owner_label || 'Propriétaire',
    hasPassword: Boolean(row.password_hash),
    totpVerified: Boolean(row.totp_verified_at),
    completedAt: row.completed_at ? Number(row.completed_at) : null
  };
}

export async function saveOwnerAccount(pool, {sessionToken, label, password}) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) throw Error('Password must be 12 to 128 characters');
  const cleanLabel = (typeof label === 'string' && label.trim()) ? label.trim() : 'Propriétaire';
  if (!labelRe.test(cleanLabel)) throw Error('Invalid owner display name');
  const {salt, hash} = hashPassword(password);
  const res = await pool.query(
    "UPDATE aimh_owner_setup SET owner_label=?, password_salt=?, password_hash=? WHERE id=1 AND state='claimed' AND claimed_session_hash=?",
    [cleanLabel, salt, hash, sha256(sessionToken)]
  );
  if (res.affectedRows !== 1) throw Error('Setup session required');
  return {ownerLabel: cleanLabel};
}

export async function markTotpVerified(pool, {sessionToken, clock = Date.now}) {
  const now = Math.floor(clock() / 1000);
  const res = await pool.query(
    "UPDATE aimh_owner_setup SET totp_verified_at=? WHERE id=1 AND state='claimed' AND claimed_session_hash=?",
    [now, sha256(sessionToken)]
  );
  if (res.affectedRows !== 1) throw Error('Setup session required');
  return {totpVerifiedAt: now};
}

export async function completeSetup(pool, {sessionToken, clock = Date.now}) {
  const now = Math.floor(clock() / 1000);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const rows = await conn.query('SELECT state, claimed_session_hash, password_hash, totp_verified_at FROM aimh_owner_setup WHERE id=1 FOR UPDATE');
    const row = rows[0];
    if (!row || row.state !== 'claimed' || !row.claimed_session_hash || !safeEqHex(row.claimed_session_hash, sha256(sessionToken))) {
      await conn.rollback();
      throw Error('Setup session required');
    }
    if (!row.password_hash || !row.totp_verified_at) {
      await conn.rollback();
      throw Error('Password and TOTP verification required before completion');
    }
    await conn.query(
      "UPDATE aimh_owner_setup SET state='completed', token_hash=NULL, token_expires_at=NULL, claimed_session_hash=NULL, completed_at=? WHERE id=1",
      [now]
    );
    await conn.commit();
    return {completedAt: now};
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

export async function verifyOwnerPassword(pool, password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) return false;
  let rows;
  try {
    rows = await pool.query("SELECT password_salt, password_hash FROM aimh_owner_setup WHERE id=1 AND state='completed'");
  } catch (e) {
    if (e?.code === 'ER_NO_SUCH_TABLE') return false;
    throw e;
  }
  const row = rows[0];
  if (!row || !row.password_salt || !row.password_hash) return false;
  const {hash} = hashPassword(password, row.password_salt);
  return safeEqHex(hash, row.password_hash);
}
