-- Additive. Owner attempt limiter per scope (admin, oauth, passkey) and
-- owner WebAuthn passkeys. No secret, token or raw challenge is stored.
CREATE TABLE IF NOT EXISTS aimh_owner_attempts (
 scope VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 window_id BIGINT UNSIGNED NOT NULL,
 attempts INT UNSIGNED NOT NULL
) ENGINE=InnoDB;
-- Public keys only. A revoked passkey is marked, never deleted.
CREATE TABLE IF NOT EXISTS aimh_owner_passkeys (
 credential_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 credential_id VARCHAR(1400) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 public_key VARBINARY(2048) NOT NULL,
 sign_count BIGINT UNSIGNED NOT NULL,
 transports VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 label VARCHAR(64) NOT NULL,
 created_at BIGINT UNSIGNED NOT NULL,
 last_used_at BIGINT UNSIGNED NULL,
 revoked_at BIGINT UNSIGNED NULL
) ENGINE=InnoDB;
-- Single-use challenges bound to one purpose and one session/interaction.
CREATE TABLE IF NOT EXISTS aimh_webauthn_challenges (
 challenge_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 purpose VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 binding_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 expires_at BIGINT UNSIGNED NOT NULL,
 consumed_at BIGINT UNSIGNED NULL,
 INDEX(expires_at)
) ENGINE=InnoDB;

-- Serialize passkey enrollment across workers, without deleting credentials.
CREATE TABLE IF NOT EXISTS aimh_owner_passkey_guard (id TINYINT UNSIGNED PRIMARY KEY) ENGINE=InnoDB;
INSERT IGNORE INTO aimh_owner_passkey_guard(id) VALUES(1);
