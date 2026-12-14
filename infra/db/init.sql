CREATE EXTENSION IF NOT EXISTS timescaledb;

CREATE TABLE IF NOT EXISTS audit_events (
    ts TIMESTAMPTZ NOT NULL,
    session_id TEXT NOT NULL,
    examinee_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    weight DOUBLE PRECISION NOT NULL,
    risk_score DOUBLE PRECISION NOT NULL,
    threat_status TEXT NOT NULL,
    description TEXT
);

SELECT create_hypertable('audit_events', 'ts', if_not_exists => TRUE);

CREATE INDEX IF NOT EXISTS idx_audit_events_session_ts
    ON audit_events (session_id, ts DESC);

CREATE TABLE IF NOT EXISTS interventions (
    id BIGSERIAL PRIMARY KEY,
    ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    session_id TEXT NOT NULL,
    action TEXT NOT NULL,
    reason TEXT,
    examiner_id TEXT
);

CREATE TABLE IF NOT EXISTS evidence_bundles (
    bundle_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    examinee_id TEXT NOT NULL,
    integrity_hash_sha256 TEXT NOT NULL,
    risk_score DOUBLE PRECISION NOT NULL,
    threat_status TEXT NOT NULL,
    total_events INTEGER NOT NULL,
    minio_object_key TEXT,
    generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    role TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    enrolled_face_embedding DOUBLE PRECISION[],
    enrolled_pitch_hz DOUBLE PRECISION DEFAULT 140.0,
    enrolled_dwell_ms DOUBLE PRECISION DEFAULT 110.0,
    enrolled_flight_ms DOUBLE PRECISION DEFAULT 135.0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS exams (
    id TEXT PRIMARY KEY,
    course TEXT NOT NULL,
    title TEXT NOT NULL,
    duration_sec INTEGER NOT NULL DEFAULT 3600,
    created_by TEXT NOT NULL,
    questions_json TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS exam_sessions (
    session_id TEXT PRIMARY KEY,
    exam_id TEXT NOT NULL,
    examinee_id TEXT NOT NULL,
    examinee_name TEXT NOT NULL,
    course TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    risk_score DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    threat_status TEXT NOT NULL DEFAULT 'CLEAR',
    answers_json TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    submitted_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS appeals (
    reference_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    examinee_id TEXT NOT NULL,
    examinee_name TEXT,
    appeal_text TEXT NOT NULL,
    audit_hash_sha256 TEXT,
    status TEXT NOT NULL DEFAULT 'SUBMITTED',
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
