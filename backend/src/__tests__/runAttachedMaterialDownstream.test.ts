/**
 * Attached material stays apart from evidence the run found, after it has
 * been added to the run's passages (`runAttachedPassages.ts`).
 *
 * A passage the person attached and no search found describes the subject of
 * the request. It is shown to the analysts and the writer with that said on
 * it, and the evidence gate does not count it. Without this an attachment
 * could be cited as outside confirmation, or could make a run look
 * sufficiently sourced and hold back another search. Each test fails on the
 * code before the mark was carried downstream.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assessSourceSufficiency } from '../services/reasoning/sourceSufficiencyGate';
import { ATTACHED_CONTEXT_LINE, keepAttachedWithinCap } from '../services/reasoning/attachedContext';
import { MAX_SOURCE_CONTEXT_CHARS, buildSpecialistContext } from '../services/reasoning/specialistExecutionService';
import { SUPPLIED_BY_REQUESTER_LABEL, formatLockedContext, type LockedPassage } from '../services/reasoning/citationLock';

const OWNER = 'user_owner';
const attached = (n: number) =>
  Array.from({ length: n }, () => ({ source_origin: 'user_supplied_url', owner_user_id: OWNER, attached_context: true }));
const found = (n: number) => Array.from({ length: n }, () => ({ source_origin: 'external_discovery', owner_user_id: null }));

describe('the evidence gate and attached material', () => {
  for (const intentId of ['opportunity_discovery', 'exploratory'] as const) {
    it(`gives ${intentId} the same answer with 60 attached passages as with none`, () => {
      const base = { intentId: intentId as never, requesterUserId: OWNER, specialistOutputs: {}, rediscoveryPassesRemaining: 1 };
      const withNone = assessSourceSufficiency({ ...base, citableChunks: [] });
      const withAttached = assessSourceSufficiency({ ...base, citableChunks: attached(60) });
      expect(withAttached.action).toBe(withNone.action);
      expect(withAttached.action).not.toBe('sufficient');
    });
  }

  it('still counts what the searches found when attachments sit beside it', () => {
    const base = { intentId: 'opportunity_discovery' as never, requesterUserId: OWNER, specialistOutputs: {}, rediscoveryPassesRemaining: 1 };
    const alone = assessSourceSufficiency({ ...base, citableChunks: found(25) });
    const beside = assessSourceSufficiency({ ...base, citableChunks: [...found(25), ...attached(60)] });
    expect(beside.action).toBe(alone.action);
  });
});

describe('what the writer is shown for an attached passage', () => {
  const passage = (over: Partial<LockedPassage>): LockedPassage => ({
    marker: 'P1',
    chunkId: 'c1',
    text: 'TruVector assesses an AI action as Allow, Review, or Block.',
    source: { title: 'TruVector' },
    ...over,
  });

  it('says the passage is the subject\'s own account and may not be cited as outside confirmation', () => {
    const shown = formatLockedContext([passage({ suppliedByRequester: true })]);
    expect(shown).toContain(`[P1] TruVector ${SUPPLIED_BY_REQUESTER_LABEL}`);
    expect(SUPPLIED_BY_REQUESTER_LABEL).toMatch(/never as outside confirmation/);
  });

  it('says nothing of the kind for a passage a search found', () => {
    expect(formatLockedContext([passage({})])).not.toContain('SUPPLIED BY THE PERSON ASKING');
  });
});

describe('the research job carries the mark to the analysts and the writer', () => {
  const job = readFileSync(join(__dirname, '../services/reasoning/researchOrchestrator.ts'), 'utf8');

  it('labels an attached passage in the material the analysts read', () => {
    const fn = job.slice(job.indexOf('export function formatSourceContext'), job.indexOf('export function countObservedSources'));
    expect(fn).toMatch(/c\.attached_context === true \? ATTACHED_CONTEXT_LINE : ''/);
    expect(ATTACHED_CONTEXT_LINE).toBe('Supplied by the person asking: this describes the subject of the request. It is not independent evidence.');
  });

  it('marks an attached passage for the writer when the passages are issued', () => {
    expect(job).toMatch(/attachedContextIds = new Set\(allChunks\.filter\(\(chunk\) => chunk\.attached_context === true\)/);
    expect(job).toMatch(/attachedContextIds\.has\(passage\.chunkId\) \? \{ suppliedByRequester: true \} : \{\}/);
  });
});

describe('the specialists and attached material', () => {
  const block = (n: number, isAttached: boolean, body: string) =>
    [`[CHUNK ${n}] ID: chunk-${n}`, `Source: ${isAttached ? 'TruVector' : 'Investor guide'}`, isAttached ? ATTACHED_CONTEXT_LINE : '', 'Similarity: 0.600', `Content:\n${body}`, '---']
      .filter(Boolean)
      .join('\n');
  // 25 found passages that fill the specialists' space on their own, then 10 attached.
  const foundBlocks = Array.from({ length: 25 }, (_, i) => block(i + 1, false, 'investor '.repeat(260)));
  const attachedBlocks = Array.from({ length: 10 }, (_, i) => block(26 + i, true, `product fact ${i} `.repeat(40)));
  const context = [...foundBlocks, ...attachedBlocks].join('\n\n');
  const job = readFileSync(join(__dirname, '../services/reasoning/researchOrchestrator.ts'), 'utf8');

  it('are shown none of it when the found passages fill their space: the fault', () => {
    expect(foundBlocks.join('\n\n').length).toBeGreaterThan(MAX_SOURCE_CONTEXT_CHARS);
    expect(buildSpecialistContext({ query: 'q', plan: {}, sourceContext: context })).not.toContain(ATTACHED_CONTEXT_LINE);
  });

  it('are shown every attached passage once the material is put in turn-about order', () => {
    const shown = buildSpecialistContext({ query: 'q', plan: {}, sourceContext: keepAttachedWithinCap(context, MAX_SOURCE_CONTEXT_CHARS) });
    for (let i = 0; i < 10; i += 1) expect(shown).toContain(`[CHUNK ${26 + i}] ID: chunk-${26 + i}`);
    expect(shown).toContain('[CHUNK 1] ID: chunk-1');
  });

  it('leave material that fits exactly as it was, and lose no passage when it does not', () => {
    const small = [block(1, false, 'a'), block(2, true, 'b')].join('\n\n');
    expect(keepAttachedWithinCap(small, MAX_SOURCE_CONTEXT_CHARS)).toBe(small);
    const reordered = keepAttachedWithinCap(context, MAX_SOURCE_CONTEXT_CHARS);
    expect(reordered.length).toBe(context.length);
    for (let n = 1; n <= 35; n += 1) expect(reordered).toContain(`[CHUNK ${n}] ID: chunk-${n}\n`);
    // Nothing attached: the order is not touched.
    const onlyFound = foundBlocks.join('\n\n');
    expect(keepAttachedWithinCap(onlyFound, MAX_SOURCE_CONTEXT_CHARS)).toBe(onlyFound);
  });

  it('are handed the reordered material by the research job, which also reads from it which passages they saw', () => {
    expect(job).toMatch(/const specialistSourceContext = keepAttachedWithinCap\(sourceContext, MAX_SOURCE_CONTEXT_CHARS\);/);
    expect(job).toMatch(/sourceContext: specialistSourceContext,/);
    expect(job).toMatch(/const cappedContext = specialistSourceContext\.slice\(0, MAX_SOURCE_CONTEXT_CHARS\);/);
  });
});
