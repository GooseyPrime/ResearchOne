/**
 * CORE, DataCite, NIH RePORTER and NSF awards against the contracts checked
 * live on 8 Dec 2026: the request each sends, how it reads the answer, and that
 * a failure is reported through `onFailure` and returned as nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const axiosMock = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('axios', () => ({ default: axiosMock, ...axiosMock }));
const logs = vi.hoisted(() => ({ entries: [] as unknown[][] }));
vi.mock('../../../../utils/logger', () => {
  const record = (...args: unknown[]) => logs.entries.push(args);
  return { logger: { warn: record, error: record, info: record, debug: record } };
});

import { config } from '../../../../config';
import { PROVIDER_NOT_CONFIGURED } from '../../providerTypes';
import { CORE_SEARCH_URL, CoreSearchProvider, coreWorkUrl } from '../coreSearch';
import { DATACITE_SEARCH_URL, DataciteSearchProvider, dataciteQuery } from '../dataciteSearch';
import { NIH_REPORTER_SEARCH_URL, NihReporterSearchProvider } from '../nihReporterSearch';
import { NSF_AWARDS_SEARCH_URL, NsfAwardsSearchProvider, nsfDay } from '../nsfAwardsSearch';

const KEY = 'test-key-that-must-never-be-logged';
const saved = { ...config.discovery };
const refused = (status: number) => Object.assign(new Error(`Request failed https://x.example/?api_key=${KEY}`), { code: 'ERR_BAD_REQUEST', response: { status } });

beforeEach(() => {
  axiosMock.post.mockReset();
  axiosMock.get.mockReset();
  logs.entries = [];
});
afterEach(() => {
  Object.assign(config.discovery, saved);
});

describe('CORE', () => {
  it('sits out, and says so, when no key is set', async () => {
    config.discovery.coreApiKey = '';
    const onFailure = vi.fn();
    expect(await new CoreSearchProvider().search({ text: 'battery separator', onFailure })).toEqual([]);
    expect(onFailure).toHaveBeenCalledWith(PROVIDER_NOT_CONFIGURED);
    expect(axiosMock.get).not.toHaveBeenCalled();
  });

  it('asks the address with its trailing slash, sends the key as a bearer token, and links to the full text', async () => {
    config.discovery.coreApiKey = KEY;
    axiosMock.get.mockResolvedValue({
      data: {
        results: [
          {
            id: 43619434,
            title: 'Silver-Zinc Battery Separator Material Development',
            abstract: 'Ethylene/methyl acrylate copolymer synthesis',
            doi: null,
            downloadUrl: 'https://core.ac.uk/download/85246016.pdf',
            authors: [{ name: 'Wilken, P. H.' }, { name: 'Salyer, I. O.' }],
            publisher: '',
            journals: [],
            links: [{ type: 'download', url: 'https://core.ac.uk/download/85246016.pdf' }, { type: 'reader', url: 'https://core.ac.uk/reader/85246016' }],
          },
          { id: 2, title: 'No address at all', downloadUrl: null, doi: null, links: [] },
        ],
      },
    });
    const results = await new CoreSearchProvider().search({ text: 'battery separator', maxResults: 5 });
    const [url, options] = axiosMock.get.mock.calls[0];
    expect(url).toBe(CORE_SEARCH_URL);
    expect(url.endsWith('/')).toBe(true);
    expect(options.params).toEqual({ q: 'battery separator', limit: 5 });
    expect(options.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      url: 'https://core.ac.uk/download/85246016.pdf',
      provider: 'core',
      bibliographic: { authors: ['Wilken, P. H.', 'Salyer, I. O.'] },
    });
  });

  it('falls back to its own page, then the DOI, when it holds no file', () => {
    expect(coreWorkUrl({ downloadUrl: null, links: [{ type: 'reader', url: 'https://core.ac.uk/reader/1' }], doi: '10.1/x' })).toBe('https://core.ac.uk/reader/1');
    expect(coreWorkUrl({ downloadUrl: '', links: [], doi: '10.1234/abc' })).toBe('https://doi.org/10.1234/abc');
    expect(coreWorkUrl({ downloadUrl: 'javascript:alert(1)', links: [], doi: null })).toBeUndefined();
  });

  it('reports a refused request and logs neither the key nor the message', async () => {
    config.discovery.coreApiKey = KEY;
    axiosMock.get.mockRejectedValue(refused(429));
    const onFailure = vi.fn();
    expect(await new CoreSearchProvider().search({ text: 'q', onFailure })).toEqual([]);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logs.entries)).not.toContain(KEY);
  });
});

describe('DataCite', () => {
  it('searches titles and descriptions only, and builds the DOI address', async () => {
    axiosMock.get.mockResolvedValue({
      data: {
        data: [
          {
            attributes: {
              doi: '10.25405/ncl.34349913',
              titles: [{ title: 'Enhancement on the wettability of lithium battery separator' }],
              creators: [{ name: 'Lee, A.' }],
              publisher: 'Newcastle University',
              dates: [{ date: '2026-03-04', dateType: 'Issued' }],
              types: { resourceTypeGeneral: 'Dataset' },
            },
          },
          { attributes: { titles: [{ title: 'No DOI' }] } },
        ],
      },
    });
    const results = await new DataciteSearchProvider().search({ text: 'lithium battery separator?', maxResults: 3 });
    const [url, options] = axiosMock.get.mock.calls[0];
    expect(url).toBe(DATACITE_SEARCH_URL);
    expect(options.params.query).toBe('titles.title:(lithium battery separator) OR descriptions.description:(lithium battery separator)');
    expect(options.params['page[size]']).toBe(3);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      url: 'https://doi.org/10.25405/ncl.34349913',
      provider: 'datacite',
      bibliographic: { authors: ['Lee, A.'], publisher: 'Newcastle University', publishedAt: '2026-03-04', kind: 'dataset', doi: '10.25405/ncl.34349913' },
    });
  });

  it('keeps characters that would change the meaning of the search out of it', () => {
    expect(dataciteQuery('cost) OR *:* (')).toBe('titles.title:(cost) OR descriptions.description:(cost)');
    // Codex review, PR #298: cut at twelve words, this request ended on a bare OR, which the service refuses.
    const cut = dataciteQuery('cancer AND immunotherapy OR melanoma OR lymphoma OR leukemia OR sarcoma OR glioma NOT -benign');
    expect(cut).toBe(
      'titles.title:(cancer immunotherapy melanoma lymphoma leukemia sarcoma glioma benign) OR descriptions.description:(cancer immunotherapy melanoma lymphoma leukemia sarcoma glioma benign)'
    );
  });

  it('refuses a 200 answer that is a web page', async () => {
    axiosMock.get.mockResolvedValue({ data: '<!doctype html><html></html>' });
    const onFailure = vi.fn();
    expect(await new DataciteSearchProvider().search({ text: 'q', onFailure })).toEqual([]);
    expect(onFailure).toHaveBeenCalledTimes(1);
  });
});

describe('NIH RePORTER', () => {
  it('posts the documented search body and reads the project records', async () => {
    axiosMock.post.mockResolvedValue({
      data: {
        results: [
          {
            appl_id: 10954269,
            project_title: 'Development of Nickel-Zinc power system for powered wheelchairs',
            abstract_text: 'The power systems\nfor powered mobility devices',
            project_detail_url: 'https://reporter.nih.gov/project-details/10954269',
            project_start_date: '2023-11-01T00:00:00',
            contact_pi_name: 'DUVALL, JONATHAN ',
            organization: { org_name: 'VETERANS HEALTH ADMINISTRATION' },
            agency_ic_admin: { name: 'Veterans Affairs' },
          },
        ],
      },
    });
    const results = await new NihReporterSearchProvider().search({ text: 'nickel zinc battery', maxResults: 200 });
    const [url, body] = axiosMock.post.mock.calls[0];
    expect(url).toBe(NIH_REPORTER_SEARCH_URL);
    expect(body).toEqual({
      criteria: { advanced_text_search: { operator: 'and', search_field: 'projecttitle,terms,abstracttext', search_text: 'nickel zinc battery' } },
      limit: 50,
      offset: 0,
    });
    expect(results[0]).toMatchObject({
      url: 'https://reporter.nih.gov/project-details/10954269',
      provider: 'nih_reporter',
      snippet: 'Awarded to VETERANS HEALTH ADMINISTRATION. The power systems for powered mobility devices',
      bibliographic: { kind: 'grant award record', authors: ['DUVALL, JONATHAN'], publisher: 'National Institutes of Health, Veterans Affairs', publishedAt: '2023-11-01' },
    });
  });

  it('reports a failed request and returns nothing', async () => {
    axiosMock.post.mockRejectedValue(refused(500));
    const onFailure = vi.fn();
    expect(await new NihReporterSearchProvider().search({ text: 'q', onFailure })).toEqual([]);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logs.entries)).not.toContain(KEY);
  });
});

describe('NSF awards', () => {
  it('asks for at most 25 awards and links each to its award page', async () => {
    axiosMock.get.mockResolvedValue({
      data: {
        response: {
          award: [
            {
              id: '2611922',
              title: 'Strategic Design Principles',
              abstractText: 'Decentralized technologies such as rooftop solar panels',
              awardeeName: 'Arizona State University',
              pdPIName: 'Margaret E Garcia',
              startDate: '01/01/2027',
              orgLongName: 'Directorate for Engineering',
              estimatedTotalAmt: '455000',
            },
            { id: 'not-a-number', title: 'Skipped' },
          ],
        },
      },
    });
    const results = await new NsfAwardsSearchProvider().search({ text: 'battery storage', maxResults: 100 });
    const [url, options] = axiosMock.get.mock.calls[0];
    expect(url).toBe(NSF_AWARDS_SEARCH_URL);
    expect(options.params).toEqual({ keyword: 'battery storage', rpp: 25 });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      url: 'https://www.nsf.gov/awardsearch/show-award/?AWD_ID=2611922',
      provider: 'nsf_awards',
      snippet: 'Awarded to Arizona State University, $455,000. Decentralized technologies such as rooftop solar panels',
      bibliographic: { kind: 'grant award record', authors: ['Margaret E Garcia'], publisher: 'National Science Foundation, Directorate for Engineering', publishedAt: '2027-01-01' },
    });
  });

  it('reads the service\'s month-first dates and nothing else', () => {
    expect(nsfDay('08/18/2026')).toBe('2026-08-18');
    expect(nsfDay('2026-08-18')).toBeUndefined();
    expect(nsfDay(undefined)).toBeUndefined();
  });

  it('reports an answer without the documented shape', async () => {
    axiosMock.get.mockResolvedValue({ data: { response: 'gone' } });
    const onFailure = vi.fn();
    expect(await new NsfAwardsSearchProvider().search({ text: 'q', onFailure })).toEqual([]);
    expect(onFailure).toHaveBeenCalledTimes(1);
  });
});
