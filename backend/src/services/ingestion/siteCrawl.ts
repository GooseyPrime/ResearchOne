import { URL } from 'url';

/** Normalise a URL for deduplication (remove fragment, trailing slash). */
export function normalizeCrawlUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return raw.toLowerCase().trim();
  }
}

const SKIP_EXTENSIONS = /\.(pdf|zip|gz|tar|tgz|png|jpe?g|gif|webp|svg|ico|mp3|mp4|webm|avi|mov|woff2?|ttf|eot|css|js)(\?|#|$)/i;

/** Resolve href against pageUrl; keep http(s) links on the same host as the seed. */
export function resolveSameOriginLink(href: string, pageUrl: string, seedHost: string): string | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('mailto:') || trimmed.startsWith('tel:')) {
    return null;
  }
  const lowered = trimmed.toLowerCase();
  if (lowered.startsWith('javascript:') || lowered.startsWith('data:')) return null;

  try {
    const resolved = new URL(trimmed, pageUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    if (resolved.hostname.toLowerCase() !== seedHost) return null;
    if (SKIP_EXTENSIONS.test(resolved.pathname)) return null;
    resolved.hash = '';
    return resolved.toString();
  } catch {
    return null;
  }
}

/** Extract same-origin links from raw HTML (used during BFS discovery). */
export function extractSameOriginLinks(html: string, pageUrl: string, seedHost: string): string[] {
  const found = new Set<string>();
  const re = /<a\b[^>]*\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const href = match[1] ?? match[2] ?? match[3];
    if (!href) continue;
    const resolved = resolveSameOriginLink(href, pageUrl, seedHost);
    if (resolved) found.add(normalizeCrawlUrl(resolved));
  }
  return [...found];
}

/**
 * Hosts a site links to that say nothing about the site's owner or products:
 * social networks, app stores, payment and sign-in services, and the like.
 * A linked site on one of these, or on a subdomain of one, is not followed.
 */
const LINKED_SITE_SKIP_HOSTS: readonly string[] = [
  'facebook.com', 'instagram.com', 'x.com', 'twitter.com', 'linkedin.com', 'youtube.com', 'youtu.be', 'tiktok.com',
  'pinterest.com', 'reddit.com', 'threads.net', 'discord.com', 'discord.gg', 't.me', 'whatsapp.com', 'medium.com',
  'google.com', 'apple.com', 'microsoft.com', 'amazon.com', 'github.com', 'gitlab.com', 'npmjs.com',
  'stripe.com', 'paypal.com', 'clerk.com', 'clerk.dev', 'accounts.dev', 'cloudflare.com', 'vercel.com', 'netlify.com',
  'w3.org', 'schema.org', 'gravatar.com', 'wordpress.org', 'wordpress.com', 'wix.com', 'squarespace.com', 'shopify.com',
  'calendly.com', 'typeform.com', 'mailchi.mp', 'mailchimp.com', 'substack.com', 'bit.ly', 'wikipedia.org',
];

/** Without "www.", in lower case, so "www.example.com" and "example.com" are one site. */
function siteKey(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, '');
}

function isSkippedLinkedHost(hostname: string): boolean {
  const host = siteKey(hostname);
  return LINKED_SITE_SKIP_HOSTS.some((skip) => host === skip || host.endsWith(`.${skip}`));
}

/**
 * The other sites a page links to: one address per site, the first one the
 * page gives. Links back to the page's own site, to the skipped hosts and to
 * files are left out.
 */
export function extractLinkedSites(html: string, pageUrl: string, seedHost: string): string[] {
  const bySite = new Map<string, string>();
  const re = /<a\b[^>]*\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const href = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!href || /^(#|mailto:|tel:|javascript:|data:)/i.test(href)) continue;
    try {
      const resolved = new URL(href, pageUrl);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
      const key = siteKey(resolved.hostname);
      if (key === siteKey(seedHost) || !key.includes('.') || isSkippedLinkedHost(resolved.hostname)) continue;
      if (SKIP_EXTENSIONS.test(resolved.pathname)) continue;
      resolved.hash = '';
      if (!bySite.has(key)) bySite.set(key, normalizeCrawlUrl(resolved.toString()));
    } catch {
      // Not an address; ignore it.
    }
  }
  return [...bySite.values()];
}

export interface DiscoverSiteCrawlOptions {
  seedUrl: string;
  /** Total layers to ingest: 1 = seed only, 2 = seed + pages it links to, etc. */
  crawlLayers: number;
  maxPages: number;
  fetchHtml: (url: string) => Promise<string>;
  /**
   * Also read the other sites the seed site's pages link to. Each linked site
   * gets the page linked to plus the pages that page links to on its own site.
   * It is not followed further: a linked site's own outside links are left.
   */
  linkedSites?: {
    /** The most linked sites read. */
    maxSites: number;
    /** The most pages read on each linked site, the linked page included. */
    pagesPerSite: number;
  };
}

/**
 * BFS same-origin URL discovery. Layer 1 is the seed URL; each additional layer
 * follows links found on pages at the previous layer.
 */
export async function discoverSiteCrawlUrls(options: DiscoverSiteCrawlOptions): Promise<string[]> {
  const { seedUrl, crawlLayers, maxPages, fetchHtml } = options;
  const seed = normalizeCrawlUrl(seedUrl);
  let seedHost: string;
  try {
    seedHost = new URL(seed).hostname.toLowerCase();
  } catch {
    return [seed];
  }

  const layers = Math.max(1, Math.floor(crawlLayers));
  const cap = Math.max(1, Math.floor(maxPages));
  const visited = new Set<string>();
  const ordered: string[] = [];
  let frontier: string[] = [seed];
  const linked = options.linkedSites;
  // The seed site's own pages keep their whole allowance; linked sites are
  // read after them, inside the allowance of their own given below.
  const linkedSiteUrls = new Map<string, string>();

  for (let layer = 0; layer < layers && frontier.length > 0 && ordered.length < cap; layer++) {
    const nextFrontier: string[] = [];
    for (const pageUrl of frontier) {
      if (ordered.length >= cap) break;
      const key = normalizeCrawlUrl(pageUrl);
      if (visited.has(key)) continue;
      visited.add(key);
      ordered.push(key);

      // The last layer's pages are not searched for more of the seed site's
      // pages, but they are still read for links to other sites when asked.
      const lastLayer = layer >= layers - 1;
      if (lastLayer && !linked) continue;

      let html = '';
      try {
        html = await fetchHtml(key);
      } catch {
        continue;
      }
      if (linked) {
        for (const siteUrl of extractLinkedSites(html, key, seedHost)) {
          const site = siteKey(new URL(siteUrl).hostname);
          if (!linkedSiteUrls.has(site) && linkedSiteUrls.size < linked.maxSites) linkedSiteUrls.set(site, siteUrl);
        }
      }
      if (lastLayer) continue;
      const links = extractSameOriginLinks(html, key, seedHost);
      for (const link of links) {
        if (!visited.has(link) && ordered.length + nextFrontier.length < cap) {
          nextFrontier.push(link);
        }
      }
    }
    frontier = nextFrontier;
  }

  if (linked) {
    const perSite = Math.max(1, Math.floor(linked.pagesPerSite));
    for (const siteUrl of linkedSiteUrls.values()) {
      if (visited.has(siteUrl)) continue;
      visited.add(siteUrl);
      ordered.push(siteUrl);
      if (perSite <= 1) continue;
      let html = '';
      try {
        html = await fetchHtml(siteUrl);
      } catch {
        continue;
      }
      let added = 1;
      for (const link of extractSameOriginLinks(html, siteUrl, new URL(siteUrl).hostname.toLowerCase())) {
        if (added >= perSite) break;
        if (visited.has(link)) continue;
        visited.add(link);
        ordered.push(link);
        added += 1;
      }
    }
  }

  return ordered;
}

export function clampCrawlLayers(raw: unknown, maxLayers: number): number | null {
  if (raw === undefined || raw === null) return null;
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(Math.floor(n), maxLayers);
}
