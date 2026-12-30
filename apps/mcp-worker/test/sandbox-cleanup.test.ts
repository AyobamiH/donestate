import { describe, expect, it, vi } from "vitest";
import { Sandbox, cleanupTarget } from "../src/sandbox-cleanup";
import type { DoneStateEnv } from "../src/environment";

describe("stop-only sandbox RPC", () => {
  it("resolves only the requested Durable Object and does not initialise a session", async () => {
    const id = "run-" + crypto.randomUUID() + "-clone-1";
    const objectId = {};
    const get = vi.fn(() => ({ stopAndConfirm: async () => true }));
    const idFromName = vi.fn(() => objectId);
    const env = { Sandbox: { get, idFromName } } as unknown as DoneStateEnv;
    expect(await cleanupTarget(env, id).stopAndConfirm()).toBe(true);
    expect(idFromName).toHaveBeenCalledExactlyOnceWith(id);
    expect(get).toHaveBeenCalledExactlyOnceWith(objectId);
  });

  it("requires an observed stop and tolerates a lost acknowledgement without destroying again", async () => {
    const container = { running: true };
    const destroy = vi.fn(async () => {});
    const target = Object.assign(Object.create(Sandbox.prototype), { ctx: { container }, destroy });
    expect(await target.stopAndConfirm()).toBe(false);
    destroy.mockImplementation(async () => {
      container.running = false;
      throw new Error("reply lost");
    });
    await expect(target.stopAndConfirm()).rejects.toThrow("reply lost");
    expect(await target.stopAndConfirm()).toBe(true);
    expect(destroy).toHaveBeenCalledTimes(2);
    target.ctx.container = undefined;
    expect(await target.stopAndConfirm()).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(2);
  });
});
