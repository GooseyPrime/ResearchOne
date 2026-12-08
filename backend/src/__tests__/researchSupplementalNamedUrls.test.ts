import { beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMock, addMock, waitMock, outcomesMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  addMock: vi.fn(),
  waitMock: vi.fn(),
  outcomesMock: vi.fn(),
}));

vi.mock('../db/pool', () => ({ query: queryMock }));
vi.mock('../queue/queues', () => ({ ingestionQueue: { add: addMock } }));
vi.mock('../services/discovery/discoveryOrchestrator', () => ({
  waitForIngestionJobs: waitMock,
  fetchIngestionJobOutcomes: outcomesMock,
}));
vi.mock('../utils/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { ingestSupplementalForRun } from '../services/research/researchSupplementalIngest';

/**
 * An address written into the request is read as a site crawl that also
 * follows links to other sites; an address the person attached keeps the
 * crawl setting they chose.
 */
describe('addresses named in the request', () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue([]);
    addMock.mockReset().mockResolvedValue(undefined);
    waitMock.mockReset().mockResolvedValue(undefined);
    outcomesMock.mockReset().mockResolvedValue([]);
  });

  it('queues a named address as a three-layer crawl that follows linked sites, after the attached ones', async () => {
    const summary = await ingestSupplementalForRun({
      runId: 'run-1',
      urls: ['https://attached.example.com'],
      files: [],
      userId: 'user-1',
      urlCrawl: { siteCrawl: false },
      requestNamedUrls: ['https://www.intellmeai.com'],
    });

    expect(addMock).toHaveBeenCalledTimes(2);
    const attached = addMock.mock.calls[0][1];
    const named = addMock.mock.calls[1][1];
    expect(attached.url).toBe('https://attached.example.com');
    expect(attached.siteCrawl).toBeUndefined();
    expect(attached.followLinkedSites).toBeUndefined();
    expect(named).toMatchObject({
      url: 'https://www.intellmeai.com',
      siteCrawl: true,
      crawlLayers: 3,
      followLinkedSites: true,
      discoveredByRunId: 'run-1',
      importedVia: 'manual_url',
    });
    expect(named.metadata).toMatchObject({ research_run_id: 'run-1', attached_as: 'research_supplement', named_in_request: true });

    expect(summary.urlsQueued).toBe(2);
    expect(summary.jobIds).toHaveLength(2);
    expect(summary.requestNamedQueued).toEqual([{ url: 'https://www.intellmeai.com', ingestionJobId: summary.jobIds[1] }]);
    expect(waitMock).toHaveBeenCalledWith(summary.jobIds, expect.any(Number));
  });

  it('does not fail the request when a named address cannot be queued', async () => {
    addMock.mockRejectedValueOnce(new Error('redis down'));
    const summary = await ingestSupplementalForRun({
      runId: 'run-2',
      urls: [],
      files: [],
      requestNamedUrls: ['https://www.intellmeai.com'],
    });
    expect(summary.requestNamedQueued).toEqual([]);
    expect(summary.jobIds).toEqual([]);
    // The job row that was written is marked failed, not left queued.
    expect(queryMock.mock.calls.some((call) => String(call[0]).includes("status='failed'"))).toBe(true);
  });

  it('does not queue a signed-in person\'s address without its owner when the owner column is missing', async () => {
    queryMock.mockRejectedValueOnce(Object.assign(new Error('column "user_id" does not exist'), { code: '42703' }));
    const summary = await ingestSupplementalForRun({
      runId: 'run-4',
      urls: [],
      files: [],
      userId: 'user-1',
      requestNamedUrls: ['https://www.intellmeai.com'],
    });
    expect(addMock).not.toHaveBeenCalled();
    expect(summary.requestNamedQueued).toEqual([]);
    // No second, ownerless insert was made.
    expect(queryMock.mock.calls.filter((call) => String(call[0]).includes('INSERT INTO ingestion_jobs'))).toHaveLength(1);
  });

  it('queues nothing extra when the request names no address', async () => {
    const summary = await ingestSupplementalForRun({ runId: 'run-3', urls: [], files: [] });
    expect(addMock).not.toHaveBeenCalled();
    expect(summary.requestNamedQueued).toEqual([]);
  });
});
