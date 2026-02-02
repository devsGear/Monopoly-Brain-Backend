const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// Store active game rooms
const gameRooms = new Map();

// Generate random 6-digit game code
function generateGameCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// Socket.IO connection handler
io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  // Create a new game room
  socket.on('create-game', (callback) => {
    let gameCode = generateGameCode();
    
    // Ensure unique code
    while (gameRooms.has(gameCode)) {
      gameCode = generateGameCode();
    }

    gameRooms.set(gameCode, {
      host: socket.id,
      players: [],
      playerCount: 0,
      gameStarted: false,
      createdAt: Date.now()
    });

    socket.join(gameCode);
    console.log(`Game created with code: ${gameCode}`);
    
    callback({ success: true, gameCode });
  });

  // Join existing game room
  socket.on('join-game', (gameCode, callback) => {
    const room = gameRooms.get(gameCode);
    
    if (!room) {
      callback({ success: false, message: 'Invalid game code' });
      return;
    }

    if (room.gameStarted) {
      callback({ success: false, message: 'Game already started' });
      return;
    }

    socket.join(gameCode);
    console.log(`User ${socket.id} joined game: ${gameCode}`);
    
    callback({ success: true, gameCode, isHost: false, players: room.players });
  });

  // Player submits their name
  socket.on('submit-player-name', ({ gameCode, name }) => {
    const room = gameRooms.get(gameCode);
    if (room) {
      // Add player name if not already in the list
      if (!room.players.includes(name)) {
        room.players.push(name);
      }
      
      // Notify all players in room with updated player list
      io.to(gameCode).emit('player-joined', { players: room.players });
    }
  });

  // Start the game (host only)
  socket.on('start-game', ({ gameCode }) => {
    const room = gameRooms.get(gameCode);
    if (room && room.host === socket.id) {
      room.gameStarted = true;
      
      // Broadcast to all players
      io.to(gameCode).emit('game-started', { players: room.players });
    }
  });

  // Sync player balance update
  socket.on('update-balance', ({ gameCode, playerId, newBalance }) => {
    const room = gameRooms.get(gameCode);
    if (room && room.gameStarted) {
      // Broadcast to all players except sender
      socket.to(gameCode).emit('balance-updated', { playerId, newBalance });
    }
  });

  // Transaction performed
  socket.on('transaction', ({ gameCode, transaction }) => {
    const room = gameRooms.get(gameCode);
    if (room && room.gameStarted) {
      // Broadcast transaction to all players
      io.to(gameCode).emit('transaction-received', transaction);
    }
  });

  // Handle disconnection
  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
    
    // Find and clean up game rooms
    for (const [gameCode, room] of gameRooms.entries()) {
      if (room.host === socket.id) {
        // Host disconnected, notify all players and end game
        io.to(gameCode).emit('host-disconnected');
        gameRooms.delete(gameCode);
      } else {
        // Remove player from room
        room.players = room.players.filter(p => p.socketId !== socket.id);
        io.to(gameCode).emit('player-left', { socketId: socket.id });
      }
    }
  });

  // Leave game
  socket.on('leave-game', (gameCode) => {
    socket.leave(gameCode);
    const room = gameRooms.get(gameCode);
    
    if (room) {
      if (room.host === socket.id) {
        io.to(gameCode).emit('host-disconnected');
        gameRooms.delete(gameCode);
      } else {
        room.players = room.players.filter(p => p.socketId !== socket.id);
        io.to(gameCode).emit('player-left', { socketId: socket.id });
      }
    }
  });
});

// Cleanup old rooms (older than 24 hours)
setInterval(() => {
  const now = Date.now();
  for (const [gameCode, room] of gameRooms.entries()) {
    if (now - room.createdAt > 24 * 60 * 60 * 1000) {
      gameRooms.delete(gameCode);
      console.log(`Cleaned up old game room: ${gameCode}`);
    }
  }
}, 60 * 60 * 1000); // Run every hour

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    activeGames: gameRooms.size,
    timestamp: new Date().toISOString()
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Socket.IO server running on port ${PORT}`);
});
