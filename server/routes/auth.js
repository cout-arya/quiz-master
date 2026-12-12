const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { body, validationResult } = require('express-validator');
const { JWT_SECRET } = require('../config');

// ─── Helper: validation error handler ───
function handleValidationErrors(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({ errors: errors.array() });
    }
    return null;
}

// Distinguish "database is unreachable" (an outage, retry later) from a bad
// request. Returning 500 "Registration failed" hides the real cause.
function isDatabaseUnavailable(err) {
    return err?.name === 'MongooseServerSelectionError'
        || err?.name === 'MongoNetworkError'
        || /buffering timed out|server selection timed out/i.test(err?.message || '');
}

// Register
router.post('/register',
    body('username').trim().isLength({ min: 3, max: 30 }).withMessage('Username must be 3–30 characters'),
    body('password').isLength({ min: 6 }).withMessage('Password must be at least 6 characters'),
    async (req, res) => {
        const validationError = handleValidationErrors(req, res);
        if (validationError) return;

        const { username, password } = req.body;
        try {
            const user = new User({ username, password });
            await user.save();
            res.status(201).json({ message: 'User registered successfully' });
        } catch (err) {
            if (err.code === 11000) {
                return res.status(400).json({ message: 'Username already exists. Please choose another one.' });
            }
            if (err.name === 'ValidationError') {
                const first = Object.values(err.errors || {})[0];
                return res.status(400).json({ message: first?.message || 'Invalid registration data' });
            }
            if (isDatabaseUnavailable(err)) {
                console.error('Register error (database unavailable):', err.message);
                return res.status(503).json({ message: 'Database unavailable — please try again shortly' });
            }
            console.error('Register error:', err);
            res.status(500).json({ message: 'Registration failed' });
        }
    }
);

// Login
router.post('/login',
    body('username').trim().notEmpty().withMessage('Username is required'),
    body('password').notEmpty().withMessage('Password is required'),
    async (req, res) => {
        const validationError = handleValidationErrors(req, res);
        if (validationError) return;

        const { username, password } = req.body;
        try {
            const user = await User.findOne({ username });
            if (!user || !(await user.comparePassword(password))) {
                return res.status(401).json({ message: 'Invalid credentials' });
            }
            const token = jwt.sign({ userId: user._id }, JWT_SECRET, { expiresIn: '7d' });
            res.json({ token, username: user.username });
        } catch (err) {
            if (isDatabaseUnavailable(err)) {
                console.error('Login error (database unavailable):', err.message);
                return res.status(503).json({ message: 'Database unavailable — please try again shortly' });
            }
            console.error('Login error:', err);
            res.status(500).json({ message: 'Login failed' });
        }
    }
);

module.exports = router;
