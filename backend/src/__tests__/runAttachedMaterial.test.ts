/**
 * What a person attaches to a research run reaches the analysis.
 *
 * A run on "which investors suit this company" read the company's website and
 * the ten product sites it links to: 43 pages. Its searches of the library
 * then took the 25 passages closest to their own wording, all from articles
 * about investors. No passage of the 43 pages scored above the cut-off, so the
 * analysts saw none of them, and the run stopped saying it lacked details of
 * the company's products. Each test here fails on the code before attached
 * material was given its own place among a run's passages.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  queryMock: vi.fn(),
  generateEmbeddingsMock: vi.fn(),
}));

vi.mock('../db/pool', () => ({ query: h.queryMock }));
vi.mock('../services/openrouter/openrouterService', () => ({ generateEmbeddings: h.generateEmbeddingsMock }));

import {
  RUN_ATTACHED_PASSAGE_CAP,
  RUN_ATTACHED_PASSAGE_MIN_CHARS,
  attachedMaterialProgressLabel,
  retrieveRunAttachedChunks,
} from '../services/retrieval/runAttachedPassages';
import { isCitableAsIndependent } from '../services/retrieval/sourceIndependence';

const RUN = '86a039da-994f-439a-b5e2-3a0dafdc2b46';
const OWNER = 'user_owner';

function row(over: Record<string, unknown> = {}) {
  return {
    id: 'chunk-1',
    content: 'TruVector combines readings of meaning with source-weight arithmetic to assess an AI action.',
    chunk_index: 0,
    source_url: 'https://truvector.science/technology',
    source_title: 'Technology',
    source_publisher: null,
    source_published_at: null,
    tags: null,
    imported_via: 'manual_url',
    owner_user_id: OWNER,
    similarity: 0.41,
    evidence_tier: null,
    ...over,
  };
}

beforeEach(() => {
  h.queryMock.mockReset();
  h.generateEmbeddingsMock.mockReset();
  h.generateEmbeddingsMock.mockResolvedValue([[0.1, 0.2, 0.3]]);
});

describe('passages of the material attached to a run', () => {
  it('reads the pages of a website crawl, which one job lists under metadata.source_ids', async () => {
    h.queryMock.mockResolvedValue([row()]);
    await retrieveRunAttachedChunks({ runId: RUN, queryText: 'which investors suit this company' });
    const [sql, params] = h.queryMock.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/jsonb_array_elements_text\(/);
    expect(sql).toMatch(/metadata->'source_ids'/);
    expect(sql).toMatch(/ij\.metadata->>'research_run_id' = \$1::text/);
    expect(params[0]).toBe(RUN);
  });

  it('applies no closeness cut-off: an attached page about products is kept for a request about investors', async () => {
    h.queryMock.mockResolvedValue([row({ similarity: 0.11 }), row({ id: 'chunk-2', similarity: 0.48 })]);
    const chunks = await retrieveRunAttachedChunks({ runId: RUN, queryText: 'which investors suit this company' });
    expect(chunks.map((chunk) => chunk.similarity)).toEqual([0.11, 0.48]);
    const [sql] = h.queryMock.mock.calls[0] as [string];
    // The ordinary search drops anything under RETRIEVAL_MIN_SIMILARITY.
    expect(sql).not.toMatch(/>= *\$2/);
    expect(sql).not.toMatch(/minSimilarity/i);
  });

  it('takes the best passage of every attached page before any page gets a second one', async () => {
    h.queryMock.mockResolvedValue([]);
    await retrieveRunAttachedChunks({ runId: RUN, queryText: 'q' });
    const [sql] = h.queryMock.mock.calls[0] as [string];
    expect(sql).toMatch(/ROW_NUMBER\(\) OVER \(\s*PARTITION BY c\.source_id/);
    expect(sql).toMatch(/ORDER BY \(place_in_page = 1\) DESC, similarity DESC NULLS LAST/);
  });

  it('holds to the cap and leaves out a page that had nothing to read', async () => {
    h.queryMock.mockResolvedValue([]);
    await retrieveRunAttachedChunks({ runId: RUN, queryText: 'q', cap: 5000 });
    const [sql, params] = h.queryMock.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/length\(c\.content\) >= \$3/);
    expect(params[2]).toBe(RUN_ATTACHED_PASSAGE_MIN_CHARS);
    expect(params[3]).toBe(RUN_ATTACHED_PASSAGE_CAP);
  });

  it('counts only attachments made by the owner of the run', async () => {
    h.queryMock.mockResolvedValue([]);
    await retrieveRunAttachedChunks({ runId: RUN, queryText: 'q' });
    const [sql] = h.queryMock.mock.calls[0] as [string];
    const ownerRule = /ij\.user_id IS NOT DISTINCT FROM \(SELECT rr\.user_id FROM research_runs rr WHERE rr\.id = \$1::uuid\)/g;
    // Once for a job's own source, once for the pages a crawl lists.
    expect(sql.match(ownerRule)?.length).toBe(2);
  });

  it('marks every passage as supplied by the person asking, so it is never counted as independent evidence', async () => {
    h.queryMock.mockResolvedValue([
      // A page an earlier run found on the open web, attached to this one.
      row({ id: 'web', imported_via: 'autonomous_discovery' }),
      row({ id: 'file', imported_via: 'manual_upload', source_url: null }),
    ]);
    const chunks = await retrieveRunAttachedChunks({ runId: RUN, queryText: 'q' });
    const marked = chunks as Array<(typeof chunks)[number] & { source_origin?: string; owner_user_id?: string | null; source_discovered_by_run_id?: string | null; attached_context?: boolean }>;
    expect(marked.every((chunk) => chunk.attached_context === true)).toBe(true);
    expect(marked.map((chunk) => chunk.source_origin)).toEqual(['user_supplied_url', 'user_upload']);
    expect(marked.every((chunk) => chunk.source_discovered_by_run_id === RUN)).toBe(true);
    expect(marked.every((chunk) => !isCitableAsIndependent(chunk, OWNER))).toBe(true);
    expect(marked.every((chunk) => !isCitableAsIndependent(chunk, 'someone_else'))).toBe(true);
    expect(chunks[1].source_url).toBe('');
  });

  it('still reads the attachments when the request cannot be embedded', async () => {
    h.generateEmbeddingsMock.mockRejectedValue(Object.assign(new Error('embedding service down'), { code: 'ETIMEDOUT' }));
    h.queryMock.mockResolvedValue([row({ similarity: null })]);
    const chunks = await retrieveRunAttachedChunks({ runId: RUN, queryText: 'q' });
    expect(chunks).toHaveLength(1);
    expect(chunks[0].similarity).toBe(0);
    expect((h.queryMock.mock.calls[0] as [string, unknown[]])[1][1]).toBeNull();
  });

  it('returns nothing, and does not throw, when the read fails', async () => {
    h.queryMock.mockRejectedValue(Object.assign(new Error('relation does not exist'), { code: '42P01' }));
    await expect(retrieveRunAttachedChunks({ runId: RUN, queryText: 'q' })).resolves.toEqual([]);
  });

  it('gives each passage once', async () => {
    h.queryMock.mockResolvedValue([row(), row()]);
    expect(await retrieveRunAttachedChunks({ runId: RUN, queryText: 'q' })).toHaveLength(1);
  });

  it('tells the person in plain words what was added', () => {
    expect(attachedMaterialProgressLabel(1)).toBe('Added 1 passage from the material you attached.');
    expect(attachedMaterialProgressLabel(37)).toBe('Added 37 passages from the material you attached.');
    expect(attachedMaterialProgressLabel(0)).toBe('The material you attached is already among the passages.');
  });
});

describe('the research job and attached material', () => {
  const job = readFileSync(join(__dirname, '../services/reasoning/researchOrchestrator.ts'), 'utf8');

  it('adds the attached passages to the run before the passages are counted and recorded', () => {
    const added = job.indexOf('await retrieveRunAttachedChunks({ runId, queryText: researchQuery })');
    const counted = job.indexOf('Retrieved ${allChunks.length} unique chunks');
    expect(added).toBeGreaterThan(-1);
    expect(counted).toBeGreaterThan(added);
    const between = job.slice(added, counted);
    expect(between).toMatch(/for \(const c of attachedChunks\) \{\s*if \(!seenIds\.has\(c\.id\)\) \{\s*seenIds\.add\(c\.id\);\s*allChunks\.push\(c\);/);
  });
});

describe('the relevance check and the pages of an attached website', () => {
  const filter = readFileSync(join(__dirname, '../services/retrieval/runRelevanceFilter.ts'), 'utf8');

  it('treats a page a crawl read as attached, not only the crawl\'s first page', () => {
    const fn = filter.slice(filter.indexOf('async function attachedThroughEarlierCopy'));
    expect(fn).toMatch(/ij\.source_id = c\.source_id/);
    expect(fn).toMatch(/ij\.metadata->'source_ids' \? c\.source_id::text/);
  });
});
