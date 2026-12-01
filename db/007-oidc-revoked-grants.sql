-- Durable deny markers for a revoked grant, independent of token rows.
-- No document, token, client secret or raw grant ID is stored.
CREATE TABLE IF NOT EXISTS aimh_oidc_revoked_grants (
 grant_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 revoked_at BIGINT UNSIGNED NOT NULL
) ENGINE=InnoDB;
