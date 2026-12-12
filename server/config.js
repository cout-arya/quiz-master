const isProd = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

// In production a real secret is mandatory. In development/test we allow a
// well-known fallback so a fresh clone can run without extra setup.
const configuredSecret = process.env.JWT_SECRET;
const weakSecrets = new Set([
    'replace_this_with_a_secure_secret',
    'your_jwt_secret',
    'secret',
    'changeme'
]);

let JWT_SECRET;

if (isProd) {
    const missing = [];

    if (!configuredSecret || configuredSecret.length < 32 || weakSecrets.has(configuredSecret)) {
        missing.push('JWT_SECRET (at least 32 random characters)');
    }
    if (!process.env.MONGODB_URI) {
        missing.push('MONGODB_URI');
    }
    if (!process.env.OPENAI_API_KEY) {
        missing.push('OPENAI_API_KEY');
    }
    if (!process.env.CLIENT_URL) {
        missing.push('CLIENT_URL (public URL of this app, e.g. https://your-app.onrender.com)');
    }

    if (missing.length > 0) {
        throw new Error(
            'Missing or invalid production environment variables:\n  - '
            + missing.join('\n  - ')
            + '\nSet these in your hosting provider\'s dashboard (Render, Railway, Heroku, etc.).'
        );
    }

    JWT_SECRET = configuredSecret;
} else {
    JWT_SECRET = configuredSecret || 'dev-only-insecure-secret';
}

module.exports = {
    JWT_SECRET,
    isProd,
    isTest,
    CLIENT_URL: process.env.CLIENT_URL || 'http://localhost:5173',
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL || 'https://openrouter.ai/api/v1'
};
