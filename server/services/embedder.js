const openai = require('./openaiClient');

const EMBEDDING_MODEL = 'openai/text-embedding-3-small';
const BATCH_SIZE = 20;

function normalizeTexts(texts) {
    if (!Array.isArray(texts)) {
        throw new Error('embedTexts expects an array of strings');
    }
    return texts
        .filter(text => typeof text === 'string')
        .map(text => text.trim())
        .filter(Boolean);
}

/**
 * Embed an array of text chunks using OpenAI text-embedding-3-small.
 * Processes in batches of 20 to respect rate limits.
 *
 * @param {string[]} texts - Array of text strings to embed
 * @returns {Promise<Float32Array[]>} Array of embedding vectors
 */
async function embedTexts(texts) {
    const input = normalizeTexts(texts);
    if (input.length === 0) {
        throw new Error('No text content to embed');
    }

    const allEmbeddings = [];

    for (let i = 0; i < input.length; i += BATCH_SIZE) {
        const batch = input.slice(i, i + BATCH_SIZE);

        const response = await openai.embeddings.create({
            model: EMBEDDING_MODEL,
            input: batch,
        });

        for (const item of response.data || []) {
            if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
                throw new Error('Embedding provider returned an empty vector');
            }
            allEmbeddings.push(new Float32Array(item.embedding));
        }

        // Small delay between batches to avoid rate limits
        if (i + BATCH_SIZE < input.length) {
            await new Promise(r => setTimeout(r, 200));
        }
    }

    if (allEmbeddings.length !== input.length) {
        throw new Error('Embedding provider returned an unexpected number of vectors');
    }

    return allEmbeddings;
}

/**
 * Embed a single query string.
 *
 * @param {string} query - Text to embed
 * @returns {Promise<Float32Array>} Embedding vector
 */
async function embedQuery(query) {
    if (typeof query !== 'string' || !query.trim()) {
        throw new Error('embedQuery expects a non-empty string');
    }

    const response = await openai.embeddings.create({
        model: EMBEDDING_MODEL,
        input: query.trim(),
    });

    const vector = response.data?.[0]?.embedding;
    if (!Array.isArray(vector) || vector.length === 0) {
        throw new Error('Embedding provider returned an empty vector');
    }

    return new Float32Array(vector);
}

module.exports = { embedTexts, embedQuery };
