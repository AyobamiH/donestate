import { expect, it, vi } from "vitest";
import { appRequest } from "../src/github-app";
import { currentInstallationUrl } from "../src/selected-access";

vi.mock("../src/github-app", () => ({
  createGitHubAppJwt: vi.fn(async () => "test-only"),
  appRequest: vi.fn(),
}));

const app = { appId: 42, privateKeyPem: "unused" };

it("follows the original App across renames without trusting a stored URL", async () => {
  for (const slug of ["old-name", "new-name"]) {
    vi.mocked(appRequest).mockResolvedValueOnce({ id: 42, slug });
    expect(await currentInstallationUrl(app)).toBe("https://github.com/apps/" + slug + "/installations/new");
    expect(appRequest).toHaveBeenLastCalledWith("test-only", "/app");
  }
});

it("refuses a different App, invalid slugs and stale links during outages", async () => {
  for (const result of [{ id: 43, slug: "old-name" }, { id: 42, slug: "../other" }, { id: 42 }]) {
    vi.mocked(appRequest).mockResolvedValueOnce(result);
    await expect(currentInstallationUrl(app)).rejects.toThrow();
  }
  vi.mocked(appRequest).mockRejectedValueOnce(new Error("offline"));
  await expect(currentInstallationUrl(app)).rejects.toThrow("offline");
});
