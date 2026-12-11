/**
 * Centralised runtime configuration.
 *
 * Every value comes from the environment (see .env.example) so that secrets
 * never live in the source tree. Modules import from here instead of reading
 * process.env scattered around the codebase.
 */
require('dotenv').config();

const DEFAULT_JWT_SECRET = 'arsal-erp-dev-secret-CHANGE-ME';

const IS_PRODUCTION = process.env.NODE_ENV === 'production';

const CONFIG = {
    PORT: Number(process.env.PORT) || 4000,
    // In production we REQUIRE an explicit MongoDB Atlas URI. In development we
    // fall back to a local MongoDB for convenience.
    MONGODB_URI: process.env.MONGODB_URI || (IS_PRODUCTION ? '' : 'mongodb://localhost:27017/arsal_erp'),

    JWT_SECRET: process.env.JWT_SECRET || DEFAULT_JWT_SECRET,
    JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '8h',
    BCRYPT_SALT_ROUNDS: Number(process.env.BCRYPT_SALT_ROUNDS) || 12,

    CORS_ORIGINS: String(
        process.env.CORS_ORIGIN || 'http://localhost:3000,http://localhost:5500,http://localhost:8123'
    ).split(',').map((origin) => origin.trim()).filter(Boolean),

    IS_PRODUCTION,

    // Demo accounts are only seeded outside production, and never overwrite an
    // existing user - otherwise a rotated password would be silently reset.
    SEED_DEMO_USERS: !IS_PRODUCTION && String(process.env.SEED_DEMO_USERS) !== 'false'
};

// Refuse to run in production while the signing key still has its default value.
if (IS_PRODUCTION && CONFIG.JWT_SECRET === DEFAULT_JWT_SECRET) {
    console.error('[SECURITY] Refusing to start: JWT_SECRET still has its default value.');
    process.exit(1);
}

// Never fall back to a local/default database in production. This also ensures
// the in-memory MongoDB (mongodb-memory-server) is never used in production,
// since it is a devDependency loaded only by local dev scripts.
if (IS_PRODUCTION && !process.env.MONGODB_URI) {
    console.error('[SECURITY] Refusing to start: MONGODB_URI must be set in production (MongoDB Atlas connection string).');
    process.exit(1);
}

module.exports = CONFIG;