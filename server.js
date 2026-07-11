const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const dotenv = require('dotenv')
dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const razorpayKeyId = process.env.RAZORPAY_KEY_ID;
const razorpayKeySecret = process.env.RAZORPAY_KEY_SECRET;

if (!razorpayKeySecret) {
  console.warn('RAZORPAY_KEY_SECRET is not set. Payment creation and verification will fail until it is configured.');
}

const razorpay = new Razorpay({
  key_id: razorpayKeyId,
  key_secret: razorpayKeySecret || ''
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// Store active game rooms
const gameRooms = new Map();
const roomCleanupTimers = new Map();

function generateGameCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

function clearRoomCleanupTimer(gameCode) {
  const timer = roomCleanupTimers.get(gameCode);
  if (timer) {
    clearTimeout(timer);
    roomCleanupTimers.delete(gameCode);
  }
}

function scheduleRoomCleanup(gameCode, reason) {
  clearRoomCleanupTimer(gameCode);

  const timer = setTimeout(() => {
    const room = gameRooms.get(gameCode);
    if (!room) {
      return;
    }

    gameRooms.delete(gameCode);
    roomCleanupTimers.delete(gameCode);
    console.log(`Cleaned up game room ${gameCode} after ${reason}`);
  }, 2 * 60 * 1000);

  roomCleanupTimers.set(gameCode, timer);
}

io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  // Create a new game room
  socket.on('create-game', (callback) => {
    let gameCode = generateGameCode();
    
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

  socket.on('resume-game', ({ gameCode, role }, callback) => {
    const room = gameRooms.get(gameCode);

    if (!room) {
      callback?.({ success: false, message: 'Game room not found' });
      return;
    }

    clearRoomCleanupTimer(gameCode);
    socket.join(gameCode);

    if (role === 'host') {
      room.host = socket.id;
    }

    console.log(`Socket ${socket.id} resumed game ${gameCode} as ${role}`);
    callback?.({ success: true, gameCode, isHost: role === 'host' });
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

  socket.on('submit-player-name', ({ gameCode, name }) => {
    const room = gameRooms.get(gameCode);
    if (room) {
      if (!room.players.includes(name)) {
        room.players.push(name);
      }
      
      io.to(gameCode).emit('player-joined', { players: room.players });
    }
  });

  socket.on('start-game', ({ gameCode }) => {
    const room = gameRooms.get(gameCode);
    if (room && room.host === socket.id) {
      room.gameStarted = true;
      
      io.to(gameCode).emit('game-started', { players: room.players });
    }
  });

  socket.on('update-balance', ({ gameCode, playerId, newBalance }) => {
    const room = gameRooms.get(gameCode);
    if (room && room.gameStarted) {

      socket.to(gameCode).emit('balance-updated', { playerId, newBalance });
    }
  });

  socket.on('transaction', ({ gameCode, transaction }) => {
    const room = gameRooms.get(gameCode);
    if (room && room.gameStarted) {

      io.to(gameCode).emit('transaction-received', transaction);
    }
  });

  // Handle disconnection
  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
    
    for (const [gameCode, room] of gameRooms.entries()) {
      if (room.host === socket.id) {
        io.to(gameCode).emit('host-disconnected');
        scheduleRoomCleanup(gameCode, 'host disconnect');
      } else {
        room.players = room.players.filter(p => p.socketId !== socket.id);
        io.to(gameCode).emit('player-left', { socketId: socket.id });
      }
    }
  });

  socket.on('leave-game', (gameCode) => {
    socket.leave(gameCode);
    clearRoomCleanupTimer(gameCode);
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

setInterval(() => {
  const now = Date.now();
  for (const [gameCode, room] of gameRooms.entries()) {
    if (now - room.createdAt > 24 * 60 * 60 * 1000) {
      gameRooms.delete(gameCode);
      console.log(`Cleaned up old game room: ${gameCode}`);
    }
  }
}, 60 * 60 * 1000);

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    activeGames: gameRooms.size,
    timestamp: new Date().toISOString()
  });
});

function renderPaymentPage({ orderId, amount, name, description, email, gameMoney }) {
  const paymentPageConfig = JSON.stringify({
    orderId,
    amount,
    name,
    description,
    email,
    gameMoney,
    keyId: razorpayKeyId,
  });

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <title>Monopoly Brain Payment</title>
      <script src="https://checkout.razorpay.com/v1/checkout.js"></script>
      <style>
        body {
          font-family: Arial, sans-serif;
          display: flex;
          justify-content: center;
          align-items: center;
          height: 100vh;
          margin: 0;
          background: linear-gradient(135deg, #166534, #14532d);
          color: white;
        }
        .container {
          text-align: center;
          padding: 20px;
        }
        .spinner {
          border: 4px solid rgba(255,255,255,0.3);
          border-top: 4px solid #eab308;
          border-radius: 50%;
          width: 40px;
          height: 40px;
          animation: spin 1s linear infinite;
          margin: 20px auto;
        }
        @keyframes spin {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }
      </style>
    </head>
    <body>
      <div class="container">
        <h2>Monopoly Brain</h2>
        <div class="spinner"></div>
        <p>Opening payment gateway...</p>
      </div>
      <script>
        const config = ${paymentPageConfig};
        let redirected = false;

        const redirectOnce = (url) => {
          if (redirected) return;
          redirected = true;
          window.location.href = url;
        };

        const options = {
          key: config.keyId,
          amount: config.amount,
          currency: 'INR',
          name: 'Monopoly Brain',
          description: config.description,
          order_id: config.orderId,
          prefill: {
            name: config.name,
            email: config.email
          },
          theme: {
            color: '#eab308'
          },
          handler: function(response) {
            fetch('/verify-payment', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature
              })
            })
            .then(res => res.json())
            .then(data => {
              if (data.verified) {
                const redirectUrl = 'monopolybrain://payment-success?amount=' + encodeURIComponent(String(config.amount / 100)) + '&payment_id=' + encodeURIComponent(response.razorpay_payment_id) + '&game_money=' + encodeURIComponent(String(config.gameMoney));
                redirectOnce(redirectUrl);
              } else {
                redirectOnce('monopolybrain://payment-failed?reason=' + encodeURIComponent('verification_failed'));
              }
            })
            .catch(() => {
              redirectOnce('monopolybrain://payment-failed?reason=' + encodeURIComponent('network_error'));
            });
          },
          modal: {
            ondismiss: function() {
              redirectOnce('monopolybrain://payment-failed?reason=' + encodeURIComponent('cancelled'));
            }
          }
        };

        const rzp = new Razorpay(options);
        rzp.on('payment.failed', function(response) {
          const reason = response && response.error && response.error.description ? response.error.description : 'payment_failed';
          redirectOnce('monopolybrain://payment-failed?reason=' + encodeURIComponent(reason));
        });

        rzp.open();
      </script>
    </body>
    </html>
  `;
}

app.get('/payment', (req, res) => {
  const { order_id, amount, name, description, email, game_money } = req.query;

  res.send(renderPaymentPage({
    orderId: order_id,
    amount,
    name,
    description,
    email,
    gameMoney: game_money,
  }));
});

app.post('/create-order', async (req, res) => {
  try {
    const { amount, currency = 'INR', receipt } = req.body;

    if (!razorpayKeySecret) {
      return res.status(500).json({ error: 'Razorpay secret is not configured' });
    }

    const options = {
      amount: amount * 100, // amount in paise
      currency: currency,
      receipt: receipt || `receipt_${Date.now()}`
    };

    const order = await razorpay.orders.create(options);
    res.json(order);
  } catch (error) {
    console.error('Order creation error:', error);
    res.status(500).json({ error: 'Failed to create order', message: error.message });
  }
});

app.post('/verify-payment', (req, res) => {
  try {
    if (!razorpayKeySecret) {
      return res.status(500).json({ verified: false, error: 'Razorpay secret is not configured' });
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    const sign = razorpay_order_id + '|' + razorpay_payment_id;
    const expectedSign = crypto
      .createHmac('sha256', razorpayKeySecret)
      .update(sign.toString())
      .digest('hex');

    if (razorpay_signature === expectedSign) {
      res.json({ verified: true, message: 'Payment verified successfully' });
    } else {
      res.status(400).json({ verified: false, message: 'Invalid signature' });
    }
  } catch (error) {
    console.error('Payment verification error:', error);
    res.status(500).json({ verified: false, error: 'Verification failed', message: error.message });
  }
});

const PORT = process.env.PORT;
server.listen(PORT, () => {
  console.log(`Socket.IO server running on port ${PORT}`);
});
