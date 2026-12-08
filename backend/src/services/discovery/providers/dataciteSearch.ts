import axios from 'axios';
import { SearchProvider } from './searchProvider';
import { BibliographicDetails, SearchQuery, SearchResultCandidate } from '../providerTypes';
import { config } from '../../../config';
import { logger } from '../../../utils/logger';
import { clampCount, jsonObjectOrThrow, safeFailureRecord } from './providerHttp';

export const DATACITE_SEARCH_URL = 'https://api.datacite.org/dois';

interface DataciteAttributes {
  doi?: string;
  titles?: Array<{ title?: string }>;
  creators?: Array<{ name?: string }>;
  publisher?: string | { name?: string };
  publicationYear?: number;
  dates?: Array<{ date?: string; dateType?: string }>;
  descriptions?: Array<{ description?: string }>;
  types?: { resourceTypeGeneral?: string };
}

/** DataCite's own name for what a record is, in words a reader would use. A type not listed gives no kind. */
const DATACITE_KINDS: Readonly<Record<string, string>> = {
  dataset: 'dataset',
  software: 'software',
  preprint: 'preprint',
  journalarticle: 'journal article',
  report: 'report',
  dissertation: 'dissertation',
  conferencepaper: 'conference paper',
  book: 'book',
  bookchapter: 'book chapter',
  datapaper: 'data paper',
  standard: 'standard',
};

/**
 * The words of a request as a search of record titles and descriptions. A bare
 * query matches any field of a record, including contributor affiliations, and
 * returned unrelated records first when checked on 8 Dec 2026.
 */
export function dataciteQuery(text: string): string {
  // AND, OR and NOT in capitals are operators to the service, and a list cut
  // at twelve words could end on one, which the service refuses. They are
  // dropped before the cut, and a leading hyphen (its "must not" sign) with them.
  const words = text
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/^-+/, ''))
    .filter((word) => word && !/^(AND|OR|NOT|TO)$/.test(word))
    .slice(0, 12)
    .join(' ');
  return words ? `titles.title:(${words}) OR descriptions.description:(${words})` : text;
}

export function dataciteBibliographic(attrs: DataciteAttributes): BibliographicDetails | undefined {
  const out: BibliographicDetails = {};
  const authors = (attrs.creators ?? []).map((creator) => (creator.name ?? '').trim()).filter(Boolean);
  if (authors.length > 0) out.authors = authors;
  const publisher = (typeof attrs.publisher === 'string' ? attrs.publisher : (attrs.publisher?.name ?? '')).trim();
  if (publisher) out.publisher = publisher;
  const issued = (attrs.dates ?? []).find((date) => date.dateType === 'Issued')?.date?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  if (issued) out.publishedAt = issued;
  const kind = DATACITE_KINDS[(attrs.types?.resourceTypeGeneral ?? '').toLowerCase()];
  if (kind) out.kind = kind;
  if (attrs.doi) out.doi = attrs.doi;
  return Object.keys(out).length > 0 ? out : undefined;
}

export class DataciteSearchProvider implements SearchProvider {
  readonly name = 'datacite';

  async search(query: SearchQuery): Promise<SearchResultCandidate[]> {
    const maxResults = clampCount(query.maxResults, 1, 100, config.discovery.maxResults);
    try {
      const response = await axios.get<unknown>(DATACITE_SEARCH_URL, {
        params: { query: dataciteQuery(query.text), 'page[size]': maxResults },
        headers: { 'User-Agent': config.discovery.crossrefUserAgent },
        timeout: 20000,
      });
      const body = jsonObjectOrThrow(response.data, 'DataCite');
      const records = Array.isArray(body.data) ? (body.data as Array<{ attributes?: DataciteAttributes }>) : [];
      const out: SearchResultCandidate[] = [];
      for (const record of records) {
        const attrs = record.attributes ?? {};
        if (!attrs.doi) continue;
        const url = `https://doi.org/${attrs.doi}`;
        out.push({
          url,
          title: (attrs.titles ?? [])[0]?.title?.trim() || url,
          snippet: ((attrs.descriptions ?? [])[0]?.description ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 500),
          score: Math.max(0, 1 - out.length / Math.max(1, records.length)),
          rank: out.length + 1,
          provider: this.name,
          sourceQuery: query.text,
          contentHash: attrs.doi,
          bibliographic: dataciteBibliographic(attrs),
        });
        if (out.length >= maxResults) break;
      }
      return out;
    } catch (err) {
      logger.warn('[discovery] DataCite search failed', safeFailureRecord(err));
      query.onFailure?.(err);
      return [];
    }
  }
}
