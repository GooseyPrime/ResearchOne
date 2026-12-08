import { describe, expect, it } from 'vitest';
import { MAX_REQUEST_NAMED_URLS, urlsNamedInRequest } from '../services/research/requestUrls';
import { discoverSiteCrawlUrls, extractLinkedSites } from '../services/ingestion/siteCrawl';

/**
 * Run 00c00f94 (8 Dec 2026). The request named a company's website and asked
 * for "all sub projects, all products". The site was never read as the
 * person's own source, and the products live on separate sites the crawl
 * would not have followed. The run stopped for lack of information.
 */
describe('addresses a person writes into their request', () => {
  it('finds the address in the request that failed', () => {
    const request =
      'explore what investors would be best suited to work with https://www.intellmeai.com and make sure to look at all sub projects, all products.';
    expect(urlsNamedInRequest(request)).toEqual(['https://www.intellmeai.com']);
  });

  it('drops sentence punctuation, reads bare www addresses, and keeps one copy of each', () => {
    const found = urlsNamedInRequest('See www.example.org, then (https://example.com/about). Again: https://example.com/about/');
    expect(found).toEqual(['https://www.example.org', 'https://example.com/about']);
  });

  it('reads an address written with Markdown emphasis, with or without a path', () => {
    expect(urlsNamedInRequest('Research **https://example.com** and its products')).toEqual(['https://example.com']);
    expect(urlsNamedInRequest('See _https://example.com/about_ and `https://example.org/a/b`.')).toEqual([
      'https://example.com/about',
      'https://example.org/a/b',
    ]);
    expect(urlsNamedInRequest('~~https://old.example.com~~')).toEqual(['https://old.example.com']);
  });

  it('leaves out an address the person already attached', () => {
    expect(urlsNamedInRequest('Compare https://a.example.com with https://b.example.com', ['https://a.example.com/'])).toEqual([
      'https://b.example.com',
    ]);
  });

  it('never returns a private, local or non-web address', () => {
    const request = 'http://localhost:3001/admin http://127.0.0.1/x http://10.0.0.5/ http://192.168.1.1 ftp://files.example.com http://intranet';
    expect(urlsNamedInRequest(request)).toEqual([]);
  });

  it('reads at most a handful, and none from a request that names none', () => {
    const many = Array.from({ length: 9 }, (_, i) => `https://site${i}.example.com`).join(' ');
    expect(urlsNamedInRequest(many)).toHaveLength(MAX_REQUEST_NAMED_URLS);
    expect(urlsNamedInRequest('How do heat pumps perform in cold climates?')).toEqual([]);
  });
});

const PAGES: Record<string, string> = {
  'https://company.example': `
    <a href="/about">About</a>
    <a href="https://product-one.example/">Product one</a>
    <a href="https://www.product-two.example/start">Product two</a>
    <a href="https://www.linkedin.com/company/x">LinkedIn</a>
    <a href="https://github.com/company">GitHub</a>
    <a href="mailto:hi@company.example">Mail</a>`,
  'https://company.example/about': `
    <a href="https://product-three.example">Product three</a>
    <a href="https://product-one.example/pricing">Product one again</a>`,
  'https://product-one.example': `<a href="/features">F</a><a href="/pricing">P</a><a href="/blog">B</a><a href="https://elsewhere.example">Out</a>`,
  'https://www.product-two.example/start': `<a href="/how">How</a>`,
  'https://product-three.example': ``,
};
const fetchHtml = async (url: string): Promise<string> => {
  if (!(url in PAGES)) throw new Error('not found');
  return PAGES[url];
};

describe('following a site to the other sites it links to', () => {
  it('lists one address per linked site and skips social, code-hosting and mail links', () => {
    expect(extractLinkedSites(PAGES['https://company.example'], 'https://company.example', 'company.example')).toEqual([
      'https://product-one.example',
      'https://www.product-two.example/start',
    ]);
  });

  it('treats www and bare forms of the seed as the same site', () => {
    expect(extractLinkedSites('<a href="https://company.example/x">x</a>', 'https://www.company.example', 'www.company.example')).toEqual([]);
  });

  it('reads the seed site, then each linked site and a few of its own pages, and goes no further', async () => {
    const urls = await discoverSiteCrawlUrls({
      seedUrl: 'https://company.example',
      crawlLayers: 2,
      maxPages: 50,
      fetchHtml,
      linkedSites: { maxSites: 10, pagesPerSite: 3 },
    });
    expect(urls).toEqual([
      'https://company.example',
      'https://company.example/about',
      // Product one: the page linked to, plus two of its own pages (three per site).
      'https://product-one.example',
      'https://product-one.example/features',
      'https://product-one.example/pricing',
      'https://www.product-two.example/start',
      'https://www.product-two.example/how',
      // Found on the seed site's last-layer page.
      'https://product-three.example',
    ]);
    // A linked site's own outside links are not followed.
    expect(urls).not.toContain('https://elsewhere.example');
  });

  it('respects the cap on linked sites', async () => {
    const urls = await discoverSiteCrawlUrls({
      seedUrl: 'https://company.example',
      crawlLayers: 2,
      maxPages: 50,
      fetchHtml,
      linkedSites: { maxSites: 1, pagesPerSite: 1 },
    });
    expect(urls).toEqual(['https://company.example', 'https://company.example/about', 'https://product-one.example']);
  });

  it('stays on the seed site when linked sites are not asked for, as before', async () => {
    const urls = await discoverSiteCrawlUrls({ seedUrl: 'https://company.example', crawlLayers: 2, maxPages: 50, fetchHtml });
    expect(urls).toEqual(['https://company.example', 'https://company.example/about']);
  });
});
