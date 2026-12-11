/**
 * Jest globalSetup.
 *
 * Kept intentionally small: each test file boots and stops its OWN in-memory
 * replica set in beforeAll/afterAll, which is what gives the suite full
 * isolation. Nothing global needs creating or destroying here.
 *
 * See tests/helpers.js for the MONGOMS_VERSION workaround if the local
 * mongodb-memory-server default conflicts with Jest's sandbox.
 */
module.exports = async function globalSetup() {
    process.env.NODE_ENV = 'test';
    process.env.SEED_DEMO_USERS = 'false';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'jest-test-secret';
};