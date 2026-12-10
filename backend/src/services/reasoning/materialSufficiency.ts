import { logger } from '../../utils/logger';
import { callRoleModel } from '../openrouter/openrouterService';
import { stripGradeLines } from './baselineReport';
import type { EvidenceSufficiencyResult } from './sourceSufficiencyGate';
import { REPORT_QUALITY_MODEL } from '../eval/reportQualityPrompt';

export type MaterialVerdict = 'sufficient' | 'usable_with_limits' | 'insufficient';

export interface MaterialJudgement {
  sufficient: boolean;
  /** Three-way verdict distinguishing solid, usable-with-limits, and off-subject/absent material. */
  verdict?: MaterialVerdict;
  reason: string;
  missing: string[];
}

export type MaterialStep = 'proceed' | 'discover_once' | 'stop' | 'use_gate';

const VALID_VERDICTS: ReadonlySet<string> = new Set<MaterialVerdict>([
  'sufficient',
  'usable_with_limits',
  'insufficient',
]);

export function effectiveMaterialVerdict(judgement: MaterialJudgement): MaterialVerdict {
  if (judgement.verdict && VALID_VERDICTS.has(judgement.verdict)) {
    return judgement.verdict;
  }
  return judgement.sufficient ? 'sufficient' : 'insufficient';
}

export function parseMaterialJudgement(raw: string): MaterialJudgement | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as {
      verdict?: unknown;
      sufficient?: unknown;
      reason?: unknown;
      missing?: unknown;
    };
    const rawVerdict = typeof parsed.verdict === 'string' ? parsed.verdict.trim().toLowerCase() : '';
    const verdict: MaterialVerdict | null = VALID_VERDICTS.has(rawVerdict)
      ? (rawVerdict as MaterialVerdict)
      : null;

    if (!verdict && typeof parsed.sufficient !== 'boolean') return null;

    const resolvedVerdict: MaterialVerdict =
      verdict ?? (parsed.sufficient ? 'sufficient' : 'insufficient');
    const sufficient = resolvedVerdict === 'sufficient';

    return {
      sufficient,
      verdict: resolvedVerdict,
      reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
      missing: Array.isArray(parsed.missing)
        ? parsed.missing
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
        : [],
    };
  } catch {
    return null;
  }
}

export type ReaderSearchSituation = 'search_ran' | 'search_unavailable' | 'search_off_by_request';

export function readerInsufficientMessage(missing: string[], situation: ReaderSearchSituation): string {
  const gaps = missing
    .map((item) => item.replace(/\s+/g, ' ').trim().replace(/[.]+$/, ''))
    .filter(Boolean)
    .map((item) => `${item.charAt(0).toUpperCase()}${item.slice(1)}.`);
  const gapText = gaps.length > 0 ? ` ${gaps.join(' ')}` : '';
  if (situation === 'search_ran') {
    return `The supplied information is not enough to properly fulfil this request.${gapText} Outside search ran and did not find enough. Add sources, or narrow the request.`;
  }
  if (situation === 'search_off_by_request') {
    return `The supplied information is not enough to properly fulfil this request.${gapText} Outside search was not used for this request. Add sources, or run it again with outside search.`;
  }
  return `The supplied information is not enough to properly fulfil this request.${gapText} Add sources that cover what is missing.`;
}

/**
 * The material judge decides whether a non-adjudicative switched-on run can be written.
 * A sealed corpus is a designed state and is not itself a reason to stop.
 * A failed judge does not pass and does not skip a search; the count gate is used and logged.
 *
 * When material is `usable_with_limits` (on-topic and usable for an honest report with
 * clearly stated limits, though some concrete inputs are absent), outside search gets one
 * pass if available; after that the run proceeds and carries the named gaps into synthesis.
 * Only `insufficient` material (absent, unreadable, or off-subject) ends the run.
 */
export function materialStep(args: {
  judgement: MaterialJudgement | null;
  judgeFailed: boolean;
  discoveryAvailable: boolean;
  extraPassUsed: boolean;
}): MaterialStep {
  if (args.judgeFailed || !args.judgement) return 'use_gate';
  const verdict = effectiveMaterialVerdict(args.judgement);
  if (verdict === 'sufficient') return 'proceed';
  if (verdict === 'usable_with_limits') {
    if (args.discoveryAvailable && !args.extraPassUsed) return 'discover_once';
    return 'proceed';
  }
  if (args.discoveryAvailable && !args.extraPassUsed) return 'discover_once';
  return 'stop';
}

export function gateFallbackStep(action: string, discoveryAvailable: boolean, extraPassUsed: boolean): MaterialStep {
  if (action === 'sufficient' || action === 'low_evidence_labeled_delivery') return 'proceed';
  if (action === 'rediscover' && discoveryAvailable && !extraPassUsed) return 'discover_once';
  return 'stop';
}

/** Characters of retrieved material the judge is shown in total. */
export const MATERIAL_DIGEST_BUDGET = 120_000;
const MATERIAL_DIGEST_MIN_PER_CHUNK = 1_500;

/**
 * Every passage reaches the judge. Passages are sent whole while they fit the
 * budget; past that each gets an equal share, taken from its start and its end,
 * so evidence late in a passage is still seen.
 */
export function digestRetrievedMaterial(chunks: Array<{ label: string; text: string }>, budget = MATERIAL_DIGEST_BUDGET): string {
  const cleaned = chunks.map((chunk) => ({ label: chunk.label, text: stripGradeLines(chunk.text).trim() }));
  const total = cleaned.reduce((sum, chunk) => sum + chunk.text.length, 0);
  const share = Math.max(MATERIAL_DIGEST_MIN_PER_CHUNK, Math.floor(budget / Math.max(1, cleaned.length)));
  return cleaned
    .map((chunk, index) => {
      const body =
        total <= budget || chunk.text.length <= share
          ? chunk.text
          : `${chunk.text.slice(0, Math.ceil(share / 2))}\n[...]\n${chunk.text.slice(-Math.floor(share / 2))}`;
      return `[CHUNK ${index + 1}] ${chunk.label}\n${body}`;
    })
    .join('\n\n');
}

/**
 * Build the system and user messages for the material-sufficiency judge.
 *
 * Exported as a pure helper so regression tests can verify both the framing
 * (usable report with stated limits vs. perfectionism; source inputs vs.
 * report outputs) and end-to-end judge execution without live model calls.
 */
export function buildMaterialJudgementMessages(args: {
  request: string;
  plan: unknown;
  material: string;
}): Array<{ role: 'system' | 'user'; content: string }> {
  const material = stripGradeLines(args.material);
  const prompt = `Request:
${args.request}

Plan:
${JSON.stringify(args.plan).slice(0, 2000)}

Retrieved material:
${material}

Decide whether a useful, honest report can be written from the retrieved material above, stating plainly what could not be established.

Rules for judging:
1. INPUT vs. OUTPUT: Separate source material the report needs as INPUT (facts about the subject, relevant domain or market context, documented criteria, profiles, or background) from the OUTPUT the report itself is asked to produce (novel ideas, investor or partner matches, rankings, comparisons, strategies, recommendations, or unconventional/wild-card angles). Never list requested output as "missing" from the retrieved material.
2. USABLE WITH LIMITS vs. INSUFFICIENT: Ask whether a useful, honest report with clearly stated limits can be written from this material — not whether every potentially helpful fact is already present. For open-ended, exploratory, advisory, or early-stage company requests, non-public or secondary facts (such as private revenue, funding stage, traction, team history, or unpublished technical details) are often absent from public pages. Missing secondary or non-public details do NOT make usable on-topic material insufficient when the retrieved passages cover the subject or relevant domain well enough to ground a real analysis.
3. WHEN TO MARK "insufficient": Mark "insufficient" ONLY when the retrieved material is absent, unreadable, or off-subject (unrelated to the request, or completely missing the specific named subject or core factual record so that writing a report would require inventing the core facts).
4. A sealed shared corpus is not missing material. Judge only the retrieved material shown above.

Choose one verdict:
- "sufficient": The retrieved material covers the core inputs well enough to write a solid report now (list any minor unresolved input gaps in "missing" so the report states them as limits).
- "usable_with_limits": The retrieved material is on-topic and usable enough to write a helpful, honest report with clearly stated limits, though some concrete input facts are missing (list only concrete missing input facts in "missing").
- "insufficient": The retrieved material is absent, unusable, or off-subject and cannot support an honest report (list the core missing inputs in "missing").

Return strict JSON only: {"verdict":"sufficient"|"usable_with_limits"|"insufficient","sufficient":boolean,"reason":string,"missing":string[]}. Set "sufficient" to true only when "verdict" is "sufficient".`;

  return [
    {
      role: 'system',
      content:
        'Judge whether the retrieved material can support a useful, honest research report with clearly stated limits. Separate source material needed as INPUT from the analysis or deliverable the report itself must produce as OUTPUT. Return JSON only.',
    },
    { role: 'user', content: prompt },
  ];
}

/**
 * Synthesis directive carrying concrete unresolved input gaps from a passing
 * material judgement into the report writer so the report states plainly what
 * could not be established without fabricating facts or refusing the request.
 */
export function buildMaterialLimitationsDirective(missing: string[]): string | null {
  const cleaned = Array.from(
    new Set(
      missing
        .map((item) => item.replace(/\s+/g, ' ').trim().replace(/[.]+$/, ''))
        .filter(Boolean)
    )
  );
  if (cleaned.length === 0) return null;

  return [
    'STATED MATERIAL LIMITS FOR THIS REPORT:',
    'The retrieved sources support a useful analysis, but some specific facts could not be established from the available material.',
    'Write the complete requested report using the retrieved sources and clear reasoning, while following these rules:',
    '- Do NOT invent, assume, or fabricate facts, figures, or attributes that are not in the retrieved sources.',
    '- Do NOT refuse or abort the analysis because these details were absent; deliver the full requested comparison, ranking, matching, ideas, or recommendations.',
    '- State plainly what could not be established from the available sources, naming these limits clearly in "Limits of this report" (and briefly in the summary where central to the answer):',
    ...cleaned.map((item) => `- ${item}`),
  ].join('\n');
}

export async function judgeRetrievedMaterial(args: {
  request: string;
  plan: unknown;
  material: string;
  engineVersion?: string;
  byokApiKeyOverride?: string;
  callModel?: typeof callRoleModel;
}): Promise<{ judgement: MaterialJudgement | null; failed: boolean; attempts: number }> {
  const caller = args.callModel ?? callRoleModel;
  const messages = buildMaterialJudgementMessages({
    request: args.request,
    plan: args.plan,
    material: args.material,
  });
  // Two tries, both with the judge's one model: the second is for a reply that
  // could not be read. A different model is never asked in its place (RJ-025);
  // a refused provider has already been handled inside `callRoleModel`.
  const attempts = [{ primary: REPORT_QUALITY_MODEL }, { primary: REPORT_QUALITY_MODEL }];
  for (const [index, overrides] of attempts.entries()) {
    try {
      const result = await caller({
        role: 'verifier',
        engineVersion: args.engineVersion,
        byokApiKeyOverride: args.byokApiKeyOverride,
        baselineLayer: false,
        runtimeOverrides: overrides,
        messages,
      });
      const judgement = parseMaterialJudgement(result.content);
      if (judgement) return { judgement, failed: false, attempts: index + 1 };
      logger.warn('material_judgement_unparseable', { attempt: index + 1 });
    } catch (err) {
      logger.warn('material_judgement_failed', { attempt: index + 1, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { judgement: null, failed: true, attempts: attempts.length };
}

export function logGateFallback(runId: string, gate: Pick<EvidenceSufficiencyResult, 'action' | 'reason'>): void {
  logger.warn('material_judgement_fell_back_to_source_gate', { runId, action: gate.action, reason: gate.reason });
}
