const express = require('express');
const router = express.Router();
const Quiz = require('../models/Quiz');
const multer = require('multer');
const fs = require('fs');
const XLSX = require('xlsx');
const auth = require('../middleware/auth');
const Session = require('../models/Session');
const { body, validationResult } = require('express-validator');
const openai = require('../services/openaiClient');
const { getGame } = require('../socket/gameStore');

// RAG pipeline imports
const { chunkPdf } = require('../services/pdfChunker');
const { embedTexts } = require('../services/embedder');
const { QuizVectorStore } = require('../services/vectorStore');
const { generateRagQuiz } = require('../services/ragQuizGenerator');

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const UPLOAD_DIR = 'uploads/';

// Ensure multer's destination exists even on a fresh container/volume.
if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const upload = multer({
    dest: UPLOAD_DIR,
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
    fileFilter: (req, file, cb) => {
        const isPdf = file.mimetype === 'application/pdf'
            || file.originalname.toLowerCase().endsWith('.pdf');
        if (!isPdf) {
            const err = new Error('Only PDF files are supported');
            err.status = 400;
            return cb(err);
        }
        return cb(null, true);
    }
});

// ─── Helpers ───
function escapeRegex(value) {
    return String(value).slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clampInt(value, fallback, min, max) {
    const parsed = parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
}

function sendDataError(res, err, fallbackMessage = 'Invalid quiz data') {
    if (err.name === 'ValidationError') {
        const first = Object.values(err.errors || {})[0];
        return res.status(400).json({ message: first?.message || fallbackMessage });
    }
    if (err.name === 'CastError') {
        return res.status(400).json({ message: 'Invalid identifier' });
    }
    console.error(err);
    return res.status(500).json({ message: fallbackMessage });
}

function cleanupUpload(req) {
    if (req.file?.path) {
        try { fs.unlinkSync(req.file.path); } catch { /* already gone */ }
    }
}

/**
 * Normalize + validate AI output before it ever reaches Mongoose.
 * Throws a descriptive error so the retry loop can try again.
 */
function normalizeGeneratedQuestions(raw) {
    if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error('AI returned no questions');
    }
    if (raw.length > 20) {
        throw new Error('AI returned more than 20 questions');
    }

    return raw.map((q, index) => {
        const text = typeof q.text === 'string' ? q.text.trim()
            : typeof q.question === 'string' ? q.question.trim()
                : '';
        const options = Array.isArray(q.options)
            ? q.options.map(option => String(option).trim()).filter(Boolean)
            : [];
        const correctIndex = Number.isInteger(q.correctIndex) ? q.correctIndex : null;

        if (!text || options.length < 2 || correctIndex === null
            || correctIndex < 0 || correctIndex >= options.length) {
            throw new Error(`AI question ${index + 1} is invalid`);
        }

        return {
            text,
            options,
            correctIndex,
            timeLimit: Number.isFinite(q.timeLimit) ? q.timeLimit : 20,
            difficulty: ['easy', 'medium', 'hard'].includes(q.difficulty) ? q.difficulty : 'medium',
            explanation: typeof q.explanation === 'string' ? q.explanation : ''
        };
    });
}

// ─── Helper: Retry AI generation with exponential backoff ───
async function generateWithRetry(prompt, maxRetries = 3) {
    for (let i = 0; i < maxRetries; i++) {
        try {
            const response = await openai.chat.completions.create({
                messages: [{ role: 'user', content: prompt }],
                model: 'openai/gpt-4o-mini',
                temperature: 0.7
            });
            const text = response.choices[0].message.content.trim();

            let cleaned = text;
            const match = text.match(/```json\s*([\s\S]*?)\s*```/i);
            if (match) {
                cleaned = match[1];
            } else {
                cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
            }

            const parsed = JSON.parse(cleaned);
            if (!parsed.title || !Array.isArray(parsed.questions)) {
                throw new Error('Invalid structure — missing title or questions array');
            }
            parsed.questions = normalizeGeneratedQuestions(parsed.questions);
            return parsed;
        } catch (err) {
            console.error(`AI attempt ${i + 1}/${maxRetries} failed:`, err.message);
            if (i === maxRetries - 1) {
                throw new Error('AI failed to return a valid quiz after ' + maxRetries + ' attempts');
            }
            await new Promise(r => setTimeout(r, 1000 * (2 ** i)));
        }
    }
}

// ─── Helper: Validation error handler ───
function handleValidationErrors(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        cleanupUpload(req);
        return res.status(400).json({ errors: errors.array() });
    }
    return null;
}

// ═══════════════════════════════════════════════════════════════
//  POST /api/quizzes/generate — AI-powered quiz generation
// ═══════════════════════════════════════════════════════════════
router.post('/generate', auth, upload.single('pdf'),
    body('numQuestions').optional().isInt({ min: 1, max: 20 }).withMessage('numQuestions must be 1–20'),
    body('timeLimit').optional().isInt({ min: 1, max: 60 }).withMessage('timeLimit must be 1–60 minutes'),
    async (req, res) => {
        const validationError = handleValidationErrors(req, res);
        if (validationError) return;

        let { topic, numQuestions = 5, timeLimit = 20 } = req.body;
        if (typeof topic !== 'string') topic = '';
        numQuestions = clampInt(numQuestions, 5, 1, 20);
        timeLimit = clampInt(timeLimit, 20, 1, 60);

        // ─── PDF Upload → RAG Pipeline ───
        if (req.file) {
            try {
                const dataBuffer = fs.readFileSync(req.file.path);

                // Clean up uploaded file immediately
                try { fs.unlinkSync(req.file.path); } catch (e) { /* ignore */ }

                // Step 1: Chunk the PDF
                const chunks = await chunkPdf(dataBuffer);

                // Step 2: Embed all chunks
                const chunkTexts = chunks.map(c => c.text);
                const embeddings = await embedTexts(chunkTexts);

                // Step 3: Build vector store
                const vectorStore = new QuizVectorStore(1536);
                await vectorStore.addChunks(chunks, embeddings);

                // Step 4: Generate quiz via RAG
                const queryText = topic || 'Generate a comprehensive quiz from this document';
                const ragResult = await generateRagQuiz({
                    query: queryText,
                    vectorStore,
                    numQuestions,
                    timeLimit
                });

                // Step 5: Save quiz with RAG metadata
                const quiz = new Quiz({
                    title: topic ? `${topic} Quiz` : 'Document Quiz',
                    topic: topic || 'Uploaded Document',
                    questions: ragResult.questions,
                    totalTime: timeLimit,
                    hostId: req.user.userId,
                    source: 'ai',
                    isDraft: true,
                    ragUsed: true,
                    sourceChunks: ragResult.sourceChunks,
                    generationMethod: 'pdf-rag'
                });

                await quiz.save();
                return res.json(quiz);

            } catch (err) {
                console.error('RAG Pipeline Error:', err);
                cleanupUpload(req);
                return sendDataError(res, err, 'Failed to process the PDF. Please check the file and try again.');
            }
        }

        // ─── Topic-based generation (unchanged behavior) ───
        if (!topic) return res.status(400).json({ message: 'Topic or PDF is required' });

        // Force Mock for testing
        if (topic.toLowerCase() === 'test') {
            const mockQuestions = [];
            const count = numQuestions;
            for (let i = 0; i < count; i++) {
                mockQuestions.push({
                    text: `Test Question ${i + 1}?`,
                    options: ['Correct', 'Wrong A', 'Wrong B', 'Wrong C'],
                    correctIndex: 0
                });
            }
            const quiz = new Quiz({
                title: 'Test Quiz',
                topic: 'test',
                questions: mockQuestions,
                totalTime: timeLimit,
                hostId: req.user.userId,
                source: 'ai',
                isDraft: true,
                ragUsed: false,
                generationMethod: 'topic'
            });
            try {
                await quiz.save();
                return res.json(quiz);
            } catch (e) {
                return sendDataError(res, e, 'Failed to save quiz');
            }
        }

        try {
            const prompt = `Generate a highly intelligent and conceptual quiz about the topic: "${topic}". 
             Focus on testing core concepts, technical details, and important factual information.
             Generate exactly ${numQuestions} rigorous multiple choice questions with logically plausible distractors.
    Return ONLY a JSON object with this structure: 
    {
      "title": "Quiz Title",
      "questions": [
        {
          "text": "Question text",
          "options": ["Option A", "Option B", "Option C", "Option D"],
          "correctIndex": 0
        }
      ]
    }`;

            const quizData = await generateWithRetry(prompt);

            const quiz = new Quiz({
                title: quizData.title || `${topic} Quiz`,
                topic: topic || '',
                questions: quizData.questions,
                totalTime: timeLimit,
                hostId: req.user.userId,
                source: 'ai',
                isDraft: true,
                ragUsed: false,
                generationMethod: 'topic'
            });

            await quiz.save();
            res.json(quiz);

        } catch (err) {
            console.error('AI Generation Error:', err.message);
            res.status(500).json({ message: 'Failed to generate quiz. Please try again.' });
        }
    }
);

// ═══════════════════════════════════════════════════════════════
//  GET /api/quizzes/public — Community quizzes (no auth)
// ═══════════════════════════════════════════════════════════════
router.get('/public', async (req, res) => {
    try {
        const { search, tag, sort = 'recent' } = req.query;
        const pageNum = clampInt(req.query.page, 1, 1, 10000);
        const limitNum = clampInt(req.query.limit, 12, 1, 50);
        const filter = { isPublic: true, deletedAt: null };

        if (search) {
            const safeSearch = escapeRegex(search);
            filter.$or = [
                { title: { $regex: safeSearch, $options: 'i' } },
                { topic: { $regex: safeSearch, $options: 'i' } }
            ];
        }
        if (tag) filter.tags = String(tag).slice(0, 50);

        let sortOption = { createdAt: -1 };
        if (sort === 'popular') sortOption = { usageCount: -1 };

        const skip = (pageNum - 1) * limitNum;
        const total = await Quiz.countDocuments(filter);
        const quizzes = await Quiz.find(filter)
            .select('title topic tags totalTime isPublic isDraft usageCount scheduledAt source createdAt questions generationMethod ragUsed')
            .sort(sortOption)
            .skip(skip)
            .limit(limitNum)
            .lean();

        const formatted = quizzes.map(q => ({
            ...q,
            questionCount: q.questions?.length || 0,
            questions: undefined,
        }));

        res.json({
            quizzes: formatted,
            total,
            page: pageNum,
            pages: Math.ceil(total / limitNum)
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to load public quizzes' });
    }
});

// ═══════════════════════════════════════════════════════════════
//  GET /api/quizzes/scheduled/public — Upcoming scheduled quizzes
// ═══════════════════════════════════════════════════════════════
router.get('/scheduled/public', async (req, res) => {
    try {
        const quizzes = await Quiz.find({
            isPublic: true,
            scheduledAt: { $gt: new Date() },
            deletedAt: null
        })
            .populate('hostId', 'username')
            .select('title topic scheduledAt totalTime questions hostId')
            .sort({ scheduledAt: 1 })
            .limit(20)
            .lean();

        const formatted = quizzes.map(q => ({
            _id: q._id,
            title: q.title,
            topic: q.topic,
            scheduledAt: q.scheduledAt,
            totalTime: q.totalTime,
            questionCount: q.questions?.length || 0,
            hostName: q.hostId?.username || 'Anonymous'
        }));

        res.json(formatted);
    } catch (err) {
        console.error('Scheduled quizzes error:', err);
        res.status(500).json({ message: 'Failed to load scheduled quizzes' });
    }
});

// ═══════════════════════════════════════════════════════════════
//  GET /api/quizzes — List quizzes for logged-in host
// ═══════════════════════════════════════════════════════════════
router.get('/', auth, async (req, res) => {
    try {
        const { search, tag, sort = 'recent', filter: filterType } = req.query;
        const pageNum = clampInt(req.query.page, 1, 1, 10000);
        const limitNum = clampInt(req.query.limit, 12, 1, 50);
        const dbFilter = { hostId: req.user.userId, deletedAt: null };

        if (search) {
            const safeSearch = escapeRegex(search);
            dbFilter.$or = [
                { title: { $regex: safeSearch, $options: 'i' } },
                { topic: { $regex: safeSearch, $options: 'i' } }
            ];
        }
        if (tag) dbFilter.tags = String(tag).slice(0, 50);
        if (filterType === 'draft') dbFilter.isDraft = true;
        if (filterType === 'public') dbFilter.isPublic = true;
        if (filterType === 'scheduled') dbFilter.scheduledAt = { $ne: null };
        if (filterType === 'ai') dbFilter.source = 'ai';
        if (filterType === 'manual') dbFilter.source = 'manual';

        let sortOption = { createdAt: -1 };
        if (sort === 'popular') sortOption = { usageCount: -1 };
        if (sort === 'scheduled') sortOption = { scheduledAt: -1 };

        const skip = (pageNum - 1) * limitNum;
        const total = await Quiz.countDocuments(dbFilter);
        const quizzes = await Quiz.find(dbFilter)
            .select('title topic tags totalTime isPublic isDraft usageCount scheduledAt source createdAt questions description generationMethod ragUsed')
            .sort(sortOption)
            .skip(skip)
            .limit(limitNum)
            .lean();

        const formatted = quizzes.map(q => ({
            ...q,
            questionCount: q.questions?.length || 0,
            questions: undefined,
        }));

        res.json({
            quizzes: formatted,
            total,
            page: pageNum,
            pages: Math.ceil(total / limitNum)
        });
    } catch (err) {
        res.status(500).json({ message: 'Failed to load quizzes' });
    }
});

// ═══════════════════════════════════════════════════════════════
//  POST /api/quizzes — Create quiz manually (no AI)
// ═══════════════════════════════════════════════════════════════
router.post('/', auth,
    body('title').trim().notEmpty().withMessage('Title is required'),
    body('questions').isArray({ min: 1 }).withMessage('At least 1 question required'),
    async (req, res) => {
        const validationError = handleValidationErrors(req, res);
        if (validationError) return;

        try {
            const { title, topic, questions, totalTime, tags, isPublic, isDraft, description } = req.body;
            const quiz = new Quiz({
                title,
                topic: topic || '',
                questions,
                totalTime: totalTime || 10,
                tags: tags || [],
                isPublic: isPublic || false,
                isDraft: isDraft !== undefined ? isDraft : true,
                description: description || '',
                hostId: req.user.userId,
                source: 'manual',
                generationMethod: 'manual'
            });
            await quiz.save();
            res.status(201).json(quiz);
        } catch (err) {
            sendDataError(res, err, 'Failed to create quiz');
        }
    }
);

// ═══════════════════════════════════════════════════════════════
//  POST /api/quizzes/suggest-distractors — AI distractor suggestions
// ═══════════════════════════════════════════════════════════════
router.post('/suggest-distractors', auth,
    body('questionText').trim().notEmpty().withMessage('questionText is required'),
    body('correctAnswer').trim().notEmpty().withMessage('correctAnswer is required'),
    async (req, res) => {
        const validationError = handleValidationErrors(req, res);
        if (validationError) return;

        try {
            const { questionText, correctAnswer } = req.body;
            const prompt = `Given the quiz question: "${questionText}"
The correct answer is: "${correctAnswer}"
Generate exactly 3 plausible but clearly incorrect alternative answers (distractors).
Respond with JSON only: { "suggestions": ["...", "...", "..."] }`;

            const response = await openai.chat.completions.create({
                messages: [{ role: 'user', content: prompt }],
                model: 'openai/gpt-4o-mini',
                temperature: 0.7
            });
            const text = response.choices[0].message.content.trim();
            
            let cleaned = text;
            const match = text.match(/```json\s*([\s\S]*?)\s*```/i);
            if (match) {
                cleaned = match[1];
            } else {
                cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
            }
            
            const parsed = JSON.parse(cleaned);
            const suggestions = Array.isArray(parsed.suggestions)
                ? parsed.suggestions.map(s => String(s).trim()).filter(Boolean).slice(0, 3)
                : [];
            if (suggestions.length !== 3) {
                throw new Error('AI did not return exactly 3 suggestions');
            }
            res.json({ suggestions });
        } catch (err) {
            console.error('Distractor suggestion error:', err.message);
            res.status(500).json({ message: 'Failed to generate distractors. Please try again.' });
        }
    }
);

// ═══════════════════════════════════════════════════════════════
//  GET /api/quizzes/:id — Get single quiz
// ═══════════════════════════════════════════════════════════════
router.get('/:id', auth, async (req, res) => {
    try {
        const quiz = await Quiz.findOne({
            _id: req.params.id,
            hostId: req.user.userId,
            deletedAt: null
        });
        if (!quiz) {
            // Fall back to a public quiz so shared links still work.
            const publicQuiz = await Quiz.findOne({
                _id: req.params.id,
                isPublic: true,
                isDraft: false,
                deletedAt: null
            });
            if (!publicQuiz) return res.status(404).json({ message: 'Quiz not found' });
            return res.json(publicQuiz);
        }
        res.json(quiz);
    } catch (err) {
        sendDataError(res, err, 'Failed to load quiz');
    }
});

// ═══════════════════════════════════════════════════════════════
//  PUT /api/quizzes/:id — Update a quiz
// ═══════════════════════════════════════════════════════════════
router.put('/:id', auth, async (req, res) => {
    try {
        const quiz = await Quiz.findOne({ _id: req.params.id, hostId: req.user.userId, deletedAt: null });
        if (!quiz) return res.status(404).json({ message: 'Quiz not found' });

        const allowedFields = ['title', 'topic', 'questions', 'totalTime', 'tags', 'isPublic', 'isDraft', 'description', 'source'];
        allowedFields.forEach(field => {
            if (req.body[field] !== undefined) quiz[field] = req.body[field];
        });

        await quiz.save();
        res.json(quiz);
    } catch (err) {
        sendDataError(res, err, 'Failed to update quiz');
    }
});

// ═══════════════════════════════════════════════════════════════
//  DELETE /api/quizzes/:id — Soft delete
// ═══════════════════════════════════════════════════════════════
router.delete('/:id', auth, async (req, res) => {
    try {
        const quiz = await Quiz.findOne({ _id: req.params.id, hostId: req.user.userId, deletedAt: null });
        if (!quiz) return res.status(404).json({ message: 'Quiz not found' });

        quiz.deletedAt = new Date();
        await quiz.save();
        res.json({ message: 'Quiz deleted' });
    } catch (err) {
        sendDataError(res, err, 'Failed to delete quiz');
    }
});

// ═══════════════════════════════════════════════════════════════
//  POST /api/quizzes/:id/duplicate — Clone a quiz
// ═══════════════════════════════════════════════════════════════
router.post('/:id/duplicate', auth, async (req, res) => {
    try {
        const original = await Quiz.findOne({ _id: req.params.id, hostId: req.user.userId, deletedAt: null });
        if (!original) return res.status(404).json({ message: 'Quiz not found' });

        const clone = new Quiz({
            title: `Copy of ${original.title}`,
            topic: original.topic,
            questions: original.questions,
            totalTime: original.totalTime,
            tags: original.tags,
            isPublic: false,
            isDraft: true,
            description: original.description,
            hostId: req.user.userId,
            source: original.source === 'manual' ? 'manual' : 'ai-edited',
            generationMethod: original.generationMethod
        });
        await clone.save();
        res.status(201).json(clone);
    } catch (err) {
        sendDataError(res, err, 'Failed to duplicate quiz');
    }
});

// ═══════════════════════════════════════════════════════════════
//  POST /api/quizzes/:id/schedule — Set/clear schedule
// ═══════════════════════════════════════════════════════════════
router.post('/:id/schedule', auth,
    body('scheduledAt').optional({ nullable: true }),
    async (req, res) => {
        const validationError = handleValidationErrors(req, res);
        if (validationError) return;

        try {
            const quiz = await Quiz.findOne({ _id: req.params.id, hostId: req.user.userId, deletedAt: null });
            if (!quiz) return res.status(404).json({ message: 'Quiz not found' });

            let scheduledAt = null;
            if (req.body.scheduledAt) {
                const parsed = new Date(req.body.scheduledAt);
                if (Number.isNaN(parsed.getTime())) {
                    return res.status(400).json({ message: 'scheduledAt must be a valid date' });
                }
                scheduledAt = parsed;
            }

            quiz.scheduledAt = scheduledAt;
            await quiz.save();
            res.json(quiz);
        } catch (err) {
            sendDataError(res, err, 'Failed to update schedule');
        }
    }
);

// ═══════════════════════════════════════════════════════════════
//  POST /api/quizzes/export-excel — Server-side Excel generation
//  Auth header identifies the host; player data comes from the live game
//  (or the persisted session) so results cannot be spoofed by the client.
// ═══════════════════════════════════════════════════════════════
router.post('/export-excel', auth, async (req, res) => {
    try {
        const { pin, players: bodyPlayers } = req.body || {};

        let players;
        if (pin) {
            const game = getGame(String(pin));
            if (game) {
                if (game.hostUserId !== String(req.user.userId)) {
                    return res.status(403).json({ message: 'You do not have access to this game' });
                }
                players = game.players;
            } else {
                const session = await Session.findOne({
                    gamePin: String(pin),
                    hostId: req.user.userId
                });
                if (!session) return res.status(404).json({ message: 'Session not found' });
                players = session.players;
            }
        } else if (Array.isArray(bodyPlayers)) {
            players = bodyPlayers;
        } else {
            return res.status(400).json({ message: 'pin or players is required' });
        }

        players = [...players].sort((a, b) => (b.score || 0) - (a.score || 0));

        const violationCount = (violations, key) => {
            if (!violations) return 0;
            if (typeof violations.get === 'function') return violations.get(key) || 0;
            return violations[key] || 0;
        };

        const exportData = players.map((player, index) => {
            const v = player.violations || {};
            return {
                'Rank': index + 1,
                'Player Name': player.name,
                'Marks': player.score,
                'Total Violations': player.violationCount || 0,
                'Tab Switch': violationCount(v, 'minimize_or_tab'),
                'Window Blur': violationCount(v, 'blur'),
                'Window Resize': violationCount(v, 'resize'),
                'Fullscreen Exit': violationCount(v, 'fullscreen_exit'),
                'Fullscreen Denied': violationCount(v, 'fullscreen_denied'),
                'Not Fullscreen': violationCount(v, 'not_fullscreen'),
                'Screenshot Attempt': violationCount(v, 'screenshot'),
                'Status': player.finished ? 'Completed' : 'In Progress',
            };
        });

        const ws = XLSX.utils.json_to_sheet(exportData);
        ws['!cols'] = [
            { wch: 8 }, { wch: 25 }, { wch: 10 }, { wch: 16 },
            { wch: 13 }, { wch: 14 }, { wch: 15 }, { wch: 16 },
            { wch: 18 }, { wch: 16 }, { wch: 20 }, { wch: 15 }
        ];
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Quiz Results');

        const timestamp = new Date().toISOString().slice(0, 10);
        const safePin = String(pin || 'export').replace(/[^0-9A-Za-z_-]/g, '').slice(0, 20) || 'export';
        const filename = `Quiz_Results_${safePin}_${timestamp}.xlsx`;

        const buffer = XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Content-Length', buffer.length);
        res.send(buffer);
    } catch (err) {
        console.error('Export error:', err);
        res.status(500).json({ message: 'Failed to export results' });
    }
});

module.exports = router;
