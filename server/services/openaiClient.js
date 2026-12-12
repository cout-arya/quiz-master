const OpenAI = require('openai');
const { CLIENT_URL, OPENAI_BASE_URL } = require('../config');

// Single shared client so every AI feature uses the same provider, headers
// and key. OpenRouter is OpenAI-compatible, including the /embeddings route.
const openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
    baseURL: OPENAI_BASE_URL,
    defaultHeaders: {
        'HTTP-Referer': CLIENT_URL,
        'X-Title': 'QuizMaster AI'
    }
});

module.exports = openai;
