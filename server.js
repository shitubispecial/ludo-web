const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const COLORS = ['Red', 'Green', 'Yellow', 'Blue'];
const OFFSETS = { Red: 0, Green: 13, Yellow: 26, Blue: 39 };
const LAST_INDEX = 57; // 0..50 shared track, 51..56 home lane, 57 center star
const SAFE_INDICES = new Set([0, 8, 13, 21, 26, 34, 39, 47]);
const TURN_DURATION_MS = 15000; // 15 seconds

let players = {}; // { socketId: 'Red' | 'Green' | 'Yellow' | 'Blue' | 'Spectator' }
let turnTimer = null;

function createInitialState() {
  return {
    tokens: {
      Red: [-1, -1, -1, -1],
      Green: [-1, -1, -1, -1],
      Yellow: [-1, -1, -1, -1],
      Blue: [-1, -1, -1, -1]
    },
    currentTurn: 'Red',
    lastRoll: '-',
    pendingRoll: null,
    movableIndices: [],
    activeColors: [],
    turnDeadline: null,
    gameOver: false,
    message: 'Turn: Red (Roll Dice)'
  };
}

let gameState = createInitialState();

function getActiveColors() {
  const active = new Set(Object.values(players));
  return COLORS.filter((c) => active.has(c));
}

function nextActiveColor(fromColor) {
  const active = new Set(Object.values(players));
  const startIdx = COLORS.indexOf(fromColor);
  for (let i = 1; i <= COLORS.length; i++) {
    const candidate = COLORS[(startIdx + i) % COLORS.length];
    if (active.has(candidate)) return candidate;
  }
  return fromColor;
}

function broadcastState() {
  gameState.activeColors = getActiveColors();
  gameState.serverTime = Date.now();
  io.emit('stateUpdate', gameState);
}

function clearTurnTimer() {
  if (turnTimer) {
    clearTimeout(turnTimer);
    turnTimer = null;
  }
  gameState.turnDeadline = null;
}

// Convert a player's track position (0..50) to the shared 52-square board index
function toGlobalIndex(color, pos) {
  if (pos < 0 || pos > 50) return null;
  return (pos + OFFSETS[color]) % 52;
}

function getMovableTokens(color, roll) {
  const list = [];
  gameState.tokens[color].forEach((pos, idx) => {
    if (pos === -1 && roll === 6) list.push(idx);
    else if (pos >= 0 && pos + roll <= LAST_INDEX) list.push(idx);
  });
  return list;
}

// Pick the legal token furthest along the board (closest to home)
function pickFrontToken(color, movable) {
  let bestIdx = movable[0];
  let bestPos = gameState.tokens[color][bestIdx];
  for (let i = 1; i < movable.length; i++) {
    const idx = movable[i];
    const pos = gameState.tokens[color][idx];
    if (pos > bestPos) {
      bestPos = pos;
      bestIdx = idx;
    }
  }
  return bestIdx;
}

function performMove(color, tokenIndex, isAuto = false) {
  const roll = gameState.pendingRoll;
  const currentPos = gameState.tokens[color][tokenIndex];
  const newPos = currentPos === -1 ? 0 : currentPos + roll;
  gameState.tokens[color][tokenIndex] = newPos;

  // Check captures across all 3 opponent colors outside safe squares
  const capturedColors = [];
  const myGlobal = toGlobalIndex(color, newPos);

  if (myGlobal !== null && !SAFE_INDICES.has(myGlobal)) {
    COLORS.forEach((other) => {
      if (other === color) return;
      gameState.tokens[other].forEach((oppPos, j) => {
        if (toGlobalIndex(other, oppPos) === myGlobal) {
          gameState.tokens[other][j] = -1;
          if (!capturedColors.includes(other)) capturedColors.push(other);
        }
      });
    });
  }

  gameState.pendingRoll = null;
  gameState.movableIndices = [];

  const prefix = isAuto ? `Time up! Auto (${roll}): ` : '';

  if (gameState.tokens[color].every((p) => p === LAST_INDEX)) {
    gameState.gameOver = true;
    gameState.message = isAuto ? `${prefix}${color} WINS! ★` : `${color} WINS! ★`;
    clearTurnTimer();
    broadcastState();
    return;
  }

  const reachedHome = newPos === LAST_INDEX;
  const bonusTurn = roll === 6 || capturedColors.length > 0 || reachedHome;
  const moveNote = currentPos === -1 ? 'moved out' : 'moved front token';

  if (bonusTurn) {
    if (capturedColors.length > 0) {
      gameState.message = `${prefix}${color} captured ${capturedColors.join(' & ')}! Roll again!`;
    } else if (reachedHome) {
      gameState.message = `${prefix}${color} got a token home! Roll again!`;
    } else {
      gameState.message = isAuto
        ? `${prefix}${color} ${moveNote} — roll again!`
        : `${color} rolled 6! Roll again!`;
    }
  } else {
    const next = nextActiveColor(color);
    gameState.currentTurn = next;
    gameState.message = isAuto
      ? `${prefix}${color} ${moveNote}. Turn: ${next}`
      : `Turn: ${next} (Roll Dice)`;
  }

  startTurnTimer();
  broadcastState();
}

function startTurnTimer() {
  clearTurnTimer();
  const active = getActiveColors();
  if (gameState.gameOver || active.length < 2) return;

  gameState.turnDeadline = Date.now() + TURN_DURATION_MS;
  turnTimer = setTimeout(() => {
    turnTimer = null;
    if (gameState.gameOver || getActiveColors().length < 2) {
      gameState.turnDeadline = null;
      broadcastState();
      return;
    }

    const timedOut = gameState.currentTurn;

    // Case 1: Already rolled, just auto-play the front glowing token
    if (gameState.pendingRoll !== null) {
      if (gameState.movableIndices.length > 0) {
        const bestIdx = pickFrontToken(timedOut, gameState.movableIndices);
        performMove(timedOut, bestIdx, true);
      } else {
        const next = nextActiveColor(timedOut);
        gameState.currentTurn = next;
        gameState.pendingRoll = null;
        gameState.movableIndices = [];
        gameState.message = `Time up! ${timedOut} had no moves. Turn: ${next}`;
        startTurnTimer();
        broadcastState();
      }
      return;
    }

    // Case 2: Never rolled, auto-roll and play the front legal token
    const roll = crypto.randomInt(1, 7);
    gameState.lastRoll = roll;
    const movable = getMovableTokens(timedOut, roll);

    if (movable.length === 0) {
      gameState.pendingRoll = null;
      gameState.movableIndices = [];
      if (roll === 6) {
        gameState.message = `Time up! Auto (6): ${timedOut} had no moves — roll again!`;
      } else {
        const next = nextActiveColor(timedOut);
        gameState.currentTurn = next;
        gameState.message = `Time up! Auto (${roll}): ${timedOut} had no moves. Turn: ${next}`;
      }
      startTurnTimer();
      broadcastState();
      return;
    }

    gameState.pendingRoll = roll;
    gameState.movableIndices = movable;
    const bestIdx = pickFrontToken(timedOut, movable);
    performMove(timedOut, bestIdx, true);
  }, TURN_DURATION_MS);
}

io.on('connection', (socket) => {
  const taken = new Set(Object.values(players));
  const openColor = COLORS.find((c) => !taken.has(c));
  const assigned = openColor || 'Spectator';
  players[socket.id] = assigned;

  const active = getActiveColors();
  if (assigned !== 'Spectator' && !active.includes(gameState.currentTurn)) {
    gameState.currentTurn = assigned;
    gameState.pendingRoll = null;
    gameState.movableIndices = [];
    gameState.message = `Turn: ${assigned} (Roll Dice)`;
  }

  if (!turnTimer && !gameState.gameOver && active.length >= 2) {
    startTurnTimer();
  }

  socket.emit('assigned', { color: assigned });
  broadcastState();

  socket.on('rollDice', () => {
    const color = players[socket.id];
    if (
      gameState.gameOver ||
      color !== gameState.currentTurn ||
      gameState.pendingRoll !== null
    ) {
      return;
    }

    const roll = crypto.randomInt(1, 7);
    gameState.lastRoll = roll;
    const movable = getMovableTokens(color, roll);

    if (movable.length === 0) {
      gameState.pendingRoll = null;
      gameState.movableIndices = [];
      if (roll === 6) {
        gameState.message = `${color} rolled 6 (no moves) — roll again!`;
      } else {
        const next = nextActiveColor(color);
        gameState.currentTurn = next;
        gameState.message = `${color} rolled ${roll} (no moves). Turn: ${next}`;
      }
    } else {
      gameState.pendingRoll = roll;
      gameState.movableIndices = movable;
      gameState.message = `${color} rolled ${roll} — tap a glowing token!`;
    }

    startTurnTimer();
    broadcastState();
  });

  socket.on('moveToken', (tokenIndex) => {
    const color = players[socket.id];
    if (
      gameState.gameOver ||
      color !== gameState.currentTurn ||
      gameState.pendingRoll === null ||
      !Number.isInteger(tokenIndex) ||
      !gameState.movableIndices.includes(tokenIndex)
    ) {
      return;
    }

    performMove(color, tokenIndex, false);
  });

  socket.on('resetGame', () => {
    clearTurnTimer();
    gameState = createInitialState();
    const activeColors = getActiveColors();
    if (activeColors.length > 0) {
      gameState.currentTurn = activeColors[0];
      gameState.message = `Turn: ${gameState.currentTurn} (Roll Dice)`;
    }
    startTurnTimer();
    broadcastState();
  });

  socket.on('disconnect', () => {
    const leavingColor = players[socket.id];
    delete players[socket.id];

    const remaining = getActiveColors();
    if (!gameState.gameOver && leavingColor === gameState.currentTurn && remaining.length > 0) {
      const next = nextActiveColor(leavingColor);
      gameState.currentTurn = next;
      gameState.pendingRoll = null;
      gameState.movableIndices = [];
      gameState.message = `${leavingColor} left. Turn: ${next} (Roll Dice)`;
      startTurnTimer();
    } else if (remaining.length < 2) {
      clearTurnTimer();
    }

    broadcastState();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Ludo server is running on port ${PORT}`);
});
