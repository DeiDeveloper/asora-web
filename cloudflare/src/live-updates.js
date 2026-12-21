import { listUpcomingEvents, listVisibleSightings } from './worker.js';

export class LiveUpdates {
    constructor(state, env) {
        this.state = state;
        this.env = env;
    }

    async fetch(request) {
        const url = new URL(request.url);
        if (request.method === 'POST' && url.pathname === '/broadcast') {
            const update = await request.json();
            this.broadcast(update);
            return Response.json({ ok: true });
        }
        if (request.method === 'POST' && url.pathname === '/rate-limit') {
            return this.checkRateLimit(request);
        }
        if (request.method === 'POST' && url.pathname === '/rate-limit/reset') {
            const { key } = await request.json();
            await this.state.storage.delete(key);
            return Response.json({ ok: true });
        }
        if (request.method === 'GET' && url.pathname === '/connect') {
            return this.connect(url);
        }
        return new Response('Not found', { status: 404 });
    }

    async connect(url) {
        if (url.searchParams.get('role') !== 'public' && url.searchParams.get('role') !== 'admin') {
            return new Response('Invalid connection role', { status: 400 });
        }
        const role = url.searchParams.get('role');
        const pair = new WebSocketPair();
        const client = pair[0];
        const socket = pair[1];
        this.state.acceptWebSocket(socket, [role]);

        try {
            const payload = role === 'admin'
                ? {}
                : {
                    sightings: await listVisibleSightings(this.env.DB),
                    events: await listUpcomingEvents(this.env.DB)
                };
            socket.send(JSON.stringify({ type: 'init', payload }));
        } catch (error) {
            socket.close(1011, 'Unable to load initial data');
            throw error;
        }

        return new Response(null, { status: 101, webSocket: client });
    }

    async checkRateLimit(request) {
        const { key, limit, windowMs } = await request.json();
        if (typeof key !== 'string' || !Number.isInteger(limit) || !Number.isInteger(windowMs)) {
            return Response.json({ error: 'Invalid rate limit request' }, { status: 400 });
        }
        const now = Date.now();
        const bucket = await this.state.storage.get(key);
        if (!bucket || now - bucket.start >= windowMs) {
            await this.state.storage.put(key, { start: now, count: 1 });
            return Response.json({ allowed: true });
        }
        if (bucket.count >= limit) return Response.json({ allowed: false });
        await this.state.storage.put(key, { ...bucket, count: bucket.count + 1 });
        return Response.json({ allowed: true });
    }

    broadcast(update) {
        const message = JSON.stringify(update);
        for (const socket of this.state.getWebSockets('admin')) {
            try {
                socket.send(message);
            } catch {
                try { socket.close(1011, 'Send failed'); } catch {}
            }
        }
        if (update.type !== 'booking:new' && update.type !== 'booking:updated') {
            for (const socket of this.state.getWebSockets('public')) {
                try {
                    socket.send(message);
                } catch {
                    try { socket.close(1011, 'Send failed'); } catch {}
                }
            }
        }
    }

    webSocketMessage(socket, message) {
        if (message === 'ping' || message === '{"type":"ping"}') {
            try {
                socket.send(JSON.stringify({ type: 'pong' }));
            } catch {}
        }
    }

    webSocketClose() {}

    webSocketError() {}
}
