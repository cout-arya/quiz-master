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
const JWT_SECRET = isProd
    ? (configuredSecret
        && configuredSecret.length >= 32
        && !weakSecrets.has(configuredSecret)
        ? configuredSecret
        : null)
    : (configuredSecret || 'dev-only-insecure-secret');

if (!JWT_SECRET) {
    throw new Error('JWT_SECRET must be set to a random value of at least 32 characters when NODE_ENV=production');
}

module.exports = {
    JWT_SECRET,
    isProd,
    isTest,
    CLIENT_URL: process.env.CLIENT_URL || 'http://localhost:5173',
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL || 'https://openrouter.ai/api/v1'
};
