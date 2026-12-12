const jwt = require('jsonwebtoken');
const Quiz = require('../models/Quiz');
const { JWT_SECRET } = require('../config');
const { games } = require('./gameStore');

const MAX_VIOLATION_LOG = 100;
const ALLOWED_VIOLATIONS = new Set([
    'minimize_or_tab',
    'blur',
    'resize',
    'fullscreen_exit',
    'fullscreen_denied',
    'not_fullscreen',
    'screenshot',
    'webcam_denied'
]);

function verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    try {
        return jwt.verify(token, JWT_SECRET);
    } catch {
        return null;
    }
}

function generatePin() {
    let pin;
    do {
        pin = Math.floor(100000 + Math.random() * 900000).toString();
    } while (games.has(pin));
    return pin;
}

function avgResponseTime(answers) {
    if (!answers.length) return 0;
    return Math.round((answers.reduce((sum, a) => sum + (a.responseTime || 0), 0) / answers.length) * 10) / 10;
}

function finishPlayer(io, game, player) {
    if (player.finished) return;
    player.finished = true;
    player.unanswered = Math.max(0, game.quiz.questions.length - player.answers.length);
    player.avgResponseTime = avgResponseTime(player.answers);
    if (player.id) {
        io.to(player.id).emit('game_over', { score: player.score, quiz: game.quiz });
    }
}

function endGame(io, game) {
    if (game.status === 'finished') return;
    game.status = 'finished';
    if (game.timer) {
        clearTimeout(game.timer);
        game.timer = null;
    }
    game.players.forEach(player => finishPlayer(io, game, player));
    io.to(game.hostId).emit('update_dashboard', { players: game.players });
    io.to(game.hostId).emit('time_up');
}

module.exports = (io) => {
    // Optional socket authentication. Players are allowed to stay anonymous;
    // host-only actions additionally require a valid JWT in the event payload.
    io.use((socket, next) => {
        const token = socket.handshake.auth?.token;
        const decoded = verifyToken(token);
        if (decoded) socket.user = decoded;
        next();
    });

    io.on('connection', (socket) => {
        // Host creates a game
        socket.on('create_game', async ({ quizId, customPin, token } = {}) => {
            try {
                const user = socket.user || verifyToken(token);
                if (!user) {
                    return socket.emit('error', { message: 'Please log in as a host to launch a quiz' });
                }

                const quiz = await Quiz.findOne({
                    _id: quizId,
                    hostId: user.userId,
                    deletedAt: null
                });
                if (!quiz) return socket.emit('error', { message: 'Quiz not found' });
                if (!quiz.questions?.length) {
                    return socket.emit('error', { message: 'This quiz has no questions' });
                }

                if (customPin && !/^\d{6}$/.test(String(customPin))) {
                    return socket.emit('error', { message: 'Game PIN must be 6 digits' });
                }
                if (customPin && games.has(String(customPin))) {
                    return socket.emit('error', { message: 'That game PIN is already in use' });
                }

                const pin = customPin ? String(customPin) : generatePin();
                games.set(pin, {
                    id: pin,
                    hostId: socket.id,
                    hostUserId: String(user.userId),
                    quiz,
                    players: [],
                    status: 'lobby',
                    startedAt: null,
                    deadline: null,
                    timer: null
                });
                socket.join(pin);
                socket.emit('game_created', { pin });
                console.log(`Game created: ${pin}`);
            } catch (err) {
                console.error('Create game error:', err);
                socket.emit('error', { message: 'Could not create the game. Please try again.' });
            }
        });

        // Player joins (or re-joins) a game
        socket.on('join_game', ({ pin, name, playerId } = {}) => {
            const game = games.get(String(pin));
            if (!game) return socket.emit('error', { message: 'Game not found' });

            const cleanName = typeof name === 'string' ? name.trim().slice(0, 20) : '';
            if (!cleanName) return socket.emit('error', { message: 'Please enter a nickname' });

            // Reconnect path: same browser session, new socket id.
            const existing = playerId
                ? game.players.find(p => p.playerId === String(playerId))
                : null;

            if (existing) {
                existing.id = socket.id;
                existing.disconnected = false;
                existing.name = cleanName;
                socket.join(game.id);
                socket.emit('joined_game', { pin: game.id, resumed: true, playerId: existing.playerId });
                io.to(game.hostId).emit('update_dashboard', { players: game.players });

                if (game.status === 'finished') {
                    socket.emit('game_over', { score: existing.score, quiz: game.quiz });
                } else if (game.status === 'active') {
                    socket.emit('game_started', {
                        totalTime: game.quiz.totalTime || 10,
                        startedAt: game.startedAt,
                        deadline: game.deadline
                    });
                    const current = game.quiz.questions[existing.currentQuestionIndex];
                    if (existing.answeredCurrent && existing.lastResult) {
                        socket.emit('answer_result', existing.lastResult);
                    } else if (current) {
                        sendQuestionToPlayer(io, existing, current, existing.currentQuestionIndex, game.quiz.questions.length);
                    }
                }
                return;
            }

            if (game.status !== 'lobby') {
                return socket.emit('error', { message: 'Game already started — ask the host to restart' });
            }

            socket.join(game.id);
            const player = {
                id: socket.id,
                playerId: playerId ? String(playerId) : socket.id,
                name: cleanName,
                score: 0,
                correctAnswers: 0,
                wrongAnswers: 0,
                unanswered: 0,
                answers: [],
                currentQuestionIndex: 0,
                answeredCurrent: false,
                lastResult: null,
                finished: false,
                disconnected: false,
                violationCount: 0,
                violations: {},
                violationLog: [],
                questionStartedAt: null,
                avgResponseTime: 0
            };
            game.players.push(player);
            io.to(game.hostId).emit('update_dashboard', { players: game.players });
            socket.emit('joined_game', { pin: game.id, playerId: player.playerId });
        });

        // Host starts the game
        socket.on('start_game', ({ pin, token } = {}) => {
            const game = games.get(String(pin));
            if (!game) return socket.emit('error', { message: 'Game not found' });
            if (game.status !== 'lobby') return;

            const user = socket.user || verifyToken(token);
            const isHost = game.hostId === socket.id
                || (user && String(user.userId) === game.hostUserId);
            if (!isHost) {
                return socket.emit('error', { message: 'Only the host can start this game' });
            }

            game.status = 'active';
            game.startedAt = Date.now();
            const totalTime = game.quiz.totalTime || 10;
            const durationMs = totalTime * 60 * 1000;
            game.deadline = game.startedAt + durationMs;

            io.to(game.id).emit('game_started', {
                totalTime,
                startedAt: game.startedAt,
                deadline: game.deadline
            });

            game.players.forEach(player => {
                player.questionStartedAt = Date.now();
                sendQuestionToPlayer(io, player, game.quiz.questions[0], 0, game.quiz.questions.length);
            });

            // The server owns the clock so a paused/refreshed tab cannot extend
            // the exam beyond the host's configured duration.
            game.timer = setTimeout(() => endGame(io, game), durationMs);
        });

        // Player requests next question (self-paced within the global timer)
        socket.on('request_next_question', ({ pin } = {}) => {
            const game = games.get(String(pin));
            if (!game || game.status !== 'active') return;

            const player = game.players.find(p => p.id === socket.id);
            if (!player || player.finished) return;

            // Must answer before advancing; prevents skipping questions.
            if (!player.answeredCurrent) return;

            player.currentQuestionIndex++;
            player.answeredCurrent = false;
            player.lastResult = null;

            if (player.currentQuestionIndex < game.quiz.questions.length) {
                player.questionStartedAt = Date.now();
                sendQuestionToPlayer(
                    io,
                    player,
                    game.quiz.questions[player.currentQuestionIndex],
                    player.currentQuestionIndex,
                    game.quiz.questions.length
                );
            } else {
                finishPlayer(io, game, player);
                io.to(game.hostId).emit('update_dashboard', { players: game.players });
            }
        });

        // Player submits answer
        socket.on('submit_answer', ({ pin, answerIndex } = {}) => {
            const game = games.get(String(pin));
            if (!game || game.status !== 'active') return;
            if (Date.now() > game.deadline) {
                endGame(io, game);
                return;
            }

            const player = game.players.find(p => p.id === socket.id);
            if (!player || player.finished) return;

            // One answer per question. Without this guard a client could emit
            // the same correct answer repeatedly and farm points.
            if (player.answeredCurrent) return;

            const question = game.quiz.questions[player.currentQuestionIndex];
            if (!question) return;

            const selectedIndex = Number(answerIndex);
            if (!Number.isInteger(selectedIndex)
                || selectedIndex < 0
                || selectedIndex >= question.options.length) {
                return;
            }

            const isCorrect = question.correctIndex === selectedIndex;
            const responseTime = Math.max(0, Math.round(((Date.now() - (player.questionStartedAt || Date.now())) / 1000) * 10) / 10);

            player.answeredCurrent = true;
            player.answers.push({
                questionIndex: player.currentQuestionIndex,
                selectedIndex,
                isCorrect,
                responseTime
            });
            player.avgResponseTime = avgResponseTime(player.answers);

            if (isCorrect) {
                player.score += 1;
                player.correctAnswers += 1;
            } else {
                player.wrongAnswers += 1;
            }

            player.lastResult = {
                isCorrect,
                correctIndex: question.correctIndex,
                score: player.score
            };
            socket.emit('answer_result', player.lastResult);
            io.to(game.hostId).emit('update_dashboard', { players: game.players });
        });

        // Player violation (tab switch, minimize, fullscreen exit, etc.)
        socket.on('player_violation', ({ pin, type } = {}) => {
            const game = games.get(String(pin));
            if (!game) return;

            const player = game.players.find(p => p.id === socket.id);
            if (!player) return;

            const violationType = ALLOWED_VIOLATIONS.has(type) ? type : 'other';

            player.violationCount = (player.violationCount || 0) + 1;
            if (!player.violations) player.violations = {};
            player.violations[violationType] = (player.violations[violationType] || 0) + 1;
            player.lastViolationType = violationType;
            player.violationLog.push({ type: violationType, timestamp: new Date() });
            if (player.violationLog.length > MAX_VIOLATION_LOG) {
                player.violationLog.shift();
            }

            io.to(game.hostId).emit('update_dashboard', {
                players: game.players,
                lastViolation: {
                    playerId: socket.id,
                    playerName: player.name,
                    type: violationType
                }
            });
        });

        socket.on('disconnect', () => {
            for (const game of games.values()) {
                // If host disconnects, clean up the whole game.
                if (game.hostId === socket.id) {
                    if (game.timer) clearTimeout(game.timer);
                    io.to(game.id).emit('error', { message: 'Host has disconnected' });
                    games.delete(game.id);
                    continue;
                }

                const playerIndex = game.players.findIndex(p => p.id === socket.id);
                if (playerIndex === -1) continue;

                if (game.status === 'lobby') {
                    game.players.splice(playerIndex, 1);
                } else {
                    // Keep finished/active players in the session so the host can
                    // still export and persist their results.
                    game.players[playerIndex].disconnected = true;
                    game.players[playerIndex].id = null;
                }
                io.to(game.hostId).emit('update_dashboard', { players: game.players });
            }
        });
    });
};

function sendQuestionToPlayer(io, player, question, index, total) {
    if (!player.id || !question) return;
    io.to(player.id).emit('new_question', {
        text: question.text,
        options: question.options,
        current: index + 1,
        total,
        timeLimit: question.timeLimit || 20
    });
}
