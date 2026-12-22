<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Online Ludo</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: Arial, sans-serif;
      background: #1a1a2e;
      color: #fff;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 12px;
    }
    #homeScreen, #lobbyScreen {
      text-align: center;
      background: #16213e;
      padding: 28px 32px;
      border-radius: 12px;
      box-shadow: 0 10px 30px rgba(0,0,0,0.4);
      max-width: 94vw;
    }
    #lobbyScreen { display: none; }
    h1 { font-size: 2.1rem; margin: 0 0 10px; }
    input, select {
      padding: 10px 14px;
      font-size: 1rem;
      border-radius: 6px;
      border: none;
      margin: 8px 0 16px;
      width: 220px;
      display: block;
      margin-left: auto;
      margin-right: auto;
    }
    button {
      padding: 12px 22px;
      font-size: 1.05rem;
      background: #e94560;
      color: white;
      border: none;
      border-radius: 8px;
      cursor: pointer;
    }
    button:hover { background: #ff5773; }
    button:disabled { background: #777; cursor: not-allowed; }

    #gameScreen {
      display: none;
      flex-direction: column;
      align-items: center;
      gap: 12px;
      width: 100%;
    }
    #topBar {
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
      justify-content: center;
      align-items: center;
      background: #16213e;
      padding: 8px 16px;
      border-radius: 20px;
      font-size: 0.92rem;
    }
    #board {
      display: grid;
      grid-template-columns: repeat(15, 1fr);
      grid-template-rows: repeat(15, 1fr);
      width: min(94vw, 480px);
      height: min(94vw, 480px);
      background: #fff;
      border: 4px solid #333;
      box-shadow: 0 10px 30px rgba(0,0,0,0.5);
    }
    .cell {
      border: 1px solid #ccc;
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
    }
    .red    { background: #e74c3c; }
    .green  { background: #2ecc71; }
    .yellow { background: #f1c40f; }
    .blue   { background: #3498db; }
    .white  { background: #ffffff; }
    .safe   { background: #dfe6e9; }
    .center { background: #2c3e50; color: white; font-weight: bold; }

    .star-mark {
      position: absolute;
      pointer-events: none;
      font-size: clamp(9px, 2.8vw, 15px);
      color: #444;
      z-index: 1;
      opacity: 0.75;
    }
    .red .star-mark, .green .star-mark, .blue .star-mark {
      color: #fff;
    }
    .center .star-mark {
      color: #f1c40f;
      opacity: 0.85;
    }

    .token {
      width: 72%;
      height: 72%;
      border-radius: 50%;
      border: 2px solid #222;
      box-shadow: 0 2px 4px rgba(0,0,0,0.45);
      position: absolute;
      z-index: 2;
    }
    .token.red-token   { background: #c0392b; }
    .token.green-token { background: #27ae60; }

    /* Highlight tokens that can be clicked this turn */
    .token.movable {
      border-color: #fff;
      box-shadow: 0 0 0 3px #f1c40f, 0 0 10px #fff;
      cursor: pointer;
      z-index: 5;
      animation: pulse 0.8s infinite alternate;
    }
    @keyframes pulse {
      from { transform: scale(1); }
      to   { transform: scale(1.16); }
    }

    /* Shrink and arrange tokens side-by-side if multiple share a square */
    .cell.multi {
      flex-wrap: wrap;
      gap: 1px;
      padding: 1px;
    }
    .cell.multi .token {
      position: static;
      width: 44%;
      height: 44%;
      border-width: 1px;
    }

    #controls {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      align-items: center;
      gap: 14px;
      background: #16213e;
      padding: 12px 20px;
      border-radius: 10px;
      width: min(94vw, 480px);
    }
    #turnInfo {
      font-size: 0.98rem;
      font-weight: bold;
      text-align: center;
      flex: 1 1 100%;
    }
    #diceBox {
      width: 46px;
      height: 46px;
      background: #fff;
      color: #111;
      font-size: 1.5rem;
      font-weight: bold;
      border-radius: 8px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
  </style>
</head>
<body>

  <div id="homeScreen">
    <h1>Online Ludo</h1>
    <p>Play live against other players.</p>
    <button id="goLobbyBtn">Enter Lobby</button>
  </div>

  <div id="lobbyScreen">
    <h2>Game Lobby</h2>
    <label for="playerName">Your Name</label>
    <input id="playerName" type="text" placeholder="Enter your name" value="Player" />

    <label for="entryFee">Match Fee (KES)</label>
    <select id="entryFee">
      <option value="50">KES 50 (Win KES 90)</option>
      <option value="100">KES 100 (Win KES 180)</option>
      <option value="200">KES 200 (Win KES 360)</option>
    </select>

    <button id="joinBtn">Join Match</button>
  </div>

  <div id="gameScreen">
    <div id="topBar">
      <span id="roleBadge">Connecting...</span>
      <span>|</span>
      <span id="potBadge">Match Fee: KES 50</span>
    </div>
    <div id="board"></div>

    <div id="controls">
      <div id="turnInfo">Turn: Red (Roll Dice)</div>
      <div id="diceBox">-</div>
      <button id="rollBtn">Roll Dice</button>
    </div>

    <div style="display: flex; gap: 10px;">
      <button id="resetBtn" style="background: #0f3460; font-size: 0.9rem; padding: 8px 16px;">New Match</button>
      <button id="backBtn" style="background: #555; font-size: 0.9rem; padding: 8px 16px;">Back to Lobby</button>
    </div>
  </div>

  <script src="/socket.io/socket.io.js"></script>
  <script>
    const socket = io();
    let myColor = null;
    let myName = '';

    const homeScreen = document.getElementById('homeScreen');
    const lobbyScreen = document.getElementById('lobbyScreen');
    const gameScreen = document.getElementById('gameScreen');
    const board = document.getElementById('board');
    const turnInfo = document.getElementById('turnInfo');
    const diceBox = document.getElementById('diceBox');
    const rollBtn = document.getElementById('rollBtn');
    const roleBadge = document.getElementById('roleBadge');
    const potBadge = document.getElementById('potBadge');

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

    const redPath = [
      ...mainPath.slice(0, 51),
      [7,1],[7,2],[7,3],[7,4],[7,5],[7,6],[7,7]
    ];

    const greenPath = [
      ...mainPath.slice(13),
      ...mainPath.slice(0, 12),
      [1,7],[2,7],[3,7],[4,7],[5,7],[6,7],[7,7]
    ];

    // 4 resting spots inside each yard
    const yardSpots = {
      Red:   [[1,1], [1,4], [4,1], [4,4]],
      Green: [[1,10], [1,13], [4,10], [4,13]]
    };

    // Safe squares (4 colored start squares + 4 gray star squares)
    const startSafe = new Set(['6-1', '1-8', '8-13', '13-6']);
    const graySafe  = new Set(['2-6', '6-12', '12-8', '8-2']);

    function updateRoleBadge() {
      const label = myColor || '...';
      roleBadge.textContent = myName ? `${myName} (${label})` : `You are: ${label}`;
    }

    function drawBoard() {
      board.innerHTML = '';
      for (let r = 0; r < 15; r++) {
        for (let c = 0; c < 15; c++) {
          const cell = document.createElement('div');
          cell.classList.add('cell');
          cell.id = `cell-${r}-${c}`;
          const key = `${r}-${c}`;

          if (r < 6 && c < 6) {
            cell.classList.add('red');
            if (r >= 1 && r <= 4 && c >= 1 && c <= 4) cell.classList.add('white');
          } else if (r < 6 && c > 8) {
            cell.classList.add('green');
            if (r >= 1 && r <= 4 && c >= 10 && c <= 13) cell.classList.add('white');
          } else if (r > 8 && c < 6) {
            cell.classList.add('blue');
            if (r >= 10 && r <= 13 && c >= 1 && c <= 4) cell.classList.add('white');
          } else if (r > 8 && c > 8) {
            cell.classList.add('yellow');
            if (r >= 10 && r <= 13 && c >= 10 && c <= 13) cell.classList.add('white');
          } else if (r >= 6 && r <= 8 && c >= 6 && c <= 8) {
            cell.classList.add('center');
            if (r === 7 && c === 7) {
              cell.innerHTML = '<span class="star-mark">★</span>';
            }
          } else if (r === 7 && c >= 1 && c <= 5) {
            cell.classList.add('red');
          } else if (c === 7 && r >= 1 && r <= 5) {
            cell.classList.add('green');
          } else if (c === 7 && r >= 9 && r <= 13) {
            cell.classList.add('blue');
          } else if (r === 7 && c >= 9 && c <= 13) {
            cell.classList.add('yellow');
          } else if (key === '6-1') {
            cell.classList.add('red');
          } else if (key === '1-8') {
            cell.classList.add('green');
          } else if (key === '13-6') {
            cell.classList.add('blue');
          } else if (key === '8-13') {
            cell.classList.add('yellow');
          } else if (graySafe.has(key)) {
            cell.classList.add('safe');
          } else {
            cell.classList.add('white');
          }

          if (startSafe.has(key) || graySafe.has(key)) {
            cell.innerHTML = '<span class="star-mark">☆</span>';
          }

          board.appendChild(cell);
        }
      }
    }

    function renderTokens(state) {
      document.querySelectorAll('.token').forEach((el) => el.remove());
      document.querySelectorAll('.cell.multi').forEach((el) => el.classList.remove('multi'));

      ['Red', 'Green'].forEach((color) => {
        const path = color === 'Red' ? redPath : greenPath;

        state.tokens[color].forEach((pos, idx) => {
          const coords = pos === -1 ? yardSpots[color][idx] : path[pos];
          const cell = document.getElementById(`cell-${coords[0]}-${coords[1]}`);
          if (!cell) return;

          const token = document.createElement('div');
          token.className = `token ${color.toLowerCase()}-token`;

          const isMovable =
            !state.gameOver &&
            myColor === color &&
            state.currentTurn === color &&
            state.pendingRoll !== null &&
            state.movableIndices.includes(idx);

          if (isMovable) {
            token.classList.add('movable');
            token.addEventListener('click', () => {
              socket.emit('moveToken', idx);
            });
          }

          cell.appendChild(token);
        });
      });

      // Shrink tokens if 2 or more share the same cell (e.g. on a safe square or finish)
      document.querySelectorAll('.cell').forEach((cell) => {
        if (cell.querySelectorAll('.token').length > 1) {
          cell.classList.add('multi');
        }
      });
    }

    socket.on('assigned', ({ color }) => {
      myColor = color;
      updateRoleBadge();
    });

    socket.on('stateUpdate', (state) => {
      if (!document.getElementById('cell-0-0')) drawBoard();
      renderTokens(state);
      diceBox.textContent = state.lastRoll;
      turnInfo.textContent = state.message;
      // Only enable Roll Dice on your turn when no token pick is pending
      rollBtn.disabled =
        state.gameOver ||
        myColor !== state.currentTurn ||
        state.pendingRoll !== null;
    });

    document.getElementById('goLobbyBtn').addEventListener('click', () => {
      homeScreen.style.display = 'none';
      lobbyScreen.style.display = 'block';
    });

    document.getElementById('joinBtn').addEventListener('click', () => {
      myName = document.getElementById('playerName').value.trim() || 'Player';
      const fee = document.getElementById('entryFee').value;
      updateRoleBadge();
      potBadge.textContent = `Match Fee: KES ${fee}`;
      lobbyScreen.style.display = 'none';
      gameScreen.style.display = 'flex';
      drawBoard();
    });

    rollBtn.addEventListener('click', () => {
      socket.emit('rollDice');
    });

    document.getElementById('resetBtn').addEventListener('click', () => {
      socket.emit('resetGame');
    });

    document.getElementById('backBtn').addEventListener('click', () => {
      gameScreen.style.display = 'none';
      lobbyScreen.style.display = 'block';
    });
  </script>
</body>
</html>
