-- Apply only to a dedicated development database. No real agent tokens or documents.
CREATE TABLE IF NOT EXISTS aimh_operations (
 actor VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 idem_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 base_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 candidate_sha CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NULL,
 state ENUM('pending','unknown','applied','conflict') NOT NULL DEFAULT 'pending',
 created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
 updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
 PRIMARY KEY(actor,idem_key)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS aimh_agent_tokens (
 token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 agent_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 scopes_json TEXT NOT NULL CHECK (JSON_VALID(scopes_json)),
 expires_at DATETIME(6) NOT NULL,
 revoked_at DATETIME(6) NULL,
 INDEX(agent_id)
) ENGINE=InnoDB;
