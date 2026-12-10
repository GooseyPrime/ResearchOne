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
    expect(job).toMatch(/ATTACHED_CONTEXT_LINE =\s*'Supplied by the person asking: this describes the subject of the request\. It is not independent evidence\.'/);
  });

  it('marks an attached passage for the writer when the passages are issued', () => {
    expect(job).toMatch(/attachedContextIds = new Set\(allChunks\.filter\(\(chunk\) => chunk\.attached_context === true\)/);
    expect(job).toMatch(/attachedContextIds\.has\(passage\.chunkId\) \? \{ suppliedByRequester: true \} : \{\}/);
  });
});
