const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const ALLOWED_FEES = [10, 20, 40, 50, 80, 250, 500, 1000];
const COMMISSION_RATE = 0.1; // 10% platform commission (winner takes 90%)
const TURN_DURATION_MS = 15000;
const COUNTDOWN_MS = 3000;
const LAST_INDEX = 57;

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
  Red: [
    ...mainPath.slice(0, 51),
    [7,1],[7,2],[7,3],[7,4],[7,5],[7,6],[7,7]
  ],
  Green: [
    ...mainPath.slice(13),
    ...mainPath.slice(0, 12),
    [1,7],[2,7],[3,7],[4,7],[5,7],[6,7],[7,7]
  ],
  Yellow: [
    ...mainPath.slice(26),
    ...mainPath.slice(0, 25),
    [7,13],[7,12],[7,11],[7,10],[7,9],[7,8],[7,7]
  ],
  Blue: [
    ...mainPath.slice(39),
    ...mainPath.slice(0, 38),
    [13,7],[12,7],[11,7],[10,7],[9,7],[8,7],[7,7]
  ]
};

const SAFE_SQUARES = new Set([
  '6-1', '1-8', '8-13', '13-6',
  '2-6', '6-12', '12-8', '8-2'
]);

const rooms = new Map();
const socketMeta = new Map(); // socket.id -> { roomId, color, name }
const balances = new Map();   // socket.id -> number (in-memory until wallet integration)

function sanitizeName(raw) {
  const cleaned = String(raw || '').trim().slice(0, 18);
  return cleaned || 'Player';
}

function getWinAmount(fee, mode) {
  return Math.round(fee * mode * (1 - COMMISSION_RATE));
}

function generateRoomId() {
  let id;
  do {
    id = `LUDO-${Math.floor(1000 + Math.random() * 9000)}`;
  } while (rooms.has(id));
  return id;
}

function getTotalOnline() {
  if (io.sockets && io.sockets.sockets instanceof Map) {
    return io.sockets.sockets.size;
  }
  if (io.engine && typeof io.engine.clientsCount === 'number') {
    return io.engine.clientsCount;
  }
  return 0;
}

function getActiveColors(room) {
  return room.colors.filter((color) => Boolean(room.players[color]));
}

function getPlayerName(room, color) {
  return (room.players[color] && room.players[color].name) || color;
}

function getPlayerNamesMap(room) {
  const names = {};
  room.colors.forEach((color) => {
    if (room.players[color]) {
      names[color] = room.players[color].name;
    }
  });
  return names;
}

function getMovableIndices(room, color, roll) {
  const list = room.tokens[color] || [];
  const movable = [];
  list.forEach((pos, idx) => {
    if (pos === -1) {
      if (roll === 6) movable.push(idx);
    } else if (pos >= 0 && pos < LAST_INDEX && pos + roll <= LAST_INDEX) {
      movable.push(idx);
    }
  });
  return movable;
}

function clearRoomTimers(room) {
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }
  if (room.countdownTimer) {
    clearTimeout(room.countdownTimer);
    room.countdownTimer = null;
  }
}

function broadcastLobbyStats() {
  let twoPlayerOnline = 0;
  let fourPlayerOnline = 0;

  for (const room of rooms.values()) {
    const count = getActiveColors(room).length;
    if (room.mode === 2) twoPlayerOnline += count;
    else if (room.mode === 4) fourPlayerOnline += count;
  }

  io.emit('lobbyStats', {
    totalOnline: getTotalOnline(),
    twoPlayerOnline,
    fourPlayerOnline
  });
}

function broadcastOpenMatches() {
  const twoPlayer = [];
  const fourPlayer = [];

  for (const room of rooms.values()) {
    const active = getActiveColors(room);
    if (
      room.started ||
      room.countdownDeadline ||
      room.gameOver ||
      active.length === 0 ||
      active.length >= room.mode
    ) {
      continue;
    }

    const entry = {
      roomId: room.roomId,
      fee: room.fee,
      winAmount: room.winAmount,
      playersCount: active.length,
      maxPlayers: room.mode,
      waitingPlayers: active.map((color) => ({
        color,
        name: getPlayerName(room, color)
      }))
    };

    if (room.mode === 2) twoPlayer.push(entry);
    else fourPlayer.push(entry);
  }

  io.emit('openMatches', { twoPlayer, fourPlayer });
}

function buildStatePayload(room) {
  return {
    roomId: room.roomId,
    colors: room.colors,
    activeColors: getActiveColors(room),
    playerNames: getPlayerNamesMap(room),
    tokens: room.tokens,
    started: room.started,
    gameOver: room.gameOver,
    currentTurn: room.currentTurn,
    pendingRoll: room.pendingRoll,
    movableIndices: room.movableIndices,
    lastRoll: room.lastRoll,
    lastRolledBy: room.lastRolledBy,
    rollSeq: room.rollSeq,
    countdownDeadline: room.countdownDeadline,
    startSeq: room.startSeq,
    turnDeadline: room.turnDeadline,
    serverTime: Date.now(),
    message: room.message
  };
}

function emitState(room) {
  io.to(room.roomId).emit('stateUpdate', buildStatePayload(room));
}

function scheduleTurnTimer(room) {
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }

  if (
    !room.started ||
    room.gameOver ||
    room.countdownDeadline ||
    getActiveColors(room).length < 2
  ) {
    room.turnDeadline = null;
    room.consecutiveSixes = 0;
    return;
  }

  room.turnDeadline = Date.now() + TURN_DURATION_MS;
  room.turnTimer = setTimeout(() => {
    handleTurnTimeout(room.roomId);
  }, TURN_DURATION_MS);
}

function advanceTurn(room, note = '') {
  room.consecutiveSixes = 0;
  room.pendingRoll = null;
  room.movableIndices = [];

  const active = getActiveColors(room);
  if (active.length < 2) {
    room.turnDeadline = null;
    if (room.turnTimer) {
      clearTimeout(room.turnTimer);
      room.turnTimer = null;
    }
    return;
  }

  const startIdx = Math.max(0, room.colors.indexOf(room.currentTurn));
  let nextColor = active[0];
  for (let step = 1; step <= room.colors.length; step++) {
    const candidate = room.colors[(startIdx + step) % room.colors.length];
    if (room.players[candidate]) {
      nextColor = candidate;
      break;
    }
  }

  room.currentTurn = nextColor;
  const nextName = getPlayerName(room, nextColor);
  room.message = note
    ? `${note} ${nextName} (${nextColor}) to roll.`
    : `${nextName} (${nextColor}) to roll!`;

  scheduleTurnTimer(room);
}

function handleTurnTimeout(roomId) {
  const room = rooms.get(roomId);
  if (!room || !room.started || room.gameOver || room.countdownDeadline) return;
  if (getActiveColors(room).length < 2) {
    room.consecutiveSixes = 0;
    return;
  }

  const color = room.currentTurn;
  if (!color || !room.players[color]) {
    advanceTurn(room);
    emitState(room);
    return;
  }

  if (room.pendingRoll === null) {
    performRoll(room, color, true);
    return;
  }

  if (room.movableIndices.length > 0) {
    // Auto-move the front-most valid token
    let bestIdx = room.movableIndices[0];
    let bestPos = room.tokens[color][bestIdx];
    for (const idx of room.movableIndices) {
      const pos = room.tokens[color][idx];
      if (pos > bestPos) {
        bestPos = pos;
        bestIdx = idx;
      }
    }
    performMove(room, color, bestIdx, true);
    return;
  }

  advanceTurn(room, 'Time up.');
  emitState(room);
}

function finishMatchWithWinner(room, winnerColor, reason, quitterName = null) {
  room.gameOver = true;
  room.turnDeadline = null;
  room.consecutiveSixes = 0;
  clearRoomTimers(room);

  const winnerPlayer = room.players[winnerColor];
  const winnerName = winnerPlayer ? winnerPlayer.name : winnerColor;

  if (winnerPlayer) {
    const prevBal = balances.get(winnerPlayer.id) || 0;
    balances.set(winnerPlayer.id, prevBal + room.winAmount);
  }

  room.colors.forEach((color) => {
    const player = room.players[color];
    if (!player) return;

    const targetSocket = io.sockets.sockets.get(player.id);
    const newBalance = balances.get(player.id) || 0;

    if (targetSocket) {
      if (color === winnerColor) {
        targetSocket.emit('matchEnded', {
          result: 'win',
          reason,
          winAmount: room.winAmount,
          winnerName,
          quitterName,
          newBalance
        });
      } else {
        targetSocket.emit('matchEnded', {
          result: 'loss',
          reason,
          winAmount: room.winAmount,
          winnerName,
          newBalance
        });
      }
      targetSocket.leave(room.roomId);
    }

    const meta = socketMeta.get(player.id);
    if (meta && meta.roomId === room.roomId) {
      socketMeta.set(player.id, { roomId: null, color: null, name: meta.name });
    }
  });

  rooms.delete(room.roomId);
  broadcastOpenMatches();
  broadcastLobbyStats();
}

function performRoll(room, color, isAuto = false) {
  const roll = Math.floor(Math.random() * 6) + 1;
  room.rollSeq += 1;
  room.lastRoll = roll;
  room.lastRolledBy = color;

  const name = getPlayerName(room, color);
  const prefix = isAuto
    ? `${name} (${color}) auto-rolled ${roll}`
    : `${name} (${color}) rolled ${roll}`;

  if (roll === 6) {
    room.consecutiveSixes += 1;
    if (room.consecutiveSixes >= 3) {
      advanceTurn(room, `${prefix} — three 6s in a row! Turn skipped.`);
      emitState(room);
      return;
    }
  } else {
    room.consecutiveSixes = 0;
  }

  const movable = getMovableIndices(room, color, roll);
  if (movable.length === 0) {
    advanceTurn(room, `${prefix}. No valid moves.`);
  } else {
    room.pendingRoll = roll;
    room.movableIndices = movable;
    room.message = `${prefix}. Choose a token to move!`;
    scheduleTurnTimer(room);
  }

  emitState(room);
}

function performMove(room, color, idx, isAuto = false) {
  const roll = room.pendingRoll;
  const prevPos = room.tokens[color][idx];
  const newPos = prevPos === -1 ? 0 : prevPos + roll;
  room.tokens[color][idx] = newPos;

  let capturedCount = 0;
  if (newPos >= 0 && newPos <= 50) {
    const [tr, tc] = PATHS[color][newPos];
    const key = `${tr}-${tc}`;
    if (!SAFE_SQUARES.has(key)) {
      room.colors.forEach((oppColor) => {
        if (oppColor === color) return;
        const oppList = room.tokens[oppColor];
        for (let i = 0; i < oppList.length; i++) {
          const op = oppList[i];
          if (op >= 0 && op <= 50) {
            const [or, oc] = PATHS[oppColor][op];
            if (or === tr && oc === tc) {
              oppList[i] = -1;
              capturedCount += 1;
            }
          }
        }
      });
    }
  }

  if (room.tokens[color].every((pos) => pos === LAST_INDEX)) {
    finishMatchWithWinner(room, color, 'home');
    return;
  }

  const name = getPlayerName(room, color);
  const actionText = isAuto
    ? `${name} (${color}) auto-moved.`
    : `${name} (${color}) moved.`;
  const capText = capturedCount > 0 ? ' Captured!' : '';
  const homeText = newPos === LAST_INDEX ? ' Token reached home!' : '';

  room.pendingRoll = null;
  room.movableIndices = [];

  if (roll === 6) {
    room.message = `${actionText}${capText}${homeText} Bonus roll — tap dice!`;
    scheduleTurnTimer(room);
  } else {
    advanceTurn(room, `${actionText}${capText}${homeText}`);
  }

  emitState(room);
}

function startCountdownIfFull(room) {
  if (room.started || room.countdownDeadline || room.gameOver) return;
  if (getActiveColors(room).length !== room.mode) return;

  room.startSeq += 1;
  room.countdownDeadline = Date.now() + COUNTDOWN_MS;
  room.turnDeadline = null;
  room.message = 'Table full! Game starting in 3...';

  broadcastOpenMatches();
  emitState(room);

  room.countdownTimer = setTimeout(() => {
    room.countdownTimer = null;
    if (!rooms.has(room.roomId) || getActiveColors(room).length !== room.mode) return;

    room.countdownDeadline = null;
    room.started = true;
    room.currentTurn = room.colors[0];
    room.consecutiveSixes = 0;
    room.pendingRoll = null;
    room.movableIndices = [];
    room.message = `${getPlayerName(room, room.currentTurn)} (${room.currentTurn}) to roll!`;

    scheduleTurnTimer(room);
    io.to(room.roomId).emit('matchStarted', {
      roomId: room.roomId,
      startSeq: room.startSeq
    });
    emitState(room);
  }, COUNTDOWN_MS);
}

function leaveCurrentRoom(socket, isDisconnect = false) {
  const meta = socketMeta.get(socket.id);
  if (!meta || !meta.roomId) return;

  const room = rooms.get(meta.roomId);
  const leavingColor = meta.color;
  const leavingName = meta.name || leavingColor;

  socketMeta.set(socket.id, { roomId: null, color: null, name: leavingName });
  socket.leave(meta.roomId);

  if (!room) return;

  delete room.players[leavingColor];

  if (!room.started) {
    if (room.countdownTimer) {
      clearTimeout(room.countdownTimer);
      room.countdownTimer = null;
    }
    room.countdownDeadline = null;
    room.consecutiveSixes = 0;

    if (!isDisconnect) {
      socket.emit('leftRoom');
    }

    if (getActiveColors(room).length === 0) {
      clearRoomTimers(room);
      rooms.delete(room.roomId);
    } else {
      room.message = 'Waiting for more players...';
      emitState(room);
    }

    broadcastOpenMatches();
    broadcastLobbyStats();
    return;
  }

  if (!room.gameOver) {
    const remaining = getActiveColors(room);

    if (remaining.length === 1) {
      if (!isDisconnect) {
        const winnerName = getPlayerName(room, remaining[0]);
        socket.emit('matchEnded', {
          result: 'loss',
          reason: 'forfeit',
          winnerName,
          winAmount: room.winAmount,
          newBalance: balances.get(socket.id) || 0
        });
      }
      finishMatchWithWinner(room, remaining[0], 'forfeit', leavingName);
      return;
    }

    if (remaining.length === 0) {
      clearRoomTimers(room);
      rooms.delete(room.roomId);
      broadcastOpenMatches();
      broadcastLobbyStats();
      return;
    }

    // 4-player match with 2+ players still playing
    room.tokens[leavingColor] = [-1, -1, -1, -1];
    if (!isDisconnect) {
      socket.emit('matchEnded', {
        result: 'loss',
        reason: 'forfeit_partial',
        winAmount: room.winAmount,
        newBalance: balances.get(socket.id) || 0
      });
    }

    if (room.currentTurn === leavingColor) {
      advanceTurn(room, `${leavingName} (${leavingColor}) left the match.`);
    } else {
      room.message = `${leavingName} (${leavingColor}) left the match.`;
    }

    emitState(room);
    broadcastLobbyStats();
  }
}

io.on('connection', (socket) => {
  balances.set(socket.id, 0);
  socketMeta.set(socket.id, { roomId: null, color: null, name: 'Player' });

  socket.emit('balanceUpdate', { balance: 0, currency: 'KES' });
  broadcastLobbyStats();
  broadcastOpenMatches();

  socket.on('createMatch', ({ mode, fee, name } = {}) => {
    const validMode = Number(mode) === 4 ? 4 : 2;
    const validFee = Number(fee);
    if (!ALLOWED_FEES.includes(validFee)) {
      socket.emit('joinError', { message: 'Invalid match fee selected.' });
      return;
    }

    const currentMeta = socketMeta.get(socket.id);
    if (currentMeta && currentMeta.roomId) {
      const existing = rooms.get(currentMeta.roomId);
      if (existing && existing.started && !existing.gameOver) {
        socket.emit('joinError', { message: 'Finish or quit your active match first.' });
        return;
      }
      leaveCurrentRoom(socket, true);
    }

    const playerName = sanitizeName(name);
    const colors = validMode === 4 ? ['Red', 'Green', 'Yellow', 'Blue'] : ['Red', 'Yellow'];
    const roomId = generateRoomId();
    const tokens = {};
    colors.forEach((c) => {
      tokens[c] = [-1, -1, -1, -1];
    });

    const room = {
      roomId,
      mode: validMode,
      fee: validFee,
      winAmount: getWinAmount(validFee, validMode),
      colors,
      players: {
        [colors[0]]: { id: socket.id, color: colors[0], name: playerName }
      },
      tokens,
      started: false,
      gameOver: false,
      currentTurn: null,
      pendingRoll: null,
      movableIndices: [],
      lastRoll: null,
      lastRolledBy: null,
      rollSeq: 0,
      consecutiveSixes: 0,
      countdownDeadline: null,
      startSeq: 0,
      turnDeadline: null,
      turnTimer: null,
      countdownTimer: null,
      message: 'Waiting for more players...'
    };

    rooms.set(roomId, room);
    socketMeta.set(socket.id, { roomId, color: colors[0], name: playerName });
    socket.join(roomId);

    socket.emit('assigned', {
      color: colors[0],
      roomId,
      mode: validMode,
      fee: validFee,
      name: playerName
    });
    emitState(room);
    broadcastOpenMatches();
    broadcastLobbyStats();
  });

  socket.on('joinRoom', ({ roomId, name } = {}) => {
    const room = rooms.get(roomId);
    if (!room || room.started || room.countdownDeadline || room.gameOver) {
      socket.emit('joinError', { message: 'This match is no longer open.' });
      broadcastOpenMatches();
      return;
    }

    const currentMeta = socketMeta.get(socket.id);
    if (currentMeta && currentMeta.roomId === roomId) return;
    if (currentMeta && currentMeta.roomId) {
      const existing = rooms.get(currentMeta.roomId);
      if (existing && existing.started && !existing.gameOver) {
        socket.emit('joinError', { message: 'Finish or quit your active match first.' });
        return;
      }
      leaveCurrentRoom(socket, true);
    }

    const freeColor = room.colors.find((color) => !room.players[color]);
    if (!freeColor) {
      socket.emit('joinError', { message: 'This match is already full.' });
      broadcastOpenMatches();
      return;
    }

    const playerName = sanitizeName(name);
    room.players[freeColor] = { id: socket.id, color: freeColor, name: playerName };
    socketMeta.set(socket.id, { roomId: room.roomId, color: freeColor, name: playerName });
    socket.join(room.roomId);

    socket.emit('assigned', {
      color: freeColor,
      roomId: room.roomId,
      mode: room.mode,
      fee: room.fee,
      name: playerName
    });

    if (getActiveColors(room).length === room.mode) {
      startCountdownIfFull(room);
    } else {
      room.message = 'Waiting for more players...';
      emitState(room);
      broadcastOpenMatches();
    }

    broadcastLobbyStats();
  });

  socket.on('rollDice', () => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomId) return;
    const room = rooms.get(meta.roomId);
    if (
      !room ||
      !room.started ||
      room.countdownDeadline ||
      room.gameOver ||
      getActiveColors(room).length < 2 ||
      room.currentTurn !== meta.color ||
      room.pendingRoll !== null
    ) {
      return;
    }

    performRoll(room, meta.color, false);
  });

  socket.on('moveToken', (idx) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomId) return;
    const room = rooms.get(meta.roomId);
    const tokenIdx = Number(idx);
    if (
      !room ||
      !room.started ||
      room.countdownDeadline ||
      room.gameOver ||
      getActiveColors(room).length < 2 ||
      room.currentTurn !== meta.color ||
      room.pendingRoll === null ||
      !room.movableIndices.includes(tokenIdx)
    ) {
      return;
    }

    performMove(room, meta.color, tokenIdx, false);
  });

  socket.on('quitGame', () => {
    leaveCurrentRoom(socket, false);
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket, true);
    socketMeta.delete(socket.id);
    balances.delete(socket.id);
    broadcastLobbyStats();
  });
});

server.listen(PORT, () => {
  console.log(`Online Ludo server running on port ${PORT}`);
});
