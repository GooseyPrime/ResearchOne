import axios from 'axios';
import { SearchProvider } from './searchProvider';
import { BibliographicDetails, SearchQuery, SearchResultCandidate } from '../providerTypes';
import { config } from '../../../config';
import { logger } from '../../../utils/logger';
import { clampCount, jsonObjectOrThrow, safeFailureRecord } from './providerHttp';

export const NIH_REPORTER_SEARCH_URL = 'https://api.reporter.nih.gov/v2/projects/search';

interface NihProject {
  appl_id?: number;
  project_title?: string;
  abstract_text?: string | null;
  project_detail_url?: string;
  project_start_date?: string | null;
  contact_pi_name?: string | null;
  organization?: { org_name?: string | null };
  agency_ic_admin?: { name?: string | null };
}

/** The request body the service documents: every word must appear in the title, terms or abstract. */
export function nihReporterBody(text: string, limit: number): Record<string, unknown> {
  return {
    criteria: {
      advanced_text_search: { operator: 'and', search_field: 'projecttitle,terms,abstracttext', search_text: text },
    },
    limit,
    offset: 0,
  };
}

export function nihBibliographic(project: NihProject): BibliographicDetails | undefined {
  const out: BibliographicDetails = { kind: 'grant award record' };
  const investigator = (project.contact_pi_name ?? '').replace(/\s+/g, ' ').trim();
  if (investigator) out.authors = [investigator];
  const funder = (project.agency_ic_admin?.name ?? '').trim();
  out.publisher = funder ? `National Institutes of Health, ${funder}` : 'National Institutes of Health';
  const day = typeof project.project_start_date === 'string' ? project.project_start_date.match(/^\d{4}-\d{2}-\d{2}/)?.[0] : undefined;
  if (day) out.publishedAt = day;
  return out;
}

export class NihReporterSearchProvider implements SearchProvider {
  readonly name = 'nih_reporter';

  async search(query: SearchQuery): Promise<SearchResultCandidate[]> {
    const maxResults = clampCount(query.maxResults, 1, 50, config.discovery.maxResults);
    try {
      const response = await axios.post<unknown>(NIH_REPORTER_SEARCH_URL, nihReporterBody(query.text, maxResults), {
        headers: { 'Content-Type': 'application/json' },
        timeout: 20000,
      });
      const body = jsonObjectOrThrow(response.data, 'NIH RePORTER');
      const projects = Array.isArray(body.results) ? (body.results as NihProject[]) : [];
      const out: SearchResultCandidate[] = [];
      for (const project of projects) {
        const url =
          typeof project.project_detail_url === 'string' && /^https:\/\//.test(project.project_detail_url)
            ? project.project_detail_url
            : project.appl_id
              ? `https://reporter.nih.gov/project-details/${project.appl_id}`
              : undefined;
        if (!url) continue;
        const recipient = (project.organization?.org_name ?? '').trim();
        const abstract = (project.abstract_text ?? '').replace(/\s+/g, ' ').trim();
        out.push({
          url,
          title: (project.project_title ?? '').trim() || url,
          snippet: [recipient ? `Awarded to ${recipient}.` : '', abstract].filter(Boolean).join(' ').slice(0, 500),
          score: Math.max(0, 1 - out.length / Math.max(1, projects.length)),
          rank: out.length + 1,
          provider: this.name,
          sourceQuery: query.text,
          bibliographic: nihBibliographic(project),
        });
        if (out.length >= maxResults) break;
      }
      return out;
    } catch (err) {
      logger.warn('[discovery] NIH RePORTER search failed', safeFailureRecord(err));
      query.onFailure?.(err);
      return [];
    }
  }
}
