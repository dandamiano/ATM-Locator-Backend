-- True while the password is one that somebody else chose. Existing users keep theirs.
ALTER TABLE users
  ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT false;
