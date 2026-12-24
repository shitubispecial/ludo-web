const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const TURN_DURATION_MS = 15000;
const COUNTDOWN_MS = 3000;
const AUTO_MOVE_AFTER_AUTO_ROLL_MS = 1100;
const LAST_INDEX = 57;

const ALL_COLORS = ['Red', 'Green', 'Yellow', 'Blue'];
const MODE_COLORS = {
  2: ['Red', 'Yellow'],
  4: ['Red', 'Green', 'Yellow', 'Blue']
};
const ALLOWED_FEES = [10, 20, 40, 50, 80, 250, 500, 1000];
const PAYOUT_MULTIPLIER = 0.9; // 10% platform fee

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
  '6-1', '1-8', '8-13', '13-6', // Start squares
  '2-6', '6-12', '12-8', '8-2'  // Gray star safe squares
]);

const rooms = new Map();          // roomId -> room
const socketToRoom = new Map();   // socket.id -> roomId
const socketBalances = new Map(); // socket.id -> session balance (KES)
let roomCounter = 100;

function sanitizeName(raw) {
  const cleaned = String(raw || '').trim().slice(0, 18);
  return cleaned || 'Player';
}

function getBalance(socketId) {
  return socketBalances.get(socketId) || 0;
}

function emitBalance(socketId) {
  io.to(socketId).emit('balanceUpdate', {
    balance: getBalance(socketId),
    currency: 'KES'
  });
}

function getTotalOnlineCount() {
  if (io.sockets && io.sockets.sockets instanceof Map) {
    return io.sockets.sockets.size;
  }
  return io.engine && typeof io.engine.clientsCount === 'number'
    ? io.engine.clientsCount
    : 0;
}

function getActiveColors(room) {
  return room.colors.filter((color) => Boolean(room.seats[color]));
}

function getSocketColor(room, socketId) {
  return room.colors.find((color) => room.seats[color] === socketId) || null;
}

function getPlayerLabel(room, color) {
  return room.playerNames[color] || color;
}

function coordKey(coord) {
  return `${coord[0]}-${coord[1]}`;
}

function getMovableIndices(room, color, roll) {
  const list = room.tokens[color] || [];
  const movable = [];
  for (let i = 0; i < list.length; i++) {
    const pos = list[i];
    if (pos === -1) {
      if (roll === 6) movable.push(i);
    } else if (pos >= 0 && pos < LAST_INDEX) {
      if (pos + roll <= LAST_INDEX) movable.push(i);
    }
  }
  return movable;
}

function clearTurnTimers(room) {
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = null;
  }
  if (room.autoMoveTimer) {
    clearTimeout(room.autoMoveTimer);
    room.autoMoveTimer = null;
  }
  room.turnDeadline = null;
}

function clearAllRoomTimers(room) {
  if (room.countdownTimer) {
    clearTimeout(room.countdownTimer);
    room.countdownTimer = null;
  }
  clearTurnTimers(room);
}

function broadcastLobbyStats() {
  let twoPlayerOnline = 0;
  let fourPlayerOnline = 0;

  for (const room of rooms.values()) {
    if (room.gameOver) continue;
    const count = getActiveColors(room).length;
    if (room.mode === 2) twoPlayerOnline += count;
    else if (room.mode === 4) fourPlayerOnline += count;
  }

  io.emit('lobbyStats', {
    totalOnline: getTotalOnlineCount(),
    twoPlayerOnline,
    fourPlayerOnline
  });
}

function buildOpenMatchesPayload() {
  const twoPlayer = [];
  const fourPlayer = [];

  for (const room of rooms.values()) {
    const active = getActiveColors(room);
    if (room.started || room.countdownDeadline || room.gameOver) continue;
    if (active.length === 0 || active.length >= room.maxPlayers) continue;

    const item = {
      roomId: room.roomId,
      mode: room.mode,
      fee: room.fee,
      winAmount: room.winAmount,
      playersCount: active.length,
      maxPlayers: room.maxPlayers,
      waitingPlayers: active.map((color) => ({
        color,
        name: getPlayerLabel(room, color)
      }))
    };

    if (room.mode === 2) twoPlayer.push(item);
    else fourPlayer.push(item);
  }

  return { twoPlayer, fourPlayer };
}

function broadcastOpenMatches() {
  io.emit('openMatches', buildOpenMatchesPayload());
}

function serializeRoom(room) {
  return {
    roomId: room.roomId,
    mode: room.mode,
    fee: room.fee,
    winAmount: room.winAmount,
    colors: room.colors,
    activeColors: getActiveColors(room),
    playerNames: room.playerNames,
    tokens: room.tokens,
    started: room.started,
    gameOver: room.gameOver,
    startSeq: room.startSeq,
    countdownDeadline: room.countdownDeadline,
    currentTurn: room.currentTurn,
    turnDeadline: room.turnDeadline,
    serverTime: Date.now(),
    pendingRoll: room.pendingRoll,
    movableIndices: room.movableIndices,
    lastRoll: room.lastRoll,
    lastRolledBy: room.lastRolledBy,
    rollSeq: room.rollSeq,
    consecutiveSixes: room.consecutiveSixes,
    message: room.message
  };
}

function emitRoomState(room) {
  io.to(room.roomId).emit('stateUpdate', serializeRoom(room));
}

function getNextActiveColor(room, fromColor) {
  const active = getActiveColors(room);
  if (active.length === 0) return null;
  const idx = active.indexOf(fromColor);
  if (idx === -1) return active[0];
  return active[(idx + 1) % active.length];
}

function scheduleTurnTimer(room) {
  clearTurnTimers(room);
  const active = getActiveColors(room);
  if (!room.started || room.gameOver || room.countdownDeadline || active.length < 2) {
    room.consecutiveSixes = 0;
    return;
  }

  room.turnDeadline = Date.now() + TURN_DURATION_MS;
  room.turnTimer = setTimeout(() => {
    room.turnTimer = null;
    handleTurnTimeout(room);
  }, TURN_DURATION_MS);
}

function handleTurnTimeout(room) {
  if (!rooms.has(room.roomId)) return;
  if (!room.started || room.gameOver || room.countdownDeadline) return;

  const active = getActiveColors(room);
  if (active.length < 2) {
    room.consecutiveSixes = 0;
    clearTurnTimers(room);
    emitRoomState(room);
    return;
  }

  const color = room.currentTurn;
  if (!color || !room.seats[color]) {
    room.currentTurn = active[0];
    room.consecutiveSixes = 0;
    room.pendingRoll = null;
    room.movableIndices = [];
    room.message = `${getPlayerLabel(room, room.currentTurn)}'s turn — roll the dice!`;
    scheduleTurnTimer(room);
    emitRoomState(room);
    return;
  }

  if (room.pendingRoll === null) {
    performRoll(room, color, true);
  } else if (room.movableIndices.length > 0) {
    const frontIdx = [...room.movableIndices].sort(
      (a, b) => room.tokens[color][b] - room.tokens[color][a]
    )[0];
    performMove(room, color, frontIdx, true);
  } else {
    advanceTurn(room, `${getPlayerLabel(room, color)} ran out of time.`);
  }
}

function advanceTurn(room, prefixMsg = '') {
  const active = getActiveColors(room);
  room.pendingRoll = null;
  room.movableIndices = [];
  room.consecutiveSixes = 0;

  if (active.length < 2) {
    clearTurnTimers(room);
    room.currentTurn = active[0] || null;
    room.message = 'Waiting for players...';
    emitRoomState(room);
    return;
  }

  const nextColor = getNextActiveColor(room, room.currentTurn);
  room.currentTurn = nextColor;
  const nextLabel = getPlayerLabel(room, nextColor);
  room.message = prefixMsg
    ? `${prefixMsg} ${nextLabel}'s turn — roll the dice!`
    : `${nextLabel}'s turn — roll the dice!`;

  scheduleTurnTimer(room);
  emitRoomState(room);
}

function performRoll(room, color, isAuto = false) {
  if (!room.started || room.gameOver || room.countdownDeadline) return;
  if (room.currentTurn !== color || room.pendingRoll !== null) return;

  const active = getActiveColors(room);
  if (active.length < 2) {
    room.consecutiveSixes = 0;
    clearTurnTimers(room);
    emitRoomState(room);
    return;
  }

  clearTurnTimers(room);

  const roll = Math.floor(Math.random() * 6) + 1;
  room.lastRoll = roll;
  room.lastRolledBy = color;
  room.rollSeq += 1;

  const rollerName = getPlayerLabel(room, color);
  const autoTag = isAuto ? ' (auto)' : '';

  // Three consecutive sixes rule: skip turn and reset streak
  if (roll === 6) {
    room.consecutiveSixes += 1;
    if (room.consecutiveSixes >= 3) {
      room.consecutiveSixes = 0;
      room.pendingRoll = null;
      room.movableIndices = [];
      advanceTurn(room, `${rollerName} rolled three 6s in a row${autoTag}! Turn skipped —`);
      return;
    }
  } else {
    room.consecutiveSixes = 0;
  }

  const movable = getMovableIndices(room, color, roll);
  if (movable.length === 0) {
    advanceTurn(room, `${rollerName} rolled ${roll}${autoTag} — no legal moves.`);
    return;
  }

  room.pendingRoll = roll;
  room.movableIndices = movable;
  room.message = `${rollerName} rolled ${roll}${autoTag} — choose a token to move.`;

  if (isAuto) {
    scheduleTurnTimer(room);
    room.autoMoveTimer = setTimeout(() => {
      room.autoMoveTimer = null;
      if (!rooms.has(room.roomId) || room.gameOver || !room.started) return;
      if (room.currentTurn !== color || room.pendingRoll !== roll || room.movableIndices.length === 0) {
        return;
      }
      const frontIdx = [...room.movableIndices].sort(
        (a, b) => room.tokens[color][b] - room.tokens[color][a]
      )[0];
      performMove(room, color, frontIdx, true);
    }, AUTO_MOVE_AFTER_AUTO_ROLL_MS);
  } else {
    scheduleTurnTimer(room);
  }

  emitRoomState(room);
}

function finishMatchWithWinner(room, winnerColor, reason = 'normal', quitterInfo = null) {
  if (room.gameOver) return;
  room.gameOver = true;
  clearAllRoomTimers(room);

  const winnerSocketId = room.seats[winnerColor];
  const winnerName = getPlayerLabel(room, winnerColor);

  if (winnerSocketId) {
    const updatedBal = getBalance(winnerSocketId) + room.winAmount;
    socketBalances.set(winnerSocketId, updatedBal);
    emitBalance(winnerSocketId);

    io.to(winnerSocketId).emit('matchEnded', {
      result: 'win',
      reason,
      quitterName: quitterInfo ? quitterInfo.name : undefined,
      winAmount: room.winAmount,
      newBalance: updatedBal
    });
    socketToRoom.delete(winnerSocketId);
  }

  // Notify remaining losing players (for normal win)
  for (const color of room.colors) {
    const sid = room.seats[color];
    if (!sid || color === winnerColor) continue;
    io.to(sid).emit('matchEnded', {
      result: 'loss',
      reason: 'normal',
      winnerName,
      winAmount: room.winAmount,
      newBalance: getBalance(sid)
    });
    socketToRoom.delete(sid);
  }

  // Notify quitting player if this was a forfeit win
  if (quitterInfo && quitterInfo.socketId && !quitterInfo.isDisconnect) {
    io.to(quitterInfo.socketId).emit('matchEnded', {
      result: 'loss',
      reason: 'forfeit',
      winnerName,
      winAmount: room.winAmount,
      newBalance: getBalance(quitterInfo.socketId)
    });
  }

  rooms.delete(room.roomId);
  broadcastOpenMatches();
  broadcastLobbyStats();
}

function performMove(room, color, tokenIdx, isAuto = false) {
  if (!room.started || room.gameOver || room.countdownDeadline) return;
  if (room.currentTurn !== color || room.pendingRoll === null) return;
  if (!room.movableIndices.includes(tokenIdx)) return;

  clearTurnTimers(room);

  const roll = room.pendingRoll;
  const currentPos = room.tokens[color][tokenIdx];
  const nextPos = currentPos === -1 ? 0 : currentPos + roll;
  room.tokens[color][tokenIdx] = nextPos;

  const moverName = getPlayerLabel(room, color);
  const autoTag = isAuto ? ' (auto)' : '';
  const reachedHome = currentPos < LAST_INDEX && nextPos === LAST_INDEX;

  // Check capture on shared main track (indices 0..50)
  let capturedCount = 0;
  if (nextPos >= 0 && nextPos <= 50) {
    const landingKey = coordKey(PATHS[color][nextPos]);
    if (!SAFE_SQUARES.has(landingKey)) {
      for (const otherColor of room.colors) {
        if (otherColor === color) continue;
        const otherTokens = room.tokens[otherColor];
        for (let j = 0; j < otherTokens.length; j++) {
          const oppPos = otherTokens[j];
          if (oppPos >= 0 && oppPos <= 50) {
            if (coordKey(PATHS[otherColor][oppPos]) === landingKey) {
              otherTokens[j] = -1;
              capturedCount += 1;
            }
          }
        }
      }
    }
  }

  room.pendingRoll = null;
  room.movableIndices = [];

  // Check win condition: all 4 tokens at center home
  if (room.tokens[color].every((pos) => pos === LAST_INDEX)) {
    finishMatchWithWinner(room, color, 'normal');
    return;
  }

  const getsBonusTurn = roll === 6 || capturedCount > 0 || reachedHome;
  if (getsBonusTurn) {
    let reasonNote = 'Bonus turn!';
    if (capturedCount > 0) reasonNote = `Captured ${capturedCount} token${capturedCount > 1 ? 's' : ''}! Bonus turn —`;
    else if (reachedHome) reasonNote = 'Reached home! Bonus turn —';
    else if (roll === 6) reasonNote = 'Rolled a 6! Bonus turn —';

    room.message = `${moverName}${autoTag}: ${reasonNote} roll again!`;
    scheduleTurnTimer(room);
    emitRoomState(room);
  } else {
    advanceTurn(room, `${moverName} moved${autoTag}.`);
  }
}

function startCountdownIfFull(room) {
  const active = getActiveColors(room);
  if (room.started || room.countdownDeadline || room.gameOver) return;
  if (active.length < room.maxPlayers) return;

  room.startSeq += 1;
  room.consecutiveSixes = 0;
  room.countdownDeadline = Date.now() + COUNTDOWN_MS;
  room.message = 'Table full! Game starting in 3...';

  if (room.countdownTimer) clearTimeout(room.countdownTimer);
  room.countdownTimer = setTimeout(() => {
    room.countdownTimer = null;
    if (!rooms.has(room.roomId) || room.gameOver) return;
    if (getActiveColors(room).length < room.maxPlayers) {
      room.countdownDeadline = null;
      room.message = 'Waiting for players...';
      emitRoomState(room);
      broadcastOpenMatches();
      return;
    }

    room.countdownDeadline = null;
    room.started = true;
    room.consecutiveSixes = 0;
    room.pendingRoll = null;
    room.movableIndices = [];
    room.lastRoll = null;
    room.lastRolledBy = null;
    room.currentTurn = getActiveColors(room)[0];
    room.message = `${getPlayerLabel(room, room.currentTurn)}'s turn — roll the dice!`;

    io.to(room.roomId).emit('matchStarted', {
      roomId: room.roomId,
      startSeq: room.startSeq
    });

    scheduleTurnTimer(room);
    emitRoomState(room);
    broadcastOpenMatches();
    broadcastLobbyStats();
  }, COUNTDOWN_MS);
}

function createRoom(mode, fee) {
  roomCounter += 1;
  const roomId = `LUDO-${roomCounter}`;
  const colors = [...MODE_COLORS[mode]];
  const seats = {};
  const playerNames = {};
  const tokens = {};

  colors.forEach((c) => {
    seats[c] = null;
    tokens[c] = [-1, -1, -1, -1];
  });

  const room = {
    roomId,
    mode,
    maxPlayers: mode,
    fee,
    winAmount: Math.round(fee * mode * PAYOUT_MULTIPLIER),
    colors,
    seats,
    playerNames,
    tokens,
    started: false,
    gameOver: false,
    startSeq: 0,
    countdownDeadline: null,
    countdownTimer: null,
    currentTurn: null,
    turnDeadline: null,
    turnTimer: null,
    autoMoveTimer: null,
    pendingRoll: null,
    movableIndices: [],
    lastRoll: null,
    lastRolledBy: null,
    rollSeq: 0,
    consecutiveSixes: 0,
    message: 'Waiting for players...'
  };

  rooms.set(roomId, room);
  return room;
}

function removePlayerFromRoom(socket, { isDisconnect = false } = {}) {
  const roomId = socketToRoom.get(socket.id);
  if (!roomId) return;
  socketToRoom.delete(socket.id);

  const room = rooms.get(roomId);
  if (!room) return;

  const color = getSocketColor(room, socket.id);
  if (!color) return;

  const quitterName = getPlayerLabel(room, color);
  const wasTurn = room.currentTurn === color;
  room.seats[color] = null;
  delete room.playerNames[color];
  socket.leave(roomId);

  const remaining = getActiveColors(room);

  // Waiting lobby / countdown (match not started yet)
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

    if (remaining.length === 0) {
      clearAllRoomTimers(room);
      rooms.delete(roomId);
    } else {
      room.message = 'Waiting for players...';
      emitRoomState(room);
    }

    broadcastOpenMatches();
    broadcastLobbyStats();
    return;
  }

  // Active match forfeit
  room.tokens[color] = [-1, -1, -1, -1];

  if (remaining.length === 0) {
    clearAllRoomTimers(room);
    rooms.delete(roomId);
    broadcastOpenMatches();
    broadcastLobbyStats();
    return;
  }

  if (remaining.length === 1) {
    finishMatchWithWinner(room, remaining[0], 'forfeit', {
      socketId: socket.id,
      name: quitterName,
      isDisconnect
    });
    return;
  }

  // 4-player game with 2+ active players still playing
  if (!isDisconnect) {
    socket.emit('matchEnded', {
      result: 'loss',
      reason: 'forfeit_partial',
      winAmount: room.winAmount,
      newBalance: getBalance(socket.id)
    });
  }

  if (wasTurn) {
    room.pendingRoll = null;
    room.movableIndices = [];
    room.consecutiveSixes = 0;
    const nextIdx = (room.colors.indexOf(color) + 1) % room.colors.length;
    let nextColor = remaining[0];
    for (let step = 0; step < room.colors.length; step++) {
      const candidate = room.colors[(nextIdx + step) % room.colors.length];
      if (room.seats[candidate]) {
        nextColor = candidate;
        break;
      }
    }
    room.currentTurn = nextColor;
    room.message = `${quitterName} left the match. ${getPlayerLabel(room, nextColor)}'s turn — roll the dice!`;
    scheduleTurnTimer(room);
  } else {
    room.message = `${quitterName} left the match.`;
  }

  emitRoomState(room);
  broadcastOpenMatches();
  broadcastLobbyStats();
}

io.on('connection', (socket) => {
  socketBalances.set(socket.id, 0);
  emitBalance(socket.id);
  socket.emit('openMatches', buildOpenMatchesPayload());
  broadcastLobbyStats();

  socket.on('createMatch', (payload = {}) => {
    const mode = Number(payload.mode) === 4 ? 4 : 2;
    const fee = ALLOWED_FEES.includes(Number(payload.fee)) ? Number(payload.fee) : 50;
    const name = sanitizeName(payload.name);

    if (socketToRoom.has(socket.id)) {
      removePlayerFromRoom(socket, { isDisconnect: false });
    }

    const room = createRoom(mode, fee);
    const assignedColor = room.colors[0];
    room.seats[assignedColor] = socket.id;
    room.playerNames[assignedColor] = name;

    socketToRoom.set(socket.id, room.roomId);
    socket.join(room.roomId);

    socket.emit('assigned', {
      color: assignedColor,
      roomId: room.roomId,
      mode: room.mode,
      fee: room.fee,
      name
    });

    emitRoomState(room);
    broadcastOpenMatches();
    broadcastLobbyStats();
  });

  socket.on('joinRoom', (payload = {}) => {
    const roomId = String(payload.roomId || '').trim();
    const name = sanitizeName(payload.name);
    const room = rooms.get(roomId);

    if (!room || room.gameOver) {
      socket.emit('joinError', { message: 'That match is no longer available.' });
      return;
    }
    if (room.started || room.countdownDeadline) {
      socket.emit('joinError', { message: 'That match has already started.' });
      return;
    }

    const openColor = room.colors.find((c) => !room.seats[c]);
    if (!openColor) {
      socket.emit('joinError', { message: 'That match is already full.' });
      return;
    }

    if (socketToRoom.has(socket.id)) {
      if (socketToRoom.get(socket.id) === roomId) return;
      removePlayerFromRoom(socket, { isDisconnect: false });
    }

    room.seats[openColor] = socket.id;
    room.playerNames[openColor] = name;

    socketToRoom.set(socket.id, room.roomId);
    socket.join(room.roomId);

    socket.emit('assigned', {
      color: openColor,
      roomId: room.roomId,
      mode: room.mode,
      fee: room.fee,
      name
    });

    startCountdownIfFull(room);
    emitRoomState(room);
    broadcastOpenMatches();
    broadcastLobbyStats();
  });

  socket.on('rollDice', () => {
    const roomId = socketToRoom.get(socket.id);
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    const color = getSocketColor(room, socket.id);
    if (!color) return;
    performRoll(room, color, false);
  });

  socket.on('moveToken', (idx) => {
    const roomId = socketToRoom.get(socket.id);
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    const color = getSocketColor(room, socket.id);
    if (!color) return;
    performMove(room, color, Number(idx), false);
  });

  socket.on('quitGame', () => {
    removePlayerFromRoom(socket, { isDisconnect: false });
  });

  socket.on('disconnect', () => {
    removePlayerFromRoom(socket, { isDisconnect: true });
    socketBalances.delete(socket.id);
    broadcastLobbyStats();
  });
});

server.listen(PORT, () => {
  console.log(`Online Ludo server running on port ${PORT}`);
});
