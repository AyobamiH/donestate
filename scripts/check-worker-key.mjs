import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function hasCredentialKey(raw) {
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return false;
    const matches = list.filter(item => item?.name === "USER_CREDENTIAL_ENCRYPTION_KEY");
    return matches.length === 1 && matches[0].type === "secret_text";
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!hasCredentialKey(readFileSync(0, "utf8"))) {
    console.error("Cannot confirm the existing production credential key. Stop and inspect the vault configuration.");
    process.exitCode = 1;
  }
}
