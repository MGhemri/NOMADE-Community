-- First-run owner setup and durable completion state (one-time bootstrap link,
-- owner password hash, TOTP verification milestone, permanent lock).
CREATE TABLE IF NOT EXISTS aimh_owner_setup (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  state VARCHAR(16) NOT NULL DEFAULT 'pending',
  token_hash CHAR(64) NULL,
  token_expires_at BIGINT UNSIGNED NULL,
  claimed_session_hash CHAR(64) NULL,
  claimed_at BIGINT UNSIGNED NULL,
  owner_label VARCHAR(64) NULL,
  password_salt CHAR(32) NULL,
  password_hash CHAR(128) NULL,
  totp_verified_at BIGINT UNSIGNED NULL,
  recovery_hashes TEXT NULL, -- reserved, unused in V1.0: recovery is server-side (nomade-setup-link --recovery)
  completed_at BIGINT UNSIGNED NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO aimh_owner_setup (id, state) VALUES (1, 'pending');
