import axios from 'axios';
import { SearchProvider } from './searchProvider';
import { BibliographicDetails, SearchQuery, SearchResultCandidate } from '../providerTypes';
import { config } from '../../../config';
import { logger } from '../../../utils/logger';
import { clampCount, jsonObjectOrThrow, safeFailureRecord } from './providerHttp';

export const NSF_AWARDS_SEARCH_URL = 'https://api.nsf.gov/services/v1/awards.json';

interface NsfAward {
  id?: string;
  title?: string;
  abstractText?: string;
  awardeeName?: string;
  pdPIName?: string;
  /** MM/DD/YYYY. */
  startDate?: string;
  orgLongName?: string;
  estimatedTotalAmt?: string;
}

/** MM/DD/YYYY as YYYY-MM-DD; anything else gives nothing. */
export function nsfDay(value: string | undefined): string | undefined {
  const match = (value ?? '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return match ? `${match[3]}-${match[1]}-${match[2]}` : undefined;
}

export function nsfBibliographic(award: NsfAward): BibliographicDetails {
  const out: BibliographicDetails = { kind: 'grant award record' };
  const investigator = (award.pdPIName ?? '').trim();
  if (investigator) out.authors = [investigator];
  const directorate = (award.orgLongName ?? '').trim();
  out.publisher = directorate ? `National Science Foundation, ${directorate}` : 'National Science Foundation';
  const day = nsfDay(award.startDate);
  if (day) out.publishedAt = day;
  return out;
}

export class NsfAwardsSearchProvider implements SearchProvider {
  readonly name = 'nsf_awards';

  async search(query: SearchQuery): Promise<SearchResultCandidate[]> {
    // The service returns at most 25 awards a page.
    const maxResults = clampCount(query.maxResults, 1, 25, config.discovery.maxResults);
    try {
      const response = await axios.get<unknown>(NSF_AWARDS_SEARCH_URL, {
        params: { keyword: query.text, rpp: maxResults },
        timeout: 20000,
      });
      const body = jsonObjectOrThrow(response.data, 'NSF awards');
      const inner = jsonObjectOrThrow(body.response, 'NSF awards');
      const awards = Array.isArray(inner.award) ? (inner.award as NsfAward[]) : [];
      const out: SearchResultCandidate[] = [];
      for (const award of awards) {
        if (!award.id || !/^\d+$/.test(award.id)) continue;
        const recipient = (award.awardeeName ?? '').trim();
        const amount = /^\d+$/.test(award.estimatedTotalAmt ?? '') ? `$${Number(award.estimatedTotalAmt).toLocaleString('en-US')}` : '';
        const lead = [recipient ? `Awarded to ${recipient}` : '', amount].filter(Boolean).join(', ');
        const abstract = (award.abstractText ?? '').replace(/\s+/g, ' ').trim();
        out.push({
          url: `https://www.nsf.gov/awardsearch/show-award/?AWD_ID=${award.id}`,
          title: (award.title ?? '').trim() || `NSF award ${award.id}`,
          snippet: [lead ? `${lead}.` : '', abstract].filter(Boolean).join(' ').slice(0, 500),
          score: Math.max(0, 1 - out.length / Math.max(1, awards.length)),
          rank: out.length + 1,
          provider: this.name,
          sourceQuery: query.text,
          bibliographic: nsfBibliographic(award),
        });
        if (out.length >= maxResults) break;
      }
      return out;
    } catch (err) {
      logger.warn('[discovery] NSF awards search failed', safeFailureRecord(err));
      query.onFailure?.(err);
      return [];
    }
  }
}
