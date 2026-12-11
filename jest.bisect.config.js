/**
 * Throwaway jest config: no setupFiles/polyfills, minimal environment.
 * Used to bisect the "Missing required sub-document 'driver'" sandbox issue.
 */
module.exports = {
    testEnvironment: 'node',
    testMatch: ['**/__bisect.test.js'],
    testTimeout: 120000
};
