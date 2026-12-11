/* Throwaway: verify the bootstrapped admin can sign in. Prints NOTHING secret. */
require('dotenv').config();
const mongoose = require('mongoose');
const CONFIG = require('../config');
const { User } = require('../models/User');

(async () => {
    const username = String(process.env.ADMIN_USERNAME || '');
    if (!CONFIG.MONGODB_URI.startsWith('mongodb://127.0.0.1')) {
        throw new Error('This check must run against the local scratch DB only.');
    }
    await mongoose.connect(CONFIG.MONGODB_URI);

    const user = await User.findOne({ username: username.toLowerCase() }).select('+password');
    console.log('[CHECK] user in DB:', user ? 'YES' : 'NO',
        user ? `(role: ${user.role}, company: ${user.company})` : '');

    if (!user) { await mongoose.connection.close(); console.log('[CHECK] FAIL: not found'); process.exit(1); }

    const pw = String(process.env.ADMIN_PASSWORD || '');
    const ok = await user.verifyPassword(pw);
    console.log('[CHECK] ADMIN_PASSWORD against stored hash:', ok ? 'MATCH' : 'MISMATCH',
        `(password env length: ${pw.length})`);

    await mongoose.connection.close();
    process.exit(ok ? 0 : 1);
})().catch(e => { console.error('[CHECK] error:', e.message); process.exit(1); });
