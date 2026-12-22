const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const LAST_INDEX = 57; // 0..50 shared track, 51..56 home lane, 57 center star
const SAFE_INDICES = new Set([0, 8, 13, 21, 26, 34, 39, 47]);

let players = {}; // { socketId: 'Red' | 'Green' | 'Spectator' }

function createInitialState() {
  return {
    tokens: {
      Red: [-1, -1, -1, -1],
      Green: [-1, -1, -1, -1]
    },
    currentTurn: 'Red',
    lastRoll: '-',
    pendingRoll: null,  // null = waiting to roll, 1..6 = waiting to pick a token
    movableIndices: [], // token indices (0..3) that can legally move
    gameOver: false,
    message: 'Turn: Red (Roll Dice)'
  };
}

let gameState = createInitialState();

// Convert a player's track position (0..50) to the shared 52-square board index
function toGlobalIndex(color, pos) {
  if (pos < 0 || pos > 50) return null; // yard or private home lane
  const offset = color === 'Red' ? 0 : 13;
  return (pos + offset) % 52;
}

function getMovableTokens(color, roll) {
  const list = [];
  gameState.tokens[color].forEach((pos, idx) => {
    if (pos === -1 && roll === 6) list.push(idx);
    else if (pos >= 0 && pos + roll <= LAST_INDEX) list.push(idx);
  });
  return list;
}

function nextColor(color) {
  return color === 'Red' ? 'Green' : 'Red';
}

io.on('connection', (socket) => {
  const assignedColors = Object.values(players);

  if (!assignedColors.includes('Red')) {
    players[socket.id] = 'Red';
  } else if (!assignedColors.includes('Green')) {
    players[socket.id] = 'Green';
  } else {
    players[socket.id] = 'Spectator';
  }

  socket.emit('assigned', { color: players[socket.id] });
  socket.emit('stateUpdate', gameState);

  socket.on('rollDice', () => {
    const color = players[socket.id];
    if (gameState.gameOver || color !== gameState.currentTurn || gameState.pendingRoll !== null) {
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
        gameState.currentTurn = nextColor(color);
        gameState.message = `${color} rolled ${roll} (no moves). Turn: ${gameState.currentTurn}`;
      }
    } else {
      gameState.pendingRoll = roll;
      gameState.movableIndices = movable;
      gameState.message = `${color} rolled ${roll} — tap a glowing token!`;
    }

    io.emit('stateUpdate', gameState);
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

    const roll = gameState.pendingRoll;
    const currentPos = gameState.tokens[color][tokenIndex];
    const newPos = currentPos === -1 ? 0 : currentPos + roll;
    gameState.tokens[color][tokenIndex] = newPos;

    // Check if landing on an opponent outside a safe square
    let captured = false;
    const opponent = nextColor(color);
    const myGlobal = toGlobalIndex(color, newPos);

    if (myGlobal !== null && !SAFE_INDICES.has(myGlobal)) {
      gameState.tokens[opponent].forEach((oppPos, j) => {
        if (toGlobalIndex(opponent, oppPos) === myGlobal) {
          gameState.tokens[opponent][j] = -1; // send back to yard!
          captured = true;
        }
      });
    }

    gameState.pendingRoll = null;
    gameState.movableIndices = [];

    // Check if all 4 tokens reached the center star
    if (gameState.tokens[color].every((p) => p === LAST_INDEX)) {
      gameState.gameOver = true;
      gameState.message = `${color} WINS! ★`;
      io.emit('stateUpdate', gameState);
      return;
    }

    const reachedHome = newPos === LAST_INDEX;
    const bonusTurn = roll === 6 || captured || reachedHome;

    if (bonusTurn) {
      if (captured) gameState.message = `${color} captured ${opponent}! Roll again!`;
      else if (reachedHome) gameState.message = `${color} got a token home! Roll again!`;
      else gameState.message = `${color} rolled 6! Roll again!`;
    } else {
      gameState.currentTurn = opponent;
      gameState.message = `Turn: ${opponent} (Roll Dice)`;
    }

    io.emit('stateUpdate', gameState);
  });

  socket.on('resetGame', () => {
    gameState = createInitialState();
    io.emit('stateUpdate', gameState);
  });

  socket.on('disconnect', () => {
    delete players[socket.id];
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Ludo server is running on port ${PORT}`);
});
