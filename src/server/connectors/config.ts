import "server-only";
import { getSetting, setSetting } from "../db";
import { seal, unseal } from "../vault";

export type EmailAccount = {
  address: string;
  password: string; // an app password, not the account password
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
};
export type Connections = {
  email?: EmailAccount;
  calendar?: { url: string }; // the URL itself is a secret
  github?: { token: string; login: string };
};

const KEY = "connections";

/** Credentials are stored as one sealed value and never sent to the browser. */
export function loadConnections(): Connections {
  const raw = getSetting(KEY);
  if (!raw) return {};
  try {
    return JSON.parse(unseal(raw)) as Connections;
  } catch {
    return {};
  }
}

export function setConnection<K extends keyof Connections>(kind: K, value: Connections[K] | null): void {
  const all = loadConnections();
  if (value) all[kind] = value;
  else delete all[kind];
  setSetting(KEY, Object.keys(all).length ? seal(JSON.stringify(all)) : null);
}
