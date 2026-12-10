/**
 * Passages of the material a person attached to a research run: files, links,
 * and the pages read from a website named in the request.
 *
 * The run's ordinary retrieval takes the passages closest in meaning to its
 * search queries. A request such as "which investors suit this company" has
 * queries about investors, so the company's own pages, which describe products
 * and say nothing about investors, were never among the closest and no passage
 * of them reached the analysts. The run then stopped for lack of the very
 * material it had been given.
 *
 * What the person attached is what the request is about, so a share of it is
 * always handed to the run: at least one passage of every attached page, then
 * the passages closest to the request, up to a cap.
 */
import { query } from '../../db/pool';
import { generateEmbeddings } from '../openrouter/openrouterService';
import { logger } from '../../utils/logger';
import type { RetrievedChunk } from './retrievalService';

/** The most attached passages one run is handed. */
export const RUN_ATTACHED_PASSAGE_CAP = 60;
/** A passage shorter than this is a page that had nothing to read: a title, a loading notice. */
export const RUN_ATTACHED_PASSAGE_MIN_CHARS = 80;

/**
 * The sources attached to a run. A website crawl stores every page it read on
 * one ingestion job, under `metadata.source_ids`; a file or a single link has
 * its source on the job itself. Only jobs of the run's own owner count.
 */
export const RUN_ATTACHED_SOURCES_SQL = `
  SELECT ij.source_id
    FROM ingestion_jobs ij
   WHERE ij.source_id IS NOT NULL
     AND ij.metadata->>'research_run_id' = $1::text
     AND ij.user_id IS NOT DISTINCT FROM (SELECT rr.user_id FROM research_runs rr WHERE rr.id = $1::uuid)
  UNION
  SELECT listed.sid::uuid
    FROM ingestion_jobs ij
   CROSS JOIN LATERAL jsonb_array_elements_text(
           CASE WHEN jsonb_typeof(ij.metadata->'source_ids') = 'array' THEN ij.metadata->'source_ids' ELSE '[]'::jsonb END
         ) AS listed(sid)
   WHERE ij.metadata->>'research_run_id' = $1::text
     AND ij.user_id IS NOT DISTINCT FROM (SELECT rr.user_id FROM research_runs rr WHERE rr.id = $1::uuid)
     AND listed.sid ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  UNION
  SELECT s2.id
    FROM sources s2
   WHERE s2.discovered_by_run_id = $1::uuid
     AND s2.imported_via IN ('manual_upload', 'manual_url')`;

interface AttachedPassageRow {
  id: string;
  content: string;
  chunk_index: number;
  source_url: string | null;
  source_title: string | null;
  source_publisher: string | null;
  source_published_at: string | null;
  tags: string[] | null;
  imported_via: string | null;
  owner_user_id: string | null;
  similarity: number | null;
  evidence_tier: string | null;
}

/**
 * Up to `cap` passages of what was attached to the run. The best passage of
 * each attached page comes first, then the rest by closeness to the request.
 *
 * The passages are marked as supplied by the person who asked
 * (`attached_context`). The analysts and the writer are shown that mark, and
 * the evidence gate leaves the passages out of every count, so attachments
 * can describe the subject but cannot stand in for evidence the run found. A failed read returns nothing and is logged; it never stops
 * a run.
 */
export async function retrieveRunAttachedChunks(args: {
  runId: string;
  queryText: string;
  cap?: number;
}): Promise<RetrievedChunk[]> {
  const cap = Math.max(1, Math.min(args.cap ?? RUN_ATTACHED_PASSAGE_CAP, RUN_ATTACHED_PASSAGE_CAP));
  let vector: string | null = null;
  try {
    const vectors = await generateEmbeddings([args.queryText]);
    if (vectors[0] && vectors[0].length > 0) vector = `[${vectors[0].join(',')}]`;
  } catch (err) {
    // Without a reading of the request the passages are taken in page order.
    logger.warn(`[${args.runId}] attached material: the request could not be embedded; passages are taken in page order`, {
      code: (err as { code?: string })?.code ?? 'unknown',
    });
  }
  try {
    const rows = await query<AttachedPassageRow>(
      `WITH attached AS (${RUN_ATTACHED_SOURCES_SQL}),
       ranked AS (
         SELECT c.id,
                c.content,
                c.chunk_index,
                s.url AS source_url,
                s.title AS source_title,
                s.publication AS source_publisher,
                s.published_at AS source_published_at,
                s.tags,
                s.imported_via,
                (SELECT rr.user_id FROM research_runs rr WHERE rr.id = $1::uuid) AS owner_user_id,
                CASE WHEN $2::vector IS NULL OR e.vector IS NULL THEN NULL ELSE 1 - (e.vector <=> $2::vector) END AS similarity,
                (SELECT cl.evidence_tier FROM claims cl WHERE cl.chunk_id = c.id LIMIT 1) AS evidence_tier,
                ROW_NUMBER() OVER (
                  PARTITION BY c.source_id
                  ORDER BY (e.vector <=> $2::vector) ASC NULLS LAST, c.chunk_index ASC
                ) AS place_in_page
           FROM chunks c
           JOIN attached a ON a.source_id = c.source_id
           JOIN sources s ON s.id = c.source_id
           LEFT JOIN embeddings e ON e.chunk_id = c.id
          WHERE length(c.content) >= $3
       )
       SELECT id, content, chunk_index, source_url, source_title, source_publisher, source_published_at,
              tags, imported_via, owner_user_id, similarity, evidence_tier
         FROM ranked
        ORDER BY (place_in_page = 1) DESC, similarity DESC NULLS LAST, source_url ASC NULLS LAST, chunk_index ASC
        LIMIT $4`,
      [args.runId, vector, RUN_ATTACHED_PASSAGE_MIN_CHARS, cap]
    );
    const seen = new Set<string>();
    const chunks: RetrievedChunk[] = [];
    for (const row of rows ?? []) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      chunks.push({
        id: row.id,
        content: row.content,
        source_url: row.source_url ?? '',
        source_title: row.source_title ?? '',
        source_publisher: row.source_publisher ?? null,
        source_published_at: row.source_published_at ?? null,
        chunk_index: row.chunk_index,
        similarity: typeof row.similarity === 'number' ? row.similarity : 0,
        evidence_tier: row.evidence_tier ?? null,
        tags: row.tags ?? [],
        owner_user_id: row.owner_user_id ?? null,
        // Supplied by the person asking, whatever first stored the page.
        source_origin: row.imported_via === 'manual_upload' ? 'user_upload' : 'user_supplied_url',
        source_discovered_by_run_id: args.runId,
        attached_context: true,
      });
    }
    return chunks;
  } catch (err) {
    logger.warn(`[${args.runId}] attached material could not be read; the run continues with what its searches found`, {
      code: (err as { code?: string })?.code ?? 'unknown',
    });
    return [];
  }
}

/** The line shown to the person when attached material is added to a run. */
export function attachedMaterialProgressLabel(added: number): string {
  if (added <= 0) return 'The material you attached is already among the passages.';
  return added === 1
    ? 'Added 1 passage from the material you attached.'
    : `Added ${added} passages from the material you attached.`;
}
