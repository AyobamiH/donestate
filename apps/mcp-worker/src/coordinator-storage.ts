export function migrateCoordinator(storage: DurableObjectStorage): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS run (
      id TEXT PRIMARY KEY,
      owner_login TEXT NOT NULL,
      state TEXT NOT NULL,
      objective_json TEXT NOT NULL,
      sealed_github_token TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_error TEXT,
      branch_name TEXT,
      branch_head_sha TEXT,
      pull_request_number INTEGER,
      pull_request_url TEXT,
      verification_snapshot_digest TEXT,
      attestation_json TEXT
    );
    CREATE TABLE IF NOT EXISTS actions (
      id TEXT PRIMARY KEY,
      authority TEXT NOT NULL,
      state TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      intent_digest TEXT,
      result_json TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      sequence INTEGER PRIMARY KEY,
      event_type TEXT NOT NULL,
      from_state TEXT,
      to_state TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL,
      previous_digest TEXT,
      digest TEXT NOT NULL
    );
  `);
  const runColumns = storage.sql.exec<{ name: string }>("PRAGMA table_info(run)").toArray();
  if (!runColumns.some((column) => column.name === "verification_response_json")) {
    storage.sql.exec("ALTER TABLE run ADD COLUMN verification_response_json TEXT");
  }
  if (!runColumns.some((column) => column.name === "execution_checkpoint_json")) {
    storage.sql.exec("ALTER TABLE run ADD COLUMN execution_checkpoint_json TEXT");
  }
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS verification_replays (
      run_id TEXT NOT NULL,
      verification_nonce TEXT NOT NULL,
      handoff_digest TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      PRIMARY KEY (run_id, verification_nonce),
      UNIQUE (handoff_digest)
    );
  `);
}
