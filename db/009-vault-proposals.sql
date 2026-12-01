CREATE TABLE IF NOT EXISTS aimh_vault_proposals (
 seq INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
 proposal_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
 author_agent VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 oauth_client_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 target_path VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
 base_commit_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 proposed_sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 idempotency_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 ciphertext MEDIUMBLOB NOT NULL,
 created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
 UNIQUE KEY author_key(author_agent,idempotency_key),
 INDEX author_seq(author_agent,seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS aimh_vault_proposal_guard (id TINYINT PRIMARY KEY) ENGINE=InnoDB;
INSERT IGNORE INTO aimh_vault_proposal_guard(id) VALUES (1);
