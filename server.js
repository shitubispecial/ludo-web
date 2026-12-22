const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

let players = {}; // { socketId: 'Red' | 'Green' }
let gameState = {
  pos: { Red: -1, Green: -1 },
  currentTurn: 'Red',
  lastRoll: '-',
  gameOver: false,
  message: 'Turn: Red'
};

const LAST_INDEX = 57; // 51 main path + 6 home path steps

io.on('connection', (socket) => {
  const assignedColors = Object.values(players);

  if (!assignedColors.includes('Red')) {
    players[socket.id] = 'Red';
  } else if (!assignedColors.includes('Green')) {
    players[socket.id] = 'Green';
  } else {
    players[socket.id] = 'Spectator';
  }

  // Tell this player their color and send current game state
  socket.emit('assigned', { color: players[socket.id] });
  io.emit('stateUpdate', gameState);
  console.log(`Connected: ${socket.id} as ${players[socket.id]}`);

  socket.on('rollDice', () => {
    const color = players[socket.id];
    if (gameState.gameOver || color !== gameState.currentTurn) return;

    const roll = Math.floor(Math.random() * 6) + 1;
    gameState.lastRoll = roll;

    let msg = '';
    if (gameState.pos[color] === -1) {
      if (roll === 6) {
        gameState.pos[color] = 0;
        msg = `${color} is out! Roll again.`;
      } else {
        msg = `${color} needs a 6.`;
      }
    } else {
      const nextPos = gameState.pos[color] + roll;
      if (nextPos <= LAST_INDEX) {
        gameState.pos[color] = nextPos;
      }
      if (gameState.pos[color] === LAST_INDEX) {
        gameState.gameOver = true;
        gameState.message = `${color} WINS! ★`;
        io.emit('stateUpdate', gameState);
        return;
      }
    }

    if (roll !== 6) {
      gameState.currentTurn = color === 'Red' ? 'Green' : 'Red';
      gameState.message = `Turn: ${gameState.currentTurn}`;
    } else {
      gameState.message = msg || `Turn: ${color} (Roll again!)`;
    }

    io.emit('stateUpdate', gameState);
  });

  socket.on('resetGame', () => {
    gameState = {
      pos: { Red: -1, Green: -1 },
      currentTurn: 'Red',
      lastRoll: '-',
      gameOver: false,
      message: 'Turn: Red'
    };
    io.emit('stateUpdate', gameState);
  });

  socket.on('disconnect', () => {
    console.log(`Disconnected: ${socket.id} (${players[socket.id]})`);
    delete players[socket.id];
  });
});
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Ludo server is running on port ${PORT}`);
});
