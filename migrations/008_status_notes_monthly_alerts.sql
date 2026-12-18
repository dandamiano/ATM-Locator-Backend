-- Why an ATM's status changed and who changed it, shown in the ATM's history and in alert emails.
-- The monthly report by email. When each person last looked at the alerts in the back office.

ALTER TABLE atm_status_history
  ADD COLUMN note       TEXT,
  ADD COLUMN changed_by UUID REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE banks
  ADD COLUMN monthly_report          BOOLEAN NOT NULL DEFAULT true,
  -- The first day of the last month a report went out for.
  ADD COLUMN monthly_report_sent_for DATE;

ALTER TABLE users ADD COLUMN alerts_seen_at TIMESTAMPTZ;
