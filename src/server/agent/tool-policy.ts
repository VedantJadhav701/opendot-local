import "server-only";

/**
 * One table that says how the harness must treat each tool. A tool that is missing here gets the strictest treatment,
 * and a test fails, so a new tool cannot quietly skip the safety checks.
 */
export type ToolPolicy = {
  /** Its result contains text written by other people. */
  untrusted: boolean;
  /** Its result comes from the user's private accounts. */
  private: boolean;
  /** Its arguments leave this computer. */
  sendsOut: boolean;
  /** It changes something, so results read before it may be out of date. */
  changes: boolean;
  /** Running it twice with the same arguments in one run is never right (sending, saving). */
  once: boolean;
  /** Doing the same thing again right away is normal (clicking "Next"). */
  repeats: boolean;
  /** Needs the user's approval once the run has read text from outside. */
  guarded: boolean;
  /** Safe to try again after a network hiccup. */
  retry: boolean;
  timeoutMs: number;
};

const SEC = 1000;
const base: ToolPolicy = { untrusted: false, private: false, sendsOut: false, changes: false, once: false, repeats: false, guarded: false, retry: false, timeoutMs: 60 * SEC };
const p = (over: Partial<ToolPolicy>): ToolPolicy => ({ ...base, ...over });

const webLookup = p({ untrusted: true, sendsOut: true, retry: true, timeoutMs: 45 * SEC });
const openPage = p({ untrusted: true, sendsOut: true, changes: true, retry: true, timeoutMs: 90 * SEC });
const readPage = p({ untrusted: true, retry: true });
const readFile = p({ untrusted: true });
const account = p({ untrusted: true, private: true, retry: true });
const sendsForUser = p({ sendsOut: true, changes: true, once: true, guarded: true });
/** What it saves is trusted in every later run, so planted text must not reach it unseen. */
const persists = p({ changes: true, once: true, guarded: true, timeoutMs: 15 * SEC });
// The shell stops its own commands after 120 s; this is the backstop.
const shell = p({ changes: true, guarded: true, timeoutMs: 320 * SEC });

const POLICIES: Record<string, ToolPolicy> = {
  web_search: webLookup,
  search_web: webLookup,
  product_details: webLookup,
  price_compare: webLookup,
  review_search: webLookup,
  product_search: { ...webLookup, retry: false, timeoutMs: 120 * SEC },

  open_page: openPage,
  open_url: openPage,
  summarize_site: { ...openPage, timeoutMs: 120 * SEC },
  open_browser: p({ changes: true, timeoutMs: 90 * SEC }),
  open_current_browser: p({ untrusted: true, changes: true, timeoutMs: 90 * SEC }),
  extract_page: readPage,
  read_page: readPage,
  find_on_page: readPage,
  inspect_page_links: readPage,
  click: p({ untrusted: true, sendsOut: true, changes: true, repeats: true }),
  type_text: p({ sendsOut: true, changes: true, repeats: true }),
  // Only ever fills the site the password was saved for (see login-guard.ts).
  sign_in: p({ changes: true, repeats: true }),

  read_file: readFile,
  read_document: readFile,
  search_documents: readFile,
  find_in_documents: readFile,
  compare_sources: readFile,
  search_folder: readFile,
  list_folders: p({}),
  write_file: p({ changes: true, guarded: true }),
  share_file: p({ once: true }),
  download_file: p({ untrusted: true, sendsOut: true, changes: true, timeoutMs: 180 * SEC }),

  run_command: shell,
  run_on_my_computer: { ...shell, untrusted: true },

  remember: persists,
  forget: persists,
  save_skill: persists,
  create_routine: persists,
  delete_routine: persists,
  use_skill: p({}),

  send_update: p({ once: true }),
  // The other dot runs a model, which can wait in the queue. Its reply brings its own flags with it.
  message_dot: p({ timeoutMs: 900 * SEC }),
  ask_user: p({}),
  request_approval: p({}),

  email_search: account,
  email_read: account,
  calendar_events: account,
  github_repos: account,
  github_search: account,
  github_issue: account,
  github_file: account,
  email_send: sendsForUser,
  github_create_issue: sendsForUser,
  github_comment: sendsForUser,
};

// MCP tools ask by default and the user can switch each one to "allow", so they are not guarded a second time.
const MCP = p({ untrusted: true, sendsOut: true, changes: true, timeoutMs: 130 * SEC });
const UNKNOWN = p({ untrusted: true, private: true, sendsOut: true, changes: true, guarded: true });

const NETWORK_COMMAND = /https?:\/\/|\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|ssh|scp|sftp|ftp|ncat?|telnet|rsync)\b|\bgit\s+(clone|pull|fetch|push)\b/i;

export const hasPolicy = (name: string): boolean => name in POLICIES || name.startsWith("mcp__");

export function policyFor(name: string, args: Record<string, unknown> = {}): ToolPolicy {
  if (name.startsWith("mcp__")) return MCP;
  const policy = Object.hasOwn(POLICIES, name) ? POLICIES[name] : UNKNOWN;
  // A command that reaches the network brings outside text back and can carry data away.
  if ((name === "run_command" || name === "run_on_my_computer") && NETWORK_COMMAND.test(String(args.command ?? ""))) {
    return { ...policy, untrusted: true, sendsOut: true };
  }
  return policy;
}
