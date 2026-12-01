-- Local sandbox admin console only.
CREATE TABLE IF NOT EXISTS aimh_admin_sessions (
 session_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 expires_at BIGINT UNSIGNED NOT NULL,
 INDEX(expires_at)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS aimh_admin_login_limit (
 id TINYINT UNSIGNED PRIMARY KEY,
 window_id BIGINT UNSIGNED NOT NULL,
 attempts INT UNSIGNED NOT NULL,
 CHECK(id=1)
) ENGINE=InnoDB;
