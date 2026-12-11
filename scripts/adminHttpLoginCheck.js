/* Throwaway: HTTP login sanity check. Prints NOTHING secret. */
require('dotenv').config();
const pw = String(process.env.ADMIN_PASSWORD || '');

(async () => {
    const res = await fetch('http://localhost:4000/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: process.env.ADMIN_USERNAME, password: pw })
    });
    const body = await res.json().catch(() => null);
    console.log('[HTTP] status:', res.status);
    if (res.ok) {
        console.log('[HTTP] role:', body.user.role, '| company:', body.user.company,
            '| token received:', typeof body.token === 'string' && body.token.length > 20);
    } else {
        console.log('[HTTP] message:', body && body.message);
    }
    process.exit(res.ok ? 0 : 1);
})().catch(e => { console.error('[HTTP] error:', e.message); process.exit(1); });
