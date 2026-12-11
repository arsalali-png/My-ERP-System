/**
 * Jest globalTeardown - nothing shared to tear down. Each test file owns and
 * stops its own in-memory replica set in afterAll().
 */
module.exports = async function globalTeardown() {
    // Intentionally empty.
};