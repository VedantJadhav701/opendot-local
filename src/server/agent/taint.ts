import "server-only";

/**
 * Where the text in a dot's current run came from. It only ever grows during a run: once a run has read something
 * another person wrote, everything the model says afterwards may have been steered by it.
 */
export type Taint = {
  /** This run read text written by someone else: a web page, an email, a file, an event. */
  untrusted: boolean;
  /** This run read the user's private accounts. */
  private: boolean;
  /** An earlier reply that is still in the model's context was written after reading such text. */
  history: boolean;
};

const CLEAN: Taint = { untrusted: false, private: false, history: false };

// One map for the whole process. Next bundles server files more than once, and a run may start in one bundle and
// be resumed from another; a plain module variable would silently lose the flags.
const g = globalThis as unknown as { __dotsTaint?: Map<string, Taint> };
const taints: Map<string, Taint> = (g.__dotsTaint ??= new Map());

export const taintOf = (dotId: string): Taint => ({ ...(taints.get(dotId) ?? CLEAN) });

export function addTaint(dotId: string, more: Partial<Taint>): void {
  const now = taintOf(dotId);
  taints.set(dotId, {
    untrusted: now.untrusted || Boolean(more.untrusted),
    private: now.private || Boolean(more.private),
    history: now.history || Boolean(more.history),
  });
}

export const setTaint = (dotId: string, taint: Taint): void => void taints.set(dotId, { ...taint });
export const clearTaint = (dotId: string): void => void taints.delete(dotId);

/** How it is stored next to a message, so a later run that replays the message knows. */
export function encodeTaint(t: Pick<Taint, "untrusted" | "private">): string | null {
  return `${t.untrusted ? "u" : ""}${t.private ? "p" : ""}` || null;
}

export const decodeTaint = (raw: string | null | undefined): Pick<Taint, "untrusted" | "private"> => ({
  untrusted: Boolean(raw?.includes("u")),
  private: Boolean(raw?.includes("p")),
});

const TAG = "untrusted_text";

/** Mark text from outside as data. The markers inside the text itself are removed, so it cannot close the block early. */
export function labelUntrusted(source: string, text: string): string {
  const safe = text.replace(new RegExp(`<\\s*/?\\s*${TAG}[^>]*>`, "gi"), "");
  return `<${TAG} from="${source.replace(/["<>]/g, "")}">\n${safe}\n</${TAG}>`;
}

export const isLabelled = (text: string): boolean => text.startsWith(`<${TAG} `);
export const LABEL_END = `\n</${TAG}>`;

const WORD = /[\p{L}\p{N}][\p{L}\p{N}@._+-]{3,}/gu;
const words = (text: string) => new Set((text.toLowerCase().match(WORD) ?? []).map((w) => w.replace(/[._+-]+$/, "")));

/**
 * Does an outgoing request carry something from the user's private messages that the user did not type themselves?
 * One telling value is enough (an address, a number, a code), or two ordinary words. Long unreadable strings count
 * too, because data can be encoded to slip past a word check.
 */
export function carriesPrivateText(outgoing: string, privateText: string, userText: string): boolean {
  if (!privateText) return false;
  const typed = words(userText);
  if ((outgoing.match(/[A-Za-z0-9+=%]{32,}/g) ?? []).some((blob) => !userText.includes(blob))) return true;
  const known = words(privateText);
  const shared = [...words(outgoing)].filter((w) => known.has(w) && !typed.has(w));
  return shared.length >= 2 || shared.some((w) => /[\d@]/.test(w));
}
