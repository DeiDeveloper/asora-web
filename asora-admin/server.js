import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync } from 'node:fs';
import { resolve, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    createHmac,
    randomBytes,
    scryptSync,
    timingSafeEqual,
    randomUUID
} from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';

const appDir = fileURLToPath(new URL('.', import.meta.url));
const projectDir = resolve(appDir, '..');
const dataDir = resolve(process.env.DATA_DIR || join(appDir, 'data'));
const databasePath = join(dataDir, 'asora.sqlite');
const allowedOrigins = new Set(
    (process.env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(origin => origin.trim())
        .filter(Boolean)
);
const port = Number(process.env.PORT || 4173);
const adminPasswordHash = process.env.ADMIN_PASSWORD_HASH || '';
const sessionSecret = process.env.SESSION_SECRET || '';
const sessionLifetimeSeconds = 8 * 60 * 60;
const speciesNames = new Set([
    'Guacamayo Rojo',
    'Guacamayo Azul y Amarillo',
    'Guacamayo Azul',
    'Loro Hablador'
]);
const publicClients = new Set();
const adminClients = new Set();
const rateBuckets = new Map();

if (process.argv.includes('--hash-admin')) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question('Nueva contraseña de administración (mínimo 16 caracteres): ', password => {
        rl.close();
        if (password.length < 16) {
            console.error('La contraseña debe tener al menos 16 caracteres.');
            process.exitCode = 1;
            return;
        }
        const salt = randomBytes(16);
        const hash = scryptSync(password, salt, 64);
        console.log(`ADMIN_PASSWORD_HASH=${salt.toString('hex')}:${hash.toString('hex')}`);
    });
} else {
    startServer();
}

function startServer() {
    if (process.env.NODE_ENV === 'production' && (!adminPasswordHash || sessionSecret.length < 32)) {
        throw new Error('Production requires ADMIN_PASSWORD_HASH and a SESSION_SECRET of at least 32 characters.');
    }

    mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(databasePath);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS sightings (
            id TEXT PRIMARY KEY,
            species TEXT NOT NULL,
            count INTEGER NOT NULL,
            lat REAL NOT NULL,
            lng REAL NOT NULL,
            location TEXT NOT NULL,
            observer TEXT NOT NULL,
            behavior TEXT NOT NULL DEFAULT '',
            notes TEXT NOT NULL DEFAULT '',
            image_data TEXT NOT NULL DEFAULT '',
            observed_at TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'reviewed', 'rejected')),
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agenda_events (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('visita', 'taller')),
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            location TEXT NOT NULL DEFAULT '',
            starts_at TEXT NOT NULL,
            duration_minutes INTEGER NOT NULL,
            contribution_gs INTEGER NOT NULL,
            special_contribution_gs INTEGER,
            capacity INTEGER,
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS reservations (
            id TEXT PRIMARY KEY,
            event_id TEXT NOT NULL REFERENCES agenda_events(id),
            name TEXT NOT NULL,
            phone TEXT NOT NULL,
            people INTEGER NOT NULL,
            tier TEXT NOT NULL CHECK (tier IN ('general', 'special')),
            contribution_per_person INTEGER NOT NULL,
            total_gs INTEGER NOT NULL,
            notes TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'confirmed', 'cancelled')),
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sightings_created ON sightings(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_events_start ON agenda_events(starts_at, active);
        CREATE INDEX IF NOT EXISTS idx_reservations_created ON reservations(created_at DESC);
    `);

    const server = createServer((req, res) => {
        handleRequest(req, res, db).catch(error => {
            if (res.headersSent) {
                res.end();
                return;
            }
            const status = error instanceof HttpError ? error.status : 500;
            if (status === 500) console.error(error);
            sendJson(res, status, { error: status === 500 ? 'Error interno del servidor.' : error.message });
        });
    });

    server.listen(port, '0.0.0.0', () => {
        console.log(`ASORA web/API listening on port ${port}; database: ${databasePath}`);
    });

    const close = () => {
        for (const client of publicClients) client.end();
        for (const client of adminClients) client.end();
        db.close();
        server.close();
    };
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
}

async function handleRequest(req, res, db) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (!applyCors(req, res)) {
        sendJson(res, 403, { error: 'Origen no autorizado.' });
        return;
    }
    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, { ok: true }, { 'X-Realtime-Transport': 'sse' });
        return;
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
        streamUpdates(req, res, db, false);
        return;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/stream') {
        requireAdmin(req);
        streamUpdates(req, res, db, true);
        return;
    }
    if (req.method === 'GET' && url.pathname === '/api/sightings') {
        sendJson(res, 200, { sightings: listSightings(db).filter(item => item.status !== 'rejected') });
        return;
    }
    if (req.method === 'POST' && url.pathname === '/api/sightings') {
        if (!allowRate(req, 'sighting', 12, 15 * 60 * 1000)) {
            throw new HttpError(429, 'Se alcanzó el límite temporal de reportes. Intentá nuevamente más tarde.');
        }
        const payload = await readJson(req);
        const sighting = createSighting(db, payload);
        broadcast('sighting:new', sighting);
        sendJson(res, 201, { sighting });
        return;
    }
    if (req.method === 'GET' && url.pathname === '/api/agenda') {
        sendJson(res, 200, { events: listUpcomingEvents(db) });
        return;
    }
    if (req.method === 'POST' && url.pathname === '/api/bookings') {
        if (!allowRate(req, 'booking', 8, 15 * 60 * 1000)) {
            throw new HttpError(429, 'Se alcanzó el límite temporal de reservas. Intentá nuevamente más tarde.');
        }
        const payload = await readJson(req);
        const reservation = createReservation(db, payload);
        broadcast('booking:new', reservation);
        sendJson(res, 201, { reservation });
        return;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/login') {
        if (!allowRate(req, 'login', 8, 15 * 60 * 1000)) {
            throw new HttpError(429, 'Demasiados intentos. Esperá unos minutos e intentá de nuevo.');
        }
        if (!adminPasswordHash) throw new HttpError(503, 'La cuenta administrativa todavía no fue configurada.');
        const payload = await readJson(req, 4096);
        if (!verifyAdminPassword(String(payload.password || ''))) {
            throw new HttpError(401, 'Contraseña incorrecta.');
        }
        setAdminCookie(res);
        sendJson(res, 200, { ok: true });
        return;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/logout') {
        requireAdmin(req);
        clearAdminCookie(res);
        sendJson(res, 200, { ok: true });
        return;
    }
    if (url.pathname.startsWith('/api/admin/')) {
        requireAdmin(req);
        if (await handleAdminApi(req, res, url, db)) return;
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/asora_paraguay_conservaci_n_y_monitoreo_de_aves.html')) {
        serveFile(res, join(projectDir, 'asora_paraguay_conservaci_n_y_monitoreo_de_aves.html'), 'text/html; charset=utf-8');
        return;
    }
    if (req.method === 'GET' && url.pathname === '/asora-logo.png') {
        serveFile(res, join(projectDir, 'asora-logo.png'), 'image/png');
        return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/images/')) {
        const filename = url.pathname.slice('/images/'.length);
        if (/^[a-zA-Z0-9_-]+\.(png|jpe?g|webp|svg)$/i.test(filename)) {
            serveFile(res, join(projectDir, 'images', filename));
            return;
        }
    }
    if (req.method === 'GET' && (url.pathname === '/admin' || url.pathname === '/admin/')) {
        serveFile(res, join(appDir, 'admin.html'), 'text/html; charset=utf-8');
        return;
    }
    sendJson(res, 404, { error: 'No encontrado.' });
}

function applyCors(req, res) {
    const origin = req.headers.origin;
    if (!origin) return true;
    const forwardedProto = req.headers['x-forwarded-proto'];
    const requestOrigin = `${forwardedProto || (req.socket.encrypted ? 'https' : 'http')}://${req.headers.host}`;
    if (origin !== requestOrigin && !allowedOrigins.has(origin)) return false;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Vary', 'Origin');
    return true;
}

function sendJson(res, status, body, extraHeaders = {}) {
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders
    });
    res.end(JSON.stringify(body));
}

async function readJson(req, maxBytes = 8 * 1024 * 1024) {
    if (!String(req.headers['content-type'] || '').includes('application/json')) {
        throw new HttpError(415, 'Se requiere contenido JSON.');
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
        length += chunk.length;
        if (length > maxBytes) throw new HttpError(413, 'El envío supera el tamaño permitido.');
        chunks.push(chunk);
    }
    try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Expected object');
        }
        return parsed;
    } catch {
        throw new HttpError(400, 'El cuerpo JSON no es válido.');
    }
}

function allowRate(req, type, limit, windowMs) {
    const now = Date.now();
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
    const key = `${type}:${ip}`;
    const bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
        rateBuckets.set(key, { start: now, count: 1 });
        return true;
    }
    bucket.count += 1;
    return bucket.count <= limit;
}

function cleanText(value, label, maxLength, required = false) {
    if (typeof value !== 'string') {
        if (required) throw new HttpError(400, `${label} es obligatorio.`);
        return '';
    }
    const cleaned = value.trim().replace(/\u0000/g, '').slice(0, maxLength);
    if (required && !cleaned) throw new HttpError(400, `${label} es obligatorio.`);
    return cleaned;
}

function listSightings(db) {
    return db.prepare('SELECT * FROM sightings ORDER BY created_at DESC').all().map(row => ({
        ...row,
        image: row.image_data,
        timeAgo: 'Reportado recientemente',
        isRecent24h: Date.now() - Date.parse(row.created_at) < 24 * 60 * 60 * 1000
    }));
}

function createSighting(db, payload) {
    const species = cleanText(payload.species, 'La especie', 80, true);
    if (!speciesNames.has(species)) throw new HttpError(400, 'La especie seleccionada no es válida.');
    const lat = Number(payload.lat);
    const lng = Number(payload.lng);
    const count = Number(payload.count);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
        throw new HttpError(400, 'La ubicación marcada no es válida.');
    }
    if (!Number.isInteger(count) || count < 1 || count > 100) {
        throw new HttpError(400, 'La cantidad debe estar entre 1 y 100.');
    }
    const image = cleanText(payload.image, 'La imagen', 7 * 1024 * 1024);
    if (image && !/^data:image\/(jpeg|png|webp|gif);base64,/i.test(image)) {
        throw new HttpError(400, 'La evidencia debe ser una imagen JPG, PNG, GIF o WebP.');
    }
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const row = {
        id,
        species,
        count,
        lat,
        lng,
        location: cleanText(payload.location, 'La referencia', 180) || `Punto marcado (${lat.toFixed(5)}, ${lng.toFixed(5)})`,
        observer: cleanText(payload.observer, 'El nombre', 100) || 'Anónimo',
        behavior: cleanText(payload.behavior, 'La actividad', 120),
        notes: cleanText(payload.notes, 'Las notas', 1200),
        image_data: image,
        observed_at: cleanText(payload.observed_at, 'La fecha de observación', 40),
        status: 'pending',
        created_at: createdAt
    };
    db.prepare(`
        INSERT INTO sightings (id, species, count, lat, lng, location, observer, behavior, notes, image_data, observed_at, status, created_at)
        VALUES (@id, @species, @count, @lat, @lng, @location, @observer, @behavior, @notes, @image_data, @observed_at, @status, @created_at)
    `).run(row);
    return { ...row, image: row.image_data, timeAgo: 'Reportado recientemente', isRecent24h: true };
}

function listUpcomingEvents(db) {
    return db.prepare(`
        SELECT * FROM agenda_events
        WHERE active = 1 AND starts_at >= ?
        ORDER BY starts_at ASC
    `).all(new Date().toISOString());
}

function createReservation(db, payload) {
    const eventId = cleanText(payload.event_id, 'La actividad', 80, true);
    const event = db.prepare('SELECT * FROM agenda_events WHERE id = ? AND active = 1').get(eventId);
    if (!event || Date.parse(event.starts_at) <= Date.now()) {
        throw new HttpError(400, 'La actividad seleccionada ya no está disponible.');
    }
    const name = cleanText(payload.name, 'El nombre', 140, true);
    const phone = cleanText(payload.phone, 'El teléfono', 40, true);
    const people = Number(payload.people);
    if (!Number.isInteger(people) || people < 1 || people > 500) {
        throw new HttpError(400, 'La cantidad de participantes debe estar entre 1 y 500.');
    }
    const tier = payload.tier === 'special' ? 'special' : 'general';
    const price = tier === 'special' ? event.special_contribution_gs : event.contribution_gs;
    if (!Number.isInteger(price) || price < 0) {
        throw new HttpError(400, 'La modalidad especial no está disponible para esta actividad.');
    }
    if (event.capacity !== null) {
        const booked = db.prepare(`
            SELECT COALESCE(SUM(people), 0) AS total FROM reservations
            WHERE event_id = ? AND status != 'cancelled'
        `).get(eventId).total;
        if (booked + people > event.capacity) {
            throw new HttpError(409, 'No quedan cupos suficientes para esa cantidad de personas.');
        }
    }
    const reservation = {
        id: randomUUID(),
        event_id: event.id,
        event_title: event.title,
        event_starts_at: event.starts_at,
        name,
        phone,
        people,
        tier,
        contribution_per_person: price,
        total_gs: price * people,
        notes: cleanText(payload.notes, 'Las notas', 1000),
        status: 'pending',
        created_at: new Date().toISOString()
    };
    db.prepare(`
        INSERT INTO reservations (id, event_id, name, phone, people, tier, contribution_per_person, total_gs, notes, status, created_at)
        VALUES (@id, @event_id, @name, @phone, @people, @tier, @contribution_per_person, @total_gs, @notes, @status, @created_at)
    `).run({
        id: reservation.id,
        event_id: reservation.event_id,
        name: reservation.name,
        phone: reservation.phone,
        people: reservation.people,
        tier: reservation.tier,
        contribution_per_person: reservation.contribution_per_person,
        total_gs: reservation.total_gs,
        notes: reservation.notes,
        status: reservation.status,
        created_at: reservation.created_at
    });
    return reservation;
}

async function handleAdminApi(req, res, url, db) {
    if (req.method === 'GET' && url.pathname === '/api/admin/overview') {
        sendJson(res, 200, {
            sightings: db.prepare('SELECT COUNT(*) AS count FROM sightings').get().count,
            pendingSightings: db.prepare("SELECT COUNT(*) AS count FROM sightings WHERE status = 'pending'").get().count,
            upcomingEvents: db.prepare("SELECT COUNT(*) AS count FROM agenda_events WHERE active = 1 AND starts_at >= ?").get(new Date().toISOString()).count,
            pendingReservations: db.prepare("SELECT COUNT(*) AS count FROM reservations WHERE status = 'pending'").get().count
        });
        return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/sightings') {
        sendJson(res, 200, { sightings: db.prepare('SELECT * FROM sightings ORDER BY created_at DESC').all() });
        return true;
    }
    if (req.method === 'PATCH' && url.pathname.startsWith('/api/admin/sightings/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/admin/sightings/'.length));
        const payload = await readJson(req, 4096);
        if (!['pending', 'reviewed', 'rejected'].includes(payload.status)) {
            throw new HttpError(400, 'El estado del avistamiento no es válido.');
        }
        const result = db.prepare('UPDATE sightings SET status = ? WHERE id = ?').run(payload.status, id);
        if (!result.changes) throw new HttpError(404, 'No se encontró el avistamiento.');
        const sighting = db.prepare('SELECT * FROM sightings WHERE id = ?').get(id);
        broadcast('sighting:updated', sighting);
        sendJson(res, 200, { sighting });
        return true;
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/admin/sightings/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/admin/sightings/'.length));
        const result = db.prepare('DELETE FROM sightings WHERE id = ?').run(id);
        if (!result.changes) throw new HttpError(404, 'No se encontró el avistamiento.');
        broadcast('sighting:deleted', { id });
        sendJson(res, 200, { ok: true });
        return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/events') {
        sendJson(res, 200, { events: db.prepare('SELECT * FROM agenda_events ORDER BY starts_at DESC').all() });
        return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/events') {
        const payload = await readJson(req, 12000);
        const event = validateEvent(payload);
        event.id = randomUUID();
        event.created_at = new Date().toISOString();
        db.prepare(`
            INSERT INTO agenda_events (id, kind, title, description, location, starts_at, duration_minutes, contribution_gs, special_contribution_gs, capacity, active, created_at)
            VALUES (@id, @kind, @title, @description, @location, @starts_at, @duration_minutes, @contribution_gs, @special_contribution_gs, @capacity, 1, @created_at)
        `).run(event);
        broadcast('agenda:updated', { id: event.id });
        sendJson(res, 201, { event });
        return true;
    }
    if (req.method === 'PATCH' && url.pathname.startsWith('/api/admin/events/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/admin/events/'.length));
        const payload = await readJson(req, 4096);
        if (typeof payload.active !== 'boolean') throw new HttpError(400, 'El estado de la actividad no es válido.');
        const result = db.prepare('UPDATE agenda_events SET active = ? WHERE id = ?').run(payload.active ? 1 : 0, id);
        if (!result.changes) throw new HttpError(404, 'No se encontró la actividad.');
        broadcast('agenda:updated', { id });
        sendJson(res, 200, { ok: true });
        return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/reservations') {
        const reservations = db.prepare(`
            SELECT r.*, e.title AS event_title, e.starts_at AS event_starts_at
            FROM reservations r JOIN agenda_events e ON e.id = r.event_id
            ORDER BY r.created_at DESC
        `).all();
        sendJson(res, 200, { reservations });
        return true;
    }
    if (req.method === 'PATCH' && url.pathname.startsWith('/api/admin/reservations/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/admin/reservations/'.length));
        const payload = await readJson(req, 4096);
        if (!['pending', 'confirmed', 'cancelled'].includes(payload.status)) {
            throw new HttpError(400, 'El estado de la reserva no es válido.');
        }
        const result = db.prepare('UPDATE reservations SET status = ? WHERE id = ?').run(payload.status, id);
        if (!result.changes) throw new HttpError(404, 'No se encontró la reserva.');
        const reservation = db.prepare(`
            SELECT r.*, e.title AS event_title, e.starts_at AS event_starts_at
            FROM reservations r JOIN agenda_events e ON e.id = r.event_id WHERE r.id = ?
        `).get(id);
        broadcast('booking:updated', reservation);
        sendJson(res, 200, { reservation });
        return true;
    }
    return false;
}

function validateEvent(payload) {
    const kind = payload.kind;
    if (!['visita', 'taller'].includes(kind)) throw new HttpError(400, 'Seleccioná visita o taller.');
    const startsAt = new Date(payload.starts_at);
    if (!Number.isFinite(startsAt.getTime()) || startsAt.getTime() <= Date.now()) {
        throw new HttpError(400, 'La fecha de la actividad debe ser futura.');
    }
    const duration = Number(payload.duration_minutes);
    const contribution = Number(payload.contribution_gs);
    const special = payload.special_contribution_gs === '' || payload.special_contribution_gs === null || payload.special_contribution_gs === undefined
        ? null
        : Number(payload.special_contribution_gs);
    const capacity = payload.capacity === '' || payload.capacity === null || payload.capacity === undefined
        ? null
        : Number(payload.capacity);
    if (!Number.isInteger(duration) || duration < 15 || duration > 600) throw new HttpError(400, 'La duración debe estar entre 15 y 600 minutos.');
    if (!Number.isInteger(contribution) || contribution < 0 || contribution > 100000000) throw new HttpError(400, 'La contribución general no es válida.');
    if (special !== null && (!Number.isInteger(special) || special < 0 || special > 100000000)) {
        throw new HttpError(400, 'La contribución especial no es válida.');
    }
    if (capacity !== null && (!Number.isInteger(capacity) || capacity < 1 || capacity > 10000)) {
        throw new HttpError(400, 'La capacidad debe ser entre 1 y 10.000 o quedar vacía.');
    }
    return {
        kind,
        title: cleanText(payload.title, 'El título', 160, true),
        description: cleanText(payload.description, 'La descripción', 1500),
        location: cleanText(payload.location, 'La ubicación', 180),
        starts_at: startsAt.toISOString(),
        duration_minutes: duration,
        contribution_gs: contribution,
        special_contribution_gs: special,
        capacity
    };
}

function streamUpdates(req, res, db, isAdmin) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    res.write('retry: 5000\n\n');
    const streamClients = isAdmin ? adminClients : publicClients;
    const initialData = isAdmin
        ? { admin: true }
        : { sightings: listSightings(db).filter(item => item.status !== 'rejected'), events: listUpcomingEvents(db) };
    res.write(`event: init\ndata: ${JSON.stringify(initialData)}\n\n`);
    streamClients.add(res);
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 25000);
    req.on('close', () => {
        clearInterval(heartbeat);
        streamClients.delete(res);
    });
}

function broadcast(type, payload) {
    const message = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of adminClients) {
        try {
            client.write(message);
        } catch {
            adminClients.delete(client);
            try { client.end(); } catch {}
        }
    }
    if (type !== 'booking:new' && type !== 'booking:updated') {
        for (const client of publicClients) {
            try {
                client.write(message);
            } catch {
                publicClients.delete(client);
                try { client.end(); } catch {}
            }
        }
    }
}

function verifyAdminPassword(password) {
    const [saltHex, hashHex] = adminPasswordHash.split(':');
    if (!saltHex || !hashHex || !password) return false;
    try {
        const expected = Buffer.from(hashHex, 'hex');
        const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
        return actual.length === expected.length && timingSafeEqual(actual, expected);
    } catch {
        return false;
    }
}

function sign(value) {
    const secret = sessionSecret || 'local-development-only-secret';
    return createHmac('sha256', secret).update(value).digest('base64url');
}

function setAdminCookie(res) {
    const encoded = Buffer.from(JSON.stringify({ role: 'admin', exp: Math.floor(Date.now() / 1000) + sessionLifetimeSeconds })).toString('base64url');
    const token = `${encoded}.${sign(encoded)}`;
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `asora_admin=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetimeSeconds}${secure}`);
}

function clearAdminCookie(res) {
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `asora_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
}

function requireAdmin(req) {
    const origin = req.headers.origin;
    if (origin) {
        const expectedHost = req.headers['x-forwarded-host'] || req.headers.host;
        try {
            if (new URL(origin).host !== expectedHost) throw new HttpError(403, 'Solicitud administrativa no autorizada.');
        } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(403, 'Solicitud administrativa no autorizada.');
        }
    }
    const cookieHeader = req.headers.cookie || '';
    const token = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith('asora_admin='))?.slice('asora_admin='.length);
    if (!token) throw new HttpError(401, 'Iniciá sesión para continuar.');
    const [encoded, suppliedSignature] = token.split('.');
    if (!encoded || !suppliedSignature) throw new HttpError(401, 'La sesión no es válida.');
    const expectedSignature = sign(encoded);
    const expectedBuffer = Buffer.from(expectedSignature);
    const suppliedBuffer = Buffer.from(suppliedSignature);
    if (expectedBuffer.length !== suppliedBuffer.length || !timingSafeEqual(expectedBuffer, suppliedBuffer)) {
        throw new HttpError(401, 'La sesión no es válida.');
    }
    try {
        const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (payload.role !== 'admin' || payload.exp < Date.now() / 1000) throw new Error('expired');
    } catch {
        throw new HttpError(401, 'La sesión expiró. Iniciá sesión nuevamente.');
    }
}

function serveFile(res, filePath, contentType) {
    if (!existsSync(filePath)) {
        sendJson(res, 404, { error: 'Archivo no encontrado.' });
        return;
    }
    res.writeHead(200, {
        'Content-Type': contentType || mimeType(extname(filePath)),
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self' https: data:; script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://unpkg.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com https://cdn.jsdelivr.net; img-src 'self' https: data: blob:; connect-src 'self' https: wss:; font-src 'self' https://fonts.gstatic.com https://unpkg.com https://cdn.jsdelivr.net"
    });
    createReadStream(filePath).pipe(res);
}

function mimeType(extension) {
    return ({
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml'
    })[extension.toLowerCase()] || 'application/octet-stream';
}

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

