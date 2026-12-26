// Loaded before every test. Tests get a fresh, empty data folder unless they pick their own,
// so they never write to the real database, ledger or settings in .data/.
if (!process.env.DOTS_DATA_DIR) {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  process.env.DOTS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "odl-test-"));
}

// Tests seal secrets with a key file in that folder, never the real key in the registry or keychain.
if (!process.env.OPEN_DOT_VAULT) process.env.OPEN_DOT_VAULT = "file";

const Module = require("module");
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "server-only") {
    return {};
  }
  return origRequire.apply(this, arguments);
};
