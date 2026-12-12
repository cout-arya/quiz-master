const express = require('express');
const cors = require('cors');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { CLIENT_URL } = require('./config');

const app = express();

// Behind nginx/Docker all requests arrive from the proxy IP. Trusting the
// first proxy hop makes req.ip (and therefore rate limiting) per-client.
app.set('trust proxy', 1);
app.disable('x-powered-by');

// CORS — restrict to the known client origin
app.use(cors({
    origin: CLIENT_URL,
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    credentials: true
}));
app.use(express.json({ limit: '1mb' }));

const isTest = process.env.NODE_ENV === 'test';

// Rate limiting — AI quiz generation (10 requests per minute per client)
const aiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    message: { message: 'Too many requests — please try again in a minute' },
    standardHeaders: true,
    legacyHeaders: false
});

// Rate limiting — authentication endpoints (brute-force protection)
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: { message: 'Too many authentication attempts — try again later' },
    standardHeaders: true,
    legacyHeaders: false
});

if (!isTest) {
    app.use('/api/quizzes/generate', aiLimiter);
    app.use('/api/auth', authLimiter);
}

app.use('/api/quizzes', require('./routes/quizzes'));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/sessions', require('./routes/sessions'));

// Unknown API routes should return JSON, never the SPA shell.
app.use('/api', (req, res) => {
    res.status(404).json({ message: 'API route not found' });
});

// Serve Static Files in Production
if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.join(__dirname, '../client/dist')));

    app.use((req, res) => {
        res.sendFile(path.resolve(__dirname, '../client', 'dist', 'index.html'));
    });
} else if (!isTest) {
    app.get('/', (req, res) => {
        res.send('AI Quiz Builder Server');
    });
}

// Central error handler — keeps stack traces and provider details server-side.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    if (err?.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ message: 'Uploaded file is too large (max 10 MB)' });
    }
    if (err?.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ message: 'Unexpected file field' });
    }
    console.error('Unhandled error:', err);
    return res.status(500).json({ message: 'Internal server error' });
});

module.exports = app;
