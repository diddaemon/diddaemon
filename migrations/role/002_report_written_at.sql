-- When each report was written, on the clock of the role that wrote it: a report still unsent
-- long after that is what turns the role's health to 503. A row written before this column counts
-- from the migration; the default is dropped, so every later row takes the role's clock.
ALTER TABLE reports ADD COLUMN written_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE reports ALTER COLUMN written_at DROP DEFAULT;
