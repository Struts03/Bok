-- Inloggning med lösenord och sessioner. Sessionens token sparas bara som hash.
ALTER TABLE users ADD COLUMN password_hash text, ADD COLUMN disabled_at timestamptz;

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user ON sessions (user_id);

GRANT SELECT, INSERT, UPDATE ON sessions TO app_user;
GRANT UPDATE (password_hash) ON users TO app_user;
