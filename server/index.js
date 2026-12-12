const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
require('dotenv').config();

const app = require('./app');
const { CLIENT_URL } = require('./config');

const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: CLIENT_URL,
        methods: ['GET', 'POST', 'PUT', 'DELETE'],
        credentials: true
    }
});

// Socket.io Logic
require('./socket')(io);

const PORT = process.env.PORT || 5000;
const MONGO_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-quiz-builder';

// Connect before listening. Without a database every auth/quiz request fails,
// so it is better to stop with a clear reason than to serve 500s.
mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 10000 })
    .then(() => {
        console.log(`MongoDB Connected: ${mongoose.connection.host}/${mongoose.connection.name}`);
        server.listen(PORT, () => {
            console.log(`Server running on port ${PORT}`);
        });
    })
    .catch(err => {
        console.error('MongoDB connection failed:', err.message);
        console.error('Check MONGODB_URI in server/.env and that the database is reachable.');
        process.exit(1);
    });
