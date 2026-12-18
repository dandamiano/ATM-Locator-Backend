-- Sign-in security: lockout after repeated wrong passwords, a second step (TOTP), and sessions that
-- can be signed out. Alerts by email when an ATM stays out of action. When API keys were last used.

ALTER TABLE users
  ADD COLUMN failed_logins       INT NOT NULL DEFAULT 0,
  ADD COLUMN locked_until        TIMESTAMPTZ,
  -- Encrypted with a key derived from JWT_SECRET (see auth/totp.ts).
  ADD COLUMN totp_secret         TEXT,
  -- Set while the person is setting the second step up, until they confirm a first code.
  ADD COLUMN totp_pending_secret TEXT,
  ADD COLUMN totp_enabled_at     TIMESTAMPTZ,
  -- The last time step whose code was accepted, so that a code cannot be used twice.
  ADD COLUMN totp_last_step      BIGINT,
  -- SHA-256 hashes of unused recovery codes.
  ADD COLUMN recovery_codes      TEXT[] NOT NULL DEFAULT '{}';

CREATE TABLE user_sessions (
  id           UUID PRIMARY KEY,
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ,
  user_agent   TEXT,
  ip           TEXT
);

CREATE INDEX user_sessions_user ON user_sessions (user_id, created_at DESC);

ALTER TABLE banks
  -- Who gets an email when an ATM stays out of action. Empty: no alerts.
  ADD COLUMN alert_emails        TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN alert_after_minutes INT NOT NULL DEFAULT 120 CHECK (alert_after_minutes >= 15);

ALTER TABLE atm_status_history
  -- When the bank was told that the ATM has this status for too long.
  ADD COLUMN alerted_at  TIMESTAMPTZ,
  -- When the bank was told that it works again.
  ADD COLUMN restored_at TIMESTAMPTZ;

ALTER TABLE api_credentials ADD COLUMN last_used_at TIMESTAMPTZ;
