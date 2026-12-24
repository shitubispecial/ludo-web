const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;

const TURN_DURATION_MS = 15000;
const COUNTDOWN_MS = 3000;
const AUTO_MOVE_DELAY_MS = 980;
const FINISH_MODAL_DELAY_MS = 1500;
const LAST_INDEX = 57;
const COMMISSION_MULTIPLIER = 0.9; // 10% platform cut (matches public/index.html)

const ALL_COLORS = ['Red', 'Green', 'Yellow', 'Blue'];
const MODE_COLORS = {
  2: ['Red', 'Yellow'],
  4: ['Red', 'Green', 'Yellow', 'Blue']
};
const ALLOWED_FEES = [10, 20, 40, 50, 80, 250, 500, 1000];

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
let roomCounter = 100;

function sanitizeName(raw) {
  if (typeof raw !== 'string') return 'Player';
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, 18);
  return cleaned || 'Player';
}

function sanitizeMode(raw) {
  return Number(raw) === 4 ? 4 : 2;
}

function sanitizeFee(raw) {
  const num = Number(raw);
  return ALLOWED_FEES.includes(num) ? num : 50;
}

function calcWinAmount(fee, mode) {
  return Math.round(fee * mode * COMMISSION_MULTIPLIER);
}

function createInitialTokens(colors) {
  const tokens = {};
  colors.forEach((c) => {
    tokens[c] = [-1, -1, -1, -1];
  });
  return tokens;
}

function getActiveColors(room) {
  return room.colors.filter((c) => Boolean(room.players[c]));
}

function getPlayerName(room, color) {
  return room.playerNames[color] || color || 'Player';
}

function getMovableIndices(room, color, roll) {
  const list = room.tokens[color] || [];
  const movable = [];
  list.forEach((pos, idx) => {
    if (pos === -1) {
      if (roll === 6) movable.push(idx);
    } else if (pos < LAST_INDEX && pos + roll <= LAST_INDEX) {
      movable.push(idx);
    }
  });
  return movable;
}

function pickFrontToken(room, color, movableIndices) {
  const list = room.tokens[color] || [];
  let bestIdx = movableIndices[0];
  let bestPos = list[bestIdx];
  for (let i = 1; i < movableIndices.length; i++) {
    const idx = movableIndices[i];
    if (list[idx] > bestPos) {
      bestPos = list[idx];
      bestIdx = idx;
    }
  }
  return bestIdx;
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
}

function clearCountdownTimer(room) {
  if (room.countdownTimer) {
    clearTimeout(room.countdownTimer);
    room.countdownTimer = null;
  }
  room.countdownDeadline = null;
}

function clearAllRoomTimers(room) {
  clearTurnTimers(room);
  clearCountdownTimer(room);
  if (room.endTimer) {
    clearTimeout(room.endTimer);
    room.endTimer = null;
  }
}

function advanceTurn(room) {
  const active = getActiveColors(room);
  room.consecutiveSixes = 0;

  if (active.length === 0) {
    room.currentTurn = null;
    return null;
  }

  const startIdx = room.currentTurn ? room.colors.indexOf(room.currentTurn) : -1;
  for (let step = 1; step <= room.colors.length; step++) {
    const candidate = room.colors[(startIdx + step) % room.colors.length];
    if (room.players[candidate]) {
      room.currentTurn = candidate;
      return candidate;
    }
  }

  room.currentTurn = active[0];
  return room.currentTurn;
}

function buildStatePayload(room) {
  const activeColors = getActiveColors(room);
  const movableIndices =
    room.started &&
    !room.gameOver &&
    !room.countdownDeadline &&
    room.currentTurn &&
    room.pendingRoll !== null
      ? getMovableIndices(room, room.currentTurn, room.pendingRoll)
      : [];

  return {
    roomId: room.id,
    mode: room.mode,
    fee: room.fee,
    colors: room.colors,
    activeColors,
    playerNames: { ...room.playerNames },
    tokens: room.tokens,
    started: room.started,
    gameOver: room.gameOver,
    currentTurn: room.currentTurn,
    pendingRoll: room.pendingRoll,
    movableIndices,
    lastRoll: room.lastRoll,
    lastRolledBy: room.lastRolledBy,
    rollSeq: room.rollSeq,
    threeSixesSeq: room.threeSixesSeq,
    threeSixesBy: room.threeSixesBy,
    startSeq: room.startSeq,
    countdownDeadline: room.countdownDeadline,
    turnDeadline: room.turnDeadline,
    serverTime: Date.now(),
    message: room.message
  };
}

function broadcastState(room) {
  io.to(room.id).emit('stateUpdate', buildStatePayload(room));
}

function broadcastLobby() {
  let twoPlayerOnline = 0;
  let fourPlayerOnline = 0;
  const twoPlayerOpen = [];
  const fourPlayerOpen = [];

  rooms.forEach((room) => {
    const active = getActiveColors(room);
    if (room.mode === 2) twoPlayerOnline += active.length;
    else fourPlayerOnline += active.length;

    if (!room.started && !room.gameOver && active.length > 0 && active.length < room.mode) {
      const summary = {
        roomId: room.id,
        fee: room.fee,
        winAmount: calcWinAmount(room.fee, room.mode),
        playersCount: active.length,
        maxPlayers: room.mode,
        waitingPlayers: active.map((color) => ({
          color,
          name: getPlayerName(room, color)
        }))
      };
      if (room.mode === 2) twoPlayerOpen.push(summary);
      else fourPlayerOpen.push(summary);
    }
  });

  io.emit('lobbyStats', {
    totalOnline: io.sockets.sockets.size,
    twoPlayerOnline,
    fourPlayerOnline
  });

  io.emit('openMatches', {
    twoPlayer: twoPlayerOpen,
    fourPlayer: fourPlayerOpen
  });
}

function startTurnTimer(room) {
  clearTurnTimers(room);
  const active = getActiveColors(room);
  if (!room.started || room.gameOver || room.countdownDeadline || active.length < 2) {
    room.turnDeadline = null;
    room.consecutiveSixes = 0;
    return;
  }

  room.turnDeadline = Date.now() + TURN_DURATION_MS;
  room.turnTimer = setTimeout(() => {
    handleTurnTimeout(room);
  }, TURN_DURATION_MS);
}

function handleTurnTimeout(room) {
  room.turnTimer = null;
  if (!rooms.has(room.id)) return;
  const active = getActiveColors(room);
  if (!room.started || room.gameOver || room.countdownDeadline || active.length < 2) {
    room.turnDeadline = null;
    room.consecutiveSixes = 0;
    return;
  }

  const color = room.currentTurn;
  if (!color || !room.players[color]) return;

  if (room.pendingRoll === null) {
    performRoll(room, color, true);
  } else {
    const movable = getMovableIndices(room, color, room.pendingRoll);
    if (movable.length > 0) {
      const bestIdx = pickFrontToken(room, color, movable);
      performMove(room, color, bestIdx);
    } else {
      room.pendingRoll = null;
      const nextColor = advanceTurn(room);
      room.message = `${getPlayerName(room, nextColor)}'s (${nextColor}) turn — roll the dice!`;
      startTurnTimer(room);
      broadcastState(room);
    }
  }
}

function scheduleCountdown(room) {
  clearCountdownTimer(room);
  clearTurnTimers(room);
  room.consecutiveSixes = 0;
  room.startSeq += 1;
  room.countdownDeadline = Date.now() + COUNTDOWN_MS;
  room.turnDeadline = null;
  room.message = 'Table full! Starting match...';
  broadcastState(room);

  room.countdownTimer = setTimeout(() => {
    room.countdownTimer = null;
    if (!rooms.has(room.id)) return;

    const active = getActiveColors(room);
    if (active.length < room.mode) {
      room.countdownDeadline = null;
      room.consecutiveSixes = 0;
      room.message = 'Waiting for players...';
      broadcastState(room);
      broadcastLobby();
      return;
    }

    room.countdownDeadline = null;
    room.started = true;
    room.pendingRoll = null;
    room.consecutiveSixes = 0;
    room.currentTurn = active[0];
    room.message = `${getPlayerName(room, room.currentTurn)}'s (${room.currentTurn}) turn — roll the dice!`;

    io.to(room.id).emit('matchStarted', {
      roomId: room.id,
      startSeq: room.startSeq
    });

    startTurnTimer(room);
    broadcastState(room);
    broadcastLobby();
  }, COUNTDOWN_MS);
}

function performRoll(room, color, isAuto = false) {
  const active = getActiveColors(room);
  if (
    !room.started ||
    room.gameOver ||
    room.countdownDeadline ||
    active.length < 2 ||
    room.currentTurn !== color ||
    room.pendingRoll !== null
  ) {
    return;
  }

  clearTurnTimers(room);

  const roll = Math.floor(Math.random() * 6) + 1;
  room.lastRoll = roll;
  room.lastRolledBy = color;
  room.rollSeq += 1;

  // Track consecutive sixes for the current turn streak
  if (roll === 6) {
    room.consecutiveSixes += 1;
  } else {
    room.consecutiveSixes = 0;
  }

  // Three consecutive sixes: trigger buzzer + banner and skip turn
  if (room.consecutiveSixes >= 3) {
    room.consecutiveSixes = 0;
    room.threeSixesSeq += 1;
    room.threeSixesBy = color;
    room.pendingRoll = null;

    const rollerName = getPlayerName(room, color);
    const nextColor = advanceTurn(room);
    room.message = `${rollerName} (${color}) rolled three 6s in a row — turn skipped! ${getPlayerName(room, nextColor)}'s (${nextColor}) turn.`;

    startTurnTimer(room);
    broadcastState(room);
    return;
  }

  const movable = getMovableIndices(room, color, roll);
  if (movable.length === 0) {
    room.pendingRoll = null;
    const rollerName = getPlayerName(room, color);
    const nextColor = advanceTurn(room);
    room.message = `${rollerName} (${color}) rolled ${roll} (no valid moves). ${getPlayerName(room, nextColor)}'s (${nextColor}) turn.`;

    startTurnTimer(room);
    broadcastState(room);
    return;
  }

  room.pendingRoll = roll;
  const rollerName = getPlayerName(room, color);
  room.message = isAuto
    ? `Time up! ${rollerName} auto-rolled ${roll}...`
    : `${rollerName} (${color}) rolled ${roll}! Tap a glowing token to move.`;

  if (isAuto) {
    room.turnDeadline = null;
    broadcastState(room);
    room.autoMoveTimer = setTimeout(() => {
      room.autoMoveTimer = null;
      if (!rooms.has(room.id) || room.gameOver || room.currentTurn !== color || room.pendingRoll !== roll) {
        return;
      }
      const currentMovable = getMovableIndices(room, color, roll);
      if (currentMovable.length > 0) {
        const bestIdx = pickFrontToken(room, color, currentMovable);
        performMove(room, color, bestIdx);
      }
    }, AUTO_MOVE_DELAY_MS);
  } else {
    startTurnTimer(room);
    broadcastState(room);
  }
}

function finishMatchNormal(room, winnerColor) {
  clearTurnTimers(room);
  room.gameOver = true;
  room.turnDeadline = null;
  room.consecutiveSixes = 0;

  const winnerName = getPlayerName(room, winnerColor);
  const winAmount = calcWinAmount(room.fee, room.mode);
  room.message = `${winnerName} (${winnerColor}) won the match!`;
  broadcastState(room);

  room.endTimer = setTimeout(() => {
    room.endTimer = null;
    if (!rooms.has(room.id)) return;

    Object.entries(room.players).forEach(([c, sock]) => {
      if (!sock) return;
      sock.emit('matchEnded', {
        result: c === winnerColor ? 'win' : 'loss',
        reason: 'normal',
        winAmount,
        winnerName
      });
      sock.leave(room.id);
      sock.data.roomId = null;
      sock.data.color = null;
    });

    rooms.delete(room.id);
    broadcastLobby();
  }, FINISH_MODAL_DELAY_MS);
}

function performMove(room, color, idx) {
  const active = getActiveColors(room);
  if (
    !room.started ||
    room.gameOver ||
    room.countdownDeadline ||
    active.length < 2 ||
    room.currentTurn !== color ||
    room.pendingRoll === null
  ) {
    return;
  }

  const roll = room.pendingRoll;
  const movable = getMovableIndices(room, color, roll);
  if (!movable.includes(idx)) return;

  clearTurnTimers(room);
  room.pendingRoll = null;

  const prevPos = room.tokens[color][idx];
  const newPos = prevPos === -1 ? 0 : prevPos + roll;
  room.tokens[color][idx] = newPos;

  const reachedHome = newPos === LAST_INDEX;

  if (room.tokens[color].every((pos) => pos === LAST_INDEX)) {
    finishMatchNormal(room, color);
    return;
  }

  let captured = false;
  if (newPos >= 0 && newPos <= 50) {
    const [r, c] = PATHS[color][newPos];
    if (!SAFE_SQUARES.has(`${r}-${c}`)) {
      room.colors.forEach((oppColor) => {
        if (oppColor === color) return;
        const oppTokens = room.tokens[oppColor];
        for (let i = 0; i < oppTokens.length; i++) {
          const oppPos = oppTokens[i];
          if (oppPos >= 0 && oppPos <= 50) {
            const [or, oc] = PATHS[oppColor][oppPos];
            if (or === r && oc === c) {
              oppTokens[i] = -1;
              captured = true;
            }
          }
        }
      });
    }
  }

  const bonusTurn = roll === 6 || captured || reachedHome;
  const moverName = getPlayerName(room, color);

  if (bonusTurn) {
    if (captured) {
      room.message = `${moverName} (${color}) captured a token! Roll again!`;
    } else if (reachedHome) {
      room.message = `${moverName} (${color}) reached home! Roll again!`;
    } else {
      room.message = `${moverName} (${color}) rolled a 6! Roll again!`;
    }
  } else {
    const nextColor = advanceTurn(room);
    room.message = `${getPlayerName(room, nextColor)}'s (${nextColor}) turn — roll the dice!`;
  }

  startTurnTimer(room);
  broadcastState(room);
}

function handleLeave(socket, emitLeftIfWaiting = true) {
  const roomId = socket.data.roomId;
  const leavingColor = socket.data.color;
  if (!roomId || !leavingColor) return;

  const room = rooms.get(roomId);
  socket.leave(roomId);
  socket.data.roomId = null;
  socket.data.color = null;

  if (!room) {
    if (emitLeftIfWaiting) socket.emit('leftRoom');
    broadcastLobby();
    return;
  }

  const leavingName = getPlayerName(room, leavingColor);
  delete room.players[leavingColor];

  if (room.gameOver) {
    if (emitLeftIfWaiting) socket.emit('leftRoom');
    if (getActiveColors(room).length === 0) {
      clearAllRoomTimers(room);
      rooms.delete(room.id);
    }
    broadcastLobby();
    return;
  }

  const remaining = getActiveColors(room);

  if (!room.started) {
    clearCountdownTimer(room);
    delete room.playerNames[leavingColor];
    room.consecutiveSixes = 0;

    if (emitLeftIfWaiting) socket.emit('leftRoom');

    if (remaining.length === 0) {
      clearAllRoomTimers(room);
      rooms.delete(room.id);
    } else {
      room.message = 'Waiting for players...';
      broadcastState(room);
    }
    broadcastLobby();
    return;
  }

  const winAmount = calcWinAmount(room.fee, room.mode);

  if (remaining.length === 1) {
    const winnerColor = remaining[0];
    const winnerSocket = room.players[winnerColor];
    const winnerName = getPlayerName(room, winnerColor);

    clearAllRoomTimers(room);
    room.gameOver = true;
    room.turnDeadline = null;
    room.consecutiveSixes = 0;

    if (emitLeftIfWaiting) {
      socket.emit('matchEnded', {
        result: 'loss',
        reason: 'forfeit',
        winAmount,
        winnerName
      });
    }

    if (winnerSocket) {
      winnerSocket.emit('matchEnded', {
        result: 'win',
        reason: 'forfeit',
        winAmount,
        quitterName: leavingName
      });
      winnerSocket.leave(room.id);
      winnerSocket.data.roomId = null;
      winnerSocket.data.color = null;
    }

    rooms.delete(room.id);
    broadcastLobby();
    return;
  }

  if (remaining.length >= 2) {
    room.tokens[leavingColor] = [-1, -1, -1, -1];
    if (emitLeftIfWaiting) {
      socket.emit('matchEnded', {
        result: 'loss',
        reason: 'forfeit_partial',
        winAmount
      });
    }

    if (room.currentTurn === leavingColor) {
      clearTurnTimers(room);
      room.pendingRoll = null;
      const nextColor = advanceTurn(room);
      room.message = `${leavingName} (${leavingColor}) quit. ${getPlayerName(room, nextColor)}'s (${nextColor}) turn.`;
      startTurnTimer(room);
    } else {
      room.message = `${leavingName} (${leavingColor}) quit the match.`;
    }

    broadcastState(room);
    broadcastLobby();
    return;
  }

  clearAllRoomTimers(room);
  rooms.delete(room.id);
  broadcastLobby();
}

io.on('connection', (socket) => {
  // Placeholder balance until Odoo wallet integration is connected
  socket.emit('balanceUpdate', { balance: 0, currency: 'KES' });
  broadcastLobby();

  socket.on('createMatch', (payload = {}) => {
    if (socket.data.roomId) {
      handleLeave(socket, false);
    }

    const mode = sanitizeMode(payload.mode);
    const fee = sanitizeFee(payload.fee);
    const name = sanitizeName(payload.name);
    const colors = MODE_COLORS[mode];
    const roomId = `T-${++roomCounter}`;
    const assignedColor = colors[0];

    const room = {
      id: roomId,
      mode,
      fee,
      colors,
      players: { [assignedColor]: socket },
      playerNames: { [assignedColor]: name },
      tokens: createInitialTokens(colors),
      started: false,
      gameOver: false,
      currentTurn: null,
      pendingRoll: null,
      lastRoll: null,
      lastRolledBy: null,
      rollSeq: 0,
      consecutiveSixes: 0,
      threeSixesSeq: 0,
      threeSixesBy: null,
      startSeq: 0,
      countdownDeadline: null,
      turnDeadline: null,
      countdownTimer: null,
      turnTimer: null,
      autoMoveTimer: null,
      endTimer: null,
      message: 'Waiting for opponent to join...'
    };

    rooms.set(roomId, room);
    socket.data.roomId = roomId;
    socket.data.color = assignedColor;
    socket.join(roomId);

    socket.emit('assigned', {
      color: assignedColor,
      roomId,
      mode,
      fee,
      name
    });

    broadcastState(room);
    broadcastLobby();
  });

  socket.on('joinRoom', (payload = {}) => {
    const roomId = typeof payload.roomId === 'string' ? payload.roomId.trim() : '';
    const room = rooms.get(roomId);
    if (!room) {
      socket.emit('joinError', { message: 'That table is no longer available.' });
      return;
    }
    if (room.started || room.gameOver) {
      socket.emit('joinError', { message: 'That match has already started.' });
      return;
    }

    const freeColor = room.colors.find((c) => !room.players[c]);
    if (!freeColor) {
      socket.emit('joinError', { message: 'That table is already full.' });
      return;
    }

    if (socket.data.roomId) {
      handleLeave(socket, false);
    }

    const name = sanitizeName(payload.name);
    room.players[freeColor] = socket;
    room.playerNames[freeColor] = name;
    socket.data.roomId = room.id;
    socket.data.color = freeColor;
    socket.join(room.id);

    socket.emit('assigned', {
      color: freeColor,
      roomId: room.id,
      mode: room.mode,
      fee: room.fee,
      name
    });

    const active = getActiveColors(room);
    if (active.length >= room.mode) {
      scheduleCountdown(room);
    } else {
      room.message = `Waiting for ${room.mode - active.length} more player(s)...`;
      broadcastState(room);
    }

    broadcastLobby();
  });

  socket.on('rollDice', () => {
    const room = rooms.get(socket.data.roomId);
    const color = socket.data.color;
    if (!room || !color) return;
    performRoll(room, color, false);
  });

  socket.on('moveToken', (idx) => {
    const room = rooms.get(socket.data.roomId);
    const color = socket.data.color;
    if (!room || !color || !Number.isInteger(idx)) return;
    performMove(room, color, idx);
  });

  socket.on('quitGame', () => {
    handleLeave(socket, true);
  });

  socket.on('disconnect', () => {
    handleLeave(socket, false);
  });
});

server.listen(PORT, () => {
  console.log(`Online Ludo server running on port ${PORT}`);
});
