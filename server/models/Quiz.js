const mongoose = require('mongoose');

const QuestionSchema = new mongoose.Schema({
    text: { type: String, required: true, trim: true },
    options: {
        type: [String],
        required: true,
        validate: {
            validator: options => Array.isArray(options)
                && options.length >= 2
                && options.length <= 6
                && options.every(opt => typeof opt === 'string' && opt.trim().length > 0),
            message: 'Each question needs between 2 and 6 non-empty options'
        }
    },
    correctIndex: { type: Number, required: true, min: 0 },
    timeLimit: { type: Number, default: 20, min: 1 },
    difficulty: {
        type: String,
        enum: ['easy', 'medium', 'hard'],
        default: 'medium'
    },
    explanation: { type: String, default: '' }
});

const SourceChunkSchema = new mongoose.Schema({
    text: String,
    chunkIndex: Number
}, { _id: false });

const QuizSchema = new mongoose.Schema({
    title: { type: String, required: true, trim: true },
    topic: String,
    questions: {
        type: [QuestionSchema],
        required: true,
        validate: {
            validator: questions => Array.isArray(questions) && questions.length >= 1 && questions.length <= 20,
            message: 'A quiz must contain between 1 and 20 questions'
        }
    },
    totalTime: { type: Number, default: 10, min: 1 },
    createdAt: { type: Date, default: Date.now },

    // ─── Quiz Library Fields ───
    hostId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    tags: [String],
    isPublic: { type: Boolean, default: false },
    isDraft: { type: Boolean, default: false },
    usageCount: { type: Number, default: 0 },
    scheduledAt: { type: Date, default: null },
    description: { type: String, default: '' },
    source: { type: String, enum: ['ai', 'manual', 'ai-edited'], default: 'ai' },
    deletedAt: { type: Date, default: null },

    // ─── RAG Pipeline Fields ───
    ragUsed: { type: Boolean, default: false },
    sourceChunks: [SourceChunkSchema],
    generationMethod: {
        type: String,
        enum: ['topic', 'pdf-rag', 'pdf-direct', 'manual'],
        default: 'topic'
    }
});

// Index for common queries
QuizSchema.index({ hostId: 1, deletedAt: 1 });
QuizSchema.index({ isPublic: 1, scheduledAt: 1 });

module.exports = mongoose.model('Quiz', QuizSchema);
