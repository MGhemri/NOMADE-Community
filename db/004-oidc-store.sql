-- OAuth adapter prototype. Dedicated test database only.
CREATE TABLE IF NOT EXISTS aimh_oidc_store (
 kind VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 id_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 ciphertext MEDIUMBLOB NOT NULL,
 grant_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
 uid_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
 user_code_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
 expires_at BIGINT UNSIGNED NULL,
 consumed_at BIGINT UNSIGNED NULL,
 PRIMARY KEY(kind,id_hash),
 INDEX(kind,grant_hash),
 INDEX(kind,uid_hash),
 INDEX(kind,user_code_hash),
 INDEX(expires_at)
) ENGINE=InnoDB;
