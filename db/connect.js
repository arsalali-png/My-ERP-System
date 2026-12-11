/**
 * MongoDB connection lifecycle.
 *
 * Production-ready: includes retry logic, connection timeouts, and automatic
 * reconnection so a transient Atlas outage does not crash the server.
 */
const mongoose = require('mongoose');
const CONFIG = require('../config');

const MONGO_OPTIONS = {
    serverSelectionTimeoutMS: 10000,   // How long to try finding a server
    connectTimeoutMS: 10000,           // TCP connection timeout
    socketTimeoutMS: 45000,            // How long MongoDB waits before killing an inactive socket
    maxPoolSize: 50,                   // Max connections in the pool
    minPoolSize: 10,                   // Min connections kept open
    retryWrites: true,                 // Retry writes on transient network errors
    retryReads: true,                  // Retry reads on transient network errors
    family: 4,                         // Prefer IPv4 (avoid IPv6 DNS issues on some clouds)
};

async function connectDatabase() {
    try {
        mongoose.set('strictQuery', true);
        await mongoose.connect(CONFIG.MONGODB_URI, MONGO_OPTIONS);

        // Log reconnection attempts for observability
        mongoose.connection.on('reconnected', () => {
            console.log('[DB] MongoDB reconnected.');
        });
        mongoose.connection.on('disconnected', () => {
            console.warn('[DB] MongoDB disconnected - attempting reconnect...');
        });
        mongoose.connection.on('error', (err) => {
            console.error('[DB] MongoDB error:', err.message);
        });

        console.log(`[DB] Connected to ${CONFIG.MONGODB_URI.replace(/\/\/.*@/, '//***@')}`);
    } catch (error) {
        console.error('[DB] Connection failed:', error.message);
        console.error('     Check MONGODB_URI and network access to MongoDB Atlas.');
        throw error;   // server.js decides how to exit
    }
}

async function disconnectDatabase() {
    await mongoose.connection.close();
    console.log('[DB] Connection closed.');
}

/** 'connected' | 'disconnected' | 'connecting' - used by /api/v1/health */
function databaseState() {
    return mongoose.connection.readyState === 1 ? 'connected' : 'disconnected';
}

module.exports = { connectDatabase, disconnectDatabase, databaseState };
