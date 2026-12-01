-- Preproduction owner TOTP replay protection.
CREATE TABLE IF NOT EXISTS aimh_owner_factor (
 id TINYINT UNSIGNED PRIMARY KEY,
 last_step BIGINT UNSIGNED NOT NULL,
 CHECK(id=1)
) ENGINE=InnoDB;
INSERT INTO aimh_owner_factor(id,last_step) VALUES(1,0) ON DUPLICATE KEY UPDATE id=id;
