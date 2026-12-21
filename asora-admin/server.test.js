import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const serverPath = fileURLToPath(new URL('./server.js', import.meta.url));
const adminPassword = 'test-password-for-asora';

async function unusedPort() {
    const listener = createServer();
    await new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', resolve);
    });
    const { port } = listener.address();
    await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    return port;
}

async function startService() {
    const dataDir = mkdtempSync(join(tmpdir(), 'asora-api-test-'));
    const port = await unusedPort();
    const salt = randomBytes(16);
    const passwordHash = `${salt.toString('hex')}:${scryptSync(adminPassword, salt, 64).toString('hex')}`;
    const child = spawn(process.execPath, [serverPath], {
        env: {
            ...process.env,
            ADMIN_PASSWORD_HASH: passwordHash,
            DATA_DIR: dataDir,
            NODE_ENV: 'test',
            PORT: String(port),
            SESSION_SECRET: randomBytes(32).toString('hex')
        },
        stdio: 'ignore'
    });
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        let ready = false;
        for (let attempt = 0; attempt < 80; attempt += 1) {
            if (child.exitCode !== null) throw new Error(`Test server exited with code ${child.exitCode}`);
            try {
                const response = await fetch(`${baseUrl}/api/health`);
                if (response.ok) {
                    ready = true;
                    break;
                }
            } catch {
                await delay(100);
            }
        }
        assert.ok(ready, 'API server did not become ready');
    } catch (error) {
        child.kill();
        rmSync(dataDir, { recursive: true, force: true });
        throw error;
    }

    return {
        baseUrl,
        stop: async () => {
            child.kill();
            await new Promise(resolve => child.once('exit', resolve));
            rmSync(dataDir, { recursive: true, force: true });
        }
    };
}

async function readSseUntil(reader, marker) {
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes(marker)) {
        const { done, value } = await reader.read();
        assert.equal(done, false, 'SSE connection closed before the expected event');
        text += decoder.decode(value, { stream: true });
    }
    return text;
}

test('stores user reports, streams live updates, and manages event reservations', async () => {
    const service = await startService();
    const abortController = new AbortController();
    const adminAbortController = new AbortController();
    let eventReader;
    let adminEventReader;

    try {
        const { baseUrl } = service;
        let response = await fetch(`${baseUrl}/api/health`);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('X-Realtime-Transport'), 'sse');

        for (const img of [
            '/images/guacamayo-rojo.jpg',
            '/images/guacamayo-azul-amarillo.jpg',
            '/images/guacamayo-azul.jpg',
            '/images/loro-hablador.jpg',
            '/images/guacamayos-vuelo-paraguay.jpg',
            '/images/asora-sede-guacamayos.jpg'
        ]) {
            const imgRes = await fetch(`${baseUrl}${img}`);
            assert.equal(imgRes.status, 200, `Expected ${img} to be served`);
            assert.equal(imgRes.headers.get('content-type'), 'image/jpeg');
        }

        response = await fetch(`${baseUrl}/api/sightings`);
        assert.deepEqual((await response.json()).sightings, []);
        response = await fetch(`${baseUrl}/api/agenda`);
        assert.deepEqual((await response.json()).events, []);

        const stream = await fetch(`${baseUrl}/api/events`, { signal: abortController.signal });
        eventReader = stream.body.getReader();
        await readSseUntil(eventReader, 'event: init');

        response = await fetch(`${baseUrl}/api/sightings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                species: 'Guacamayo Rojo',
                count: 2,
                lat: -25.29,
                lng: -57.53,
                location: 'Punto marcado por la persona',
                observer: 'Prueba',
                behavior: 'Volando',
                notes: ''
            })
        });
        assert.equal(response.status, 201);
        const { sighting } = await response.json();
        assert.ok(sighting.id);
        await readSseUntil(eventReader, 'event: sighting:new');

        response = await fetch(`${baseUrl}/api/admin/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: adminPassword })
        });
        assert.equal(response.status, 200);
        const cookie = response.headers.get('set-cookie').split(';')[0];
        response = await fetch(`${baseUrl}/api/admin/stream`);
        assert.equal(response.status, 401);
        const adminStream = await fetch(`${baseUrl}/api/admin/stream`, {
            headers: { Cookie: cookie },
            signal: adminAbortController.signal
        });
        assert.equal(adminStream.status, 200);
        adminEventReader = adminStream.body.getReader();
        await readSseUntil(adminEventReader, 'event: init');

        response = await fetch(`${baseUrl}/api/admin/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
                kind: 'visita',
                title: 'Actividad de prueba',
                description: '',
                location: 'Luque',
                starts_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
                duration_minutes: 60,
                contribution_gs: 40000,
                special_contribution_gs: null,
                capacity: 3
            })
        });
        assert.equal(response.status, 201);
        const { event } = await response.json();
        response = await fetch(`${baseUrl}/api/agenda`);
        assert.equal((await response.json()).events.length, 1);

        response = await fetch(`${baseUrl}/api/bookings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                event_id: event.id,
                name: 'Persona de prueba',
                phone: '0981000000',
                people: 2,
                tier: 'general'
            })
        });
        assert.equal(response.status, 201);
        assert.equal((await response.json()).reservation.total_gs, 80000);
        const privateBookingEvent = await readSseUntil(adminEventReader, 'event: booking:new');
        assert.match(privateBookingEvent, /0981000000/);

        response = await fetch(`${baseUrl}/api/bookings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                event_id: event.id,
                name: 'Otra persona',
                phone: '0981000001',
                people: 2,
                tier: 'general'
            })
        });
        assert.equal(response.status, 409);

        response = await fetch(`${baseUrl}/api/admin/sightings/${encodeURIComponent(sighting.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ status: 'rejected' })
        });
        assert.equal(response.status, 200);
        const publicSightingEvent = await readSseUntil(eventReader, 'event: sighting:updated');
        assert.doesNotMatch(publicSightingEvent, /0981000000/);
        response = await fetch(`${baseUrl}/api/sightings`);
        assert.deepEqual((await response.json()).sightings, []);

        response = await fetch(`${baseUrl}/api/admin/events/${encodeURIComponent(event.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ active: false })
        });
        assert.equal(response.status, 200);
        response = await fetch(`${baseUrl}/api/agenda`);
        assert.deepEqual((await response.json()).events, []);
    } finally {
        abortController.abort();
        adminAbortController.abort();
        if (eventReader) await eventReader.cancel().catch(() => {});
        if (adminEventReader) await adminEventReader.cancel().catch(() => {});
        await service.stop();
    }
});
