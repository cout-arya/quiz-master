const openai = require('./openaiClient');
const { embedQuery } = require('./embedder');

const MODEL = 'openai/gpt-4o-mini';
const MAX_RETRIES = 3;

const SYSTEM_PROMPT = `You are an expert quiz generator. Generate exactly {numQuestions} multiple-choice questions based ONLY on the provided context. Do not use outside knowledge.
Rules:
- Each question must be directly answerable from the context
- 4 options per question (A, B, C, D)
- Exactly one correct answer
- Vary difficulty: 30% easy, 50% medium, 20% hard
- No meta-questions about the document itself (e.g. "According to the text...")
- Return ONLY a JSON array, no markdown, no explanation

Format:
[
  {
    "question": "...",
    "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
    "correctAnswer": "A",
    "difficulty": "medium",
    "explanation": "Brief explanation referencing the source material"
  }
]`;

/**
 * Strip markdown fences and parse a JSON payload from an LLM response.
 */
function parseJson(text) {
    if (typeof text !== 'string' || !text.trim()) {
        throw new Error('AI returned an empty response');
    }

    let cleaned = text.trim();
    const match = cleaned.match(/```json\s*([\s\S]*?)\s*```/i);
    if (match) {
        cleaned = match[1];
    } else {
        cleaned = cleaned.replace(/```json/gi, '').replace(/```/g, '').trim();
    }

    return JSON.parse(cleaned);
}

/**
 * Validate and normalize a RAG question so a single malformed item cannot
 * poison the whole batch (or crash Mongoose later).
 */
function normalizeQuestion(raw, index, timeLimit) {
    if (!raw || typeof raw !== 'object') {
        throw new Error(`Question ${index + 1} is not an object`);
    }

    const text = typeof raw.question === 'string' ? raw.question.trim()
        : typeof raw.text === 'string' ? raw.text.trim()
            : '';
    const options = Array.isArray(raw.options)
        ? raw.options.map(option => String(option).replace(/^[A-D][.)]\s*/i, '').trim()).filter(Boolean)
        : [];

    if (!text || options.length < 2) {
        throw new Error(`Question ${index + 1} is missing text or options`);
    }

    let correctIndex = null;
    if (Number.isInteger(raw.correctIndex)) {
        correctIndex = raw.correctIndex;
    } else if (typeof raw.correctAnswer === 'string' && raw.correctAnswer.trim()) {
        const answer = raw.correctAnswer.trim();
        const letter = answer.charAt(0).toUpperCase();
        if (/[A-D]/.test(letter)) {
            correctIndex = letter.charCodeAt(0) - 65;
        } else if (Number.isInteger(Number(answer))) {
            correctIndex = Number(answer);
        }
    }

    if (correctIndex === null || correctIndex < 0 || correctIndex >= options.length) {
        throw new Error(`Question ${index + 1} has an invalid correct answer`);
    }

    return {
        text,
        options,
        correctIndex,
        timeLimit,
        difficulty: ['easy', 'medium', 'hard'].includes(raw.difficulty) ? raw.difficulty : 'medium',
        explanation: typeof raw.explanation === 'string' ? raw.explanation.slice(0, 1000) : ''
    };
}

/**
 * Generate quiz questions using RAG: retrieve relevant chunks, then prompt LLM.
 *
 * @param {Object} params
 * @param {string} params.query - User's topic/query for quiz generation
 * @param {import('./vectorStore').QuizVectorStore} params.vectorStore - Populated vector store
 * @param {number} params.numQuestions - Number of questions to generate
 * @param {number} params.timeLimit - Time limit per question (passed through)
 * @returns {Promise<{questions: Array, sourceChunks: Array}>}
 */
async function generateRagQuiz({ query, vectorStore, numQuestions = 5, timeLimit = 20 }) {
    const requested = Math.min(Math.max(Number(numQuestions) || 5, 1), 20);

    // Step 1: Embed the query
    const queryEmbedding = await embedQuery(query);

    // Step 2: Retrieve top 8 relevant chunks
    const topChunks = await vectorStore.similaritySearch(queryEmbedding, 8);

    if (topChunks.length === 0) {
        throw new Error('No relevant content found in the uploaded document');
    }

    // Step 3: Build context string
    const contextString = topChunks
        .map((chunk, i) => `[Chunk ${i + 1} | Page ~${chunk.pageApprox} | Relevance: ${(chunk.score * 100).toFixed(1)}%]\n${chunk.text}`)
        .join('\n\n---\n\n');

    // Step 4: Build the prompt
    const systemPrompt = SYSTEM_PROMPT.replace('{numQuestions}', requested.toString());
    const userPrompt = `Context from uploaded document:\n\n${contextString}\n\n---\n\nGenerate exactly ${requested} multiple-choice questions based on the above context.`;

    // Step 5: Call LLM, retrying on bad/partial JSON
    let lastError = null;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        try {
            const response = await openai.chat.completions.create({
                model: MODEL,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt }
                ],
                temperature: 0.7,
                max_tokens: 4000,
            });

            const parsed = parseJson(response.choices[0].message.content);
            if (!Array.isArray(parsed) || parsed.length === 0) {
                throw new Error('AI returned no questions');
            }
            if (parsed.length > 20) {
                throw new Error('AI returned more than 20 questions');
            }

            const questions = parsed.map((q, index) => normalizeQuestion(q, index, timeLimit));

            // Return top 3 source chunks for transparency
            const sourceChunks = topChunks.slice(0, 3).map(c => ({
                text: c.text.substring(0, 500),
                chunkIndex: c.chunkIndex
            }));

            return { questions, sourceChunks };
        } catch (err) {
            lastError = err;
            console.error(`RAG attempt ${attempt + 1}/${MAX_RETRIES} failed:`, err.message);
            if (attempt < MAX_RETRIES - 1) {
                await new Promise(r => setTimeout(r, 1000 * (2 ** attempt)));
            }
        }
    }

    throw new Error(`RAG generation failed: ${lastError?.message || 'unknown error'}`);
}

module.exports = { generateRagQuiz };
