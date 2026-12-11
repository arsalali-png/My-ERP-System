/**
 * Bootstrap the first Super Admin account.
 *
 * Demo seeding is DISABLED in production (that is the right default), which
 * means a fresh production database has no way to sign in. This script creates
 * (or resets) one account from environment variables:
 *
 *   ADMIN_USERNAME=arsal ADMIN_PASSWORD='a-strong-pass' npm run create-admin
 *
 * Safe to run repeatedly: it upserts the account and rewrites its password,
 * so it doubles as a "reset the admin password" operation.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const CONFIG = require('../config');
const { User } = require('../models/User');

async function main() {
    const username = String(process.env.ADMIN_USERNAME || '').trim().toLowerCase();
    const password = String(process.env.ADMIN_PASSWORD || '');
    const company = process.env.ADMIN_COMPANY || 'ALL';
    const dept = process.env.ADMIN_DEPT || 'Management';

    if (!username || !password) {
        console.error('ADMIN_USERNAME and ADMIN_PASSWORD are both required.');
        console.error('Example: ADMIN_USERNAME=arsal ADMIN_PASSWORD="a-strong-pass" npm run create-admin');
        process.exit(1);
    }
    if (password.length < 8) {
        console.error('ADMIN_PASSWORD must be at least 8 characters.');
        process.exit(1);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(username)) {
        console.error('ADMIN_USERNAME may only contain letters, digits, dot, underscore and hyphen.');
        process.exit(1);
    }

    await mongoose.connect(CONFIG.MONGODB_URI);
    console.log(`[ADMIN] Connected to ${CONFIG.MONGODB_URI.replace(/\/\/.*@/, '//***@')}`);

    // .save() so the pre('save') hook hashes the password.
    const existing = await User.findOne({ username });
    const user = existing || new User({ username });

    user.password = password;   // plaintext in memory only; hashed on save
    user.company = company;
    user.dept = dept;
    user.role = 'SUPERADMIN';
    user.rights = ['gate', 'inventory', 'accounts', 'crm', 'hr'];

    await user.save();

    console.log(`[ADMIN] ${existing ? 'Reset' : 'Created'} Super Admin "${username}" (company: ${company}).`);
    console.log('[ADMIN] Sign in at / with these credentials, then change the password immediately.');

    await mongoose.connection.close();
}

main().catch((error) => {
    console.error('[ADMIN] Failed:', error.message);
    process.exit(1);
});