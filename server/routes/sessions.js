const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const Session = require('../models/Session');
const Quiz = require('../models/Quiz');
const auth = require('../middleware/auth');
const { getGame, removeGame } = require('../socket/gameStore');

function toSessionPlayer(player) {
    return {
        playerId: String(player.playerId || player.id || crypto.randomUUID()),
        name: player.name || 'Unknown',
        score: player.score || 0,
        correctAnswers: player.correctAnswers || 0,
        wrongAnswers: player.wrongAnswers || 0,
        unanswered: player.unanswered || 0,
        violationCount: player.violationCount || 0,
        violations: player.violations || {},
        violationLog: player.violationLog || [],
        avgResponseTime: player.avgResponseTime || 0,
        finished: Boolean(player.finished),
        answers: player.answers || []
    };
}

// ═══════════════════════════════════════════════════════════════
//  POST /api/sessions/start — Start a new session
// ═══════════════════════════════════════════════════════════════
router.post('/start', auth, async (req, res) => {
    try {
        const { quizId } = req.body;
        if (!quizId) return res.status(400).json({ message: 'quizId is required' });

        const quiz = await Quiz.findOne({
            _id: quizId,
            hostId: req.user.userId,
            deletedAt: null
        });
        if (!quiz) return res.status(404).json({ message: 'Quiz not found' });

        let session = null;
        // Retry on the (unlikely) gamePin collision instead of failing with 500.
        for (let attempt = 0; attempt < 8 && !session; attempt++) {
            try {
                session = await Session.create({
                    quizId,
                    hostId: req.user.userId,
                    gamePin: Math.floor(100000 + Math.random() * 900000).toString(),
                    status: 'lobby',
                    startedAt: new Date()
                });
            } catch (err) {
                if (err.code !== 11000) throw err;
            }
        }
        if (!session) {
            return res.status(503).json({ message: 'Could not allocate a game PIN — please retry' });
        }

        // Launching a quiz is the only thing that should change usage stats.
        await Quiz.updateOne(
            { _id: quizId },
            { $inc: { usageCount: 1 }, $set: { isDraft: false } }
        );

        res.status(201).json({
            sessionId: session._id,
            gamePin: session.gamePin,
            status: session.status
        });
    } catch (err) {
        console.error('Session start error:', err);
        res.status(500).json({ message: 'Failed to start session' });
    }
});

// ═══════════════════════════════════════════════════════════════
//  GET /api/sessions/:pin — Public session metadata
//  Deliberately omits questions, correct answers and player results:
//  knowing a PIN should only be enough to join, not to pre-read the exam.
// ═══════════════════════════════════════════════════════════════
router.get('/:pin', async (req, res) => {
    try {
        const session = await Session.findOne({ gamePin: req.params.pin })
            .populate('quizId', 'title topic totalTime')
            .populate('hostId', 'username');

        if (!session) return res.status(404).json({ message: 'Session not found' });

        res.json({
            gamePin: session.gamePin,
            status: session.status,
            startedAt: session.startedAt,
            completedAt: session.completedAt,
            quiz: session.quizId ? {
                _id: session.quizId._id,
                title: session.quizId.title,
                topic: session.quizId.topic,
                totalTime: session.quizId.totalTime
            } : null,
            hostName: session.hostId?.username || 'Anonymous'
        });
    } catch (err) {
        console.error('Session lookup error:', err);
        res.status(500).json({ message: 'Failed to load session' });
    }
});

// ═══════════════════════════════════════════════════════════════
//  POST /api/sessions/:pin/end — End session, persist results
// ═══════════════════════════════════════════════════════════════
router.post('/:pin/end', auth, async (req, res) => {
    try {
        const session = await Session.findOne({
            gamePin: req.params.pin,
            hostId: req.user.userId
        });
        if (!session) return res.status(404).json({ message: 'Session not found' });

        const game = getGame(req.params.pin);

        // Prefer the authoritative in-memory game state. Only fall back to the
        // client payload when the server no longer holds the game (e.g. after a
        // restart), and never trust it blindly.
        let players = session.players;
        if (game) {
            players = game.players.map(toSessionPlayer);
        } else if (Array.isArray(req.body?.players)) {
            players = req.body.players.map(toSessionPlayer);
        }

        players.forEach(player => {
            const answered = (player.correctAnswers || 0)
                + (player.wrongAnswers || 0)
                + (player.unanswered || 0);
            if (answered > 0) {
                // Score is marks, not a separate point system.
                player.score = player.correctAnswers || 0;
            }
        });

        players.sort((a, b) => b.score - a.score);

        session.players = players;
        session.status = 'completed';
        session.completedAt = new Date();

        const startedAt = game?.startedAt || session.startedAt;
        if (startedAt) {
            session.duration = Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 1000));
        }

        await session.save();

        if (game) removeGame(req.params.pin);

        res.json({
            message: 'Session completed',
            session: {
                _id: session._id,
                gamePin: session.gamePin,
                status: session.status,
                duration: session.duration,
                completedAt: session.completedAt,
                players: session.players
            }
        });
    } catch (err) {
        console.error('Session end error:', err);
        res.status(500).json({ message: 'Failed to end session' });
    }
});

// ═══════════════════════════════════════════════════════════════
//  GET /api/sessions/:sessionId/report/pdf — Download PDF report
// ═══════════════════════════════════════════════════════════════
router.get('/:sessionId/report/pdf', auth, async (req, res) => {
    try {
        const isObjectId = /^[0-9a-fA-F]{24}$/.test(req.params.sessionId);
        const query = isObjectId
            ? { _id: req.params.sessionId, hostId: req.user.userId }
            : { gamePin: req.params.sessionId, hostId: req.user.userId };

        const session = await Session.findOne(query)
            .populate('quizId')
            .populate('hostId', 'username');

        if (!session) return res.status(404).json({ message: 'Session not found' });

        const { generateSessionReport } = require('../services/reportGenerator');

        const quiz = session.quizId;
        const players = session.players;
        const questions = quiz ? quiz.questions : [];

        const doc = generateSessionReport(session, players, questions);

        const timestamp = new Date().toISOString().slice(0, 10);
        const filename = `QuizMaster-Report-${session.gamePin}-${timestamp}.pdf`;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

        doc.pipe(res);
        doc.end();
    } catch (err) {
        console.error('PDF Report Error:', err);
        res.status(500).json({ message: 'Failed to generate report' });
    }
});

// ═══════════════════════════════════════════════════════════════
//  GET /api/sessions/:sessionId/report/player/:playerId — Player report
//  Shareable personal link; exposes only that player's own result.
// ═══════════════════════════════════════════════════════════════
router.get('/:sessionId/report/player/:playerId', async (req, res) => {
    try {
        if (!/^[0-9a-fA-F]{24}$/.test(req.params.sessionId)) {
            return res.status(400).json({ message: 'Invalid session id' });
        }

        const session = await Session.findById(req.params.sessionId)
            .populate('quizId')
            .populate('hostId', 'username');

        if (!session) return res.status(404).json({ message: 'Session not found' });

        const player = session.players.find(p => p.playerId === req.params.playerId);
        if (!player) return res.status(404).json({ message: 'Player not found in session' });

        const { generatePlayerReport } = require('../services/reportGenerator');

        const quiz = session.quizId;
        const questions = quiz ? quiz.questions : [];
        const allPlayers = [...session.players].sort((a, b) => b.score - a.score);
        const rank = allPlayers.findIndex(p => p.playerId === req.params.playerId) + 1;

        const doc = generatePlayerReport(session, player, questions, rank);

        const timestamp = new Date().toISOString().slice(0, 10);
        const filename = `QuizMaster-Player-${player.name}-${timestamp}.pdf`;

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

        doc.pipe(res);
        doc.end();
    } catch (err) {
        console.error('Player Report Error:', err);
        res.status(500).json({ message: 'Failed to generate player report' });
    }
});

module.exports = router;
