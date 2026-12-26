import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";

// Windows only: checks the real DPAPI + registry key path, on a throwaway registry key that is deleted after.
if (process.platform !== "win32") {
  console.log("SKIP: key storage test is for Windows");
  process.exit(0);
}

const REG = `HKCU:\\Software\\OpenDotTest-${crypto.randomBytes(4).toString("hex")}`;
process.env.OPEN_DOT_VAULT = "os";
process.env.OPEN_DOT_VAULT_REGISTRY = REG;

const psRun = (script: string) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
const regValue = (name: string) => psRun(`(Get-ItemProperty -Path '${REG}' -Name '${name}' -ErrorAction SilentlyContinue).${name}`);
const g = globalThis as { __openDotVaultKey?: Buffer };

async function main() {
  // A value left by an older version must not be touched.
  psRun(`New-Item -Path '${REG}' | Out-Null; Set-ItemProperty -Path '${REG}' -Name 'VaultKey' -Value 'old'`);
  const { masterKey, sealSecret, unsealSecret } = await import("./store");

  const first = masterKey();
  assert.equal(first.length, 32);
  assert.ok(regValue("MasterKey").length > 40, "the key is saved, encrypted");
  const sealed = sealSecret("app password");

  // A restart: nothing cached, the key must be read back from the registry.
  delete g.__openDotVaultKey;
  assert.ok(masterKey().equals(first), "the same key after a restart");
  assert.equal(unsealSecret(sealed), "app password", "secrets saved before a restart still open");
  assert.equal(regValue("VaultKey"), "old", "the old value is left alone");
  console.log("PASS: the key survives a restart, and saved secrets still open");

  // A saved key that cannot be read is never replaced.
  psRun(`Set-ItemProperty -Path '${REG}' -Name 'MasterKey' -Value 'not-a-key'`);
  delete g.__openDotVaultKey;
  masterKey();
  assert.equal(regValue("MasterKey"), "not-a-key", "an unreadable key is not overwritten");
  console.log("PASS: an unreadable saved key is never overwritten");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      psRun(`Remove-Item -Path '${REG}' -Recurse -Force`);
    } catch {
      /* already gone */
    }
  });
