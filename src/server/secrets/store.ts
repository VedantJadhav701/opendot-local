import "server-only";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DATA_DIR } from "../db";

const SERVICE = "open-dot-local-vault";
const g = globalThis as unknown as { __openDotVaultKey?: Buffer };

// Windows keeps the key in the registry, encrypted for this Windows user (DPAPI).
// Written for Windows PowerShell 5.1, which every Windows has: it needs System.Security loaded
// and has no [Convert]::ToHexString. 'Stop' makes any failure exit non-zero instead of carrying on.
// The value is named MasterKey: builds up to 0.3.0 wrote VaultKey (and blanked it on every start).
const REG = process.env.OPEN_DOT_VAULT_REGISTRY || "HKCU:\\Software\\OpenDot";
const PS_START = "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; ";
const PS_READ = `$v = (Get-ItemProperty -Path '${REG}' -Name 'MasterKey').MasterKey; $k = [System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($v), $null, 'CurrentUser'); [BitConverter]::ToString($k).Replace('-', '')`;
const PS_EXISTS = `$v = (Get-ItemProperty -Path '${REG}' -Name 'MasterKey' -ErrorAction SilentlyContinue).MasterKey; if ($v) { 'yes' } else { 'no' }`;
const psWrite = (hex: string) =>
  `$p = [System.Security.Cryptography.ProtectedData]::Protect([byte[]] -split ('${hex}' -replace '..', '0x$& '), $null, 'CurrentUser'); ` +
  `if (-not (Test-Path '${REG}')) { New-Item -Path '${REG}' | Out-Null }; Set-ItemProperty -Path '${REG}' -Name 'MasterKey' -Value ([Convert]::ToBase64String($p))`;

function ps(script: string): string {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PS_START + script], { stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 })
    .toString()
    .trim();
}

function windowsKey(): string | null {
  const read = () => {
    const hex = ps(PS_READ).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("bad key");
    return hex;
  };
  try {
    return read();
  } catch {
    /* none saved yet, or unreadable */
  }
  // Never replace a saved key: everything sealed with it would be lost. Only make one when there is none.
  try {
    if (ps(PS_EXISTS) === "yes") {
      try {
        return read(); // one retry, e.g. after a slow start
      } catch {
        console.error("[vault] The saved key could not be read. Saved logins cannot be opened until it can.");
        return null;
      }
    }
    const fresh = crypto.randomBytes(32).toString("hex");
    ps(psWrite(fresh));
    // Use it only if it really was saved, so the next start finds the same key.
    return read() === fresh ? fresh : null;
  } catch {
    return null;
  }
}

export function masterKey(): Buffer {
  if (g.__openDotVaultKey) return g.__openDotVaultKey;
  let hex: string | null = null;
  // Tests use a key file in their temporary data folder and never touch the real key.
  const useFile = process.env.OPEN_DOT_VAULT === "file";

  if (process.platform === "darwin" && !useFile) {
    try {
      hex = execFileSync("security", ["find-generic-password", "-s", SERVICE, "-a", "master", "-w"], {
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString()
        .trim();
    } catch {
      hex = crypto.randomBytes(32).toString("hex");
      try {
        execFileSync("security", ["add-generic-password", "-s", SERVICE, "-a", "master", "-w", hex, "-U"], {
          stdio: "ignore",
        });
      } catch {
        hex = null;
      }
    }
  } else if (process.platform === "win32" && !useFile) {
    hex = windowsKey();
  }

  if (!hex) {
    const file = path.join(DATA_DIR, "vault.key");
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
    hex = fs.readFileSync(file, "utf8").trim();
  }

  g.__openDotVaultKey = Buffer.from(hex, "hex");
  return g.__openDotVaultKey;
}

export function sealSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64")).join(".");
}

export function unsealSecret(sealed: string): string {
  const [iv, tag, data] = sealed.split(".").map((s) => Buffer.from(s, "base64"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}
