import { LiveUpdates } from './live-updates.js';

const speciesNames = new Set([
    'Guacamayo Rojo',
    'Guacamayo Azul y Amarillo',
    'Guacamayo Azul',
    'Loro Hablador'
]);
const encoder = new TextEncoder();
const sessionLifetimeSeconds = 8 * 60 * 60;

export default {
    async fetch(request, env) {
        try {
            return await routeRequest(request, env);
        } catch (error) {
            const status = error instanceof HttpError ? error.status : 500;
            if (status === 500) console.error(error);
            return jsonResponse(status, {
                error: status === 500 ? 'Error interno del servidor.' : error.message
            });
        }
    }
};

async function routeRequest(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/health' && request.method === 'GET') {
        return jsonResponse(200, { ok: true }, { 'X-Realtime-Transport': 'websocket' });
    }
    if (url.pathname === '/api/events' && request.method === 'GET') {
        return connectWebSocket(request, env, 'public');
    }
    if (url.pathname === '/api/admin/live' && request.method === 'GET') {
        checkAdminOrigin(request);
        await requireAdmin(request, env);
        return connectWebSocket(request, env, 'admin');
    }
    if (url.pathname.startsWith('/api/')) {
        return handleApiRequest(request, env, url);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        throw new HttpError(404, 'No encontrado.');
    }
    const assetPath = url.pathname === '/admin' || url.pathname === '/admin/'
        ? '/admin'
        : url.pathname;
    return env.ASSETS.fetch(new Request(new URL(assetPath, url.origin), request));
}

async function handleApiRequest(request, env, url) {
    const { pathname } = url;
    if (pathname.startsWith('/api/admin/')) checkAdminOrigin(request);

    if (pathname === '/api/sightings' && request.method === 'GET') {
        return jsonResponse(200, { sightings: await listVisibleSightings(env.DB) });
    }
    if (pathname === '/api/sightings' && request.method === 'POST') {
        if (!await allowRate(env, request, 'sighting', 12, 15 * 60 * 1000)) {
            throw new HttpError(429, 'Se alcanzó el límite temporal de reportes. Intentá nuevamente más tarde.');
        }
        const sighting = await createSighting(env.DB, await readJson(request));
        await publishUpdate(env, 'sighting:new', sighting);
        return jsonResponse(201, { sighting });
    }
    if (pathname === '/api/agenda' && request.method === 'GET') {
        return jsonResponse(200, { events: await listUpcomingEvents(env.DB) });
    }
    if (pathname === '/api/bookings' && request.method === 'POST') {
        if (!await allowRate(env, request, 'booking', 8, 15 * 60 * 1000)) {
            throw new HttpError(429, 'Se alcanzó el límite temporal de reservas. Intentá nuevamente más tarde.');
        }
        const reservation = await createReservation(env.DB, await readJson(request));
        await publishUpdate(env, 'booking:new', reservation);
        return jsonResponse(201, { reservation });
    }
    if (pathname === '/api/admin/login' && request.method === 'POST') {
        if (!await allowRate(env, request, 'login', 8, 15 * 60 * 1000)) {
            throw new HttpError(429, 'Demasiados intentos. Esperá unos minutos e intentá de nuevo.');
        }
        if (!env.ADMIN_PASSWORD_HASH) {
            throw new HttpError(503, 'La cuenta administrativa todavía no fue configurada.');
        }
        const payload = await readJson(request, 4096);
        if (!await verifyAdminPassword(String(payload.password || ''), env.ADMIN_PASSWORD_HASH)) {
            throw new HttpError(401, 'Contraseña incorrecta.');
        }
        await resetRate(env, request, 'login');
        return jsonResponse(200, { ok: true }, { 'Set-Cookie': await createAdminCookie(env, request) });
    }
    if (pathname === '/api/admin/logout' && request.method === 'POST') {
        await requireAdmin(request, env);
        return jsonResponse(200, { ok: true }, { 'Set-Cookie': clearAdminCookie(request) });
    }
    if (pathname.startsWith('/api/admin/')) {
        await requireAdmin(request, env);
        const response = await handleAdminApi(request, env, url);
        if (response) return response;
    }
    throw new HttpError(404, 'No encontrado.');
}

async function handleAdminApi(request, env, url) {
    const { pathname } = url;
    const db = env.DB;

    if (request.method === 'GET' && pathname === '/api/admin/overview') {
        const [sightings, pendingSightings, upcomingEvents, pendingReservations] = await Promise.all([
            db.prepare('SELECT COUNT(*) AS count FROM sightings').first(),
            db.prepare("SELECT COUNT(*) AS count FROM sightings WHERE status = 'pending'").first(),
            db.prepare("SELECT COUNT(*) AS count FROM agenda_events WHERE active = 1 AND starts_at >= ?")
                .bind(new Date().toISOString()).first(),
            db.prepare("SELECT COUNT(*) AS count FROM reservations WHERE status = 'pending'").first()
        ]);
        return jsonResponse(200, {
            sightings: sightings.count,
            pendingSightings: pendingSightings.count,
            upcomingEvents: upcomingEvents.count,
            pendingReservations: pendingReservations.count
        });
    }
    if (request.method === 'GET' && pathname === '/api/admin/sightings') {
        const sightings = await allRows(db, 'SELECT * FROM sightings ORDER BY created_at DESC');
        return jsonResponse(200, { sightings });
    }
    if (pathname.startsWith('/api/admin/sightings/') && request.method === 'PATCH') {
        const id = decodePathId(pathname, '/api/admin/sightings/');
        const payload = await readJson(request, 4096);
        if (!['pending', 'reviewed', 'rejected'].includes(payload.status)) {
            throw new HttpError(400, 'El estado del avistamiento no es válido.');
        }
        const result = await db.prepare('UPDATE sightings SET status = ? WHERE id = ?')
            .bind(payload.status, id).run();
        if (!result.meta.changes) throw new HttpError(404, 'No se encontró el avistamiento.');
        const sighting = await db.prepare('SELECT * FROM sightings WHERE id = ?').bind(id).first();
        await publishUpdate(env, 'sighting:updated', sighting);
        return jsonResponse(200, { sighting });
    }
    if (pathname.startsWith('/api/admin/sightings/') && request.method === 'DELETE') {
        const id = decodePathId(pathname, '/api/admin/sightings/');
        const result = await db.prepare('DELETE FROM sightings WHERE id = ?').bind(id).run();
        if (!result.meta.changes) throw new HttpError(404, 'No se encontró el avistamiento.');
        await publishUpdate(env, 'sighting:deleted', { id });
        return jsonResponse(200, { ok: true });
    }
    if (request.method === 'GET' && pathname === '/api/admin/events') {
        const events = await allRows(db, 'SELECT * FROM agenda_events ORDER BY starts_at DESC');
        return jsonResponse(200, { events });
    }
    if (request.method === 'POST' && pathname === '/api/admin/events') {
        const event = validateEvent(await readJson(request, 12000));
        event.id = crypto.randomUUID();
        event.created_at = new Date().toISOString();
        await db.prepare(`
            INSERT INTO agenda_events (
                id, kind, title, description, location, starts_at, duration_minutes,
                contribution_gs, special_contribution_gs, capacity, active, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        `).bind(
            event.id, event.kind, event.title, event.description, event.location, event.starts_at,
            event.duration_minutes, event.contribution_gs, event.special_contribution_gs,
            event.capacity, event.created_at
        ).run();
        await publishUpdate(env, 'agenda:updated', { id: event.id });
        return jsonResponse(201, { event });
    }
    if (pathname.startsWith('/api/admin/events/') && request.method === 'PATCH') {
        const id = decodePathId(pathname, '/api/admin/events/');
        const payload = await readJson(request, 4096);
        if (typeof payload.active !== 'boolean') throw new HttpError(400, 'El estado de la actividad no es válido.');
        const result = await db.prepare('UPDATE agenda_events SET active = ? WHERE id = ?')
            .bind(payload.active ? 1 : 0, id).run();
        if (!result.meta.changes) throw new HttpError(404, 'No se encontró la actividad.');
        await publishUpdate(env, 'agenda:updated', { id });
        return jsonResponse(200, { ok: true });
    }
    if (request.method === 'GET' && pathname === '/api/admin/reservations') {
        const reservations = await allRows(db, `
            SELECT r.*, e.title AS event_title, e.starts_at AS event_starts_at
            FROM reservations r JOIN agenda_events e ON e.id = r.event_id
            ORDER BY r.created_at DESC
        `);
        return jsonResponse(200, { reservations });
    }
    if (pathname.startsWith('/api/admin/reservations/') && request.method === 'PATCH') {
        const id = decodePathId(pathname, '/api/admin/reservations/');
        const payload = await readJson(request, 4096);
        if (!['pending', 'confirmed', 'cancelled'].includes(payload.status)) {
            throw new HttpError(400, 'El estado de la reserva no es válido.');
        }
        const result = await db.prepare('UPDATE reservations SET status = ? WHERE id = ?')
            .bind(payload.status, id).run();
        if (!result.meta.changes) throw new HttpError(404, 'No se encontró la reserva.');
        const reservation = await db.prepare(`
            SELECT r.*, e.title AS event_title, e.starts_at AS event_starts_at
            FROM reservations r JOIN agenda_events e ON e.id = r.event_id WHERE r.id = ?
        `).bind(id).first();
        await publishUpdate(env, 'booking:updated', reservation);
        return jsonResponse(200, { reservation });
    }
    return null;
}

export async function listVisibleSightings(db) {
    const rows = await allRows(db, "SELECT * FROM sightings WHERE status != 'rejected' ORDER BY created_at DESC");
    return rows.map(({ image_data, ...row }) => ({
        ...row,
        image: image_data,
        timeAgo: 'Reportado recientemente',
        isRecent24h: Date.now() - Date.parse(row.created_at) < 24 * 60 * 60 * 1000
    }));
}

export async function listUpcomingEvents(db) {
    return allRows(db, `
        SELECT * FROM agenda_events
        WHERE active = 1 AND starts_at >= ?
        ORDER BY starts_at ASC
    `, new Date().toISOString());
}

async function allRows(db, sql, ...values) {
    const result = await db.prepare(sql).bind(...values).all();
    return result.results || [];
}

async function createSighting(db, payload) {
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
    if (payload.image !== undefined && payload.image !== null
        && (typeof payload.image !== 'string' || payload.image.length > 1450000)) {
        throw new HttpError(413, 'La imagen debe ser de hasta 1 MB para guardarse en la base gratuita.');
    }
    const image = cleanText(payload.image, 'La imagen', 1450000);
    if (image && !/^data:image\/(jpeg|png|webp|gif);base64,/i.test(image)) {
        throw new HttpError(400, 'La evidencia debe ser una imagen JPG, PNG, GIF o WebP.');
    }
    const sighting = {
        id: crypto.randomUUID(),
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
        created_at: new Date().toISOString()
    };
    await db.prepare(`
        INSERT INTO sightings (
            id, species, count, lat, lng, location, observer, behavior, notes, image_data,
            observed_at, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
        sighting.id, sighting.species, sighting.count, sighting.lat, sighting.lng, sighting.location,
        sighting.observer, sighting.behavior, sighting.notes, sighting.image_data,
        sighting.observed_at, sighting.status, sighting.created_at
    ).run();
    const { image_data, ...publicSighting } = sighting;
    return { ...publicSighting, image: image_data, timeAgo: 'Reportado recientemente', isRecent24h: true };
}

async function createReservation(db, payload) {
    const eventId = cleanText(payload.event_id, 'La actividad', 80, true);
    const event = await db.prepare('SELECT * FROM agenda_events WHERE id = ? AND active = 1')
        .bind(eventId).first();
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
    const reservation = {
        id: crypto.randomUUID(),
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
    const result = await db.prepare(`
        INSERT INTO reservations (
            id, event_id, name, phone, people, tier, contribution_per_person,
            total_gs, notes, status, created_at
        )
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
            SELECT 1 FROM agenda_events
            WHERE id = ? AND active = 1 AND starts_at > ?
              AND (capacity IS NULL OR (
                  SELECT COALESCE(SUM(people), 0) FROM reservations
                  WHERE event_id = ? AND status != 'cancelled'
              ) + ? <= capacity)
        )
    `).bind(
        reservation.id, reservation.event_id, reservation.name, reservation.phone,
        reservation.people, reservation.tier, reservation.contribution_per_person,
        reservation.total_gs, reservation.notes, reservation.status, reservation.created_at,
        event.id, new Date().toISOString(), event.id, people
    ).run();
    if (!result.meta.changes) {
        throw new HttpError(409, 'No quedan cupos suficientes o la actividad ya no está disponible.');
    }
    return reservation;
}

function validateEvent(payload) {
    if (!['visita', 'taller'].includes(payload.kind)) throw new HttpError(400, 'Seleccioná visita o taller.');
    const startsAt = new Date(payload.starts_at);
    if (!Number.isFinite(startsAt.getTime()) || startsAt.getTime() <= Date.now()) {
        throw new HttpError(400, 'La fecha de la actividad debe ser futura.');
    }
    const duration = Number(payload.duration_minutes);
    const contribution = Number(payload.contribution_gs);
    const special = payload.special_contribution_gs === '' || payload.special_contribution_gs === null
        || payload.special_contribution_gs === undefined
        ? null
        : Number(payload.special_contribution_gs);
    const capacity = payload.capacity === '' || payload.capacity === null || payload.capacity === undefined
        ? null
        : Number(payload.capacity);
    if (!Number.isInteger(duration) || duration < 15 || duration > 600) {
        throw new HttpError(400, 'La duración debe estar entre 15 y 600 minutos.');
    }
    if (!Number.isInteger(contribution) || contribution < 0 || contribution > 100000000) {
        throw new HttpError(400, 'La contribución general no es válida.');
    }
    if (special !== null && (!Number.isInteger(special) || special < 0 || special > 100000000)) {
        throw new HttpError(400, 'La contribución especial no es válida.');
    }
    if (capacity !== null && (!Number.isInteger(capacity) || capacity < 1 || capacity > 10000)) {
        throw new HttpError(400, 'La capacidad debe ser entre 1 y 10.000 o quedar vacía.');
    }
    return {
        kind: payload.kind,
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

async function connectWebSocket(request, env, role) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        throw new HttpError(426, 'Se requiere una conexión WebSocket.');
    }
    const id = env.LIVE_UPDATES.idFromName('asora-live-updates');
    return env.LIVE_UPDATES.get(id).fetch(new Request(`https://live/connect?role=${role}`, {
        method: 'GET',
        headers: { Upgrade: 'websocket' }
    }));
}

async function publishUpdate(env, type, payload) {
    const id = env.LIVE_UPDATES.idFromName('asora-live-updates');
    const response = await env.LIVE_UPDATES.get(id).fetch(new Request('https://live/broadcast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, payload })
    }));
    if (!response.ok) {
        throw new HttpError(503, 'El registro se guardó, pero no se pudo avisar a los mapas en vivo. Recargá la página.');
    }
}

async function allowRate(env, request, action, limit, windowMs) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const key = `${action}:${ip}`;
    const id = env.LIVE_UPDATES.idFromName('asora-live-updates');
    const response = await env.LIVE_UPDATES.get(id).fetch(new Request('https://live/rate-limit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, limit, windowMs })
    }));
    if (!response.ok) throw new HttpError(503, 'No se pudo comprobar el límite de solicitudes.');
    return (await response.json()).allowed;
}

async function resetRate(env, request, action) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const id = env.LIVE_UPDATES.idFromName('asora-live-updates');
    const response = await env.LIVE_UPDATES.get(id).fetch(new Request('https://live/rate-limit/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: `${action}:${ip}` })
    }));
    if (!response.ok) throw new HttpError(503, 'No se pudo restablecer el límite de inicio de sesión.');
}

async function verifyAdminPassword(password, hash) {
    const [algorithm, iterationText, saltText, expectedText] = hash.split(':');
    const iterations = Number(iterationText);
    if (algorithm !== 'pbkdf2-sha256' || !Number.isInteger(iterations) || iterations < 100000
        || iterations > 1000000 || !saltText || !expectedText) {
        throw new HttpError(503, 'El hash de la contraseña administrativa no está configurado correctamente.');
    }
    let salt;
    let expectedBytes;
    try {
        salt = base64UrlDecode(saltText);
        expectedBytes = base64UrlDecode(expectedText);
    } catch {
        throw new HttpError(503, 'El hash de la contraseña administrativa no está configurado correctamente.');
    }
    if (salt.length < 16 || expectedBytes.length !== 32) {
        throw new HttpError(503, 'El hash de la contraseña administrativa no está configurado correctamente.');
    }
    const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    const digest = new Uint8Array(await crypto.subtle.deriveBits({
        name: 'PBKDF2',
        hash: 'SHA-256',
        salt,
        iterations
    }, key, 256));
    return constantTimeEqual(digest, expectedBytes);
}

async function createAdminCookie(env, request) {
    if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
        throw new HttpError(503, 'El secreto de sesión debe tener al menos 32 caracteres.');
    }
    const payload = base64UrlEncode(encoder.encode(JSON.stringify({
        role: 'admin',
        exp: Math.floor(Date.now() / 1000) + sessionLifetimeSeconds
    })));
    const signature = await sign(payload, env.SESSION_SECRET);
    const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
    return `asora_admin=${payload}.${signature}; HttpOnly${secure}; SameSite=Strict; Path=/; Max-Age=${sessionLifetimeSeconds}`;
}

function clearAdminCookie(request) {
    const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
    return `asora_admin=; HttpOnly${secure}; SameSite=Strict; Path=/; Max-Age=0`;
}

async function requireAdmin(request, env) {
    const token = (request.headers.get('Cookie') || '')
        .split(';')
        .map(part => part.trim())
        .find(part => part.startsWith('asora_admin='))
        ?.slice('asora_admin='.length);
    if (!token) throw new HttpError(401, 'Iniciá sesión para continuar.');
    const [payload, suppliedSignature] = token.split('.');
    if (!payload || !suppliedSignature || !env.SESSION_SECRET) {
        throw new HttpError(401, 'La sesión no es válida.');
    }
    const expectedSignature = await sign(payload, env.SESSION_SECRET);
    if (!constantTimeEqual(encoder.encode(suppliedSignature), encoder.encode(expectedSignature))) {
        throw new HttpError(401, 'La sesión no es válida.');
    }
    let session;
    try {
        session = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)));
    } catch {
        throw new HttpError(401, 'La sesión no es válida.');
    }
    if (session.role !== 'admin' || session.exp < Date.now() / 1000) {
        throw new HttpError(401, 'La sesión expiró. Iniciá sesión nuevamente.');
    }
}

async function sign(value, secret) {
    const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
    return base64UrlEncode(signature);
}

function checkAdminOrigin(request) {
    const origin = request.headers.get('Origin');
    if (!origin) return;
    try {
        if (new URL(origin).origin === new URL(request.url).origin) return;
    } catch {
        throw new HttpError(403, 'Solicitud administrativa no autorizada.');
    }
    throw new HttpError(403, 'Solicitud administrativa no autorizada.');
}

async function readJson(request, maxBytes = 8 * 1024 * 1024) {
    if (!String(request.headers.get('Content-Type') || '').includes('application/json')) {
        throw new HttpError(415, 'Se requiere contenido JSON.');
    }
    const text = await request.text();
    if (encoder.encode(text).byteLength > maxBytes) {
        throw new HttpError(413, 'El envío supera el tamaño permitido.');
    }
    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected object');
        return parsed;
    } catch {
        throw new HttpError(400, 'El cuerpo JSON no es válido.');
    }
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

function decodePathId(pathname, prefix) {
    try {
        const id = decodeURIComponent(pathname.slice(prefix.length));
        if (!id || id.includes('/')) throw new Error('Invalid id');
        return id;
    } catch {
        throw new HttpError(400, 'El identificador no es válido.');
    }
}

function jsonResponse(status, body, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            ...extraHeaders
        }
    });
}

function constantTimeEqual(left, right) {
    if (left.length !== right.length) return false;
    let difference = 0;
    for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index];
    return difference === 0;
}

function base64UrlEncode(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(value) {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')), char => char.charCodeAt(0));
}

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export { HttpError, LiveUpdates };
