/**
 * A saved password may only be typed into the site it was saved for. Without this check, a page that looks like a
 * sign-in form (or a planted instruction to "sign in to github.com" while another site is open) would receive it.
 * Returns the reason to refuse, or null when the page is right.
 */
export function loginRefusal(pageUrl: string, savedSite: string): string | null {
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return "No page is open. Open the site's sign-in page first.";
  }
  const host = page.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  const saved = hostOf(savedSite);
  if (!host || !saved) return "No page is open. Open the site's sign-in page first.";
  if (host !== saved && !host.endsWith(`.${saved}`)) {
    return `The open page is on ${host}, but this password was saved for ${saved}. Nothing was filled in. Open the sign-in page on ${saved}.`;
  }
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (page.protocol !== "https:" && !local) return `${host} is not using a secure connection (https), so the password was not filled in.`;
  return null;
}

function hostOf(site: string): string {
  try {
    return new URL(site.includes("://") ? site : `https://${site}`).hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  } catch {
    return "";
  }
}
