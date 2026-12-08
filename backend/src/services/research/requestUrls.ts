import { assertPublicHttpUrl } from '../ingestion/urlFetchPolicy';
import { normalizeCrawlUrl } from '../ingestion/siteCrawl';

/** The most websites one request can name and have read. */
export const MAX_REQUEST_NAMED_URLS = 5;

/**
 * How a website named in the request is read: the site itself, three layers
 * deep, and the other sites its pages link to (a company's separate product
 * sites, for instance).
 */
export const REQUEST_NAMED_URL_CRAWL = Object.freeze({ siteCrawl: true, crawlLayers: 3, followLinkedSites: true });

/**
 * The web addresses a person wrote into their request.
 *
 * Run 00c00f94 (8 Dec 2026): the request said "explore what investors would be
 * best suited to work with https://www.intellmeai.com and make sure to look at
 * all sub projects, all products". The address was treated as words to search
 * for, the site was never read as the person's own source, and the run stopped
 * for lack of information about the company. An address in the request is now
 * read as if it had been added under "Documents and links".
 *
 * Addresses with a scheme and bare "www." hosts are read. Anything that is not
 * a public http(s) address is left out, as is an address already attached.
 */
export function urlsNamedInRequest(text: string, alreadyAttached: readonly string[] = []): string[] {
  const attached = new Set(alreadyAttached.map((url) => normalizeCrawlUrl(url.trim())));
  const found: string[] = [];
  const seen = new Set<string>();
  // Not preceded by a letter or digit, so "_https://…" is found and "xhttps://…" is not.
  const pattern = /(?<![A-Za-z0-9])(?:https?:\/\/|www\.)[^\s<>"'`)\]}]+/gi;
  for (const match of text.matchAll(pattern)) {
    // Sentence punctuation after an address is not part of it, and neither is
    // Markdown emphasis around it: "**https://example.com**" kept its closing
    // asterisks and was queued as the host "example.com**" (Codex review, PR #300).
    const raw = match[0].replace(/[.,;:!?*_~]+$/, '');
    const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let parsed: URL;
    try {
      parsed = assertPublicHttpUrl(candidate);
    } catch {
      continue;
    }
    // A host with no dot is a word, not a website; one with any other
    // character than letters, digits, dots and hyphens is not a host at all.
    if (!parsed.hostname.includes('.') || !/^[a-z0-9.-]+$/i.test(parsed.hostname)) continue;
    const key = normalizeCrawlUrl(parsed.toString());
    if (seen.has(key) || attached.has(key)) continue;
    seen.add(key);
    found.push(key);
    if (found.length >= MAX_REQUEST_NAMED_URLS) break;
  }
  return found;
}
