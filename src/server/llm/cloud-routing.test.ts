import assert from "node:assert/strict";

async function main() {
  const { setSetting } = await import("../db");
  const { saveCloudBoostKey } = await import("../vault");
  const { getProvider } = await import("./registry");

  setSetting("cloud_boost_url", "https://api.example.com/v1");
  setSetting("cloud_boost_model", "Qwen3.8-27B");
  assert.equal(getProvider("Qwen3.8-27B").name, "ollama", "no key saved: everything stays local");

  saveCloudBoostKey("sk-test");
  assert.equal(getProvider("Qwen3.8-27B").name, "openai-compat", "the saved cloud model goes to the provider");
  for (const local of ["qwen3:4b-instruct-2507-q4_K_M", "beam:cloud", "meta/llama3", "kimi-local"]) {
    assert.equal(getProvider(local).name, "ollama", `${local} stays local`);
  }
  assert.equal(getProvider(undefined).name, "ollama");
  console.log("PASS: only the exact saved Cloud Boost model is sent to the cloud");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
