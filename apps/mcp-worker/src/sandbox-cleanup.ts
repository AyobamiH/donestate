import type { ExecutionCheckpoint } from "./executor";
import type { DoneStateEnv } from "./environment";
import { Sandbox as BaseSandbox } from "@cloudflare/sandbox";

// Keep the same Durable Object class name. No shell, file read or session creation.
export class Sandbox extends BaseSandbox {
  async stopAndConfirm(): Promise<boolean> {
    // A lost reply must not reconfigure or restart a stopped instance.
    if (this.isStopped()) return true;
    if (!this.ctx.container) return false;
    await this.destroy();
    return this.isStopped();
  }

  private isStopped() {
    return this.ctx.container?.running === false;
  }
}

export interface CleanupTarget {
  stopAndConfirm(): Promise<boolean>;
}
export function cleanupTarget(env: DoneStateEnv, id: string): CleanupTarget {
  return env.Sandbox.get(env.Sandbox.idFromName(id));
}

type Debt = Record<string, SqlStorageValue> & {
  run_id: string;
  sandbox_id: string;
  intent: string;
  attempts: number;
  stopped: number;
  due: number;
  exhausted: number;
};
const delays = [5000, 15000, 60000, 180000];
// A wedged RPC cannot hold the coordinator's local lock indefinitely.
// The timer has no authority to mark a stop successful.
async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("sandbox cleanup timed out")), 4000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class SandboxCleanup {
  private busy = false;
  constructor(private storage: DurableObjectStorage) {}
  migrate() {
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS sandbox_cleanup (
      run_id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, intent TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0,
      due INTEGER NOT NULL DEFAULT 0, exhausted INTEGER NOT NULL DEFAULT 0)`);
  }
  pending() {
    return this.storage.sql.exec<Debt>("SELECT * FROM sandbox_cleanup LIMIT 1").toArray()[0];
  }
  // Called only inside the transaction that settles the run and audit event.
  enqueue(c: ExecutionCheckpoint) {
    this.storage.sql.exec(
      "INSERT INTO sandbox_cleanup (run_id,sandbox_id,intent) VALUES (?,?,?)",
      c.runId,
      c.sandboxId,
      c.actionIntentDigest,
    );
  }
  allowOwnerRetry() {
    // An authenticated purge retry after cooldown permits one fresh attempt.
    this.storage.sql.exec(
      "UPDATE sandbox_cleanup SET attempts=?,exhausted=0,due=0 WHERE exhausted=1 AND due<=?",
      delays.length - 1,
      Date.now(),
    );
  }
  async arm() {
    // Reserve a wakeup before terminal settlement. A crash cannot orphan a committed obligation.
    await this.storage.setAlarm(Date.now() + 5000);
  }
  async drain(
    c: ExecutionCheckpoint,
    target: () => CleanupTarget,
    release: () => Promise<void>,
    record: (retried: boolean, clear: () => void) => Promise<void>,
  ) {
    if (this.busy) {
      await this.arm();
      return;
    }
    const debt = this.pending();
    if (!debt || debt.exhausted) return;
    if (debt.run_id !== c.runId || debt.sandbox_id !== c.sandboxId || debt.intent !== c.actionIntentDigest)
      throw Error("cleanup target changed");
    if (debt.due > Date.now()) {
      await this.storage.setAlarm(debt.due);
      return;
    }
    this.busy = true;
    try {
      if (debt.attempts >= delays.length) {
        this.storage.sql.exec("UPDATE sandbox_cleanup SET exhausted=1");
        await this.storage.deleteAlarm();
        return;
      }
      const due = Date.now() + delays[debt.attempts]!;
      await this.storage.setAlarm(due);
      this.storage.sql.exec("UPDATE sandbox_cleanup SET attempts=attempts+1,due=?", due);
      try {
        if (!debt.stopped) {
          if ((await bounded(target().stopAndConfirm())) !== true) throw Error("unconfirmed");
          this.storage.sql.exec("UPDATE sandbox_cleanup SET stopped=1");
        }
        await bounded(release());
      } catch {
        if (debt.attempts + 1 === delays.length) {
          this.storage.sql.exec("UPDATE sandbox_cleanup SET exhausted=1");
          await this.storage.deleteAlarm();
          console.error("sandbox cleanup exhausted; owner reconciliation required");
        }
        return;
      }
      // The coordinator records the event and clears the obligation in one transaction.
      // A failed event write leaves the confirmed stop and wakeup intact.
      await record(debt.attempts > 0, () => {
        const current = this.pending();
        if (!current?.stopped || current.run_id !== c.runId || current.intent !== c.actionIntentDigest ||
            current.sandbox_id !== c.sandboxId) throw Error("cleanup changed before confirmation");
        this.storage.sql.exec("UPDATE run SET execution_checkpoint_json=NULL WHERE id=?", debt.run_id);
        this.storage.sql.exec("DELETE FROM sandbox_cleanup WHERE run_id=?", debt.run_id);
      });
      await this.storage.deleteAlarm();
    } finally {
      this.busy = false;
    }
  }
}
