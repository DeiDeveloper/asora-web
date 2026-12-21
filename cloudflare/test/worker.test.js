// Runtime validation coverage for: health endpoint behavior
// @ts-expect-error Node built-in types are unavailable to checkJs in this package.
import assert from 'node:assert/strict';
// @ts-expect-error Node built-in types are unavailable to checkJs in this package.
import test from 'node:test';
import worker from '../src/worker.js';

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
