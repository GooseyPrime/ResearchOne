/**
 * AUDIT (epistemic): No LLM query expansion — user query is embedded and used for FTS as-is.
 * If query rewriting is added, wrap LLM system prompts with withPreamble from constants/prompts.ts.
 */

import { config, relevanceGateEnabled } from '../../config';
import { isCitableAsIndependent } from './sourceIndependence';
import { query } from '../../db/pool';
import { ownSourceSql, retrievableSourceSql, sharedLibraryOwnerUserIds } from '../../db/libraryScope';
import { generateEmbeddings } from '../openrouter/openrouterService';
import { logger } from '../../utils/logger';
import {
  evaluateCorpusGate,
  intentNeedsIndependentExternalEvidence,
  resolveCorpusPartition,
  UNCLASSIFIED_PARTITION,
  type CorpusGateDecision,
  type CorpusSourceRecord,
} from './corpusCompetenceGate';
import type { IntentId } from '../planning/intentTaxonomy';
import { keepRelevantForRun, type RunRelevanceScope } from './runRelevanceFilter';
import {
  authorityTiersEnabled,
  orderByRelevanceThenAuthority,
  tierOfStoredSource,
  type AuthorityTier,
  type StoredSourceSignals,
} from '../authority/authorityTier';

export interface RetrievedChunk {
  id: string;
  content: string;
  source_url: string;
  source_title: string;
  source_publisher?: string | null;
  source_published_at?: string | null;
  chunk_index: number;
  similarity: number;
  evidence_tier: string | null;
  tags: string[];
  owner_user_id?: string | null;
  source_origin?: 'external_discovery' | 'user_upload' | 'researchone_generated' | 'user_supplied_url' | null;
  /** Slice 6. The source's authority tier; set only when AUTHORITY_TIERS_ENABLED is on. */
  authority_tier?: AuthorityTier | null;
  /** The run whose discovery or attachments stored this source. Read by the relevance check to tell this run's own attachments apart. */
  source_discovered_by_run_id?: string | null;
  /**
   * Set on a passage added because the person attached its source to this run
   * (`runAttachedPassages.ts`), not because a search found it. It describes
   * the subject of the request: the analysts and the writer are told so, and
   * it is never counted as evidence the run found.
   */
  attached_context?: boolean;
}

export interface RetrievalOptions {
  query: string;
  topK?: number;
  minSimilarity?: number;
  filterTags?: string[];
  hybridSearch?: boolean;  // combine vector + full-text
  /** When set, restrict hits to these corpus source ids (revision supplemental scope). */
  sourceIds?: string[];
  intentId?: IntentId;
  userId?: string;
  /** Current research run id — sources discovered for this run are always citable. */
  runId?: string;
  /**
   * The run's research question, for the relevance check that keeps another
   * run's unrelated documents out of this one (`runRelevanceFilter.ts`). When
   * absent no check runs: a revision's own supplemental scope, for example.
   */
  relevance?: RunRelevanceScope;
  /**
   * Set only when `sourceIds` were resolved from the owner's own ingestion
   * jobs (a revision's attachments). The ids are then the whole scope and the
   * library visibility rule is not applied on top of them.
   */
  sourceScopeIsOwnersOwn?: boolean;
}

/**
 * Adds the library visibility rule to a retrieval query: a run reads public
 * sources, its own discoveries and attachments, and its owner's own sources.
 * Another user's uploads, pasted text and supplied URLs never match.
 */
function appendLibraryScope(
  params: unknown[],
  scope: { userId?: string; runId?: string; sourceScopeIsOwnersOwn?: boolean },
): string {
  if (scope.sourceScopeIsOwnersOwn) return '';
  const indexes: { userParam?: number; runParam?: number; sharedOwnersParam?: number } = {};
  if (scope.userId) {
    params.push(scope.userId);
    indexes.userParam = params.length;
  }
  if (scope.runId) {
    params.push(scope.runId);
    indexes.runParam = params.length;
  }
  const shared = sharedLibraryOwnerUserIds();
  if (shared.length > 0) {
    params.push(shared);
    indexes.sharedOwnersParam = params.length;
  }
  return ` AND ${retrievableSourceSql('s', indexes)}`;
}

export interface RetrievalAuditResult {
  citableChunks: RetrievedChunk[];
  backgroundChunks: RetrievedChunk[];
  corpusGate: CorpusGateDecision;
}

function deriveSourceOrigin(
  metadataSourceOrigin: string | null,
  importedVia: string | null
): 'external_discovery' | 'user_upload' | 'researchone_generated' | 'user_supplied_url' | null {
  const normalizedMetadata = (metadataSourceOrigin ?? '').trim().toLowerCase();
  if (
    normalizedMetadata === 'external_discovery'
    || normalizedMetadata === 'user_upload'
    || normalizedMetadata === 'researchone_generated'
    || normalizedMetadata === 'user_supplied_url'
  ) {
    return normalizedMetadata as 'external_discovery' | 'user_upload' | 'researchone_generated' | 'user_supplied_url';
  }
  const normalizedImportedVia = (importedVia ?? '').trim().toLowerCase();
  // `imported_via` has exactly four writers. All four must map, or the origin
  // silently becomes null and every rule keyed on it turns into a no-op:
  //   discoveryOrchestrator          -> 'autonomous_discovery'
  //   ingestion routes / supplemental -> 'manual_upload' | 'manual_url'
  //   corpus sync                     -> 'corpus_sync'
  // `autonomous_discovery` is the dominant value in a live corpus: it is an
  // arXiv or PubMed paper that discovery fetched. That is INDEPENDENT external
  // evidence, whichever user happened to be signed in when it was fetched.
  // Only `corpus_sync` — ResearchOne re-ingesting its own output — is a self
  // source, which is the distinction Rule 40's self_source_share exists to make.
  if (normalizedImportedVia === 'autonomous_discovery') return 'external_discovery';
  if (normalizedImportedVia === 'manual_upload') return 'user_upload';
  if (normalizedImportedVia === 'manual_url') return 'user_supplied_url';
  if (normalizedImportedVia === 'corpus_sync') return 'researchone_generated';
  return null;
}

/**
 * Slice 6. Each passage with its source's authority tier: the recorded tier, or
 * one worked out from the source's address alone when none is recorded.
 * A database without migration 060 has no recorded tiers, so the read is made
 * again without the column. Any other failure leaves the passages unranked:
 * the order falls back to relevance, and no passage is lost.
 */
export async function withAuthorityTiers(chunks: RetrievedChunk[]): Promise<RetrievedChunk[]> {
  if (chunks.length === 0) return chunks;
  const ids = chunks.map((chunk) => chunk.id);
  const read = (withColumn: boolean) =>
    query<StoredSourceSignals & { chunk_id: string }>(
      `SELECT c.id AS chunk_id, s.url${withColumn ? ', s.authority_tier' : ''}
         FROM chunks c
         JOIN sources s ON s.id = c.source_id
        WHERE c.id = ANY($1::uuid[])`,
      [ids]
    );
  let rows: Array<StoredSourceSignals & { chunk_id: string }>;
  try {
    rows = await read(true);
  } catch (err) {
    if ((err as { code?: string })?.code !== '42703') {
      logger.warn('retrieval: could not read authority tiers; passages keep relevance order', { error: err instanceof Error ? err.message : String(err) });
      return chunks;
    }
    try {
      rows = await read(false);
    } catch (retryErr) {
      logger.warn('retrieval: could not read authority tiers; passages keep relevance order', { error: retryErr instanceof Error ? retryErr.message : String(retryErr) });
      return chunks;
    }
  }
  const tierByChunk = new Map(rows.map((row) => [row.chunk_id, tierOfStoredSource(row)]));
  return chunks.map((chunk) => ({ ...chunk, authority_tier: tierByChunk.get(chunk.id) ?? null }));
}

/**
 * Hybrid retrieval: combines semantic (vector) search with BM25-style full-text search.
 * Semantic results weighted by cosine similarity; FTS results boosted by relevance rank.
 */
export async function retrieveChunks(options: RetrievalOptions): Promise<RetrievedChunk[]> {
  return (await retrieveChunksWithAudit(options)).citableChunks;
}

export async function retrieveChunksWithAudit(options: RetrievalOptions): Promise<RetrievalAuditResult> {
  const {
    query: queryText,
    topK = 20,
    minSimilarity = config.retrieval.minSimilarityDefault,
    filterTags,
    hybridSearch = true,
    sourceIds,
    intentId,
    // Restored: the independence filter needs to know who is asking, so that a
    // source of UNKNOWN origin owned by the requester is not handed back to
    // them as independent corroboration.
    userId,
    runId,
    relevance,
    sourceScopeIsOwnersOwn,
  } = options;
  // The run's owner decides what it may read. Callers normally pass it; when
  // they do not, it is read from the run so the rule never depends on a caller.
  const scopeUserId =
    userId ?? (runId && !sourceScopeIsOwnersOwn ? await runOwnerUserId(runId) : undefined);
  const libraryScope = { userId: scopeUserId, runId, sourceScopeIsOwnersOwn };

  const results: Map<string, RetrievedChunk> = new Map();
  const backgroundResults: Map<string, RetrievedChunk> = new Map();

  const sourceStats = await loadCorpusSourceStats({ filterTags, sourceIds, libraryScope });
  const thresholds = config.retrieval.corpusGate;
  const partition = resolveCorpusPartition({
    intentId,
    filterTags,
    sourceRecords: sourceStats.records,
  });

  const corpusGate = evaluateCorpusGate({
    partition,
    sourceRecords: sourceStats.records.filter((record) => {
      const recordPartition = record.partitionKey?.trim().toLowerCase()
        || resolveCorpusPartition({ intentId, sourceRecords: [record] });
      return recordPartition === partition;
    }),
    thresholds,
    minSimilarity,
    globalTotalChunks: sourceStats.globalTotalChunks,
  });

  if (sourceStats.failClosedReason) {
    corpusGate.status = 'sealed';
    corpusGate.reason = sourceStats.failClosedReason;
    return {
      citableChunks: [],
      backgroundChunks: [],
      corpusGate,
    };
  }

  if (corpusGate.status === 'sealed') {
    return {
      citableChunks: [],
      backgroundChunks: [],
      corpusGate,
    };
  }

  // ─── Semantic vector search ─────────────────────────────────────────────
  try {
    const vectors = await generateEmbeddings([queryText]);
    const queryVector = vectors[0];

    if (queryVector && queryVector.length > 0) {
      const vectorStr = `[${queryVector.join(',')}]`;

      let vectorSql = `
        SELECT
          c.id,
          c.content,
          c.chunk_index,
          s.url AS source_url,
          s.title AS source_title,
          s.publication AS source_publisher,
          s.published_at AS source_published_at,
          s.tags,
          s.imported_via,
          COALESCE(ij.user_id, NULLIF(s.metadata->>'ingested_by_user_id', '')) AS owner_user_id,
          NULLIF(s.metadata->>'source_origin', '') AS metadata_source_origin,
          s.discovered_by_run_id,
          1 - (e.vector <=> $1::vector) AS similarity,
          cl.evidence_tier
        FROM embeddings e
        JOIN chunks c ON c.id = e.chunk_id
        LEFT JOIN sources s ON s.id = c.source_id
        LEFT JOIN LATERAL (
          SELECT jobs.user_id
          FROM ingestion_jobs jobs
          WHERE jobs.source_id = s.id
            AND jobs.user_id IS NOT NULL
          ORDER BY jobs.created_at DESC NULLS LAST
          LIMIT 1
        ) ij ON TRUE
        LEFT JOIN claims cl ON cl.chunk_id = c.id
        WHERE e.vector IS NOT NULL
          AND 1 - (e.vector <=> $1::vector) >= $2
      `;
      const params: unknown[] = [vectorStr, minSimilarity];

      if (partition !== UNCLASSIFIED_PARTITION) {
        params.push(partition);
        vectorSql += ` AND (s.partition_key = $${params.length} OR (s.partition_key IS NULL AND NOT EXISTS (SELECT 1 FROM unnest(s.tags) t(tag) WHERE lower(tag) LIKE 'partition:%' AND lower(tag) != 'partition:' || $${params.length})))`;
      }

      if (filterTags && filterTags.length > 0) {
        params.push(filterTags);
        vectorSql += ` AND s.tags && $${params.length}::text[]`;
      }

      if (sourceIds && sourceIds.length > 0) {
        params.push(sourceIds);
        vectorSql += ` AND c.source_id = ANY($${params.length}::uuid[])`;
      }

      vectorSql += appendLibraryScope(params, libraryScope);

      vectorSql += ` ORDER BY e.vector <=> $1::vector LIMIT $${params.length + 1}`;
      // With the relevance check on, half as many again are read, so that
      // passages it leaves out can be replaced by the next in line.
      params.push(relevance && relevanceGateEnabled() ? topK + Math.ceil(topK / 2) : topK);

      const vectorResults = await query<{
        id: string;
        content: string;
        chunk_index: number;
        source_url: string;
        source_title: string;
        source_publisher: string | null;
        source_published_at: string | null;
        tags: string[];
        owner_user_id: string | null;
        imported_via: string | null;
        metadata_source_origin: string | null;
        discovered_by_run_id: string | null;
        similarity: number;
        evidence_tier: string | null;
      }>(vectorSql, params);

      for (const row of vectorResults) {
        results.set(row.id, {
          id: row.id,
          content: row.content,
          source_url: row.source_url ?? '',
          source_title: row.source_title ?? '',
          source_publisher: row.source_publisher ?? null,
          source_published_at: row.source_published_at ?? null,
          chunk_index: row.chunk_index,
          similarity: row.similarity,
          evidence_tier: row.evidence_tier,
          tags: row.tags ?? [],
          owner_user_id: row.discovered_by_run_id === runId ? null : row.owner_user_id,
          source_origin: deriveSourceOrigin(row.metadata_source_origin, row.imported_via),
          source_discovered_by_run_id: row.discovered_by_run_id ?? null,
        });
      }
    }
  } catch (err) {
    logger.warn('Vector search failed, falling back to FTS only:', err);
  }

  // ─── Full-text search (BM25 via ts_rank) ────────────────────────────────
  if (hybridSearch) {
    try {
      let ftsSql = `
        SELECT
          c.id,
          c.content,
          c.chunk_index,
          s.url AS source_url,
          s.title AS source_title,
          s.publication AS source_publisher,
          s.published_at AS source_published_at,
          s.tags,
          s.imported_via,
          COALESCE(ij.user_id, NULLIF(s.metadata->>'ingested_by_user_id', '')) AS owner_user_id,
          NULLIF(s.metadata->>'source_origin', '') AS metadata_source_origin,
          s.discovered_by_run_id,
          ts_rank(
            to_tsvector('english', c.content),
            plainto_tsquery('english', $1)
          ) AS fts_rank,
          cl.evidence_tier
        FROM chunks c
        LEFT JOIN sources s ON s.id = c.source_id
        LEFT JOIN LATERAL (
          SELECT jobs.user_id
          FROM ingestion_jobs jobs
          WHERE jobs.source_id = s.id
            AND jobs.user_id IS NOT NULL
          ORDER BY jobs.created_at DESC NULLS LAST
          LIMIT 1
        ) ij ON TRUE
        LEFT JOIN claims cl ON cl.chunk_id = c.id
        WHERE to_tsvector('english', c.content) @@ plainto_tsquery('english', $1)
      `;

      const ftsParams: unknown[] = [queryText];

      if (partition !== UNCLASSIFIED_PARTITION) {
        ftsParams.push(partition);
        ftsSql += ` AND (s.partition_key = $${ftsParams.length} OR (s.partition_key IS NULL AND NOT EXISTS (SELECT 1 FROM unnest(s.tags) t(tag) WHERE lower(tag) LIKE 'partition:%' AND lower(tag) != 'partition:' || $${ftsParams.length})))`;
      }

      if (filterTags && filterTags.length > 0) {
        ftsParams.push(filterTags);
        ftsSql += ` AND s.tags && $${ftsParams.length}::text[]`;
      }

      if (sourceIds && sourceIds.length > 0) {
        ftsParams.push(sourceIds);
        ftsSql += ` AND c.source_id = ANY($${ftsParams.length}::uuid[])`;
      }

      ftsSql += appendLibraryScope(ftsParams, libraryScope);

      ftsSql += ` ORDER BY fts_rank DESC LIMIT $${ftsParams.length + 1}`;
      ftsParams.push(Math.ceil(topK / 2));

      const ftsResults = await query<{
        id: string;
        content: string;
        chunk_index: number;
        source_url: string;
        source_title: string;
        source_publisher: string | null;
        source_published_at: string | null;
        tags: string[];
        owner_user_id: string | null;
        imported_via: string | null;
        metadata_source_origin: string | null;
        discovered_by_run_id: string | null;
        fts_rank: number;
        evidence_tier: string | null;
      }>(ftsSql, ftsParams);

      for (const row of ftsResults) {
        const ownerUserId = row.discovered_by_run_id === runId ? null : row.owner_user_id;
        if (!results.has(row.id)) {
          results.set(row.id, {
            id: row.id,
            content: row.content,
            source_url: row.source_url ?? '',
            source_title: row.source_title ?? '',
            source_publisher: row.source_publisher ?? null,
            source_published_at: row.source_published_at ?? null,
            chunk_index: row.chunk_index,
            similarity: row.fts_rank * 0.5, // normalize FTS rank
            evidence_tier: row.evidence_tier,
            tags: row.tags ?? [],
            owner_user_id: ownerUserId,
            source_origin: deriveSourceOrigin(row.metadata_source_origin, row.imported_via),
            source_discovered_by_run_id: row.discovered_by_run_id ?? null,
          });
        } else {
          // Boost existing entry; also correct owner if we now know it's a current-run source
          const existing = results.get(row.id)!;
          existing.similarity = Math.min(1, existing.similarity + row.fts_rank * 0.2);
          if (ownerUserId === null) existing.owner_user_id = null;
        }
      }
    } catch (err) {
      logger.warn('FTS search failed:', err);
    }
  }

  const candidates = Array.from(results.values());
  const tiersOn = authorityTiersEnabled();
  // Slice 6. With the switch off the order is relevance alone and the top K are
  // taken before the independence filter, as they always were. With it on the
  // order also weighs tier, so the filter runs first and the K citable passages
  // are taken after it: a passage that would be set aside cannot take the place
  // of an equally relevant one that is citable.
  const rankedCandidates = tiersOn
    ? orderByRelevanceThenAuthority(await withAuthorityTiers(candidates))
    : candidates.sort((a, b) => b.similarity - a.similarity);
  // The corpus is shared across runs. Before any passage is handed back, the
  // documents this run has not judged are checked against its question, and
  // passages of a document that is about something else are left out.
  // The check runs before the top K are taken, so a document that is left out
  // does not cost the run the next relevant passage in line.
  const relevantCandidates = relevance ? await keepRelevantForRun(relevance, rankedCandidates) : rankedCandidates;
  const ordered = tiersOn ? relevantCandidates : relevantCandidates.slice(0, topK);

  const requiresIndependentSources = intentNeedsIndependentExternalEvidence(intentId);
  const citableChunks: RetrievedChunk[] = [];
  for (const chunk of ordered) {
    if (tiersOn && citableChunks.length >= topK) break;
    // Independence is decided in one place, shared with the corpus gate.
    // Excluding only `researchone_generated` here let a requester's own
    // uploads and supplied URLs be cited back to them as independent external
    // evidence in a market, competitor or pricing report (Codex, PR #218).
    if (requiresIndependentSources && !isCitableAsIndependent(chunk, userId)) {
      backgroundResults.set(chunk.id, chunk);
      continue;
    }
    citableChunks.push(chunk);
  }

  corpusGate.citableChunks = citableChunks.length;
  corpusGate.backgroundChunks = backgroundResults.size;

  return {
    citableChunks,
    backgroundChunks: Array.from(backgroundResults.values()),
    corpusGate,
  };
}

/** Scoped retrieval for revision supplemental sources tagged with revision_request_id. */
export async function retrieveRevisionSupplementalChunks(args: {
  reportId: string;
  revisionRequestId: string;
  queryText: string;
  topK?: number;
}): Promise<RetrievedChunk[]> {
  const sourceRows = await query<{ source_id: string }>(
    `SELECT DISTINCT resolved.source_id
       FROM ingestion_jobs ij
       CROSS JOIN LATERAL (
         SELECT ij.source_id AS source_id
          WHERE ij.source_id IS NOT NULL
         UNION ALL
         SELECT s.id AS source_id
           FROM sources s
          WHERE ij.source_id IS NULL
            AND ij.status = 'completed'
            AND (
              (ij.url IS NOT NULL AND s.url = ij.url)
              OR (ij.file_name IS NOT NULL AND s.original_filename = ij.file_name)
            )
            -- Matching by address or file name must stay inside the job
            -- owner's own sources: another user's file can share a name.
            AND ij.user_id IS NOT NULL
            AND ${ownSourceSql('s', 3)}
          LIMIT 1
       ) resolved
      WHERE ij.metadata->>'revision_request_id' = $1
        AND ij.metadata->>'report_id' = $2
        AND resolved.source_id IS NOT NULL`,
    [args.revisionRequestId, args.reportId, await reportOwnerUserId(args.reportId)]
  );
  const sourceIds = sourceRows.map((r) => r.source_id).filter(Boolean);
  if (sourceIds.length === 0) return [];

  return retrieveChunks({
    query: args.queryText,
    topK: args.topK ?? 12,
    hybridSearch: true,
    sourceIds,
    sourceScopeIsOwnersOwn: true,
  });
}

async function runOwnerUserId(runId: string): Promise<string | undefined> {
  try {
    const rows = await query<{ user_id: string | null }>(
      'SELECT user_id FROM research_runs WHERE id::text = $1::text LIMIT 1',
      [runId]
    );
    return rows[0]?.user_id ?? undefined;
  } catch (err) {
    // Unknown owner narrows the scope (public sources and this run's own); it never widens it.
    logger.warn('retrieval: could not read the run owner; using the narrower scope', { error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

async function reportOwnerUserId(reportId: string): Promise<string | null> {
  const rows = await query<{ user_id: string | null }>(
    'SELECT user_id FROM reports WHERE id::text = $1::text LIMIT 1',
    [reportId]
  );
  return rows[0]?.user_id ?? null;
}

function formatRetrievedChunksForPrompt(chunks: RetrievedChunk[]): string {
  if (chunks.length === 0) return '';
  return chunks
    .map((c, i) =>
      [
        `[RETRIEVED ${i + 1}] ${c.source_title || c.source_url || 'Unknown source'}`,
        c.content,
      ].join('\n')
    )
    .join('\n\n---\n\n');
}

export { formatRetrievedChunksForPrompt };

async function loadCorpusSourceStats(args: {
  filterTags?: string[];
  sourceIds?: string[];
  libraryScope: { userId?: string; runId?: string; sourceScopeIsOwnersOwn?: boolean };
}): Promise<{ records: CorpusSourceRecord[]; globalTotalChunks: number; failClosedReason?: string }> {
  try {
    const params: unknown[] = [];
    const sourceFilters: string[] = [];
    if (args.filterTags && args.filterTags.length > 0) {
      params.push(args.filterTags);
      sourceFilters.push(`s.tags && $${params.length}::text[]`);
    }
    if (args.sourceIds && args.sourceIds.length > 0) {
      params.push(args.sourceIds);
      sourceFilters.push(`s.id = ANY($${params.length}::uuid[])`);
    }
    // The gate counts only what this run may read, so another user's private
    // documents neither open the gate nor show up in its figures.
    const visibility = appendLibraryScope(params, args.libraryScope).replace(/^ AND /, '');
    if (visibility) sourceFilters.push(visibility);
    const whereClause = sourceFilters.length > 0 ? `WHERE ${sourceFilters.join(' AND ')}` : '';

    const records = await query<{
      source_id: string;
      source_url: string | null;
      tags: string[] | null;
      published_at: string | null;
      ingested_at: string | null;
      owner_user_id: string | null;
      imported_via: string | null;
      metadata_source_origin: string | null;
      partition_key: string | null;
      chunk_count: number;
    }>(
      `SELECT
         s.id AS source_id,
         s.url AS source_url,
         s.tags,
         s.published_at,
         s.ingested_at,
         s.imported_via,
         NULLIF(s.metadata->>'source_origin', '') AS metadata_source_origin,
         COALESCE(ij.user_id, NULLIF(s.metadata->>'ingested_by_user_id', '')) AS owner_user_id,
         s.partition_key,
         COUNT(DISTINCT c.id)::int AS chunk_count
       FROM sources s
       LEFT JOIN LATERAL (
         SELECT jobs.user_id
         FROM ingestion_jobs jobs
         WHERE jobs.source_id = s.id
           AND jobs.user_id IS NOT NULL
         ORDER BY jobs.created_at DESC NULLS LAST
         LIMIT 1
       ) ij ON TRUE
       LEFT JOIN chunks c ON c.source_id = s.id
       ${whereClause}
       GROUP BY s.id, s.url, s.tags, s.published_at, s.ingested_at, ij.user_id, s.metadata, s.partition_key`,
      params,
    );

    const globalParams: unknown[] = [];
    const globalVisibility = appendLibraryScope(globalParams, args.libraryScope).replace(/^ AND /, '');
    const globalStats = await query<{ total_sources: number; total_chunks: number }>(
      `SELECT
         COUNT(DISTINCT s.id)::int AS total_sources,
         COUNT(DISTINCT c.id)::int AS total_chunks
       FROM sources s
       LEFT JOIN chunks c ON c.source_id = s.id
       ${globalVisibility ? `WHERE ${globalVisibility}` : ''}`,
      globalParams
    );

    return {
      records: records.map((record) => ({
        sourceId: record.source_id,
        sourceUrl: record.source_url,
        tags: record.tags ?? [],
        publishedAt: record.published_at,
        ingestedAt: record.ingested_at,
        ownerUserId: record.owner_user_id,
        sourceOrigin: deriveSourceOrigin(record.metadata_source_origin, record.imported_via),
        partitionKey: record.partition_key,
        chunkCount: record.chunk_count ?? 0,
      })),
      globalTotalChunks: globalStats[0]?.total_chunks ?? 0,
    };
  } catch (err) {
    const pgCode = (err as { code?: string })?.code;
    if (pgCode === '42703' || pgCode === '42P01') {
      logger.warn('corpus_gate_fail_closed_deploy_skew', {
        code: pgCode,
        message: err instanceof Error ? err.message : String(err),
      });
      return {
        records: [],
        globalTotalChunks: 0,
        failClosedReason: `corpus gate unavailable due to deploy skew (${pgCode})`,
      };
    }

    throw err;
  }
}
