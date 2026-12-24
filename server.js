const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
app.set('trust proxy', 1); // Accurate req.secure behind Render HTTPS proxy
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const SESSION_COOKIE_NAME = 'ludo_session';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const TURN_DURATION_MS = 15000;
const COUNTDOWN_DURATION_MS = 3000;
const LAST_INDEX = 57;

const ALLOWED_FEES = new Set([10, 20, 40, 50, 80, 250, 500, 1000]);
const ALL_COLORS = ['Red', 'Green', 'Yellow', 'Blue'];
const TWO_PLAYER_COLORS = ['Red', 'Yellow'];

/* ---------- Persistent User & Session Store (data/users.json) ---------- */
const DATA_DIR = path.join(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'users.json');

let store = { users: [], sessions: {} };

function loadStore() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(STORE_PATH)) {
      const raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
      if (Array.isArray(raw.users)) store.users = raw.users;
      if (raw.sessions && typeof raw.sessions === 'object') store.sessions = raw.sessions;
    }
  } catch (err) {
    console.error('Failed to load user store:', err.message);
  }
  pruneExpiredSessions();
}

function saveStore() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, STORE_PATH);
  } catch (err) {
    console.error('Failed to save user store:', err.message);
  }
}

function pruneExpiredSessions() {
  const now = Date.now();
  let changed = false;
  for (const [hash, sess] of Object.entries(store.sessions)) {
    if (!sess || sess.expiresAt <= now) {
      delete store.sessions[hash];
      changed = true;
    }
  }
  if (changed) saveStore();
}

loadStore();

/* ---------- Crypto, Cookie & Validation Helpers ---------- */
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

function findUserById(id) { return store.users.find((u) => u.id === id) || null; }
function findUserByUsername(name) {
  const lower = String(name || '').trim().toLowerCase();
  return store.users.find((u) => u.usernameLower === lower) || null;
}
function findUserByEmail(email) {
  const lower = String(email || '').trim().toLowerCase();
  return store.users.find((u) => u.email === lower) || null;
}
function findUserByGoogleSub(sub) { return store.users.find((u) => u.googleSub === sub) || null; }

function getUserFromCookieHeader(cookieHeader) {
  const rawToken = parseCookies(cookieHeader)[SESSION_COOKIE_NAME];
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const sess = store.sessions[tokenHash];
  if (!sess || sess.expiresAt <= Date.now()) {
    if (sess) { delete store.sessions[tokenHash]; saveStore(); }
    return null;
  }
  const user = findUserById(sess.userId);
  return user ? { user, tokenHash } : null;
}

function createSession(userId) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  store.sessions[tokenHash] = { userId, expiresAt: Date.now() + SESSION_MAX_AGE_MS };
  saveStore();
  return { rawToken, tokenHash };
}

function revokeUserOtherSessions(userId, keepTokenHash) {
  let changed = false;
  for (const [hash, sess] of Object.entries(store.sessions)) {
    if (sess && sess.userId === userId && hash !== keepTokenHash) {
      delete store.sessions[hash];
      changed = true;
    }
  }
  if (changed) saveStore();
}

function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    emailName: user.emailName || '',
    picture: user.picture || '',
    username: user.username || '',
    mpesaNumber: user.mpesaNumber || '',
    profileComplete: Boolean(user.profileComplete),
    balance: Number(user.balance || 0),
    currency: 'KES'
  };
}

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

/* ---------- Lightweight Login Rate Limiter ---------- */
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

/* ---------- Auth & Profile REST API ---------- */
app.get('/api/config', (_req, res) => {
  res.json({ googleClientId: GOOGLE_CLIENT_ID });
});

app.get('/api/me', (req, res) => {
  const auth = getUserFromCookieHeader(req.headers.cookie);
  res.json({ user: auth ? sanitizeUser(auth.user) : null });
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
    const verifyRes = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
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
    let user = findUserByGoogleSub(info.sub) || findUserByEmail(emailLower);

    if (!user) {
      user = {
        id: crypto.randomUUID(),
        googleSub: info.sub,
        email: emailLower,
        emailName: String(info.name || info.given_name || 'Player').slice(0, 60),
        picture: typeof info.picture === 'string' && info.picture.startsWith('https://') ? info.picture : '',
        username: null,
        usernameLower: null,
        passwordHash: null,
        passwordSalt: null,
        mpesaNumber: '',
        profileComplete: false,
        balance: 0,
        createdAt: Date.now()
      };
      store.users.push(user);
    } else {
      user.googleSub = info.sub;
      user.email = emailLower;
      if (info.name) user.emailName = String(info.name).slice(0, 60);
      if (typeof info.picture === 'string' && info.picture.startsWith('https://')) user.picture = info.picture;
    }

    saveStore();
    const { rawToken } = createSession(user.id);
    setSessionCookie(req, res, rawToken);
    return res.json({ user: sanitizeUser(user) });
  } catch (err) {
    console.error('Google sign-in error:', err.message);
    return res.status(502).json({ error: 'Failed to reach Google verification service. Try again.' });
  }
});

app.post('/api/auth/login', (req, res) => {
  const ip = req.ip || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'Too many failed attempts. Wait a few minutes and try again.' });
  }
  const identifier = String((req.body && req.body.username) || '').trim();
  const password = String((req.body && req.body.password) || '');
  if (!identifier || !password) return res.status(400).json({ error: 'Enter both your username and password.' });

  const user = identifier.includes('@') ? findUserByEmail(identifier) : findUserByUsername(identifier);
  if (!user || !user.profileComplete || !verifyPassword(password, user.passwordSalt, user.passwordHash)) {
    recordLoginFailure(ip);
    return res.status(401).json({ error: 'Invalid username or password.' });
  }

  loginAttempts.delete(ip);
  const { rawToken } = createSession(user.id);
  setSessionCookie(req, res, rawToken);
  return res.json({ user: sanitizeUser(user) });
});

app.post('/api/auth/logout', (req, res) => {
  const auth = getUserFromCookieHeader(req.headers.cookie);
  if (auth && store.sessions[auth.tokenHash]) {
    delete store.sessions[auth.tokenHash];
    saveStore();
  }
  clearSessionCookie(req, res);
  return res.json({ ok: true });
});

app.post('/api/profile/setup', (req, res) => {
  const auth = getUserFromCookieHeader(req.headers.cookie);
  if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
  const { user } = auth;
  if (user.profileComplete) {
    return res.status(400).json({ error: 'Your profile is already set up. Edit it in the Profile tab.' });
  }

  const uCheck = validateUsername(req.body && req.body.username);
  if (!uCheck.ok) return res.status(400).json({ error: uCheck.error });
  const existing = findUserByUsername(uCheck.value);
  if (existing && existing.id !== user.id) return res.status(409).json({ error: 'That username is already taken.' });

  const pCheck = validatePassword(req.body && req.body.password);
  if (!pCheck.ok) return res.status(400).json({ error: pCheck.error });

  const mCheck = normalizeMpesaNumber(req.body && req.body.mpesaNumber, { allowEmpty: true });
  if (!mCheck.ok) return res.status(400).json({ error: mCheck.error });

  const { salt, hash } = hashPassword(pCheck.value);
  user.username = uCheck.value;
  user.usernameLower = uCheck.value.toLowerCase();
  user.passwordSalt = salt;
  user.passwordHash = hash;
  user.mpesaNumber = mCheck.value;
  user.profileComplete = true;
  saveStore();
  return res.json({ user: sanitizeUser(user) });
});

app.post('/api/profile/username', (req, res) => {
  const auth = getUserFromCookieHeader(req.headers.cookie);
  if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
  const { user } = auth;
  if (!user.profileComplete) return res.status(400).json({ error: 'Finish setting up your profile first.' });

  const uCheck = validateUsername(req.body && req.body.username);
  if (!uCheck.ok) return res.status(400).json({ error: uCheck.error });
  const existing = findUserByUsername(uCheck.value);
  if (existing && existing.id !== user.id) return res.status(409).json({ error: 'That username is already taken.' });

  user.username = uCheck.value;
  user.usernameLower = uCheck.value.toLowerCase();
  saveStore();
  updateUserNameInWaitingRooms(user.id, user.username);
  return res.json({ user: sanitizeUser(user) });
});

app.post('/api/profile/password', (req, res) => {
  const auth = getUserFromCookieHeader(req.headers.cookie);
  if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
  const { user, tokenHash } = auth;
  if (!user.profileComplete) return res.status(400).json({ error: 'Finish setting up your profile first.' });

  const currentPassword = String((req.body && req.body.currentPassword) || '');
  if (!verifyPassword(currentPassword, user.passwordSalt, user.passwordHash)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  const pCheck = validatePassword(req.body && req.body.newPassword);
  if (!pCheck.ok) return res.status(400).json({ error: pCheck.error });

  const { salt, hash } = hashPassword(pCheck.value);
  user.passwordSalt = salt;
  user.passwordHash = hash;
  saveStore();
  revokeUserOtherSessions(user.id, tokenHash);
  return res.json({ ok: true, message: 'Password updated successfully.' });
});

app.post('/api/profile/mpesa', (req, res) => {
  const auth = getUserFromCookieHeader(req.headers.cookie);
  if (!auth) return res.status(401).json({ error: 'Please sign in first.' });
  const mCheck = normalizeMpesaNumber(req.body && req.body.mpesaNumber, { allowEmpty: true });
  if (!mCheck.ok) return res.status(400).json({ error: mCheck.error });

  auth.user.mpesaNumber = mCheck.value;
  saveStore();
  return res.json({ user: sanitizeUser(auth.user) });
});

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

function calcWinAmount(fee, maxPlayers) { return Math.round(fee * maxPlayers * 0.9); }
function getActiveColors(room) { return room.colors.filter((c) => Boolean(room.seats[c])); }
function clearRoomTimers(room) {
  if (room.turnTimer) { clearTimeout(room.turnTimer); room.turnTimer = null; }
  if (room.countdownTimer) { clearTimeout(room.countdownTimer); room.countdownTimer = null; }
}

function createRoom(mode, fee) {
  const roomId = `LD-${++roomCounter}`;
  const colors = mode === 4 ? [...ALL_COLORS] : [...TWO_PLAYER_COLORS];
  const tokens = {};
  colors.forEach((c) => { tokens[c] = [-1, -1, -1, -1]; });
  const room = {
    roomId, mode, fee, winAmount: calcWinAmount(fee, mode), colors,
    seats: {}, playerNames: {}, tokens,
    started: false, gameOver: false, currentTurn: colors[0],
    pendingRoll: null, lastRoll: null, lastRolledBy: null, rollSeq: 0,
    sixStreak: 0, threeSixesSeq: 0, threeSixesBy: null,
    movableIndices: [], turnDeadline: null, countdownDeadline: null,
    startSeq: 0, turnTimer: null, countdownTimer: null,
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
    if (room.started || room.gameOver || room.countdownDeadline) continue;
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

function finishMatchWithWinner(room, winnerColor, reason = 'normal', quitterName = '') {
  if (room.gameOver) return;
  room.gameOver = true;
  clearRoomTimers(room);
  room.turnDeadline = null;
  const winnerSeat = room.seats[winnerColor];
  const winnerName = (winnerSeat && winnerSeat.name) || room.playerNames[winnerColor] || winnerColor;

  for (const color of room.colors) {
    const seat = room.seats[color];
    if (!seat) continue;
    const sock = io.sockets.sockets.get(seat.socketId);
    const user = findUserById(seat.userId);
    socketToRoom.delete(seat.socketId);
    if (sock) {
      sock.leave(room.roomId);
      sock.emit('matchEnded', {
        result: color === winnerColor ? 'win' : 'loss',
        reason, winAmount: room.winAmount, winnerName, quitterName,
        newBalance: user ? Number(user.balance || 0) : 0
      });
    }
  }
  rooms.delete(room.roomId);
  broadcastLobby();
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
    setTimeout(() => finishMatchWithWinner(room, color, 'normal'), 600);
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
  room.countdownTimer = setTimeout(() => {
    room.countdownTimer = null;
    if (!rooms.has(room.roomId) || room.gameOver || room.startSeq !== expectedSeq) return;
    if (getActiveColors(room).length < room.mode) {
      room.countdownDeadline = null; room.started = false; room.sixStreak = 0;
      room.message = 'Waiting for more players...';
      emitRoomState(room); broadcastLobby(); return;
    }
    room.countdownDeadline = null;
    room.started = true;
    room.sixStreak = 0;
    room.currentTurn = room.colors[0];
    room.message = `Match started! ${room.playerNames[room.currentTurn] || room.currentTurn}'s turn (${room.currentTurn}) — roll the dice!`;
    io.to(room.roomId).emit('matchStarted', { roomId: room.roomId, startSeq: room.startSeq });
    resetTurnTimer(room);
    emitRoomState(room);
    broadcastLobby();
  }, COUNTDOWN_DURATION_MS);
}

function removePlayerFromRoom(socketId, isExplicitQuit) {
  const link = socketToRoom.get(socketId);
  if (!link) return;
  const { roomId, color } = link;
  socketToRoom.delete(socketId);
  const room = rooms.get(roomId);
  const sock = io.sockets.sockets.get(socketId);
  if (sock) sock.leave(roomId);
  if (!room) return;

  const seat = room.seats[color];
  const quitterName = (seat && seat.name) || room.playerNames[color] || color;
  const quitterUser = seat ? findUserById(seat.userId) : null;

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
    if (winnerColor) finishMatchWithWinner(room, winnerColor, 'forfeit', quitterName);
    else { clearRoomTimers(room); rooms.delete(roomId); broadcastLobby(); }
    return;
  }

  delete room.seats[color];
  delete room.playerNames[color];
  room.tokens[color] = [-1, -1, -1, -1];
  if (sock && isExplicitQuit) {
    sock.emit('matchEnded', {
      result: 'loss', reason: 'forfeit_partial', winAmount: room.winAmount,
      winnerName: '', quitterName, newBalance: quitterUser ? Number(quitterUser.balance || 0) : 0
    });
  }
  if (room.currentTurn === color) advanceTurn(room, `${quitterName} (${color}) quit the match. Next player's turn!`);
  else { room.message = `${quitterName} (${color}) quit the match. Game continues!`; emitRoomState(room); }
  broadcastLobby();
}

function getAuthenticatedSocketUser(socket) {
  const auth = getUserFromCookieHeader(socket.handshake.headers.cookie);
  return auth ? auth.user : null;
}

function ensureCanPlay(socket) {
  const user = getAuthenticatedSocketUser(socket);
  if (!user) {
    socket.emit('authRequired', { message: 'Please sign in with Google to start playing.' });
    return null;
  }
  if (!user.profileComplete) {
    socket.emit('authRequired', { message: 'Please create your username and password first to start playing.' });
    return null;
  }
  return user;
}

io.on('connection', (socket) => {
  const user = getAuthenticatedSocketUser(socket);
  socket.emit('balanceUpdate', { balance: user ? Number(user.balance || 0) : 0, currency: 'KES' });
  broadcastLobby();

  socket.on('createMatch', ({ mode, fee }) => {
    const authedUser = ensureCanPlay(socket);
    if (!authedUser) return;
    if (socketToRoom.has(socket.id)) { socket.emit('joinError', { message: 'You are already in a match.' }); return; }

    const safeMode = Number(mode) === 4 ? 4 : 2;
    const safeFee = ALLOWED_FEES.has(Number(fee)) ? Number(fee) : 50;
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
  });

  socket.on('joinRoom', ({ roomId }) => {
    const authedUser = ensureCanPlay(socket);
    if (!authedUser) return;
    if (socketToRoom.has(socket.id)) { socket.emit('joinError', { message: 'You are already in a match.' }); return; }

    const room = rooms.get(String(roomId || ''));
    if (!room || room.started || room.gameOver || room.countdownDeadline) {
      socket.emit('joinError', { message: 'That match is no longer available.' }); return;
    }
    if (Object.values(room.seats).some((s) => s.userId === authedUser.id)) {
      socket.emit('joinError', { message: 'Your account is already at this table.' }); return;
    }
    const openColor = room.colors.find((c) => !room.seats[c]);
    if (!openColor) { socket.emit('joinError', { message: 'That table is already full.' }); return; }

    room.seats[openColor] = { socketId: socket.id, userId: authedUser.id, name: authedUser.username };
    room.playerNames[openColor] = authedUser.username;
    socketToRoom.set(socket.id, { roomId: room.roomId, color: openColor });
    socket.join(room.roomId);

    socket.emit('assigned', { color: openColor, roomId: room.roomId, mode: room.mode, fee: room.fee, name: authedUser.username });
    const count = getActiveColors(room).length;
    if (count >= room.mode) startCountdown(room);
    else { room.message = `Waiting for players (${count}/${room.mode})...`; emitRoomState(room); broadcastLobby(); }
  });

  socket.on('rollDice', () => {
    const link = socketToRoom.get(socket.id);
    if (link && rooms.has(link.roomId)) performRoll(rooms.get(link.roomId), link.color, false);
  });

  socket.on('moveToken', (idx) => {
    const link = socketToRoom.get(socket.id);
    if (link && rooms.has(link.roomId)) performMove(rooms.get(link.roomId), link.color, Number(idx), false);
  });

  socket.on('quitGame', () => removePlayerFromRoom(socket.id, true));
  socket.on('disconnect', () => { removePlayerFromRoom(socket.id, false); broadcastLobby(); });
});

server.listen(PORT, () => {
  console.log(`Online Ludo server running on port ${PORT}`);
  if (!GOOGLE_CLIENT_ID) console.log('NOTE: Set GOOGLE_CLIENT_ID to enable Google Direct Sign-In.');
});
