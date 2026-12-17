-- How long every ATM had which status. A trigger writes it, so that each way to change a status is
-- recorded: the back office, a bank's own system (bulk sync) and manual SQL.
CREATE TABLE atm_status_history (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  atm_id      UUID NOT NULL REFERENCES atms(id) ON DELETE CASCADE,
  bank_id     UUID NOT NULL REFERENCES banks(id),
  status      TEXT NOT NULL,
  -- When the ATM got this status. NULL: before recording began, at an unknown time.
  started_at  TIMESTAMPTZ,
  -- From when this row counts in availability. Later than started_at only for the first rows.
  recorded_at TIMESTAMPTZ NOT NULL,
  -- NULL: still has this status. Retiring an ATM ends its history.
  ended_at    TIMESTAMPTZ
);

CREATE UNIQUE INDEX atm_status_history_open ON atm_status_history (atm_id) WHERE ended_at IS NULL;
CREATE INDEX atm_status_history_bank ON atm_status_history (bank_id, recorded_at);

CREATE FUNCTION record_atm_status() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  moment TIMESTAMPTZ := clock_timestamp();
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.status = OLD.status
     AND (NEW.retired_at IS NULL) = (OLD.retired_at IS NULL) THEN
    RETURN NULL;
  END IF;
  UPDATE atm_status_history SET ended_at = moment WHERE atm_id = NEW.id AND ended_at IS NULL;
  IF NEW.retired_at IS NULL THEN
    INSERT INTO atm_status_history (atm_id, bank_id, status, started_at, recorded_at)
    VALUES (NEW.id, NEW.bank_id, NEW.status, moment, moment);
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER atms_status_history
  AFTER INSERT OR UPDATE OF status, retired_at ON atms
  FOR EACH ROW EXECUTE FUNCTION record_atm_status();

-- Today's statuses. Their start comes from the audit trail where that is certain: the last logged
-- change led to the current status, and no bulk sync (which logs no statuses) came after it.
INSERT INTO atm_status_history (atm_id, bank_id, status, started_at, recorded_at)
SELECT a.id, a.bank_id, a.status, change.at, now()
FROM atms a
LEFT JOIN LATERAL (
  SELECT e.at, e.meta_json #>> '{changes,status,to}' AS status
  FROM audit_events e
  WHERE e.action = 'atm.updated'
    AND e.entity_id = a.id::text
    AND e.meta_json #> '{changes,status}' IS NOT NULL
  ORDER BY e.at DESC
  LIMIT 1
) change
  ON change.status = a.status
 AND NOT EXISTS (
   SELECT 1 FROM audit_events s
   WHERE s.action = 'atm.bulk_synced' AND s.bank_id = a.bank_id AND s.at > change.at
 )
WHERE a.retired_at IS NULL;
