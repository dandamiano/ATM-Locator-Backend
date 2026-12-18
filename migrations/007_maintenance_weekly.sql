-- Planned maintenance: a bank schedules when an ATM will be down. During the window the ATM shows as
-- under maintenance, no alert is sent, and the time is left out of availability and downtime.
-- A weekly summary email per bank.

CREATE TABLE atm_maintenance (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  atm_id          UUID NOT NULL REFERENCES atms(id) ON DELETE CASCADE,
  bank_id         UUID NOT NULL REFERENCES banks(id),
  starts_at       TIMESTAMPTZ NOT NULL,
  ends_at         TIMESTAMPTZ NOT NULL CHECK (ends_at > starts_at),
  note            TEXT NOT NULL DEFAULT '',
  created_by      UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at    TIMESTAMPTZ,
  -- When the ATM was put under maintenance; NULL until the window starts.
  begun_at        TIMESTAMPTZ,
  finished_at     TIMESTAMPTZ,
  -- The status before the window, given back when it ends.
  previous_status TEXT
);

CREATE INDEX atm_maintenance_open ON atm_maintenance (starts_at)
  WHERE cancelled_at IS NULL AND finished_at IS NULL;
CREATE INDEX atm_maintenance_atm ON atm_maintenance (atm_id, starts_at DESC);

-- Set on the status row that a planned window caused.
ALTER TABLE atm_status_history
  ADD COLUMN planned_id BIGINT REFERENCES atm_maintenance(id);

ALTER TABLE banks
  ADD COLUMN weekly_summary          BOOLEAN NOT NULL DEFAULT true,
  -- The Monday of the last week a summary went out for.
  ADD COLUMN weekly_summary_sent_for DATE;
