import "server-only";
import * as repo from "./repo";
import { emit } from "./bus";
import { canThink, models } from "./agent/client";
import { computerInfo } from "./snapshot";
import { startScheduler } from "./scheduler";
import { recoverInterruptedRuns } from "./agent/runtime";
import { startTriggers } from "./triggers";
import { startPhoneGateway } from "./phone/gateway";
import { startPhonePush } from "./phone/push";

export function boot() {
  // Nothing is running after a restart; don't leave dots stuck in "working".
  for (const dot of repo.listDots()) {
    if (dot.status === "working") repo.updateDot(dot.id, { status: repo.pendingCards(dot.id).length ? "waiting" : "idle" });
  }
  // Tell the user which work was cut off when the app closed.
  recoverInterruptedRuns();
  startScheduler();
  startTriggers();
  try {
    startPhoneGateway();
  } catch (err) {
    console.warn("[dots] phone gateway:", err);
  }
  startPhonePush();
  // Learn which models are installed locally & cloud, then broadcast to UI (fills the model pickers).
  const { resolveModels } = require("./llm");
  void resolveModels().then(() => emit({ type: "computer", data: computerInfo() })).catch(() => {});
  // Start background folder indexing scanner
  const { startFolderScanner } = require("./context/folder-index");
  startFolderScanner();

  // Connect configured MCP servers in background
  void import("./mcp/manager").then((m) => m.connectAll()).catch((err) => console.warn("[dots] MCP connectAll:", err));
}
