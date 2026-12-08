import axios from 'axios';
import { SearchProvider } from './searchProvider';
import { BibliographicDetails, PROVIDER_NOT_CONFIGURED, SearchQuery, SearchResultCandidate } from '../providerTypes';
import { config } from '../../../config';
import { logger } from '../../../utils/logger';
import { clampCount, jsonObjectOrThrow, safeFailureRecord } from './providerHttp';

/** CORE v3 work search. The trailing slash is part of the address: without it the service answers 301. */
export const CORE_SEARCH_URL = 'https://api.core.ac.uk/v3/search/works/';

interface CoreWork {
  id?: number | string;
  title?: string;
  abstract?: string;
  doi?: string | null;
  downloadUrl?: string | null;
  authors?: Array<{ name?: string }>;
  publisher?: string | null;
  publishedDate?: string | null;
  documentType?: string | null;
  journals?: Array<{ title?: string | null }>;
  links?: Array<{ type?: string; url?: string }>;
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

/**
 * The address to read the work at. The open-access file comes first, because
 * the file is what makes this service worth searching: the report can draw on
 * the paper itself, not its abstract. Then CORE's own page, then the DOI.
 */
export function coreWorkUrl(work: CoreWork): string | undefined {
  if (isHttpUrl(work.downloadUrl)) return work.downloadUrl;
  const page = (work.links ?? []).find((link) => (link.type === 'reader' || link.type === 'display') && isHttpUrl(link.url));
  if (page?.url) return page.url;
  const doi = typeof work.doi === 'string' ? work.doi.match(/10\.\d{4,}\/\S+/)?.[0] : undefined;
  return doi ? `https://doi.org/${doi}` : undefined;
}

/** What the record says about who wrote and published the work. Nothing is invented for a field it leaves out. */
export function coreBibliographic(work: CoreWork): BibliographicDetails | undefined {
  const out: BibliographicDetails = {};
  const authors = (work.authors ?? []).map((author) => (author.name ?? '').trim()).filter(Boolean);
  if (authors.length > 0) out.authors = authors;
  const publisher = ((work.journals ?? [])[0]?.title || work.publisher || '').trim();
  if (publisher) out.publisher = publisher;
  const day = typeof work.publishedDate === 'string' ? work.publishedDate.match(/^\d{4}-\d{2}-\d{2}/)?.[0] : undefined;
  if (day) out.publishedAt = day;
  const kind = (work.documentType ?? '').trim().toLowerCase();
  if (kind === 'research' || kind === 'article') out.kind = 'journal article';
  else if (kind === 'thesis') out.kind = 'dissertation';
  const doi = typeof work.doi === 'string' ? work.doi.match(/10\.\d{4,}\/\S+/)?.[0] : undefined;
  if (doi) out.doi = doi;
  return Object.keys(out).length > 0 ? out : undefined;
}

export class CoreSearchProvider implements SearchProvider {
  readonly name = 'core';

  async search(query: SearchQuery): Promise<SearchResultCandidate[]> {
    const maxResults = clampCount(query.maxResults, 1, 100, config.discovery.maxResults);
    const apiKey = config.discovery.coreApiKey;
    if (!apiKey) {
      // Without a key the service allows two or three requests before it
      // answers 429 (checked 8 Dec 2026); one research run sends more than that.
      logger.warn('[discovery] CORE search is not configured (CORE_API_KEY is not set)');
      query.onFailure?.(PROVIDER_NOT_CONFIGURED);
      return [];
    }
    try {
      const response = await axios.get<unknown>(CORE_SEARCH_URL, {
        params: { q: query.text, limit: maxResults },
        headers: { Authorization: `Bearer ${apiKey}` },
        timeout: 20000,
      });
      const body = jsonObjectOrThrow(response.data, 'CORE');
      const works = Array.isArray(body.results) ? (body.results as CoreWork[]) : [];
      const out: SearchResultCandidate[] = [];
      for (const work of works) {
        const url = coreWorkUrl(work);
        if (!url) continue;
        out.push({
          url,
          title: (work.title ?? '').trim() || url,
          snippet: (work.abstract ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
          score: Math.max(0, 1 - out.length / Math.max(1, works.length)),
          rank: out.length + 1,
          provider: this.name,
          sourceQuery: query.text,
          bibliographic: coreBibliographic(work),
        });
        if (out.length >= maxResults) break;
      }
      return out;
    } catch (err) {
      logger.warn('[discovery] CORE search failed', safeFailureRecord(err));
      query.onFailure?.(err);
      return [];
    }
  }
}
