const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const Razorpay = require('razorpay');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Razorpay instance
const razorpay = new Razorpay({
  key_id: 'rzp_test_SAUHYMu7w510i6',
  key_secret: 'f5b5yEdZNKG14uvPRNVjfFQM'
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

// Store payment status
const paymentStatus = new Map();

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

// Razorpay: Payment page (for React Native WebBrowser)
app.get('/payment', (req, res) => {
  const { order_id, amount, name, description, email, game_money } = req.query;
  
  // Store initial payment info
  paymentStatus.set(order_id, {
    orderId: order_id,
    gameMoney: parseInt(game_money) || 0,
    paid: false,
    createdAt: Date.now()
  });
  
  res.send(`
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
        <h2>🎮 Monopoly Brain</h2>
        <div class="spinner"></div>
        <p>Opening payment gateway...</p>
      </div>
      <script>
        const options = {
          key: 'rzp_test_SAUHYMu7w510i6',
          amount: '${amount}',
          currency: 'INR',
          name: 'Monopoly Brain',
          description: '${description}',
          order_id: '${order_id}',
          prefill: {
            name: '${name}',
            email: '${email}'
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
                // Show success message
                document.body.innerHTML = '<div class="container"><h2>✅ Payment Successful!</h2><p>Redirecting to app...</p></div>';
                
                // Redirect back to app with success
                const amount = '${amount}' / 100; // Convert paise to rupees
                const gameMoney = '${game_money}';
                const redirectUrl = 'monopolybrain://payment-success?amount=' + amount + '&payment_id=' + response.razorpay_payment_id + '&game_money=' + gameMoney;
                
                // Also log success on server
                fetch('/payment-success-log?order_id=${order_id}&payment_id=' + response.razorpay_payment_id + '&game_money=${game_money}');
                
                window.location.href = redirectUrl;
                
                // Fallback: If redirect doesn't work, show close message
                setTimeout(() => {
                  document.body.innerHTML = '<div class="container"><h2>✅ Payment Successful!</h2><p>You can close this window now.</p></div>';
                }, 2000);
              } else {
                document.body.innerHTML = '<div class="container"><h2>❌ Verification Failed!</h2><p>Redirecting...</p></div>';
                window.location.href = 'monopolybrain://payment-failed?reason=verification_failed';
                setTimeout(() => {
                  document.body.innerHTML = '<div class="container"><h2>❌ Verification Failed!</h2><p>You can close this window.</p></div>';
                }, 2000);
              }
            })
            .catch(error => {
              document.body.innerHTML = '<div class="container"><h2>❌ Network Error!</h2><p>Redirecting...</p></div>';
              window.location.href = 'monopolybrain://payment-failed?reason=network_error';
              setTimeout(() => {
                document.body.innerHTML = '<div class="container"><h2>❌ Network Error!</h2><p>You can close this window.</p></div>';
              }, 2000);
            });
          },
          modal: {
            ondismiss: function() {
              document.body.innerHTML = '<div class="container"><h2>⚠️ Payment Cancelled</h2><p>Redirecting...</p></div>';
              window.location.href = 'monopolybrain://payment-failed?reason=cancelled';
              setTimeout(() => {
                document.body.innerHTML = '<div class="container"><h2>⚠️ Payment Cancelled</h2><p>You can close this window.</p></div>';
              }, 2000);
            }
          }
        };
        
        const rzp = new Razorpay(options);
        rzp.on('payment.failed', function(response) {
          document.body.innerHTML = '<div class="container"><h2>❌ Payment Failed!</h2><p>' + response.error.description + '</p><p>Redirecting...</p></div>';
          window.location.href = 'monopolybrain://payment-failed?reason=' + encodeURIComponent(response.error.description);
          setTimeout(() => {
            document.body.innerHTML = '<div class="container"><h2>❌ Payment Failed!</h2><p>' + response.error.description + '</p><p>You can close this window.</p></div>';
          }, 2000);
        });
        
        rzp.open();
      </script>
    </body>
    </html>
  `);
});

// Razorpay: Create order
app.post('/create-order', async (req, res) => {
  try {
    const { amount, currency = 'INR', receipt } = req.body;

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

// Razorpay: Verify payment
app.post('/verify-payment', (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    const sign = razorpay_order_id + '|' + razorpay_payment_id;
    const expectedSign = crypto
      .createHmac('sha256', 'f5b5yEdZNKG14uvPRNVjfFQM')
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

// Log successful payment
app.get('/payment-success-log', (req, res) => {
  const { order_id, payment_id, game_money } = req.query;
  
  if (paymentStatus.has(order_id)) {
    paymentStatus.set(order_id, {
      ...paymentStatus.get(order_id),
      paid: true,
      paymentId: payment_id,
      gameMoney: parseInt(game_money) || 0,
      paidAt: Date.now()
    });
    console.log('✅ Payment logged:', order_id, payment_id);
  }
  
  res.json({ success: true });
});

// Check payment status
app.get('/check-payment-status', (req, res) => {
  const { order_id } = req.query;
  
  const status = paymentStatus.get(order_id);
  
  if (status && status.paid) {
    res.json({
      paid: true,
      payment_id: status.paymentId,
      game_money: status.gameMoney
    });
  } else {
    res.json({ paid: false });
  }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Socket.IO server running on port ${PORT}`);
});
