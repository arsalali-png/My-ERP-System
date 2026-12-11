/**
 * Authentication: credential verification, JWT issuing/validation,
 * password storage and the brute-force throttle.
 */
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const {
    TEST_SECRET, startTestServer, stopTestServer, clearDatabase, createUser
} = require('./helpers');

let app;

beforeAll(async () => { app = await startTestServer(); });
afterAll(stopTestServer);
beforeEach(clearDatabase);

describe('POST /api/v1/auth/login', () => {
    test('issues a token and a password-free user profile', async () => {
        await createUser({ username: 'storekeeper', password: 'correct-horse', role: 'USER', rights: ['inventory'] });

        const res = await request(app)
            .post('/api/v1/auth/login')
            .send({ username: 'storekeeper', password: 'correct-horse' });

        expect(res.status).toBe(200);
        expect(typeof res.body.token).toBe('string');
        expect(res.body.user).toMatchObject({ username: 'storekeeper', role: 'USER', rights: ['inventory'] });
        expect(res.body.user.password).toBeUndefined();
    });

    test('stores the password as a bcrypt hash, never in plaintext', async () => {
        await createUser({ username: 'hashed', password: 'plaintext-should-never-persist' });

        const raw = await mongoose.connection.collection('users').findOne({ username: 'hashed' });
        expect(raw.password).not.toBe('plaintext-should-never-persist');
        expect(raw.password).toMatch(/^\$2[aby]\$\d{2}\$/);
        expect(JSON.stringify(raw)).not.toContain('plaintext-should-never-persist');
    });

    test('never returns a password hash in the response', async () => {
        await createUser({ username: 'leaky', password: 'secret123' });
        const res = await request(app).post('/api/v1/auth/login').send({ username: 'leaky', password: 'secret123' });
        expect(JSON.stringify(res.body)).not.toContain('$2b$');
        expect(res.body.user.password).toBeUndefined();
    });

    test('rejects a wrong password with 401', async () => {
        await createUser({ username: 'storekeeper', password: 'correct-horse' });
        const res = await request(app).post('/api/v1/auth/login').send({ username: 'storekeeper', password: 'wrong' });
        expect(res.status).toBe(401);
        expect(res.body.message).toBe('Invalid username or password.');
    });

    test('returns an identical message for an unknown user (no username enumeration)', async () => {
        await createUser({ username: 'known', password: 'correct-horse' });

        const wrongPassword = await request(app).post('/api/v1/auth/login').send({ username: 'known', password: 'nope' });
        const unknownUser = await request(app).post('/api/v1/auth/login').send({ username: 'ghost', password: 'nope' });

        expect(unknownUser.status).toBe(401);
        expect(unknownUser.body.message).toBe(wrongPassword.body.message);
    });

    test('rejects a missing username or password with 400', async () => {
        await createUser({ username: 'someone', password: 'secret123' });
        expect((await request(app).post('/api/v1/auth/login').send({ username: 'someone' })).status).toBe(400);
        expect((await request(app).post('/api/v1/auth/login').send({ password: 'x' })).status).toBe(400);
        expect((await request(app).post('/api/v1/auth/login').send({})).status).toBe(400);
    });

    test('rejects a malformed JSON body with 400', async () => {
        const res = await request(app)
            .post('/api/v1/auth/login')
            .set('Content-Type', 'application/json')
            .send('{not-json');
        expect(res.status).toBe(400);
    });

    test('is case-insensitive on the username', async () => {
        await createUser({ username: 'storekeeper', password: 'secret123' });
        const res = await request(app).post('/api/v1/auth/login').send({ username: 'StoreKeeper', password: 'secret123' });
        expect(res.status).toBe(200);
    });

    test('throttles repeated failures with 429', async () => {
        await createUser({ username: 'bruteforce', password: 'secret123' });
        let throttled = false;
        for (let i = 0; i < 15; i++) {
            // eslint-disable-next-line no-await-in-loop
            const res = await request(app).post('/api/v1/auth/login').send({ username: 'bruteforce', password: `guess-${i}` });
            if (res.status === 429) { throttled = true; break; }
        }
        expect(throttled).toBe(true);
    });

    test('clears the throttle after a successful sign-in', async () => {
        await createUser({ username: 'forgetful', password: 'secret123' });

        for (let i = 0; i < 8; i++) {
            // eslint-disable-next-line no-await-in-loop
            await request(app).post('/api/v1/auth/login').send({ username: 'forgetful', password: 'wrong' });
        }
        const ok = await request(app).post('/api/v1/auth/login').send({ username: 'forgetful', password: 'secret123' });
        expect(ok.status).toBe(200);

        // The counter was reset, so a fresh bad attempt must not be blocked yet.
        const again = await request(app).post('/api/v1/auth/login').send({ username: 'forgetful', password: 'wrong' });
        expect(again.status).toBe(401);
    });
});

describe('JWT contents', () => {
    test('carries the user id, role and rights', async () => {
        await createUser({ username: 'gate+store', password: 'secret123', role: 'USER', rights: ['gate', 'inventory'] });
        const res = await request(app).post('/api/v1/auth/login').send({ username: 'gate+store', password: 'secret123' });

        const claims = jwt.verify(res.body.token, TEST_SECRET);
        expect(typeof claims.sub).toBe('string');
        expect(claims.sub).toHaveLength(24);
        expect(claims.role).toBe('USER');
        expect(claims.rights).toEqual(['gate', 'inventory']);
        expect(claims.exp).toBeGreaterThan(claims.iat);
    });

    test('does not embed the password', async () => {
        await createUser({ username: 'safe', password: 'do-not-leak-me' });
        const res = await request(app).post('/api/v1/auth/login').send({ username: 'safe', password: 'do-not-leak-me' });
        const claims = jwt.verify(res.body.token, TEST_SECRET);
        expect(JSON.stringify(claims)).not.toContain('do-not-leak-me');
    });
});

describe('GET /api/v1/auth/me', () => {
    test('returns the profile behind a valid token', async () => {
        await createUser({ username: 'me-user', password: 'secret123', rights: ['hr'] });
        const login = await request(app).post('/api/v1/auth/login').send({ username: 'me-user', password: 'secret123' });

        const res = await request(app)
            .get('/api/v1/auth/me')
            .set('Authorization', `Bearer ${login.body.token}`);

        expect(res.status).toBe(200);
        expect(res.body.user.username).toBe('me-user');
        expect(res.body.user.rights).toEqual(['hr']);
    });

    test('rejects a missing, malformed, tampered or foreign-signed token', async () => {
        await createUser({ username: 'me-user', password: 'secret123' });
        const login = await request(app).post('/api/v1/auth/login').send({ username: 'me-user', password: 'secret123' });
        const valid = login.body.token;

        expect((await request(app).get('/api/v1/auth/me')).status).toBe(401);
        expect((await request(app).get('/api/v1/auth/me').set('Authorization', 'Bearer nonsense')).status).toBe(401);
        expect((await request(app).get('/api/v1/auth/me').set('Authorization', valid)).status).toBe(401);
        expect((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${valid.slice(0, -3)}abc`)).status).toBe(401);

        const foreign = jwt.sign({ sub: 'x', role: 'SUPERADMIN' }, 'attacker-secret', { expiresIn: '1h' });
        expect((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${foreign}`)).status).toBe(401);
    });

    test('rejects an expired token with a clear message', async () => {
        const expired = jwt.sign({ sub: 'x', username: 'old', role: 'USER', rights: [] }, TEST_SECRET, { expiresIn: -10 });
        const res = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${expired}`);
        expect(res.status).toBe(401);
        expect(res.body.message).toMatch(/expired/i);
    });
});

describe('Session lifecycle', () => {
    test('a password change invalidates the old password', async () => {
        const user = await createUser({ username: 'rotator', password: 'old-password' });

        user.password = 'new-password';
        await user.save();

        expect((await request(app).post('/api/v1/auth/login').send({ username: 'rotator', password: 'old-password' })).status).toBe(401);
        expect((await request(app).post('/api/v1/auth/login').send({ username: 'rotator', password: 'new-password' })).status).toBe(200);
    });

    test('refuses to delete your own account (lockout protection)', async () => {
        const user = await createUser({ username: 'suicide', password: 'secret123', role: 'SUPERADMIN' });
        const token = jwt.sign({ sub: user._id.toString(), username: user.username, role: 'SUPERADMIN', rights: [] }, TEST_SECRET, { expiresIn: '1h' });

        const res = await request(app).delete('/api/v1/users/suicide').set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/own account/i);
    });
});