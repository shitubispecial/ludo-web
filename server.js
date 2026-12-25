const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { Pool } = require('pg');

const app = express();
app.set('trust proxy', 1); // Accurate req.secure behind Render HTTPS proxy
app.use(express.json({ limit: '256kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server);

/* ---------- Environment Configuration ---------- */
const PORT = process.env.PORT || 3000;
const APP_BASE_URL = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();

// IntaSend (Deposits via M-Pesa STK Push)
const INTASEND_SECRET_KEY = (process.env.INTASEND_SECRET_KEY || '').trim();
const INTASEND_WEBHOOK_CHALLENGE = (process.env.INTASEND_WEBHOOK_CHALLENGE || '').trim();
const INTASEND_ENV_RAW = (process.env.INTASEND_ENV || '').trim().toLowerCase();
const INTASEND_IS_LIVE =
  INTASEND_ENV_RAW === 'live' ||
  INTASEND_ENV_RAW === 'production' ||
  (!INTASEND_ENV_RAW && INTASEND_SECRET_KEY.startsWith('ISSecretKey_live_'));
const INTASEND_BASE_URL = (
  process.env.INTASEND_BASE_URL ||
  (INTASEND_IS_LIVE ? 'https://payment.intasend.com' : 'https://sandbox.intasend.com')
).trim().replace(/\/+$/, '');

// Telegram Bot (Manual Withdrawal Approvals)
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_ADMIN_CHAT_ID = (process.env.TELEGRAM_ADMIN_CHAT_ID || '').trim();
const TELEGRAM_ADMIN_USER_ID = (process.env.TELEGRAM_ADMIN_USER_ID || '').trim(); // Optional extra check
const TELEGRAM_WEBHOOK_SECRET = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();

// Optional REST Admin Fallback (if calling admin endpoints directly)
const ADMIN_API_KEY = (process.env.ADMIN_API_KEY || '').trim();

// Wallet & Game Rules
const MIN_DEPOSIT_KES = Math.max(1, parseInt(process.env.MIN_DEPOSIT_KES || '10', 10) || 10);
const MAX_DEPOSIT_KES = Math.max(MIN_DEPOSIT_KES, parseInt(process.env.MAX_DEPOSIT_KES || '150000', 10) || 150000);
const MIN_WITHDRAW_KES = Math.max(1, parseInt(process.env.MIN_WITHDRAW_KES || '50', 10) || 50);
const MAX_WITHDRAW_KES = Math.max(MIN_WITHDRAW_KES, parseInt(process.env.MAX_WITHDRAW_KES || '50000', 10) || 50000);
const MAX_PENDING_WITHDRAWALS = Math.max(1, parseInt(process.env.MAX_PENDING_WITHDRAWALS || '3', 10) || 3);

const rawComm = Number(process.env.PLATFORM_COMMISSION_PERCENT);
const PLATFORM_COMMISSION_PERCENT = Number.isFinite(rawComm) && rawComm >= 0 && rawComm <= 50 ? rawComm : 10;

const SESSION_COOKIE_NAME = 'ludo_session';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const TURN_DURATION_MS = 15000;
const COUNTDOWN_DURATION_MS = 3000;
const LAST_INDEX = 57;

const ALLOWED_FEES = new Set([10, 20, 40, 50, 80, 250, 500, 1000]);
const ALL_COLORS = ['Red', 'Green', 'Yellow', 'Blue'];
const TWO_PLAYER_COLORS = ['Red', 'Yellow'];

/* ---------- PostgreSQL Connection Setup ---------- */
if (!DATABASE_URL) {
  console.error('FATAL: Missing DATABASE_URL environment variable.');
  console.error('Add DATABASE_URL in Render Dashboard -> Environment -> your Internal Database URL.');
  process.exit(1);
}

function buildPoolConfig(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const sslMode = parsed.searchParams.get('sslmode');
    const wantsSsl =
      process.env.DATABASE_SSL === 'true' ||
      (process.env.DATABASE_SSL !== 'false' &&
        (sslMode === 'require' ||
          sslMode === 'verify-full' ||
          /render\.com|neon\.tech|supabase\.co/.test(parsed.hostname)));

    if (wantsSsl) parsed.searchParams.delete('sslmode');

    return {
      connectionString: parsed.toString(),
      ssl: wantsSsl ? { rejectUnauthorized: false } : false
    };
  } catch {
    return { connectionString: rawUrl };
  }
}

const pool = new Pool(buildPoolConfig(DATABASE_URL));

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL pool error:', err.message);
});

/* ---------- Automatic Database Tables (runs on startup) ---------- */
async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      google_sub TEXT UNIQUE,
      email TEXT UNIQUE NOT NULL,
      email_name TEXT NOT NULL DEFAULT '',
      picture TEXT NOT NULL DEFAULT '',
      username TEXT,
      username_lower TEXT UNIQUE,
      password_hash TEXT,
      password_salt TEXT,
      mpesa_number TEXT NOT NULL DEFAULT '',
      profile_complete BOOLEAN NOT NULL DEFAULT FALSE,
      balance_kes INTEGER NOT NULL DEFAULT 0 CHECK (balance_kes >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_deposits (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
      phone TEXT NOT NULL,
      api_ref TEXT UNIQUE NOT NULL,
      intasend_invoice_id TEXT UNIQUE,
      provider_ref TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
      status_message TEXT NOT NULL DEFAULT '',
      raw_payload JSONB,
      credited_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS withdrawals (
      id UUID PRIMARY KEY,
      short_code TEXT UNIQUE NOT NULL,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      amount_kes INTEGER NOT NULL CHECK (amount_kes > 0),
      phone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'approved', 'rejected')),
      telegram_chat_id TEXT,
      telegram_message_id BIGINT,
      admin_note TEXT NOT NULL DEFAULT '',
      reviewed_by TEXT,
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_ledger (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      entry_type TEXT NOT NULL CHECK (entry_type IN (
        'deposit', 'withdrawal_hold', 'withdrawal_approved', 'withdrawal_refund',
        'match_entry', 'match_win', 'match_refund', 'commission'
      )),
      amount_kes INTEGER NOT NULL,
      balance_after_kes INTEGER,
      room_id TEXT,
      reference TEXT UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_wallet_deposits_user_id ON wallet_deposits(user_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_wallet_deposits_status ON wallet_deposits(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_withdrawals_user_id ON withdrawals(user_id);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_wallet_ledger_user_id ON wallet_ledger(user_id);`);

  await pruneExpiredSessions();
}

async function pruneExpiredSessions() {
  try {
    await pool.query('DELETE FROM sessions WHERE expires_at <= NOW()');
  } catch (err) {
    console.error('Failed to prune expired sessions:', err.message);
  }
}

/* ---------- General Security & Formatting Helpers ---------- */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatDisplayMpesa(raw) {
  const s = String(raw || '');
  return s.startsWith('254') && s.length === 12 ? `0${s.slice(3)}` : s;
}

function formatEatTime(dateInput) {
  try {
    return new Date(dateInput || Date.now()).toLocaleString('en-KE', {
      timeZone: 'Africa/Nairobi',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return new Date(dateInput || Date.now()).toISOString();
  }
}

function makeShortCode(prefix) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < bytes.length; i++) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return `${prefix}-${code}`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHash, 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) return;
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  });
  return out;
}

function isSecureReq(req) {
  return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
}

function setSessionCookie(req, res, rawToken) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'HttpOnly', 'Path=/', 'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}`
  ];
  if (isSecureReq(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [`${SESSION_COOKIE_NAME}=`, 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecureReq(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

/* ---------- Validation Helpers ---------- */
function validateUsername(raw) {
  const username = String(raw || '').trim();
  if (!/^[a-zA-Z0-9._]{3,18}$/.test(username)) {
    return { ok: false, error: 'Username must be 3–18 characters using letters, numbers, dots, or underscores.' };
  }
  return { ok: true, value: username };
}

function validatePassword(raw) {
  const password = String(raw || '');
  if (password.length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };
  if (password.length > 100) return { ok: false, error: 'Password is too long (max 100 characters).' };
  return { ok: true, value: password };
}

function normalizeMpesaNumber(raw, { allowEmpty = false } = {}) {
  const cleaned = String(raw || '').replace(/[\s\-()]/g, '');
  if (!cleaned) {
    return allowEmpty
      ? { ok: true, value: '' }
      : { ok: false, error: 'Please enter a valid Kenyan M-Pesa number.' };
  }
  const match = cleaned.match(/^(?:\+?254|0)?([17]\d{8})$/);
  if (!match) {
    return { ok: false, error: 'Enter a valid Kenyan M-Pesa number (e.g. 0712345678 or 0112345678).' };
  }
  return { ok: true, value: `254${match[1]}` };
}

function parseWholeKes(raw, min, max, label) {
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num)) {
    return { ok: false, error: `${label} amount must be a whole number in KES.` };
  }
  if (num < min) {
    return { ok: false, error: `Minimum ${label.toLowerCase()} is KES ${min.toLocaleString('en-KE')}.` };
  }
  if (num > max) {
    return { ok: false, error: `Maximum ${label.toLowerCase()} is KES ${max.toLocaleString('en-KE')}.` };
  }
  return { ok: true, value: num };
}

/* ---------- Database User & Session Helpers ---------- */
async function findUserById(id) {
  if (!id) return null;
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [id]);
  return rows[0] || null;
}

async function findUserByUsername(name) {
  const lower = String(name || '').trim().toLowerCase();
  if (!lower) return null;
  const { rows } = await pool.query('SELECT * FROM users WHERE username_lower = $1 LIMIT 1', [lower]);
  return rows[0] || null;
}

async function findUserByEmail(email) {
  const lower = String(email || '').trim().toLowerCase();
  if (!lower) return null;
  const { rows } = await pool.query('SELECT * FROM users WHERE email = $1 LIMIT 1', [lower]);
  return rows[0] || null;
}

async function getUserFromCookieHeader(cookieHeader) {
  const rawToken = parseCookies(cookieHeader)[SESSION_COOKIE_NAME];
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const { rows } = await pool.query(
    `SELECT u.*, s.expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1
     LIMIT 1`,
    [tokenHash]
  );
  if (!rows.length) return null;
  const row = rows[0];
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
    return null;
  }
  return { user: row, tokenHash };
}

async function createSession(userId) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_MS);
  await pool.query(
    'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
    [tokenHash, userId, expiresAt]
  );
  return { rawToken, tokenHash };
}

async function revokeUserOtherSessions(userId, keepTokenHash) {
  await pool.query(
    'DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2',
    [userId, keepTokenHash]
  );
}

function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    emailName: row.email_name || '',
    picture: row.picture || '',
    username: row.username || '',
    mpesaNumber: row.mpesa_number || '',
    profileComplete: Boolean(row.profile_complete),
    balance: Number(row.balance_kes || 0),
    currency: 'KES'
  };
}

function sanitizeDeposit(row) {
  if (!row) return null;
  return {
    id: row.id,
    amount: Number(row.amount_kes),
    phone: row.phone,
    apiRef: row.api_ref,
    invoiceId: row.intasend_invoice_id || '',
    providerRef: row.provider_ref || '',
    status: row.status,
    statusMessage: row.status_message || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    creditedAt: row.credited_at
  };
}

function sanitizeWithdrawal(row) {
  if (!row) return null;
  return {
    id: row.id,
    shortCode: row.short_code,
    amount: Number(row.amount_kes),
    phone: row.phone,
    status: row.status,
    adminNote: row.admin_note || '',
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function emitToUser(userId, balance, walletEvent = null) {
  if (!userId) return;
  for (const sock of io.sockets.sockets.values()) {
    if (sock.data && sock.data.userId === userId) {
      if (typeof balance === 'number') {
        sock.emit('balanceUpdate', { balance, currency: 'KES' });
      }
      if (walletEvent) {
        sock.emit('walletUpdate', walletEvent);
      }
    }
  }
}

/* ---------- Lightweight Rate Limiter ---------- */
const loginAttempts = new Map();
function isRateLimited(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return false;
  if (entry.resetAt <= Date.now()) { loginAttempts.delete(ip); return false; }
  return entry.count >= 15;
}
function recordLoginFailure(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) loginAttempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
  else entry.count += 1;
}

/* ---------- IntaSend Deposit Integration ---------- */
function isIntaSendConfigured() {
  return Boolean(INTASEND_SECRET_KEY);
}

async function intaSendRequest(endpoint, body) {
  const res = await fetchWithTimeout(`${INTASEND_BASE_URL}${endpoint}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${INTASEND_SECRET_KEY}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify(body)
  }, 20000);

  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }

  if (!res.ok) {
    const errDetail =
      (Array.isArray(data.errors) && data.errors[0] && (data.errors[0].detail || data.errors[0].message)) ||
      data.detail ||
      data.message ||
      data.error ||
      `IntaSend returned HTTP ${res.status}`;
    const err = new Error(String(errDetail));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function resolveDepositWithInvoice(depositId, invoice, rawPayload) {
  const state = String((invoice && invoice.state) || '').toUpperCase();
  const failedReason = String(
    (invoice && (invoice.failed_reason || invoice.failed_code_link)) ||
    (rawPayload && rawPayload.failed_reason) ||
    ''
  ).slice(0, 300);
  const providerRef = String((invoice && invoice.mpesa_reference) || '').trim() || null;
  const invoiceApiRef = String((invoice && invoice.api_ref) || '').trim();
  const invoiceValue = invoice && invoice.value !== undefined && invoice.value !== null
    ? Number(invoice.value)
    : null;

  const client = await pool.connect();
  let creditedUserId = null;
  let newBalance = null;
  let updatedDeposit = null;
  let becameCompleted = false;
  let becameFailed = false;

  try {
    await client.query('BEGIN');

    const { rows: depRows } = await client.query(
      'SELECT * FROM wallet_deposits WHERE id = $1 FOR UPDATE',
      [depositId]
    );
    if (!depRows.length) {
      await client.query('ROLLBACK');
      return { deposit: null, balance: null };
    }

    const dep = depRows[0];
    if (dep.status === 'completed') {
      await client.query('COMMIT');
      return { deposit: dep, balance: null };
    }

    if (invoiceApiRef && invoiceApiRef !== dep.api_ref) {
      await client.query('ROLLBACK');
      console.warn(`IntaSend api_ref mismatch for deposit ${dep.id}: expected ${dep.api_ref}, got ${invoiceApiRef}`);
      return { deposit: dep, balance: null };
    }

    if (state === 'COMPLETE') {
      if (invoiceValue !== null && (!Number.isFinite(invoiceValue) || invoiceValue < Number(dep.amount_kes))) {
        const msg = `Amount mismatch from IntaSend (expected KES ${dep.amount_kes}, got ${invoice.value}).`;
        const { rows } = await client.query(
          `UPDATE wallet_deposits
           SET status = 'failed', status_message = $1, raw_payload = $2, updated_at = NOW()
           WHERE id = $3
           RETURNING *`,
          [msg, JSON.stringify(rawPayload || invoice || {}), dep.id]
        );
        await client.query('COMMIT');
        return { deposit: rows[0], balance: null };
      }

      const { rows: updatedDepRows } = await client.query(
        `UPDATE wallet_deposits
         SET status = 'completed',
             provider_ref = COALESCE($1, provider_ref),
             status_message = 'Payment received and credited to wallet.',
             raw_payload = $2,
             credited_at = NOW(),
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [providerRef, JSON.stringify(rawPayload || invoice || {}), dep.id]
      );
      updatedDeposit = updatedDepRows[0];

      const { rows: userRows } = await client.query(
        `UPDATE users
         SET balance_kes = balance_kes + $1, updated_at = NOW()
         WHERE id = $2
         RETURNING balance_kes`,
        [dep.amount_kes, dep.user_id]
      );
      newBalance = userRows.length ? Number(userRows[0].balance_kes) : null;
      creditedUserId = dep.user_id;

      await client.query(
        `INSERT INTO wallet_ledger (user_id, entry_type, amount_kes, balance_after_kes, reference, description)
         VALUES ($1, 'deposit', $2, $3, $4, $5)
         ON CONFLICT (reference) DO NOTHING`,
        [
          dep.user_id,
          dep.amount_kes,
          newBalance,
          `dep:${dep.id}`,
          providerRef ? `IntaSend M-Pesa deposit (${providerRef})` : `IntaSend M-Pesa deposit (${dep.api_ref})`
        ]
      );

      becameCompleted = true;
      await client.query('COMMIT');
    } else if (state === 'FAILED' || state === 'CANCELLED') {
      const { rows } = await client.query(
        `UPDATE wallet_deposits
         SET status = 'failed',
             status_message = $1,
             raw_payload = $2,
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [failedReason || 'Payment failed or was cancelled.', JSON.stringify(rawPayload || invoice || {}), dep.id]
      );
      updatedDeposit = rows[0];
      creditedUserId = dep.user_id;
      becameFailed = true;
      await client.query('COMMIT');
    } else if (state === 'PROCESSING' || state === 'RETRY') {
      const { rows } = await client.query(
        `UPDATE wallet_deposits
         SET status = 'processing',
             status_message = 'Waiting for M-Pesa confirmation...',
             raw_payload = $1,
             updated_at = NOW()
         WHERE id = $2 AND status = 'pending'
         RETURNING *`,
        [JSON.stringify(rawPayload || invoice || {}), dep.id]
      );
      updatedDeposit = rows[0] || dep;
      await client.query('COMMIT');
    } else {
      updatedDeposit = dep;
      await client.query('COMMIT');
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  if (becameCompleted && creditedUserId && typeof newBalance === 'number') {
    emitToUser(creditedUserId, newBalance, {
      type: 'deposit_completed',
      deposit: sanitizeDeposit(updatedDeposit),
      balance: newBalance
    });
  } else if (becameFailed && creditedUserId) {
    emitToUser(creditedUserId, null, {
      type: 'deposit_failed',
      deposit: sanitizeDeposit(updatedDeposit)
    });
  }

  return { deposit: updatedDeposit, balance: newBalance };
}

async function syncDepositWithIntaSend(depositRow) {
  if (!depositRow || !depositRow.intasend_invoice_id || !isIntaSendConfigured()) {
    return { deposit: depositRow, balance: null };
  }
  if (depositRow.status === 'completed' || depositRow.status === 'failed') {
    return { deposit: depositRow, balance: null };
  }
  const data = await intaSendRequest('/api/v1/payment/status/', {
    invoice_id: depositRow.intasend_invoice_id
  });
  const invoice = (data && data.invoice) || data || {};
  return resolveDepositWithInvoice(depositRow.id, invoice, data);
}

const depositPollCooldowns = new Map();

async function reconcilePendingDeposits() {
  if (!isIntaSendConfigured()) return;
  try {
    const { rows } = await pool.query(
      `SELECT * FROM wallet_deposits
       WHERE status IN ('pending', 'processing')
         AND intasend_invoice_id IS NOT NULL
         AND created_at <= NOW() - INTERVAL '25 seconds'
         AND created_at >= NOW() - INTERVAL '24 hours'
       ORDER BY created_at ASC
       LIMIT 20`
    );
    for (const dep of rows) {
      try {
        await syncDepositWithIntaSend(dep);
      } catch (err) {
        console.error(`Deposit reconcile error (${dep.api_ref}):`, err.message);
      }
    }
  } catch (err) {
    console.error('Deposit reconciler query error:', err.message);
  }
}

/* ---------- Telegram Bot Notification & Admin Approvals ---------- */
function isTelegramConfigured() {
  return Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_ADMIN_CHAT_ID);
}

async function telegramCall(method, body) {
  if (!TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  const res = await fetchWithTimeout(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }, 12000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.description || `Telegram ${method} returned HTTP ${res.status}`);
  }
  return data.result;
}

function buildWithdrawalKeyboard(withdrawalId) {
  return {
    inline_keyboard: [[
      { text: '✅ Mark Paid (Approve)', callback_data: `wd_approve:${withdrawalId}` },
      { text: '❌ Reject & Refund', callback_data: `wd_reject:${withdrawalId}` }
    ]]
  };
}

function formatWithdrawalTelegramHtml(wd, userInfo, remainingBalance, statusHeader) {
  const localPhone = formatDisplayMpesa(wd.phone);
  const header = statusHeader || '<b>💸 NEW WITHDRAWAL REQUEST (HOLD ACTIVE)</b>';
  const lines = [
    header,
    '',
    `<b>Ref:</b> <code>${escapeHtml(wd.short_code)}</code>`,
    `<b>Player:</b> @${escapeHtml(userInfo.username || 'player')}`,
    `<b>Email:</b> ${escapeHtml(userInfo.email || '')}`,
    `<b>Amount:</b> <b>KES ${Number(wd.amount_kes).toLocaleString('en-KE')}</b>`,
    `<b>M-Pesa Phone:</b> <code>${escapeHtml(localPhone)}</code> (<code>${escapeHtml(wd.phone)}</code>)`
  ];
  if (typeof remainingBalance === 'number') {
    lines.push(`<b>Remaining Wallet:</b> KES ${remainingBalance.toLocaleString('en-KE')}`);
  }
  lines.push(`<b>Requested:</b> ${escapeHtml(formatEatTime(wd.created_at))}`);
  if (wd.status === 'pending_review') {
    lines.push('', 'Send M-Pesa manually first, then tap <b>Mark Paid</b>. Tap <b>Reject &amp; Refund</b> to return funds.');
  } else if (wd.status === 'approved') {
    lines.push('', `<b>Status:</b> ✅ APPROVED (PAID)`);
    if (wd.reviewed_by) lines.push(`<b>By:</b> ${escapeHtml(wd.reviewed_by)}`);
    if (wd.admin_note) lines.push(`<b>Note/Ref:</b> ${escapeHtml(wd.admin_note)}`);
  } else if (wd.status === 'rejected') {
    lines.push('', `<b>Status:</b> ❌ REJECTED (REFUNDED)`);
    if (wd.reviewed_by) lines.push(`<b>By:</b> ${escapeHtml(wd.reviewed_by)}`);
    if (wd.admin_note) lines.push(`<b>Reason:</b> ${escapeHtml(wd.admin_note)}`);
  }
  return lines.join('\n');
}

async function notifyTelegramWithdrawal(wd, userInfo, remainingBalance) {
  if (!isTelegramConfigured()) {
    console.warn(`Telegram not configured; withdrawal ${wd.short_code} is held in PostgreSQL awaiting manual review.`);
    return false;
  }
  try {
    const sent = await telegramCall('sendMessage', {
      chat_id: TELEGRAM_ADMIN_CHAT_ID,
      text: formatWithdrawalTelegramHtml(wd, userInfo, remainingBalance),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: buildWithdrawalKeyboard(wd.id)
    });
    if (sent && sent.message_id) {
      await pool.query(
        'UPDATE withdrawals SET telegram_chat_id = $1, telegram_message_id = $2, updated_at = NOW() WHERE id = $3',
        [String(sent.chat.id), sent.message_id, wd.id]
      );
    }
    return true;
  } catch (err) {
    console.error(`Telegram notification failed for ${wd.short_code}:`, err.message);
    return false;
  }
}

async function editTelegramWithdrawalMessage(wd, userInfo) {
  if (!isTelegramConfigured() || !wd.telegram_chat_id || !wd.telegram_message_id) return;
  try {
    const header =
      wd.status === 'approved'
        ? '<b>✅ WITHDRAWAL APPROVED &amp; MARKED PAID</b>'
        : '<b>❌ WITHDRAWAL REJECTED &amp; REFUNDED</b>';
    await telegramCall('editMessageText', {
      chat_id: wd.telegram_chat_id,
      message_id: Number(wd.telegram_message_id),
      text: formatWithdrawalTelegramHtml(wd, userInfo, null, header),
      parse_mode: 'HTML',
      disable_web_page_preview: true
    });
  } catch (err) {
    console.error(`Failed to edit Telegram message for ${wd.short_code}:`, err.message);
  }
}

async function registerTelegramWebhook() {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_WEBHOOK_SECRET || !APP_BASE_URL) return;
  if (!APP_BASE_URL.startsWith('https://')) {
    console.log('NOTE: APP_BASE_URL must use https:// to auto-register the Telegram webhook.');
    return;
  }
  try {
    await telegramCall('setWebhook', {
      url: `${APP_BASE_URL}/api/webhooks/telegram`,
      secret_token: TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ['message', 'callback_query']
    });
    console.log('Telegram webhook registered successfully.');
  } catch (err) {
    console.error('Could not register Telegram webhook:', err.message);
  }
}

async function approveWithdrawal({ id = null, shortCode = null, reviewedBy, note = '' }) {
  const client = await pool.connect();
  let updatedWd = null;
  let userInfo = null;
  let currentBalance = null;

  try {
    await client.query('BEGIN');
    const lookupQuery = id
      ? 'SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE'
      : 'SELECT * FROM withdrawals WHERE UPPER(short_code) = UPPER($1) FOR UPDATE';
    const { rows } = await client.query(lookupQuery, [id || shortCode]);
    if (!rows.length) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'Withdrawal request not found.' };
    }

    const wd = rows[0];
    if (wd.status !== 'pending_review') {
      await client.query('ROLLBACK');
      return { ok: false, alreadyProcessed: true, status: wd.status, error: `Already ${wd.status}.` };
    }

    const { rows: wdRows } = await client.query(
      `UPDATE withdrawals
       SET status = 'approved',
           reviewed_by = $1,
           admin_note = $2,
           reviewed_at = NOW(),
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [String(reviewedBy || 'admin').slice(0, 80), String(note || '').slice(0, 240), wd.id]
    );
    updatedWd = wdRows[0];

    const { rows: uRows } = await client.query(
      'SELECT id, username, email, balance_kes FROM users WHERE id = $1 LIMIT 1',
      [wd.user_id]
    );
    userInfo = uRows[0] || { username: 'player', email: '', balance_kes: 0 };
    currentBalance = Number(userInfo.balance_kes || 0);

    await client.query(
      `INSERT INTO wallet_ledger (user_id, entry_type, amount_kes, balance_after_kes, reference, description)
       VALUES ($1, 'withdrawal_approved', 0, $2, $3, $4)
       ON CONFLICT (reference) DO NOTHING`,
      [
        wd.user_id,
        currentBalance,
        `wd_app:${wd.id}`,
        `Withdrawal ${wd.short_code} marked paid${note ? ` (${note})` : ''}`
      ]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  await editTelegramWithdrawalMessage(updatedWd, userInfo);
  emitToUser(updatedWd.user_id, currentBalance, {
    type: 'withdrawal_approved',
    withdrawal: sanitizeWithdrawal(updatedWd),
    balance: currentBalance
  });
  return { ok: true, withdrawal: updatedWd, user: userInfo };
}

async function rejectWithdrawal({ id = null, shortCode = null, reviewedBy, reason = 'Rejected by admin' }) {
  const client = await pool.connect();
  let updatedWd = null;
  let userInfo = null;
  let refundedBalance = null;

  try {
    await client.query('BEGIN');
    const lookupQuery = id
      ? 'SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE'
      : 'SELECT * FROM withdrawals WHERE UPPER(short_code) = UPPER($1) FOR UPDATE';
    const { rows } = await client.query(lookupQuery, [id || shortCode]);
    if (!rows.length) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'Withdrawal request not found.' };
    }

    const wd = rows[0];
    if (wd.status !== 'pending_review') {
      await client.query('ROLLBACK');
      return { ok: false, alreadyProcessed: true, status: wd.status, error: `Already ${wd.status}.` };
    }

    const cleanReason = String(reason || 'Rejected by admin').slice(0, 240);
    const { rows: wdRows } = await client.query(
      `UPDATE withdrawals
       SET status = 'rejected',
           reviewed_by = $1,
           admin_note = $2,
           reviewed_at = NOW(),
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [String(reviewedBy || 'admin').slice(0, 80), cleanReason, wd.id]
    );
    updatedWd = wdRows[0];

    const { rows: uRows } = await client.query(
      `UPDATE users
       SET balance_kes = balance_kes + $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, username, email, balance_kes`,
      [wd.amount_kes, wd.user_id]
    );
    userInfo = uRows[0] || { username: 'player', email: '', balance_kes: 0 };
    refundedBalance = Number(userInfo.balance_kes || 0);

    await client.query(
      `INSERT INTO wallet_ledger (user_id, entry_type, amount_kes, balance_after_kes, reference, description)
       VALUES ($1, 'withdrawal_refund', $2, $3, $4, $5)
       ON CONFLICT (reference) DO NOTHING`,
      [
        wd.user_id,
        wd.amount_kes,
        refundedBalance,
        `wd_ref:${wd.id}`,
        `Withdrawal ${wd.short_code} rejected & refunded (${cleanReason})`
      ]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  await editTelegramWithdrawalMessage(updatedWd, userInfo);
  emitToUser(updatedWd.user_id, refundedBalance, {
    type: 'withdrawal_rejected',
    withdrawal: sanitizeWithdrawal(updatedWd),
    balance: refundedBalance
  });
  return { ok: true, withdrawal: updatedWd, balance: refundedBalance, user: userInfo };
}

function isAuthorizedTelegramAdmin(chatId, fromUserId) {
  if (!TELEGRAM_ADMIN_CHAT_ID) return false;
  if (String(chatId || '') !== TELEGRAM_ADMIN_CHAT_ID) return false;
  if (TELEGRAM_ADMIN_USER_ID && String(fromUserId || '') !== TELEGRAM_ADMIN_USER_ID) return false;
  return true;
}

function formatTelegramActor(from) {
  if (!from) return 'telegram_admin';
  return from.username ? `@${from.username}` : [from.first_name, from.last_name].filter(Boolean).join(' ') || String(from.id);
}

/* ---------- Health, Config, Auth & Profile REST API ---------- */
app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({
      ok: true,
      db: 'connected',
      intasendMode: isIntaSendConfigured() ? (INTASEND_IS_LIVE ? 'live' : 'sandbox') : 'unconfigured',
      telegram: isTelegramConfigured() ? 'configured' : 'unconfigured'
    });
  } catch (err) {
    console.error('Health check failed:', err.message);
    return res.status(500).json({ ok: false, db: 'error' });
  }
});

app.get('/api/config', (_req, res) => {
  res.json({
    googleClientId: GOOGLE_CLIENT_ID,
    commissionPercent: PLATFORM_COMMISSION_PERCENT,
    intasendReady: isIntaSendConfigured(),
    intasendMode: INTASEND_IS_LIVE ? 'live' : 'sandbox',
    limits: {
      minDeposit: MIN_DEPOSIT_KES,
      maxDeposit: MAX_DEPOSIT_KES,
      minWithdraw: MIN_WITHDRAW_KES,
      maxWithdraw: MAX_WITHDRAW_KES
    }
  });
});

app.get('/api/me', async (req, res) => {
  try {
    const auth = await getUserFromCookieHeader(req.headers.cookie);
    return res.json({ user: auth ? sanitizeUser(auth.user) : null });
  } catch (err) {
    console.error('/api/me error:', err.message);
    return res.status(500).json({ error: 'Database error. Please try again.' });
  }
});

app.post('/api/auth/google', async (req, res) => {
  if (!GOOGLE_CLIENT_ID) {
    return res.status(503).json({
      error: 'Google Sign-In is not configured yet. Add GOOGLE_CLIENT_ID in Render Environment Variables.'
    });
  }
  const credential = String((req.body && req.body.credential) || '').trim();
  if (!credential) return res.status(400).json({ error: 'Missing Google sign-in credential.' });

  try {
    const verifyRes = await fetchWithTimeout(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`,
      {},
      10000
    );
    if (!verifyRes.ok) return res.status(401).json({ error: 'Could not verify Google sign-in token.' });
    const info = await verifyRes.json();

    const validIss = info.iss === 'accounts.google.com' || info.iss === 'https://accounts.google.com';
    const emailVerified = info.email_verified === 'true' || info.email_verified === true;
    const notExpired = Number(info.exp) * 1000 > Date.now();
    if (!info.sub || !info.email || info.aud !== GOOGLE_CLIENT_ID || !validIss || !emailVerified || !notExpired) {
      return res.status(401).json({ error: 'Google token verification failed.' });
    }

    const emailLower = String(info.email).trim().toLowerCase();
    const safeName = String(info.name || info.given_name || 'Player').slice(0, 60);
    const safePic = typeof info.picture === 'string' && info.picture.startsWith('https://') ? info.picture : '';

    const found = await pool.query(
      `SELECT * FROM users
       WHERE google_sub = $1 OR email = $2
       ORDER BY (google_sub = $1) DESC
       LIMIT 1`,
      [info.sub, emailLower]
    );

    let user;
    if (!found.rows.length) {
      const inserted = await pool.query(
        `INSERT INTO users (id, google_sub, email, email_name, picture)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [crypto.randomUUID(), info.sub, emailLower, safeName, safePic]
      );
      user = inserted.rows[0];
    } else {
      const updated = await pool.query(
        `UPDATE users
         SET google_sub = $1,
             email = $2,
             email_name = COALESCE(NULLIF($3, ''), email_name),
             picture = COALESCE(NULLIF($4, ''), picture),
             updated_at = NOW()
         WHERE id = $5
         RETURNING *`,
        [info.sub, emailLower, safeName, safePic, found.rows[0].id]
      );
      user = updated.rows[0];
    }

    const { rawToken } = await createSession(user.id);
    setSessionCookie(req, res, rawToken);
    return res.json({ user: sanitizeUser(user) });
  } catch (err) {
    console.error('Google sign-in error:', err.message);
    return res.status(502).json({ error: 'Sign-in service error. Please try again.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const ip = req.ip || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many failed attempts. Wait a few minutes and try again.' });
  }
  const identifier = String((req.body && req.body.username) || '').trim();
  const password = String((req.body && req.body.password) || '');
  if (!identifier || !password) return res.status(400).json({ error: 'Enter both your username and password.' });

  try {
    const user = identifier.includes('@')
      ? await findUserByEmail(identifier)
      : await findUserByUsername(identifier);
    if (!user || !user.profile_complete || !verifyPassword(password, user.password_salt, user.password_hash)) {
      recordLoginFailure(ip);
      return res.status(401).json({ error: 'Invalid username or password.' });
    }

    loginAttempts.delete(ip);
    const { rawToken } = await createSession(user.id);
    setSessionCookie(req, res, rawToken);
    return res.json({ user: sanitizeUser(user) });
  } catch (err) {
    console.error('/api/auth/login error:', err.message);
    return res.status(500).json({ error: 'Database error. Please try again.' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const auth = await getUserFromCookieHeader(req.headers.cookie);
    if (auth) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [auth.tokenHash]);
  } catch (err) {
    console.error('/api/auth/logout error:', err.message);
  }
  clearSessionCookie(req, res);
  return res.json({ ok: true });
});

app.post('/api/profile/setup', async (req, res) => {
  try {
    const auth = await getUserFromCookieHeader(req.headers.cookie);
    if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
    const { user } = auth;
    if (user.profile_complete) {
      return res.status(400).json({ error: 'Your profile is already set up. Edit it in the Profile tab.' });
    }

    const uCheck = validateUsername(req.body && req.body.username);
    if (!uCheck.ok) return res.status(400).json({ error: uCheck.error });

    const pCheck = validatePassword(req.body && req.body.password);
    if (!pCheck.ok) return res.status(400).json({ error: pCheck.error });

    const mCheck = normalizeMpesaNumber(req.body && req.body.mpesaNumber, { allowEmpty: true });
    if (!mCheck.ok) return res.status(400).json({ error: mCheck.error });

    const { salt, hash } = hashPassword(pCheck.value);
    const { rows } = await pool.query(
      `UPDATE users
       SET username = $1,
           username_lower = $2,
           password_salt = $3,
           password_hash = $4,
           mpesa_number = $5,
           profile_complete = TRUE,
           updated_at = NOW()
       WHERE id = $6 AND profile_complete = FALSE
       RETURNING *`,
      [uCheck.value, uCheck.value.toLowerCase(), salt, hash, mCheck.value, user.id]
    );
    if (!rows.length) {
      return res.status(400).json({ error: 'Your profile is already set up. Edit it in the Profile tab.' });
    }
    return res.json({ user: sanitizeUser(rows[0]) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That username is already taken.' });
    console.error('/api/profile/setup error:', err.message);
    return res.status(500).json({ error: 'Database error. Please try again.' });
  }
});

app.post('/api/profile/username', async (req, res) => {
  try {
    const auth = await getUserFromCookieHeader(req.headers.cookie);
    if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
    const { user } = auth;
    if (!user.profile_complete) return res.status(400).json({ error: 'Finish setting up your profile first.' });

    const uCheck = validateUsername(req.body && req.body.username);
    if (!uCheck.ok) return res.status(400).json({ error: uCheck.error });

    const { rows } = await pool.query(
      `UPDATE users
       SET username = $1, username_lower = $2, updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [uCheck.value, uCheck.value.toLowerCase(), user.id]
    );
    const updatedUser = rows[0];
    updateUserNameInWaitingRooms(updatedUser.id, updatedUser.username);
    return res.json({ user: sanitizeUser(updatedUser) });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That username is already taken.' });
    console.error('/api/profile/username error:', err.message);
    return res.status(500).json({ error: 'Database error. Please try again.' });
  }
});

app.post('/api/profile/password', async (req, res) => {
  try {
    const auth = await getUserFromCookieHeader(req.headers.cookie);
    if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
    const { user, tokenHash } = auth;
    if (!user.profile_complete) return res.status(400).json({ error: 'Finish setting up your profile first.' });

    const currentPassword = String((req.body && req.body.currentPassword) || '');
    if (!verifyPassword(currentPassword, user.password_salt, user.password_hash)) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    const pCheck = validatePassword(req.body && req.body.newPassword);
    if (!pCheck.ok) return res.status(400).json({ error: pCheck.error });

    const { salt, hash } = hashPassword(pCheck.value);
    await pool.query(
      `UPDATE users
       SET password_salt = $1, password_hash = $2, updated_at = NOW()
       WHERE id = $3`,
      [salt, hash, user.id]
    );
    await revokeUserOtherSessions(user.id, tokenHash);
    return res.json({ ok: true, message: 'Password updated successfully.' });
  } catch (err) {
    console.error('/api/profile/password error:', err.message);
    return res.status(500).json({ error: 'Database error. Please try again.' });
  }
});

app.post('/api/profile/mpesa', async (req, res) => {
  try {
    const auth = await getUserFromCookieHeader(req.headers.cookie);
    if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
    const mCheck = normalizeMpesaNumber(req.body && req.body.mpesaNumber, { allowEmpty: true });
    if (!mCheck.ok) return res.status(400).json({ error: mCheck.error });

    const { rows } = await pool.query(
      `UPDATE users
       SET mpesa_number = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [mCheck.value, auth.user.id]
    );
    return res.json({ user: sanitizeUser(rows[0]) });
  } catch (err) {
    console.error('/api/profile/mpesa error:', err.message);
    return res.status(500).json({ error: 'Database error. Please try again.' });
  }
});

/* ---------- Wallet REST API (IntaSend Deposits & Manual Hold Withdrawals) ---------- */
app.get('/api/wallet', async (req, res) => {
  try {
    const auth = await getUserFromCookieHeader(req.headers.cookie);
    if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
    const { user } = auth;

    const [depositsRes, withdrawalsRes, ledgerRes] = await Promise.all([
      pool.query(
        'SELECT * FROM wallet_deposits WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20',
        [user.id]
      ),
      pool.query(
        'SELECT * FROM withdrawals WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20',
        [user.id]
      ),
      pool.query(
        'SELECT id, entry_type, amount_kes, balance_after_kes, room_id, description, created_at FROM wallet_ledger WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30',
        [user.id]
      )
    ]);

    return res.json({
      balance: Number(user.balance_kes || 0),
      currency: 'KES',
      mpesaNumber: user.mpesa_number || '',
      intasendReady: isIntaSendConfigured(),
      intasendMode: INTASEND_IS_LIVE ? 'live' : 'sandbox',
      limits: {
        minDeposit: MIN_DEPOSIT_KES,
        maxDeposit: MAX_DEPOSIT_KES,
        minWithdraw: MIN_WITHDRAW_KES,
        maxWithdraw: MAX_WITHDRAW_KES,
        maxPendingWithdrawals: MAX_PENDING_WITHDRAWALS
      },
      deposits: depositsRes.rows.map(sanitizeDeposit),
      withdrawals: withdrawalsRes.rows.map(sanitizeWithdrawal),
      ledger: ledgerRes.rows.map((r) => ({
        id: r.id,
        type: r.entry_type,
        amount: Number(r.amount_kes),
        balanceAfter: r.balance_after_kes === null ? null : Number(r.balance_after_kes),
        roomId: r.room_id || '',
        description: r.description || '',
        createdAt: r.created_at
      }))
    });
  } catch (err) {
    console.error('/api/wallet error:', err.message);
    return res.status(500).json({ error: 'Could not load wallet. Please try again.' });
  }
});

app.post('/api/wallet/deposit', async (req, res) => {
  try {
    const auth = await getUserFromCookieHeader(req.headers.cookie);
    if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
    const { user } = auth;
    if (!user.profile_complete) return res.status(400).json({ error: 'Finish setting up your profile first.' });

    if (!isIntaSendConfigured()) {
      return res.status(503).json({
        error: 'IntaSend deposits are not configured yet. Add INTASEND_SECRET_KEY in Render Environment Variables.'
      });
    }

    const amtCheck = parseWholeKes(req.body && req.body.amount, MIN_DEPOSIT_KES, MAX_DEPOSIT_KES, 'Deposit');
    if (!amtCheck.ok) return res.status(400).json({ error: amtCheck.error });

    const rawPhone = (req.body && req.body.phone) || user.mpesa_number || '';
    const phoneCheck = normalizeMpesaNumber(rawPhone, { allowEmpty: false });
    if (!phoneCheck.ok) return res.status(400).json({ error: phoneCheck.error });

    const depId = crypto.randomUUID();
    const apiRef = makeShortCode('DEP');

    // Save pending deposit row first
    const { rows: createdRows } = await pool.query(
      `INSERT INTO wallet_deposits (id, user_id, amount_kes, phone, api_ref, status, status_message)
       VALUES ($1, $2, $3, $4, $5, 'pending', 'Sending M-Pesa prompt to your phone...')
       RETURNING *`,
      [depId, user.id, amtCheck.value, phoneCheck.value, apiRef]
    );
    let depositRow = createdRows[0];

    try {
      const responseData = await intaSendRequest('/api/v1/payment/mpesa-stk-push/', {
        amount: amtCheck.value,
        phone_number: phoneCheck.value,
        api_ref: apiRef
      });

      const invoice = (responseData && responseData.invoice) || {};
      const invoiceId = String(invoice.invoice_id || (responseData && responseData.invoice_id) || '').trim() || null;

      const { rows: updatedRows } = await pool.query(
        `UPDATE wallet_deposits
         SET intasend_invoice_id = $1,
             status = 'pending',
             status_message = 'M-Pesa prompt sent! Enter your PIN on your phone to confirm.',
             raw_payload = $2,
             updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [invoiceId, JSON.stringify(responseData || {}), depId]
      );
      depositRow = updatedRows[0];

      return res.status(201).json({
        deposit: sanitizeDeposit(depositRow),
        balance: Number(user.balance_kes || 0),
        message: 'Check your phone and enter your M-Pesa PIN to complete the deposit.'
      });
    } catch (err) {
      await pool.query(
        `UPDATE wallet_deposits
         SET status = 'failed', status_message = $1, updated_at = NOW()
         WHERE id = $2`,
        [String(err.message || 'Could not send M-Pesa prompt.').slice(0, 300), depId]
      ).catch(() => {});
      console.error('IntaSend STK push failed:', err.message);
      return res.status(502).json({ error: err.message || 'Could not send M-Pesa prompt. Please try again.' });
    }
  } catch (err) {
    console.error('/api/wallet/deposit error:', err.message);
    return res.status(500).json({ error: 'Database error. Please try again.' });
  }
});

app.get('/api/wallet/deposits/:id/status', async (req, res) => {
  try {
    const auth = await getUserFromCookieHeader(req.headers.cookie);
    if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
    const depId = String(req.params.id || '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(depId)) {
      return res.status(400).json({ error: 'Invalid deposit ID.' });
    }

    const { rows } = await pool.query(
      'SELECT * FROM wallet_deposits WHERE id = $1 AND user_id = $2 LIMIT 1',
      [depId, auth.user.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'Deposit not found.' });

    let depositRow = rows[0];
    let latestBalance = Number(auth.user.balance_kes || 0);

    // Lightly throttle upstream IntaSend status checks to once every 4 seconds per deposit
    if (
      (depositRow.status === 'pending' || depositRow.status === 'processing') &&
      depositRow.intasend_invoice_id &&
      isIntaSendConfigured()
    ) {
      const lastChecked = depositPollCooldowns.get(depId) || 0;
      if (Date.now() - lastChecked >= 4000) {
        depositPollCooldowns.set(depId, Date.now());
        try {
          const synced = await syncDepositWithIntaSend(depositRow);
          if (synced.deposit) depositRow = synced.deposit;
          if (typeof synced.balance === 'number') latestBalance = synced.balance;
        } catch (err) {
          console.error(`IntaSend status check failed (${depositRow.api_ref}):`, err.message);
        }
      }
    }

    return res.json({
      deposit: sanitizeDeposit(depositRow),
      balance: latestBalance
    });
  } catch (err) {
    console.error('/api/wallet/deposits/:id/status error:', err.message);
    return res.status(500).json({ error: 'Could not check deposit status.' });
  }
});

app.post('/api/wallet/withdraw', async (req, res) => {
  const auth = await getUserFromCookieHeader(req.headers.cookie).catch(() => null);
  if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
  const { user } = auth;
  if (!user.profile_complete) return res.status(400).json({ error: 'Finish setting up your profile first.' });

  const amtCheck = parseWholeKes(req.body && req.body.amount, MIN_WITHDRAW_KES, MAX_WITHDRAW_KES, 'Withdrawal');
  if (!amtCheck.ok) return res.status(400).json({ error: amtCheck.error });

  const rawPhone = (req.body && req.body.phone) || user.mpesa_number || '';
  const phoneCheck = normalizeMpesaNumber(rawPhone, { allowEmpty: false });
  if (!phoneCheck.ok) return res.status(400).json({ error: phoneCheck.error });

  const client = await pool.connect();
  let createdWithdrawal = null;
  let newBalance = 0;

  try {
    await client.query('BEGIN');

    // STEP 1: HOLD — Lock user row & verify available funds + pending limit
    const { rows: userRows } = await client.query(
      'SELECT id, username, email, balance_kes FROM users WHERE id = $1 FOR UPDATE',
      [user.id]
    );
    if (!userRows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'User account not found.' });
    }
    const lockedUser = userRows[0];

    const { rows: pendingRows } = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM withdrawals WHERE user_id = $1 AND status = 'pending_review'`,
      [user.id]
    );
    if (pendingRows[0].cnt >= MAX_PENDING_WITHDRAWALS) {
      await client.query('ROLLBACK');
      return res.status(429).json({
        error: `You already have ${pendingRows[0].cnt} pending withdrawal request(s). Wait for review before requesting another.`
      });
    }

    if (Number(lockedUser.balance_kes) < amtCheck.value) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Insufficient balance. Available: KES ${Number(lockedUser.balance_kes).toLocaleString('en-KE')}.`
      });
    }

    const { rows: debitedRows } = await client.query(
      `UPDATE users
       SET balance_kes = balance_kes - $1, updated_at = NOW()
       WHERE id = $2
       RETURNING balance_kes`,
      [amtCheck.value, user.id]
    );
    newBalance = Number(debitedRows[0].balance_kes);

    const wdId = crypto.randomUUID();
    const shortCode = makeShortCode('WD');

    const { rows: wdRows } = await client.query(
      `INSERT INTO withdrawals (id, short_code, user_id, amount_kes, phone, status)
       VALUES ($1, $2, $3, $4, $5, 'pending_review')
       RETURNING *`,
      [wdId, shortCode, user.id, amtCheck.value, phoneCheck.value]
    );
    createdWithdrawal = wdRows[0];

    await client.query(
      `INSERT INTO wallet_ledger (user_id, entry_type, amount_kes, balance_after_kes, reference, description)
       VALUES ($1, 'withdrawal_hold', $2, $3, $4, $5)`,
      [
        user.id,
        -amtCheck.value,
        newBalance,
        `wd_hold:${wdId}`,
        `Withdrawal hold ${shortCode} to ${formatDisplayMpesa(phoneCheck.value)}`
      ]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('/api/wallet/withdraw error:', err.message);
    return res.status(500).json({ error: 'Database error. Please try again.' });
  } finally {
    client.release();
  }

  // Push live held balance immediately
  emitToUser(user.id, newBalance, {
    type: 'withdrawal_requested',
    withdrawal: sanitizeWithdrawal(createdWithdrawal),
    balance: newBalance
  });

  // STEP 2: NOTIFY — Send Telegram alert with inline Approve / Reject buttons
  const notified = await notifyTelegramWithdrawal(createdWithdrawal, user, newBalance);

  return res.status(201).json({
    withdrawal: sanitizeWithdrawal(createdWithdrawal),
    balance: newBalance,
    notified,
    message: `Withdrawal ${createdWithdrawal.short_code} submitted and held from your balance while we process your M-Pesa payout.`
  });
});

/* ---------- Webhooks: IntaSend & Telegram ---------- */
app.post('/api/webhooks/intasend', async (req, res) => {
  if (!INTASEND_WEBHOOK_CHALLENGE) {
    return res.status(503).json({ error: 'INTASEND_WEBHOOK_CHALLENGE is not configured.' });
  }
  const payload = req.body || {};
  if (!safeEqual(payload.challenge, INTASEND_WEBHOOK_CHALLENGE)) {
    return res.status(403).json({ error: 'Invalid webhook challenge.' });
  }

  const invoiceId = String(payload.invoice_id || (payload.invoice && payload.invoice.invoice_id) || '').trim();
  const apiRef = String(payload.api_ref || (payload.invoice && payload.invoice.api_ref) || '').trim();

  if (!invoiceId && !apiRef) {
    return res.status(200).json({ ok: true, ignored: true });
  }

  try {
    const { rows } = await pool.query(
      `SELECT * FROM wallet_deposits
       WHERE ($1 <> '' AND intasend_invoice_id = $1)
          OR ($2 <> '' AND api_ref = $2)
       LIMIT 1`,
      [invoiceId, apiRef]
    );

    if (!rows.length) {
      return res.status(200).json({ ok: true, unknown: true });
    }

    const dep = rows[0];
    if (!dep.intasend_invoice_id && invoiceId) {
      await pool.query(
        'UPDATE wallet_deposits SET intasend_invoice_id = $1, updated_at = NOW() WHERE id = $2',
        [invoiceId, dep.id]
      );
      dep.intasend_invoice_id = invoiceId;
    }

    // Re-verify directly with IntaSend API before crediting any balance
    if (isIntaSendConfigured() && dep.intasend_invoice_id) {
      await syncDepositWithIntaSend(dep);
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('IntaSend webhook error:', err.message);
    return res.status(500).json({ error: 'Webhook processing failed.' });
  }
});

app.post('/api/webhooks/telegram', async (req, res) => {
  if (!TELEGRAM_WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'TELEGRAM_WEBHOOK_SECRET is not configured.' });
  }
  const secretHeader = req.headers['x-telegram-bot-api-secret-token'];
  if (!safeEqual(secretHeader, TELEGRAM_WEBHOOK_SECRET)) {
    return res.status(403).json({ error: 'Invalid Telegram webhook secret.' });
  }

  const update = req.body || {};

  try {
    // Handle Inline Button Clicks (Approve / Reject)
    if (update.callback_query) {
      const cb = update.callback_query;
      const chatId = cb.message && cb.message.chat && cb.message.chat.id;
      const fromId = cb.from && cb.from.id;

      if (!isAuthorizedTelegramAdmin(chatId, fromId)) {
        await telegramCall('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: 'Unauthorized admin action.',
          show_alert: true
        }).catch(() => {});
        return res.status(200).json({ ok: true });
      }

      const dataStr = String(cb.data || '');
      const actor = formatTelegramActor(cb.from);

      if (dataStr.startsWith('wd_approve:')) {
        const wdId = dataStr.slice('wd_approve:'.length).trim();
        const result = await approveWithdrawal({ id: wdId, reviewedBy: actor });
        await telegramCall('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: result.ok ? 'Marked Paid (Approved).' : result.error,
          show_alert: !result.ok
        }).catch(() => {});
      } else if (dataStr.startsWith('wd_reject:')) {
        const wdId = dataStr.slice('wd_reject:'.length).trim();
        const result = await rejectWithdrawal({ id: wdId, reviewedBy: actor, reason: 'Rejected by admin' });
        await telegramCall('answerCallbackQuery', {
          callback_query_id: cb.id,
          text: result.ok ? 'Rejected & refunded to player wallet.' : result.error,
          show_alert: !result.ok
        }).catch(() => {});
      }

      return res.status(200).json({ ok: true });
    }

    // Handle Admin Text Commands (/pending, /approve, /reject, /help)
    if (update.message && update.message.text) {
      const msg = update.message;
      const chatId = msg.chat && msg.chat.id;
      const fromId = msg.from && msg.from.id;
      if (!isAuthorizedTelegramAdmin(chatId, fromId)) {
        return res.status(200).json({ ok: true });
      }

      const text = String(msg.text).trim();
      const parts = text.split(/\s+/);
      const cmd = parts[0].toLowerCase().split('@')[0];
      const actor = formatTelegramActor(msg.from);

      if (cmd === '/start' || cmd === '/help') {
        await telegramCall('sendMessage', {
          chat_id: chatId,
          text: [
            '<b>Ludo Withdrawal Admin Commands</b>',
            '/pending — list pending withdrawal requests',
            '/approve WD-XXXXXX [M-Pesa Ref] — mark paid',
            '/reject WD-XXXXXX [Reason] — reject &amp; refund'
          ].join('\n'),
          parse_mode: 'HTML'
        }).catch(() => {});
      } else if (cmd === '/pending') {
        const { rows } = await pool.query(
          `SELECT w.*, u.username, u.email, u.balance_kes
           FROM withdrawals w
           JOIN users u ON u.id = w.user_id
           WHERE w.status = 'pending_review'
           ORDER BY w.created_at ASC
           LIMIT 10`
        );
        if (!rows.length) {
          await telegramCall('sendMessage', {
            chat_id: chatId,
            text: 'No pending withdrawal requests right now.'
          }).catch(() => {});
        } else {
          for (const row of rows) {
            const sent = await telegramCall('sendMessage', {
              chat_id: chatId,
              text: formatWithdrawalTelegramHtml(
                row,
                { username: row.username, email: row.email },
                Number(row.balance_kes || 0)
              ),
              parse_mode: 'HTML',
              reply_markup: buildWithdrawalKeyboard(row.id)
            }).catch(() => null);
            if (sent && sent.message_id) {
              await pool.query(
                'UPDATE withdrawals SET telegram_chat_id = $1, telegram_message_id = $2, updated_at = NOW() WHERE id = $3',
                [String(sent.chat.id), sent.message_id, row.id]
              ).catch(() => {});
            }
          }
        }
      } else if (cmd === '/approve' && parts[1]) {
        const shortCode = parts[1];
        const note = parts.slice(2).join(' ');
        const result = await approveWithdrawal({ shortCode, reviewedBy: actor, note });
        await telegramCall('sendMessage', {
          chat_id: chatId,
          text: result.ok
            ? `✅ ${result.withdrawal.short_code} approved (KES ${result.withdrawal.amount_kes}).`
            : `⚠️ ${result.error}`
        }).catch(() => {});
      } else if (cmd === '/reject' && parts[1]) {
        const shortCode = parts[1];
        const reason = parts.slice(2).join(' ') || 'Rejected by admin';
        const result = await rejectWithdrawal({ shortCode, reviewedBy: actor, reason });
        await telegramCall('sendMessage', {
          chat_id: chatId,
          text: result.ok
            ? `❌ ${result.withdrawal.short_code} rejected & KES ${result.withdrawal.amount_kes} refunded.`
            : `⚠️ ${result.error}`
        }).catch(() => {});
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('Telegram webhook error:', err.message);
    return res.status(200).json({ ok: true });
  }
});

/* ---------- Optional Admin REST Endpoints (x-admin-key) ---------- */
function requireAdminKey(req, res, next) {
  if (!ADMIN_API_KEY) {
    return res.status(503).json({ error: 'ADMIN_API_KEY is not configured.' });
  }
  const provided = req.headers['x-admin-key'];
  if (!safeEqual(provided, ADMIN_API_KEY)) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }
  return next();
}

app.get('/api/admin/withdrawals', requireAdminKey, async (req, res) => {
  try {
    const statusFilter = String(req.query.status || 'pending_review');
    const valid = new Set(['pending_review', 'approved', 'rejected', 'all']);
    const chosen = valid.has(statusFilter) ? statusFilter : 'pending_review';
    const { rows } = chosen === 'all'
      ? await pool.query(
          `SELECT w.*, u.username, u.email FROM withdrawals w JOIN users u ON u.id = w.user_id ORDER BY w.created_at DESC LIMIT 100`
        )
      : await pool.query(
          `SELECT w.*, u.username, u.email FROM withdrawals w JOIN users u ON u.id = w.user_id WHERE w.status = $1 ORDER BY w.created_at ASC LIMIT 100`,
          [chosen]
        );
    return res.json({ withdrawals: rows.map((r) => ({ ...sanitizeWithdrawal(r), username: r.username, email: r.email })) });
  } catch (err) {
    console.error('/api/admin/withdrawals error:', err.message);
    return res.status(500).json({ error: 'Database error.' });
  }
});

app.post('/api/admin/withdrawals/:id/approve', requireAdminKey, async (req, res) => {
  try {
    const note = String((req.body && req.body.note) || '');
    const result = await approveWithdrawal({ id: req.params.id, reviewedBy: 'admin_api', note });
    if (!result.ok) return res.status(result.alreadyProcessed ? 409 : 404).json({ error: result.error });
    return res.json({ withdrawal: sanitizeWithdrawal(result.withdrawal) });
  } catch (err) {
    console.error('Admin approve error:', err.message);
    return res.status(500).json({ error: 'Database error.' });
  }
});

app.post('/api/admin/withdrawals/:id/reject', requireAdminKey, async (req, res) => {
  try {
    const reason = String((req.body && req.body.reason) || 'Rejected by admin');
    const result = await rejectWithdrawal({ id: req.params.id, reviewedBy: 'admin_api', reason });
    if (!result.ok) return res.status(result.alreadyProcessed ? 409 : 404).json({ error: result.error });
    return res.json({ withdrawal: sanitizeWithdrawal(result.withdrawal), balance: result.balance });
  } catch (err) {
    console.error('Admin reject error:', err.message);
    return res.status(500).json({ error: 'Database error.' });
  }
});

/* ---------- Match Escrow Helpers (PostgreSQL Atomic) ---------- */
function calcWinAmount(potAmount) {
  return Math.round(potAmount * (1 - PLATFORM_COMMISSION_PERCENT / 100));
}

async function chargeMatchEntryFees(room) {
  const activeColors = getActiveColors(room);
  const seated = activeColors.map((color) => ({ color, ...room.seats[color] }));
  const uniqueIds = [...new Set(seated.map((s) => s.userId))].sort();
  if (uniqueIds.length < room.mode) {
    return { ok: false, reason: 'missing_players', insufficientUserIds: [] };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT id, balance_kes FROM users WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
      [uniqueIds]
    );
    const balMap = new Map(rows.map((r) => [r.id, Number(r.balance_kes)]));
    const insufficientUserIds = uniqueIds.filter((uid) => (balMap.get(uid) || 0) < room.fee);

    if (insufficientUserIds.length > 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'insufficient_funds', insufficientUserIds };
    }

    const updatedBalances = {};
    for (const s of seated) {
      const { rows: uRows } = await client.query(
        `UPDATE users
         SET balance_kes = balance_kes - $1, updated_at = NOW()
         WHERE id = $2
         RETURNING balance_kes`,
        [room.fee, s.userId]
      );
      const newBal = Number(uRows[0].balance_kes);
      updatedBalances[s.userId] = newBal;

      await client.query(
        `INSERT INTO wallet_ledger (user_id, entry_type, amount_kes, balance_after_kes, room_id, reference, description)
         VALUES ($1, 'match_entry', $2, $3, $4, $5, $6)`,
        [
          s.userId,
          -room.fee,
          newBal,
          room.roomId,
          `entry:${room.roomId}:${s.userId}`,
          `${room.mode}P Ludo entry fee (${room.roomId})`
        ]
      );
    }

    await client.query('COMMIT');
    return { ok: true, updatedBalances, potAmount: room.fee * seated.length };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function settleMatchPayout(room, winnerUserId) {
  const potAmount = room.potAmount || room.fee * room.mode;
  const winAmount = calcWinAmount(potAmount);
  const commission = Math.max(0, potAmount - winAmount);
  const winRef = `win:${room.roomId}:${winnerUserId}`;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: existing } = await client.query(
      'SELECT 1 FROM wallet_ledger WHERE reference = $1 LIMIT 1',
      [winRef]
    );
    if (existing.length) {
      const { rows: uRows } = await client.query('SELECT balance_kes FROM users WHERE id = $1', [winnerUserId]);
      await client.query('COMMIT');
      return { settled: false, winAmount, newBalance: uRows.length ? Number(uRows[0].balance_kes) : 0 };
    }

    const { rows: uRows } = await client.query(
      `UPDATE users
       SET balance_kes = balance_kes + $1, updated_at = NOW()
       WHERE id = $2
       RETURNING balance_kes`,
      [winAmount, winnerUserId]
    );
    const newBalance = uRows.length ? Number(uRows[0].balance_kes) : 0;

    await client.query(
      `INSERT INTO wallet_ledger (user_id, entry_type, amount_kes, balance_after_kes, room_id, reference, description)
       VALUES ($1, 'match_win', $2, $3, $4, $5, $6)`,
      [
        winnerUserId,
        winAmount,
        newBalance,
        room.roomId,
        winRef,
        `${room.mode}P Ludo win (${room.roomId})`
      ]
    );

    if (commission > 0) {
      await client.query(
        `INSERT INTO wallet_ledger (user_id, entry_type, amount_kes, balance_after_kes, room_id, reference, description)
         VALUES (NULL, 'commission', $1, NULL, $2, $3, $4)
         ON CONFLICT (reference) DO NOTHING`,
        [
          commission,
          room.roomId,
          `comm:${room.roomId}`,
          `Platform commission (${PLATFORM_COMMISSION_PERCENT}%) for ${room.roomId}`
        ]
      );
    }

    await client.query('COMMIT');
    return { settled: true, winAmount, newBalance };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/* ---------- Ludo Board Geometry & Room Engine ---------- */
const mainPath = [
  [6,1],[6,2],[6,3],[6,4],[6,5],
  [5,6],[4,6],[3,6],[2,6],[1,6],[0,6],
  [0,7],[0,8],
  [1,8],[2,8],[3,8],[4,8],[5,8],
  [6,9],[6,10],[6,11],[6,12],[6,13],[6,14],
  [7,14],[8,14],
  [8,13],[8,12],[8,11],[8,10],[8,9],
  [9,8],[10,8],[11,8],[12,8],[13,8],[14,8],
  [14,7],[14,6],
  [13,6],[12,6],[11,6],[10,6],[9,6],
  [8,5],[8,4],[8,3],[8,2],[8,1],[8,0],
  [7,0],[6,0]
];

const PATHS = {
  Red:    [...mainPath.slice(0, 51), [7,1],[7,2],[7,3],[7,4],[7,5],[7,6],[7,7]],
  Green:  [...mainPath.slice(13), ...mainPath.slice(0, 12), [1,7],[2,7],[3,7],[4,7],[5,7],[6,7],[7,7]],
  Yellow: [...mainPath.slice(26), ...mainPath.slice(0, 25), [7,13],[7,12],[7,11],[7,10],[7,9],[7,8],[7,7]],
  Blue:   [...mainPath.slice(39), ...mainPath.slice(0, 38), [13,7],[12,7],[11,7],[10,7],[9,7],[8,7],[7,7]]
};

const SAFE_CELLS = new Set(['6-1','1-8','8-13','13-6','2-6','6-12','12-8','8-2']);

const rooms = new Map();
const socketToRoom = new Map();
let roomCounter = 1000;

function getActiveColors(room) { return room.colors.filter((c) => Boolean(room.seats[c])); }
function clearRoomTimers(room) {
  if (room.turnTimer) { clearTimeout(room.turnTimer); room.turnTimer = null; }
  if (room.countdownTimer) { clearTimeout(room.countdownTimer); room.countdownTimer = null; }
}

function isUserSeatedAnywhere(userId) {
  for (const room of rooms.values()) {
    if (room.gameOver) continue;
    if (Object.values(room.seats).some((s) => s.userId === userId)) return true;
  }
  return false;
}

function createRoom(mode, fee) {
  const roomId = `LD-${++roomCounter}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const colors = mode === 4 ? [...ALL_COLORS] : [...TWO_PLAYER_COLORS];
  const tokens = {};
  colors.forEach((c) => { tokens[c] = [-1, -1, -1, -1]; });
  const room = {
    roomId,
    mode,
    fee,
    potAmount: fee * mode,
    winAmount: calcWinAmount(fee * mode),
    feesCharged: false,
    payoutSettled: false,
    starting: false,
    colors,
    seats: {},
    playerNames: {},
    tokens,
    started: false,
    gameOver: false,
    currentTurn: colors[0],
    pendingRoll: null,
    lastRoll: null,
    lastRolledBy: null,
    rollSeq: 0,
    sixStreak: 0,
    threeSixesSeq: 0,
    threeSixesBy: null,
    movableIndices: [],
    turnDeadline: null,
    countdownDeadline: null,
    startSeq: 0,
    turnTimer: null,
    countdownTimer: null,
    message: 'Waiting for players...'
  };
  rooms.set(roomId, room);
  return room;
}

function getMovableIndices(room, color, roll) {
  const list = room.tokens[color] || [];
  const movable = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] === -1) { if (roll === 6) movable.push(i); }
    else if (list[i] + roll <= LAST_INDEX) movable.push(i);
  }
  return movable;
}

function getNextActiveColor(room, fromColor) {
  const active = getActiveColors(room);
  if (!active.length) return null;
  const startIdx = room.colors.indexOf(fromColor);
  for (let step = 1; step <= room.colors.length; step++) {
    const candidate = room.colors[(startIdx + step) % room.colors.length];
    if (room.seats[candidate]) return candidate;
  }
  return active[0];
}

function emitRoomState(room) {
  io.to(room.roomId).emit('stateUpdate', {
    roomId: room.roomId, serverTime: Date.now(), colors: room.colors,
    activeColors: getActiveColors(room), playerNames: room.playerNames,
    tokens: room.tokens, started: room.started, gameOver: room.gameOver,
    currentTurn: room.currentTurn, pendingRoll: room.pendingRoll,
    lastRoll: room.lastRoll, lastRolledBy: room.lastRolledBy,
    rollSeq: room.rollSeq, threeSixesSeq: room.threeSixesSeq,
    threeSixesBy: room.threeSixesBy, movableIndices: room.movableIndices,
    turnDeadline: room.turnDeadline, countdownDeadline: room.countdownDeadline,
    startSeq: room.startSeq, message: room.message
  });
}

function buildOpenMatches() {
  const twoPlayer = [];
  const fourPlayer = [];
  for (const room of rooms.values()) {
    if (room.started || room.starting || room.gameOver || room.countdownDeadline) continue;
    const active = getActiveColors(room);
    if (active.length === 0 || active.length >= room.mode) continue;
    const entry = {
      roomId: room.roomId, mode: room.mode, fee: room.fee, winAmount: room.winAmount,
      playersCount: active.length, maxPlayers: room.mode,
      waitingPlayers: active.map((color) => ({ name: room.playerNames[color] || color, color }))
    };
    if (room.mode === 2) twoPlayer.push(entry); else fourPlayer.push(entry);
  }
  return { twoPlayer, fourPlayer };
}

function broadcastLobby() {
  let twoPlayerOnline = 0;
  let fourPlayerOnline = 0;
  for (const room of rooms.values()) {
    if (!room.gameOver) {
      const n = getActiveColors(room).length;
      if (room.mode === 2) twoPlayerOnline += n; else fourPlayerOnline += n;
    }
  }
  io.emit('lobbyStats', { totalOnline: io.sockets.sockets.size, twoPlayerOnline, fourPlayerOnline });
  io.emit('openMatches', buildOpenMatches());
}

function updateUserNameInWaitingRooms(userId, newName) {
  let changed = false;
  for (const room of rooms.values()) {
    if (room.started || room.gameOver) continue;
    for (const color of room.colors) {
      if (room.seats[color] && room.seats[color].userId === userId) {
        room.seats[color].name = newName;
        room.playerNames[color] = newName;
        emitRoomState(room);
        changed = true;
      }
    }
  }
  if (changed) broadcastLobby();
}

function resetTurnTimer(room) {
  if (room.turnTimer) { clearTimeout(room.turnTimer); room.turnTimer = null; }
  if (!room.started || room.gameOver || room.countdownDeadline || getActiveColors(room).length < 2) {
    room.turnDeadline = null;
    room.sixStreak = 0;
    return;
  }
  room.turnDeadline = Date.now() + TURN_DURATION_MS;
  room.turnTimer = setTimeout(() => {
    room.turnTimer = null;
    if (!room.started || room.gameOver || room.countdownDeadline) return;
    if (getActiveColors(room).length < 2) {
      room.sixStreak = 0; room.turnDeadline = null; emitRoomState(room); return;
    }
    const color = room.currentTurn;
    if (!room.seats[color]) { advanceTurn(room, 'Player left — moving to next turn.'); return; }
    if (room.pendingRoll === null) {
      performRoll(room, color, true);
    } else if (room.movableIndices.length > 0) {
      const tokens = room.tokens[color];
      let bestIdx = room.movableIndices[0];
      for (const idx of room.movableIndices) {
        if (tokens[idx] > tokens[bestIdx]) bestIdx = idx;
      }
      performMove(room, color, bestIdx, true);
    } else {
      advanceTurn(room);
    }
  }, TURN_DURATION_MS);
}

function advanceTurn(room, customMsg) {
  const next = getNextActiveColor(room, room.currentTurn);
  room.sixStreak = 0;
  room.pendingRoll = null;
  room.movableIndices = [];
  if (!next || getActiveColors(room).length < 2) {
    room.turnDeadline = null;
    if (room.turnTimer) { clearTimeout(room.turnTimer); room.turnTimer = null; }
    emitRoomState(room);
    return;
  }
  room.currentTurn = next;
  room.message = customMsg || `${room.playerNames[next] || next}'s turn (${next}) — roll the dice!`;
  resetTurnTimer(room);
  emitRoomState(room);
}

function performRoll(room, color, isAuto = false) {
  if (!room.started || room.gameOver || room.countdownDeadline) return;
  if (room.currentTurn !== color || room.pendingRoll !== null) return;
  if (getActiveColors(room).length < 2) { room.sixStreak = 0; return; }

  const roll = Math.floor(Math.random() * 6) + 1;
  const playerName = room.playerNames[color] || color;
  room.lastRoll = roll;
  room.lastRolledBy = color;
  room.rollSeq += 1;

  if (roll === 6) {
    room.sixStreak += 1;
    if (room.sixStreak >= 3) {
      room.sixStreak = 0;
      room.pendingRoll = null;
      room.movableIndices = [];
      room.threeSixesSeq += 1;
      room.threeSixesBy = color;
      const next = getNextActiveColor(room, color);
      room.currentTurn = next;
      room.message = `${playerName} (${color}) rolled three 6s in a row — turn skipped! ${room.playerNames[next] || next}'s turn.`;
      resetTurnTimer(room);
      emitRoomState(room);
      return;
    }
  } else {
    room.sixStreak = 0;
  }

  const movable = getMovableIndices(room, color, roll);
  if (!movable.length) {
    room.pendingRoll = null;
    room.movableIndices = [];
    const next = getNextActiveColor(room, color);
    room.currentTurn = next;
    room.sixStreak = 0;
    const prefix = isAuto ? `${playerName} timed out — auto-rolled` : `${playerName} rolled`;
    room.message = `${prefix} ${roll} (no moves). ${room.playerNames[next] || next}'s turn!`;
    resetTurnTimer(room);
    emitRoomState(room);
    return;
  }

  room.pendingRoll = roll;
  room.movableIndices = movable;
  room.message = isAuto
    ? `${playerName} timed out — auto-rolled ${roll}! Pick a glowing token.`
    : `${playerName} rolled ${roll}! Pick a glowing token to move.`;
  resetTurnTimer(room);
  emitRoomState(room);
}

async function finishMatchWithWinner(room, winnerColor, reason = 'normal', quitterName = '') {
  if (room.gameOver) return;
  room.gameOver = true;
  clearRoomTimers(room);
  room.turnDeadline = null;

  const winnerSeat = room.seats[winnerColor];
  const winnerName = (winnerSeat && winnerSeat.name) || room.playerNames[winnerColor] || winnerColor;

  const participants = [];
  for (const color of room.colors) {
    const seat = room.seats[color];
    if (!seat) continue;
    socketToRoom.delete(seat.socketId);
    const sock = io.sockets.sockets.get(seat.socketId);
    if (sock) sock.leave(room.roomId);
    participants.push({ color, seat, sock });
  }
  rooms.delete(room.roomId);
  broadcastLobby();

  // Settle winner payout atomically in PostgreSQL if entry fees were charged
  let payoutInfo = { winAmount: room.feesCharged ? room.winAmount : 0, newBalance: null };
  if (room.feesCharged && !room.payoutSettled && winnerSeat) {
    room.payoutSettled = true;
    try {
      const settled = await settleMatchPayout(room, winnerSeat.userId);
      payoutInfo = { winAmount: settled.winAmount, newBalance: settled.newBalance };
      emitToUser(winnerSeat.userId, settled.newBalance);
    } catch (err) {
      console.error(`CRITICAL: Failed to settle match payout for ${room.roomId}:`, err.message);
    }
  }

  for (const { color, seat, sock } of participants) {
    if (!sock) continue;
    let newBalance = 0;
    try {
      if (color === winnerColor && typeof payoutInfo.newBalance === 'number') {
        newBalance = payoutInfo.newBalance;
      } else {
        const { rows } = await pool.query('SELECT balance_kes FROM users WHERE id = $1 LIMIT 1', [seat.userId]);
        newBalance = rows.length ? Number(rows[0].balance_kes || 0) : 0;
      }
    } catch (err) {
      console.error('Failed to read balance at match end:', err.message);
    }
    sock.emit('matchEnded', {
      result: color === winnerColor ? 'win' : 'loss',
      reason,
      winAmount: payoutInfo.winAmount,
      winnerName,
      quitterName,
      newBalance
    });
  }
}

function performMove(room, color, idx, isAuto = false) {
  if (!room.started || room.gameOver || room.countdownDeadline) return;
  if (room.currentTurn !== color || room.pendingRoll === null) return;
  if (!room.movableIndices.includes(idx)) return;

  const roll = room.pendingRoll;
  const list = room.tokens[color];
  const prevPos = list[idx];
  const newPos = prevPos === -1 ? 0 : prevPos + roll;
  if (newPos > LAST_INDEX) return;

  list[idx] = newPos;
  const reachedHome = prevPos < LAST_INDEX && newPos === LAST_INDEX;
  const playerName = room.playerNames[color] || color;

  let capturedCount = 0;
  if (newPos >= 0 && newPos <= 50) {
    const [r, c] = PATHS[color][newPos];
    if (!SAFE_CELLS.has(`${r}-${c}`)) {
      for (const otherColor of getActiveColors(room)) {
        if (otherColor === color) continue;
        const otherList = room.tokens[otherColor];
        for (let j = 0; j < otherList.length; j++) {
          const op = otherList[j];
          if (op >= 0 && op <= 50) {
            const [or, oc] = PATHS[otherColor][op];
            if (or === r && oc === c) { otherList[j] = -1; capturedCount += 1; }
          }
        }
      }
    }
  }

  if (list.every((pos) => pos === LAST_INDEX)) {
    emitRoomState(room);
    setTimeout(() => {
      finishMatchWithWinner(room, color, 'normal').catch((err) => {
        console.error('finishMatchWithWinner error:', err.message);
      });
    }, 600);
    return;
  }

  room.pendingRoll = null;
  room.movableIndices = [];

  if (roll === 6 || capturedCount > 0 || reachedHome) {
    const reason = capturedCount > 0 ? 'captured an opponent token'
      : reachedHome ? 'reached home' : 'rolled a 6';
    room.message = `${isAuto ? `${playerName} (auto-move)` : playerName} ${reason} — bonus roll!`;
    resetTurnTimer(room);
    emitRoomState(room);
  } else {
    advanceTurn(room);
  }
}

function startCountdown(room) {
  clearRoomTimers(room);
  room.startSeq += 1;
  room.countdownDeadline = Date.now() + COUNTDOWN_DURATION_MS;
  room.message = 'Table full! Starting in 3...';
  emitRoomState(room);
  broadcastLobby();

  const expectedSeq = room.startSeq;
  room.countdownTimer = setTimeout(async () => {
    room.countdownTimer = null;
    if (!rooms.has(room.roomId) || room.gameOver || room.startSeq !== expectedSeq) return;
    if (getActiveColors(room).length < room.mode) {
      room.countdownDeadline = null;
      room.started = false;
      room.sixStreak = 0;
      room.message = 'Waiting for more players...';
      emitRoomState(room);
      broadcastLobby();
      return;
    }

    room.starting = true;
    try {
      const chargeResult = await chargeMatchEntryFees(room);
      if (!rooms.has(room.roomId) || room.gameOver) return;

      if (!chargeResult.ok) {
        room.starting = false;
        room.countdownDeadline = null;
        if (chargeResult.insufficientUserIds && chargeResult.insufficientUserIds.length) {
          for (const uid of chargeResult.insufficientUserIds) {
            const seatColor = room.colors.find((c) => room.seats[c] && room.seats[c].userId === uid);
            if (seatColor) {
              const badSeat = room.seats[seatColor];
              const badSock = io.sockets.sockets.get(badSeat.socketId);
              delete room.seats[seatColor];
              delete room.playerNames[seatColor];
              socketToRoom.delete(badSeat.socketId);
              if (badSock) {
                badSock.leave(room.roomId);
                badSock.emit('leftRoom');
                badSock.emit('joinError', { message: `Insufficient balance for KES ${room.fee} match. Please deposit funds.` });
              }
            }
          }
        }
        if (!getActiveColors(room).length) rooms.delete(room.roomId);
        else {
          room.message = `Start cancelled — waiting for players (${getActiveColors(room).length}/${room.mode})...`;
          emitRoomState(room);
        }
        broadcastLobby();
        return;
      }

      room.feesCharged = true;
      room.potAmount = chargeResult.potAmount;
      room.winAmount = calcWinAmount(chargeResult.potAmount);
      for (const [uid, bal] of Object.entries(chargeResult.updatedBalances)) {
        emitToUser(uid, bal);
      }

      room.starting = false;
      room.countdownDeadline = null;
      room.started = true;
      room.sixStreak = 0;
      room.currentTurn = getActiveColors(room)[0] || room.colors[0];
      room.message = `Match started! ${room.playerNames[room.currentTurn] || room.currentTurn}'s turn (${room.currentTurn}) — roll the dice!`;
      io.to(room.roomId).emit('matchStarted', { roomId: room.roomId, startSeq: room.startSeq });
      resetTurnTimer(room);
      emitRoomState(room);
      broadcastLobby();

      // Handle any player who disconnected during the brief DB charge step
      if (room.pendingDisconnects && room.pendingDisconnects.length) {
        const queued = room.pendingDisconnects.splice(0);
        for (const item of queued) {
          await removePlayerFromRoom(item.socketId, item.isExplicitQuit);
        }
      }
    } catch (err) {
      room.starting = false;
      room.countdownDeadline = null;
      console.error(`Failed to start match ${room.roomId}:`, err.message);
      room.message = 'Could not verify entry fees. Please try again.';
      emitRoomState(room);
      broadcastLobby();
    }
  }, COUNTDOWN_DURATION_MS);
}

async function removePlayerFromRoom(socketId, isExplicitQuit) {
  const link = socketToRoom.get(socketId);
  if (!link) return;
  const { roomId, color } = link;
  const room = rooms.get(roomId);
  if (room && room.starting) {
    if (!room.pendingDisconnects) room.pendingDisconnects = [];
    room.pendingDisconnects.push({ socketId, isExplicitQuit });
    return;
  }

  socketToRoom.delete(socketId);
  const sock = io.sockets.sockets.get(socketId);
  if (sock) sock.leave(roomId);
  if (!room) return;

  const seat = room.seats[color];
  const quitterName = (seat && seat.name) || room.playerNames[color] || color;

  if (!room.started) {
    clearRoomTimers(room);
    room.countdownDeadline = null;
    delete room.seats[color];
    delete room.playerNames[color];
    room.sixStreak = 0;
    if (sock && isExplicitQuit) sock.emit('leftRoom');
    if (!getActiveColors(room).length) rooms.delete(roomId);
    else {
      room.message = `${quitterName} left. Waiting for players (${getActiveColors(room).length}/${room.mode})...`;
      emitRoomState(room);
    }
    broadcastLobby();
    return;
  }

  const remaining = getActiveColors(room);
  if (remaining.length <= 2) {
    const winnerColor = remaining.find((c) => c !== color);
    if (winnerColor) {
      await finishMatchWithWinner(room, winnerColor, 'forfeit', quitterName);
    } else {
      clearRoomTimers(room);
      rooms.delete(roomId);
      broadcastLobby();
    }
    return;
  }

  delete room.seats[color];
  delete room.playerNames[color];
  room.tokens[color] = [-1, -1, -1, -1];
  if (sock && isExplicitQuit) {
    let bal = 0;
    try {
      const { rows } = seat
        ? await pool.query('SELECT balance_kes FROM users WHERE id = $1 LIMIT 1', [seat.userId])
        : { rows: [] };
      bal = rows.length ? Number(rows[0].balance_kes || 0) : 0;
    } catch (err) {
      console.error('Failed to read quitter balance:', err.message);
    }
    sock.emit('matchEnded', {
      result: 'loss', reason: 'forfeit_partial', winAmount: room.winAmount,
      winnerName: '', quitterName, newBalance: bal
    });
  }
  if (room.currentTurn === color) advanceTurn(room, `${quitterName} (${color}) quit the match. Next player's turn!`);
  else { room.message = `${quitterName} (${color}) quit the match. Game continues!`; emitRoomState(room); }
  broadcastLobby();
}

async function getAuthenticatedSocketUser(socket) {
  const auth = await getUserFromCookieHeader(socket.handshake.headers.cookie);
  if (auth && auth.user) {
    socket.data.userId = auth.user.id;
    return auth.user;
  }
  return null;
}

async function ensureCanPlay(socket) {
  const user = await getAuthenticatedSocketUser(socket);
  if (!user) {
    socket.emit('authRequired', { message: 'Please sign in with Google to start playing.' });
    return null;
  }
  if (!user.profile_complete) {
    socket.emit('authRequired', { message: 'Please create your username and password first to start playing.' });
    return null;
  }
  return user;
}

io.on('connection', (socket) => {
  socket.on('createMatch', async ({ mode, fee }) => {
    try {
      const authedUser = await ensureCanPlay(socket);
      if (!authedUser) return;
      if (socketToRoom.has(socket.id) || isUserSeatedAnywhere(authedUser.id)) {
        socket.emit('joinError', { message: 'Your account is already in a match.' });
        return;
      }

      const safeMode = Number(mode) === 4 ? 4 : 2;
      const safeFee = ALLOWED_FEES.has(Number(fee)) ? Number(fee) : 50;
      if (Number(authedUser.balance_kes || 0) < safeFee) {
        socket.emit('joinError', {
          message: `Insufficient wallet balance for KES ${safeFee}. Open Wallet to deposit via M-Pesa.`
        });
        return;
      }

      const room = createRoom(safeMode, safeFee);
      const assignedColor = room.colors[0];

      room.seats[assignedColor] = { socketId: socket.id, userId: authedUser.id, name: authedUser.username };
      room.playerNames[assignedColor] = authedUser.username;
      room.message = `Waiting for players (1/${room.mode})...`;
      socketToRoom.set(socket.id, { roomId: room.roomId, color: assignedColor });
      socket.join(room.roomId);

      socket.emit('assigned', { color: assignedColor, roomId: room.roomId, mode: room.mode, fee: room.fee, name: authedUser.username });
      emitRoomState(room);
      broadcastLobby();
    } catch (err) {
      console.error('createMatch error:', err.message);
      socket.emit('joinError', { message: 'Could not create match. Please try again.' });
    }
  });

  socket.on('joinRoom', async ({ roomId }) => {
    try {
      const authedUser = await ensureCanPlay(socket);
      if (!authedUser) return;
      if (socketToRoom.has(socket.id) || isUserSeatedAnywhere(authedUser.id)) {
        socket.emit('joinError', { message: 'Your account is already in a match.' });
        return;
      }

      const room = rooms.get(String(roomId || ''));
      if (!room || room.started || room.starting || room.gameOver || room.countdownDeadline) {
        socket.emit('joinError', { message: 'That match is no longer available.' });
        return;
      }
      if (Number(authedUser.balance_kes || 0) < room.fee) {
        socket.emit('joinError', {
          message: `Insufficient wallet balance for KES ${room.fee}. Open Wallet to deposit via M-Pesa.`
        });
        return;
      }

      const openColor = room.colors.find((c) => !room.seats[c]);
      if (!openColor) {
        socket.emit('joinError', { message: 'That table is already full.' });
        return;
      }

      room.seats[openColor] = { socketId: socket.id, userId: authedUser.id, name: authedUser.username };
      room.playerNames[openColor] = authedUser.username;
      socketToRoom.set(socket.id, { roomId: room.roomId, color: openColor });
      socket.join(room.roomId);

      socket.emit('assigned', { color: openColor, roomId: room.roomId, mode: room.mode, fee: room.fee, name: authedUser.username });
      const count = getActiveColors(room).length;
      if (count >= room.mode) startCountdown(room);
      else { room.message = `Waiting for players (${count}/${room.mode})...`; emitRoomState(room); broadcastLobby(); }
    } catch (err) {
      console.error('joinRoom error:', err.message);
      socket.emit('joinError', { message: 'Could not join match. Please try again.' });
    }
  });

  socket.on('rollDice', () => {
    const link = socketToRoom.get(socket.id);
    if (link && rooms.has(link.roomId)) performRoll(rooms.get(link.roomId), link.color, false);
  });

  socket.on('moveToken', (idx) => {
    const link = socketToRoom.get(socket.id);
    if (link && rooms.has(link.roomId)) performMove(rooms.get(link.roomId), link.color, Number(idx), false);
  });

  socket.on('quitGame', () => {
    removePlayerFromRoom(socket.id, true).catch((err) => console.error('quitGame error:', err.message));
  });

  socket.on('disconnect', () => {
    removePlayerFromRoom(socket.id, false)
      .catch((err) => console.error('disconnect cleanup error:', err.message))
      .finally(() => broadcastLobby());
  });

  broadcastLobby();
  getAuthenticatedSocketUser(socket)
    .then((user) => {
      socket.emit('balanceUpdate', { balance: user ? Number(user.balance_kes || 0) : 0, currency: 'KES' });
    })
    .catch((err) => {
      console.error('Initial socket auth lookup error:', err.message);
      socket.emit('balanceUpdate', { balance: 0, currency: 'KES' });
    });
});

/* ---------- Boot Server ---------- */
async function startServer() {
  try {
    await initDatabase();
    console.log('PostgreSQL database connected & tables ready.');

    const pruneTimer = setInterval(pruneExpiredSessions, 60 * 60 * 1000);
    if (pruneTimer.unref) pruneTimer.unref();

    const reconcileTimer = setInterval(reconcilePendingDeposits, 60 * 1000);
    if (reconcileTimer.unref) reconcileTimer.unref();

    server.listen(PORT, () => {
      console.log(`Online Ludo server running on port ${PORT}`);
      console.log(`IntaSend mode: ${isIntaSendConfigured() ? (INTASEND_IS_LIVE ? 'LIVE' : 'SANDBOX') : 'not configured yet'}`);
      console.log(`Telegram approvals: ${isTelegramConfigured() ? 'enabled' : 'not configured yet'}`);
      if (!GOOGLE_CLIENT_ID) console.log('NOTE: Set GOOGLE_CLIENT_ID to enable Google Direct Sign-In.');
      registerTelegramWebhook().catch(() => {});
    });
  } catch (err) {
    console.error('FATAL: Could not connect to PostgreSQL:', err.message);
    process.exit(1);
  }
}

startServer();
