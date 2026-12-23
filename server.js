const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const ALL_COLORS = ['Red', 'Green', 'Yellow', 'Blue'];
const MODE_COLORS = {
  2: ['Red', 'Yellow'], // Opposite corners for fair 1v1
  4: ['Red', 'Green', 'Yellow', 'Blue']
};
const OFFSETS = { Red: 0, Green: 13, Yellow: 26, Blue: 39 };
const ALLOWED_FEES = new Set([10, 20, 40, 50, 80, 250, 500, 1000]);
const DEFAULT_BALANCE = 0; // Placeholder (KES) — will be loaded from Odoo later
const LAST_INDEX = 57; // 0..50 shared track, 51..56 home lane, 57 center star
const SAFE_INDICES = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
const TURN_DURATION_MS = 15000; // 15 seconds
const COUNTDOWN_DURATION_MS = 3000; // 3-second pre-match countdown
const MAX_CONSECUTIVE_SIXES = 3;

const rooms = new Map();          // roomId -> room object
const socketMeta = new Map();     // socketId -> { roomId, color, name }
const socketBalances = new Map(); // socketId -> session balance (KES) until Odoo is connected

function getBalance(socketId) {
  return socketBalances.has(socketId) ? socketBalances.get(socketId) : DEFAULT_BALANCE;
}

function getWinAmount(room) {
  return Math.round(room.fee * room.mode * 0.9);
}

function createEmptyTokens() {
  return {
    Red: [-1, -1, -1, -1],
    Green: [-1, -1, -1, -1],
    Yellow: [-1, -1, -1, -1],
    Blue: [-1, -1, -1, -1]
  };
}

function sendBalance(socket, balance = getBalance(socket.id)) {
  socket.emit('balanceUpdate', { balance, currency: 'KES' });
}

function creditBalance(socketId, amount) {
  const nextBalance = getBalance(socketId) + amount;
  socketBalances.set(socketId, nextBalance);
  const target = io.sockets.sockets.get(socketId);
  if (target) {
    sendBalance(target, nextBalance);
  }
  return nextBalance;
}

function getLobbyStats() {
  let twoPlayerOnline = 0;
  let fourPlayerOnline = 0;
  rooms.forEach((room) => {
    const count = Object.keys(room.players).length;
    if (room.mode === 2) twoPlayerOnline += count;
    if (room.mode === 4) fourPlayerOnline += count;
  });
  return { twoPlayerOnline, fourPlayerOnline };
}

function getOpenMatches() {
  const twoPlayer = [];
  const fourPlayer = [];

  rooms.forEach((room) => {
    const playerList = Object.values(room.players);
    const count = playerList.length;
    if (room.gameOver || room.started || room.countdownDeadline !== null || count === 0 || count >= room.mode) {
      return;
    }

    const entry = {
      roomId: room.id,
      mode: room.mode,
      fee: room.fee,
      winAmount: getWinAmount(room),
      playersCount: count,
      maxPlayers: room.mode,
      spotsLeft: room.mode - count,
      waitingPlayers: playerList.map((p) => ({ name: p.name, color: p.color })),
      inProgress: false
    };

    if (room.mode === 2) twoPlayer.push(entry);
    if (room.mode === 4) fourPlayer.push(entry);
  });

  // Put matches closest to full first, then lowest fee
  const sorter = (a, b) => a.spotsLeft - b.spotsLeft || a.fee - b.fee;
  twoPlayer.sort(sorter);
  fourPlayer.sort(sorter);

  return { twoPlayer, fourPlayer };
}

function broadcastLobbyStats() {
  io.emit('lobbyStats', getLobbyStats());
  io.emit('openMatches', getOpenMatches());
}

function getActiveColors(room) {
  const taken = new Set(Object.values(room.players).map((p) => p.color));
  return room.colors.filter((c) => taken.has(c));
}

function getPlayerNames(room) {
  const names = {};
  Object.values(room.players).forEach((p) => {
    names[p.color] = p.name;
  });
  return names;
}

function nextActiveColor(room, fromColor) {
  const active = new Set(Object.values(room.players).map((p) => p.color));
  const startIdx = room.colors.indexOf(fromColor);
  for (let i = 1; i <= room.colors.length; i++) {
    const candidate = room.colors[(startIdx + i) % room.colors.length];
    if (active.has(candidate)) return candidate;
  }
  return fromColor;
}

function serializeRoom(room) {
  return {
    roomId: room.id,
    mode: room.mode,
    fee: room.fee,
    colors: room.colors,
    tokens: room.tokens,
    currentTurn: room.currentTurn,
    lastRoll: room.lastRoll,
    rollSeq: room.rollSeq,
    lastRolledBy: room.lastRolledBy,
    pendingRoll: room.pendingRoll,
    consecutiveSixes: room.consecutiveSixes,
    movableIndices: room.movableIndices,
    activeColors: getActiveColors(room),
    playerNames: getPlayerNames(room),
    started: room.started,
    startSeq: room.startSeq,
    countdownDeadline: room.countdownDeadline,
    turnDeadline: room.turnDeadline,
    serverTime: Date.now(),
    gameOver: room.gameOver,
    message: room.message
  };
}

function broadcastRoom(room) {
  io.to(room.id).emit('stateUpdate', serializeRoom(room));
}

function clearTurnTimer(room) {
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }
  room.turnDeadline = null;
}

function clearStartCountdown(room) {
  if (room.countdownTimer) {
    clearTimeout(room.countdownTimer);
    room.countdownTimer = null;
  }
  room.countdownDeadline = null;
}

function finishRoomWithWinner(room, winnerSocketId, winnerName, winnerColor, losers, reason) {
  clearTurnTimer(room);
  clearStartCountdown(room);

  room.gameOver = true;
  room.started = false;
  room.pendingRoll = null;
  room.movableIndices = [];
  room.consecutiveSixes = 0;

  const winAmount = getWinAmount(room);
  const winnerBalance = creditBalance(winnerSocketId, winAmount);
  const primaryLoser = losers[0] || null;

  const winnerSocket = io.sockets.sockets.get(winnerSocketId);
  if (winnerSocket) {
    winnerSocket.emit('matchEnded', {
      result: 'win',
      reason,
      roomId: room.id,
      mode: room.mode,
      fee: room.fee,
      winAmount,
      winnerName,
      winnerColor,
      quitterName: reason === 'forfeit' && primaryLoser ? primaryLoser.name : null,
      quitterColor: reason === 'forfeit' && primaryLoser ? primaryLoser.color : null,
      newBalance: winnerBalance
    });
  }

  losers.forEach((loser) => {
    const loserSocket = io.sockets.sockets.get(loser.socketId);
    if (loserSocket) {
      loserSocket.emit('matchEnded', {
        result: 'loss',
        reason,
        roomId: room.id,
        mode: room.mode,
        fee: room.fee,
        winAmount,
        winnerName,
        winnerColor,
        quitterName: reason === 'forfeit' ? loser.name : null,
        quitterColor: reason === 'forfeit' ? loser.color : null,
        newBalance: getBalance(loser.socketId)
      });
    }
  });

  // Kick all remaining sockets out of the room and delete it
  Object.keys(room.players).forEach((sId) => {
    const s = io.sockets.sockets.get(sId);
    if (s) s.leave(room.id);
    socketMeta.delete(sId);
  });

  rooms.delete(room.id);
  broadcastLobbyStats();
}

function startMatchCountdown(room) {
  clearTurnTimer(room);
  clearStartCountdown(room);

  room.started = false;
  room.pendingRoll = null;
  room.movableIndices = [];
  room.consecutiveSixes = 0;
  room.startSeq += 1;
  const seq = room.startSeq;

  const active = getActiveColors(room);
  if (!active.includes(room.currentTurn)) {
    room.currentTurn = active[0] || room.colors[0];
  }

  room.countdownDeadline = Date.now() + COUNTDOWN_DURATION_MS;
  room.message = 'Table full! Game starting in 3...';

  broadcastRoom(room);
  broadcastLobbyStats();

  room.countdownTimer = setTimeout(() => {
    room.countdownTimer = null;
    if (!rooms.has(room.id) || room.startSeq !== seq) return;

    const currentActive = getActiveColors(room);
    if (room.gameOver || currentActive.length < room.mode) {
      room.countdownDeadline = null;
      if (!room.gameOver) {
        room.message = `Waiting for players (${currentActive.length}/${room.mode})...`;
      }
      broadcastRoom(room);
      broadcastLobbyStats();
      return;
    }

    room.countdownDeadline = null;
    room.started = true;
    if (!currentActive.includes(room.currentTurn)) {
      room.currentTurn = currentActive[0] || room.colors[0];
    }
    room.message = `GO! Turn: ${room.currentTurn} (Tap the dice)`;

    io.to(room.id).emit('matchStarted', { roomId: room.id, startSeq: seq });
    startTurnTimer(room);
    broadcastRoom(room);
    broadcastLobbyStats();
  }, COUNTDOWN_DURATION_MS);
}

// Always creates a fresh waiting room — never auto-pairs with another waiting player
function createNewRoom(mode, fee) {
  let id;
  do {
    const shortCode = crypto.randomBytes(2).toString('hex').toUpperCase();
    id = `${mode}P-${shortCode}`;
  } while (rooms.has(id));

  const colors = MODE_COLORS[mode];

  const room = {
    id,
    mode,
    fee,
    colors,
    players: {},
    tokens: createEmptyTokens(),
    currentTurn: colors[0],
    lastRoll: '-',
    rollSeq: 0,
    lastRolledBy: null,
    pendingRoll: null,
    consecutiveSixes: 0,
    movableIndices: [],
    started: false,
    startSeq: 0,
    countdownDeadline: null,
    countdownTimer: null,
    turnDeadline: null,
    gameOver: false,
    message: `Waiting for players (0/${mode})...`,
    turnTimer: null
  };

  rooms.set(id, room);
  return room;
}

function addPlayerToRoom(socket, room, name) {
  const taken = new Set(Object.values(room.players).map((p) => p.color));
  const openColor = room.colors.find((c) => !taken.has(c));
  if (!openColor) return false;

  room.players[socket.id] = { color: openColor, name };
  socketMeta.set(socket.id, { roomId: room.id, color: openColor, name });
  socket.join(room.id);

  const active = getActiveColors(room);
  if (!active.includes(room.currentTurn)) {
    room.currentTurn = openColor;
    room.pendingRoll = null;
    room.movableIndices = [];
    room.consecutiveSixes = 0;
  }

  socket.emit('assigned', {
    color: openColor,
    roomId: room.id,
    mode: room.mode,
    fee: room.fee,
    name
  });

  if (active.length === room.mode && !room.started && !room.gameOver) {
    startMatchCountdown(room);
  } else {
    if (active.length < room.mode && !room.started && !room.gameOver) {
      clearStartCountdown(room);
      clearTurnTimer(room);
      room.consecutiveSixes = 0;
      room.message =
        room.mode === 2
          ? `Waiting for opponent to join (${active.length}/2)...`
          : `Waiting for players (${active.length}/4)...`;
    }
    broadcastRoom(room);
    broadcastLobbyStats();
  }

  return true;
}

function toGlobalIndex(color, pos) {
  if (pos < 0 || pos > 50) return null;
  return (pos + OFFSETS[color]) % 52;
}

function getMovableTokens(room, color, roll) {
  const list = [];
  room.tokens[color].forEach((pos, idx) => {
    if (pos === -1 && roll === 6) list.push(idx);
    else if (pos >= 0 && pos + roll <= LAST_INDEX) list.push(idx);
  });
  return list;
}

function pickFrontToken(room, color, movable) {
  let bestIdx = movable[0];
  let bestPos = room.tokens[color][bestIdx];
  for (let i = 1; i < movable.length; i++) {
    const idx = movable[i];
    const pos = room.tokens[color][idx];
    if (pos > bestPos) {
      bestPos = pos;
      bestIdx = idx;
    }
  }
  return bestIdx;
}

function skipTurnForThreeSixes(room, color, isAuto = false) {
  room.consecutiveSixes = 0;
  room.pendingRoll = null;
  room.movableIndices = [];
  const next = nextActiveColor(room, color);
  room.currentTurn = next;
  room.message = isAuto
    ? `Time up! Auto (6): ${color} rolled three 6s in a row! Turn skipped. Turn: ${next}`
    : `${color} rolled 6 three times in a row! Turn skipped. Turn: ${next}`;
  startTurnTimer(room);
  broadcastRoom(room);
}

function performMove(room, color, tokenIndex, isAuto = false) {
  const roll = room.pendingRoll;
  const currentPos = room.tokens[color][tokenIndex];
  const newPos = currentPos === -1 ? 0 : currentPos + roll;
  room.tokens[color][tokenIndex] = newPos;

  // Check captures across active opponents in this room outside safe squares
  const capturedColors = [];
  const myGlobal = toGlobalIndex(color, newPos);

  if (myGlobal !== null && !SAFE_INDICES.has(myGlobal)) {
    room.colors.forEach((other) => {
      if (other === color) return;
      room.tokens[other].forEach((oppPos, j) => {
        if (toGlobalIndex(other, oppPos) === myGlobal) {
          room.tokens[other][j] = -1;
          if (!capturedColors.includes(other)) capturedColors.push(other);
        }
      });
    });
  }

  room.pendingRoll = null;
  room.movableIndices = [];

  const prefix = isAuto ? `Time up! Auto (${roll}): ` : '';

  if (room.tokens[color].every((p) => p === LAST_INDEX)) {
    const entries = Object.entries(room.players);
    const winnerEntry = entries.find(([, p]) => p.color === color);
    if (winnerEntry) {
      const [winnerSocketId, winnerInfo] = winnerEntry;
      const losers = entries
        .filter(([sId]) => sId !== winnerSocketId)
        .map(([sId, info]) => ({ socketId: sId, name: info.name, color: info.color }));
      finishRoomWithWinner(room, winnerSocketId, winnerInfo.name, winnerInfo.color, losers, 'finished');
    } else {
      room.gameOver = true;
      room.consecutiveSixes = 0;
      room.message = isAuto ? `${prefix}${color} WINS! ★` : `${color} WINS! ★`;
      clearTurnTimer(room);
      clearStartCountdown(room);
      broadcastRoom(room);
      broadcastLobbyStats();
    }
    return;
  }

  const reachedHome = newPos === LAST_INDEX;
  const bonusTurn = roll === 6 || capturedColors.length > 0 || reachedHome;
  const moveNote = currentPos === -1 ? 'moved out' : 'moved front token';

  if (bonusTurn) {
    const sixCount = room.consecutiveSixes;
    const isDangerSix = roll === 6 && sixCount === MAX_CONSECUTIVE_SIXES - 1;
    const sixNote =
      roll === 6
        ? isDangerSix
          ? ` (${sixCount}/${MAX_CONSECUTIVE_SIXES} sixes — next 6 skips turn!)`
          : ` (${sixCount}/${MAX_CONSECUTIVE_SIXES} sixes)`
        : '';

    if (capturedColors.length > 0) {
      room.message = `${prefix}${color} captured ${capturedColors.join(' & ')}!${sixNote} Roll again!`;
    } else if (reachedHome) {
      room.message = `${prefix}${color} got a token home!${sixNote} Roll again!`;
    } else {
      const prompt = isDangerSix ? 'next 6 skips turn — roll again!' : 'roll again!';
      room.message = isAuto
        ? `${prefix}${color} ${moveNote} (${sixCount}/${MAX_CONSECUTIVE_SIXES}) — ${prompt}`
        : `${color} rolled 6 (${sixCount}/${MAX_CONSECUTIVE_SIXES})! ${prompt.charAt(0).toUpperCase() + prompt.slice(1)}`;
    }
  } else {
    room.consecutiveSixes = 0;
    const next = nextActiveColor(room, color);
    room.currentTurn = next;
    room.message = isAuto
      ? `${prefix}${color} ${moveNote}. Turn: ${next}`
      : `Turn: ${next} (Tap the dice)`;
  }

  startTurnTimer(room);
  broadcastRoom(room);
}

function startTurnTimer(room) {
  clearTurnTimer(room);
  const active = getActiveColors(room);
  if (room.gameOver || !room.started || room.countdownDeadline !== null || active.length < 2) {
    return;
  }

  room.turnDeadline = Date.now() + TURN_DURATION_MS;
  room.turnTimer = setTimeout(() => {
    room.turnTimer = null;
    if (!rooms.has(room.id) || room.gameOver || !room.started || getActiveColors(room).length < 2) {
      room.turnDeadline = null;
      if (rooms.has(room.id)) broadcastRoom(room);
      return;
    }

    const timedOut = room.currentTurn;

    // Case 1: Already rolled, auto-play the front glowing token
    if (room.pendingRoll !== null) {
      if (room.movableIndices.length > 0) {
        const bestIdx = pickFrontToken(room, timedOut, room.movableIndices);
        performMove(room, timedOut, bestIdx, true);
      } else {
        room.consecutiveSixes = 0;
        const next = nextActiveColor(room, timedOut);
        room.currentTurn = next;
        room.pendingRoll = null;
        room.movableIndices = [];
        room.message = `Time up! ${timedOut} had no moves. Turn: ${next}`;
        startTurnTimer(room);
        broadcastRoom(room);
      }
      return;
    }

    // Case 2: Never rolled, auto-roll and check the three-sixes rule
    const roll = crypto.randomInt(1, 7);
    room.lastRoll = roll;
    room.rollSeq += 1;
    room.lastRolledBy = timedOut;

    if (roll === 6) {
      room.consecutiveSixes += 1;
      if (room.consecutiveSixes >= MAX_CONSECUTIVE_SIXES) {
        skipTurnForThreeSixes(room, timedOut, true);
        return;
      }
    } else {
      room.consecutiveSixes = 0;
    }

    const movable = getMovableTokens(room, timedOut, roll);

    if (movable.length === 0) {
      room.pendingRoll = null;
      room.movableIndices = [];
      if (roll === 6) {
        const prompt =
          room.consecutiveSixes === MAX_CONSECUTIVE_SIXES - 1
            ? 'next 6 skips turn — roll again!'
            : 'roll again!';
        room.message = `Time up! Auto (6): ${timedOut} had no moves (${room.consecutiveSixes}/${MAX_CONSECUTIVE_SIXES}) — ${prompt}`;
      } else {
        room.consecutiveSixes = 0;
        const next = nextActiveColor(room, timedOut);
        room.currentTurn = next;
        room.message = `Time up! Auto (${roll}): ${timedOut} had no moves. Turn: ${next}`;
      }
      startTurnTimer(room);
      broadcastRoom(room);
      return;
    }

    room.pendingRoll = roll;
    room.movableIndices = movable;
    const bestIdx = pickFrontToken(room, timedOut, movable);
    performMove(room, timedOut, bestIdx, true);
  }, TURN_DURATION_MS);
}

function leaveCurrentRoom(socket) {
  const meta = socketMeta.get(socket.id);
  if (!meta) return;

  socketMeta.delete(socket.id);
  socket.leave(meta.roomId);

  const room = rooms.get(meta.roomId);
  if (!room) {
    broadcastLobbyStats();
    return;
  }

  const leavingColor = meta.color;
  delete room.players[socket.id];

  const remaining = getActiveColors(room);
  if (remaining.length === 0) {
    clearStartCountdown(room);
    clearTurnTimer(room);
    rooms.delete(room.id);
  } else if (!room.started) {
    // Player left before match began (including during the 3-second countdown)
    clearStartCountdown(room);
    clearTurnTimer(room);
    room.consecutiveSixes = 0;
    if (!room.gameOver) {
      room.message =
        room.mode === 2
          ? `${leavingColor} left. Waiting for opponent to join (${remaining.length}/2)...`
          : `${leavingColor} left. Waiting for players (${remaining.length}/4)...`;
    }
    broadcastRoom(room);
  } else {
    // Match was already running
    if (remaining.length < 2) {
      clearTurnTimer(room);
      clearStartCountdown(room);
      room.started = false;
      room.tokens = createEmptyTokens();
      room.lastRoll = '-';
      room.lastRolledBy = null;
      room.pendingRoll = null;
      room.movableIndices = [];
      room.consecutiveSixes = 0;
      if (!room.gameOver) {
        room.message =
          room.mode === 2
            ? `${leavingColor} left. Waiting for opponent to join (${remaining.length}/2)...`
            : `${leavingColor} left. Waiting for players (${remaining.length}/4)...`;
      }
    } else if (!room.gameOver && leavingColor === room.currentTurn) {
      room.consecutiveSixes = 0;
      const next = nextActiveColor(room, leavingColor);
      room.currentTurn = next;
      room.pendingRoll = null;
      room.movableIndices = [];
      room.message = `${leavingColor} left. Turn: ${next} (Tap the dice)`;
      startTurnTimer(room);
    }
    broadcastRoom(room);
  }

  broadcastLobbyStats();
}

function handleQuitGame(socket) {
  const meta = socketMeta.get(socket.id);
  if (!meta) return;

  const room = rooms.get(meta.roomId);
  if (!room) {
    socketMeta.delete(socket.id);
    socket.emit('leftRoom');
    broadcastLobbyStats();
    return;
  }

  if (room.started && !room.gameOver) {
    const entries = Object.entries(room.players);
    const others = entries.filter(([sId]) => sId !== socket.id);

    if (others.length === 1) {
      const [winnerSocketId, winnerInfo] = others[0];
      const losers = [{ socketId: socket.id, name: meta.name, color: meta.color }];
      finishRoomWithWinner(room, winnerSocketId, winnerInfo.name, winnerInfo.color, losers, 'forfeit');
      return;
    }

    if (others.length >= 2) {
      // 4-player match with 3+ active players: quitter loses & leaves, others continue
      const leavingColor = meta.color;
      const leavingName = meta.name;
      delete room.players[socket.id];
      socketMeta.delete(socket.id);
      socket.leave(room.id);

      socket.emit('matchEnded', {
        result: 'loss',
        reason: 'forfeit_partial',
        roomId: room.id,
        mode: room.mode,
        fee: room.fee,
        winAmount: getWinAmount(room),
        winnerName: null,
        winnerColor: null,
        quitterName: leavingName,
        quitterColor: leavingColor,
        newBalance: getBalance(socket.id)
      });

      if (leavingColor === room.currentTurn) {
        room.consecutiveSixes = 0;
        const next = nextActiveColor(room, leavingColor);
        room.currentTurn = next;
        room.pendingRoll = null;
        room.movableIndices = [];
        room.message = `${leavingColor} (${leavingName}) quit the match. Turn: ${next} (Tap the dice)`;
        startTurnTimer(room);
      } else {
        room.message = `${leavingColor} (${leavingName}) quit the match.`;
      }
      broadcastRoom(room);
      broadcastLobbyStats();
      return;
    }
  }

  // Waiting room, 3-second countdown, or alone in room — return cleanly with no forfeit
  leaveCurrentRoom(socket);
  socket.emit('leftRoom');
}

function handleCreateMatch(socket, payload) {
  leaveCurrentRoom(socket);

  const mode = Number(payload && payload.mode) === 4 ? 4 : 2;
  const rawFee = Number(payload && payload.fee);
  const fee = ALLOWED_FEES.has(rawFee) ? rawFee : 50;
  const name = String((payload && payload.name) || '').trim().slice(0, 18) || 'Player';

  const room = createNewRoom(mode, fee);
  addPlayerToRoom(socket, room, name);
}

io.on('connection', (socket) => {
  socketBalances.set(socket.id, DEFAULT_BALANCE);
  sendBalance(socket, DEFAULT_BALANCE);
  socket.emit('lobbyStats', getLobbyStats());
  socket.emit('openMatches', getOpenMatches());

  socket.on('createMatch', (payload) => handleCreateMatch(socket, payload));
  socket.on('joinGame', (payload) => handleCreateMatch(socket, payload));

  socket.on('joinRoom', (payload) => {
    const roomId = String((payload && payload.roomId) || '').trim();
    const name = String((payload && payload.name) || '').trim().slice(0, 18) || 'Player';
    const room = rooms.get(roomId);

    if (!room || room.gameOver || room.started || room.countdownDeadline !== null) {
      socket.emit('joinError', { message: 'That match is no longer available.' });
      socket.emit('openMatches', getOpenMatches());
      return;
    }

    const currentMeta = socketMeta.get(socket.id);
    if (currentMeta && currentMeta.roomId === room.id) return;

    if (Object.keys(room.players).length >= room.mode) {
      socket.emit('joinError', { message: 'That match is already full.' });
      socket.emit('openMatches', getOpenMatches());
      return;
    }

    leaveCurrentRoom(socket);
    if (!addPlayerToRoom(socket, room, name)) {
      socket.emit('joinError', { message: 'Could not join that match.' });
      socket.emit('openMatches', getOpenMatches());
    }
  });

  socket.on('rollDice', () => {
    const meta = socketMeta.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomId);
    if (!room) return;

    const color = meta.color;
    if (
      room.gameOver ||
      !room.started ||
      room.countdownDeadline !== null ||
      color !== room.currentTurn ||
      room.pendingRoll !== null ||
      getActiveColors(room).length < 2
    ) {
      return;
    }

    const roll = crypto.randomInt(1, 7);
    room.lastRoll = roll;
    room.rollSeq += 1;
    room.lastRolledBy = color;

    if (roll === 6) {
      room.consecutiveSixes += 1;
      if (room.consecutiveSixes >= MAX_CONSECUTIVE_SIXES) {
        skipTurnForThreeSixes(room, color, false);
        return;
      }
    } else {
      room.consecutiveSixes = 0;
    }

    const movable = getMovableTokens(room, color, roll);

    if (movable.length === 0) {
      room.pendingRoll = null;
      room.movableIndices = [];
      if (roll === 6) {
        const prompt =
          room.consecutiveSixes === MAX_CONSECUTIVE_SIXES - 1
            ? 'next 6 skips turn — roll again!'
            : 'roll again!';
        room.message = `${color} rolled 6 (${room.consecutiveSixes}/${MAX_CONSECUTIVE_SIXES}, no moves) — ${prompt}`;
      } else {
        room.consecutiveSixes = 0;
        const next = nextActiveColor(room, color);
        room.currentTurn = next;
        room.message = `${color} rolled ${roll} (no moves). Turn: ${next}`;
      }
    } else {
      room.pendingRoll = roll;
      room.movableIndices = movable;
      room.message =
        roll === 6
          ? `${color} rolled 6 (${room.consecutiveSixes}/${MAX_CONSECUTIVE_SIXES}) — tap a glowing token!`
          : `${color} rolled ${roll} — tap a glowing token!`;
    }

    startTurnTimer(room);
    broadcastRoom(room);
  });

  socket.on('moveToken', (tokenIndex) => {
    const meta = socketMeta.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomId);
    if (!room) return;

    const color = meta.color;
    if (
      room.gameOver ||
      !room.started ||
      room.countdownDeadline !== null ||
      color !== room.currentTurn ||
      room.pendingRoll === null ||
      !Number.isInteger(tokenIndex) ||
      !room.movableIndices.includes(tokenIndex)
    ) {
      return;
    }

    performMove(room, color, tokenIndex, false);
  });

  socket.on('quitGame', () => {
    handleQuitGame(socket);
  });

  socket.on('leaveRoom', () => {
    leaveCurrentRoom(socket);
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket);
    socketBalances.delete(socket.id);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Ludo server is running on port ${PORT}`);
});
