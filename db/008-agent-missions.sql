CREATE TABLE IF NOT EXISTS aimh_missions (
 mission_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 sender_agent VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 recipient_agent VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 title VARCHAR(200) NOT NULL,
 payload TEXT NOT NULL,
 status ENUM('pending','claimed','completed','blocked') NOT NULL DEFAULT 'pending',
 version INT UNSIGNED NOT NULL DEFAULT 1,
 report TEXT NULL,
 block_reason VARCHAR(500) NULL,
 created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
 updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
 INDEX recipient_status(recipient_agent,status,created_at),
 INDEX sender_status(sender_agent,status,created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS aimh_mission_events (
 event_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
 mission_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 actor_agent VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 action ENUM('create','claim','complete','block') NOT NULL,
 idempotency_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 result_json TEXT NOT NULL,
 created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
 UNIQUE KEY actor_key(actor_agent,idempotency_key),
 FOREIGN KEY(mission_id) REFERENCES aimh_missions(mission_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS aimh_mission_guard (id TINYINT PRIMARY KEY) ENGINE=InnoDB;
INSERT IGNORE INTO aimh_mission_guard(id) VALUES (1);
