// Runtime validation coverage for: health endpoint behavior
// @ts-expect-error Node built-in types are unavailable to checkJs in this package.
import assert from 'node:assert/strict';
// @ts-expect-error Node built-in types are unavailable to checkJs in this package.
import { pbkdf2Sync, randomBytes } from 'node:crypto';
// @ts-expect-error Node built-in types are unavailable to checkJs in this package.
import test from 'node:test';
import worker from '../src/worker.js';

function makeLiveUpdatesBinding() {
    return {
        idFromName: () => 'test',
        get: () => ({
            fetch: async request => {
                if (new URL(request.url).pathname === '/rate-limit') {
                    return Response.json({ allowed: true });
                }
                return Response.json({ ok: true });
            }
        })
    };
}

test('GET /api/health returns a healthy JSON response', async () => {
    const response = await worker.fetch(new Request('https://asora.test/api/health'), {});

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Realtime-Transport'), 'websocket');
    assert.deepEqual(await response.json(), { ok: true });
});

test('unknown API routes return a not-found response', async () => {
    const response = await worker.fetch(new Request('https://asora.test/api/unknown'), {});

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'No encontrado.' });
});

test('admin login accepts the maximum PBKDF2 iteration count supported by Workers', async () => {
    const password = 'test-admin-password';
    const iterations = 100000;
    const salt = randomBytes(16);
    const digest = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
    const hash = ['pbkdf2-sha256', iterations, salt.toString('base64url'), digest.toString('base64url')].join(':');
    const response = await worker.fetch(new Request('https://asora.test/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password })
    }), {
        ADMIN_PASSWORD_HASH: hash,
        SESSION_SECRET: randomBytes(48).toString('base64url'),
        LIVE_UPDATES: makeLiveUpdatesBinding()
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.has('Set-Cookie'), true);
    assert.deepEqual(await response.json(), { ok: true });
});

test('admin login rejects PBKDF2 hashes above the Workers iteration limit', async () => {
    const response = await worker.fetch(new Request('https://asora.test/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-admin-password' })
    }), {
        ADMIN_PASSWORD_HASH: 'pbkdf2-sha256:100001:invalid:invalid',
        SESSION_SECRET: randomBytes(48).toString('base64url'),
        LIVE_UPDATES: makeLiveUpdatesBinding()
    });

    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
        error: 'El hash de la contraseña administrativa no está configurado correctamente.'
    });
});
