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
CREATE INDEX IF NOT EXISTS idx_reservations_event ON reservations(event_id, status);
CREATE INDEX IF NOT EXISTS idx_reservations_created ON reservations(created_at DESC);
