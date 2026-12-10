import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveReportWordTarget, synthesisLengthArgs, userChosenWordTarget } from '../services/reasoning/reportGenerator';
import {
  buildMaterialJudgementMessages,
  buildMaterialLimitationsDirective,
  digestRetrievedMaterial,
  effectiveMaterialVerdict,
  gateFallbackStep,
  judgeRetrievedMaterial,
  materialStep,
  parseMaterialJudgement,
  readerInsufficientMessage,
} from '../services/reasoning/materialSufficiency';
import { logger } from '../utils/logger';

describe('report length when the user did not choose one', () => {
  it('uses a single-fact plan estimate and keeps a chosen length', () => {
    const fitted = resolveReportWordTarget({ estimatedLength: { minWords: 60, maxWords: 150 } });
    expect(fitted.source).toBe('planner');
    expect(fitted.target).toBeLessThan(200);
    const chosen = resolveReportWordTarget({ userTarget: 4000, estimatedLength: { minWords: 60, maxWords: 150 } });
    expect(chosen).toEqual({ target: 4000, source: 'user' });
  });

  it('uses the standard default and logs it when the plan has no estimate', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const missing = resolveReportWordTarget({});
    expect(missing).toEqual({ target: 2200, source: 'default' });
    logger.warn('report_length_defaulted', { target: missing.target, reason: 'plan_missing_estimated_length' });
    expect(warn).toHaveBeenCalledWith('report_length_defaulted', expect.objectContaining({ target: 2200 }));
    warn.mockRestore();
  });
});

describe('material judgement before a report is written', () => {
  it('does not search again when the material can answer', () => {
    expect(materialStep({ judgement: { sufficient: true, reason: 'The date is in the material.', missing: [] }, judgeFailed: false, discoveryAvailable: true, extraPassUsed: false })).toBe('proceed');
  });

  it('searches once when the server allows it even if the profile omits discovery', () => {
    expect(materialStep({ judgement: { sufficient: false, reason: 'The date is not here.', missing: ['The authorization date'] }, judgeFailed: false, discoveryAvailable: true, extraPassUsed: false })).toBe('discover_once');
  });

  it('says search ran and does not tell the reader to turn search on when it is unavailable', () => {
    expect(readerInsufficientMessage(['the authorization date'], 'search_ran')).toContain('Outside search ran and did not find enough');
    expect(readerInsufficientMessage(['the authorization date'], 'search_ran')).toContain('narrow the request');
    expect(readerInsufficientMessage(['the authorization date'], 'search_unavailable')).not.toMatch(/turn on|outside search/i);
    expect(readerInsufficientMessage(['the authorization date'], 'search_unavailable')).toContain('Add sources');
  });

  it('does not treat a sealed corpus as a reason to skip the judgement', () => {
    expect(materialStep({ judgement: { sufficient: false, reason: 'The run material does not answer.', missing: ['The date'] }, judgeFailed: false, discoveryAvailable: false, extraPassUsed: true })).toBe('stop');
  });

  it('keeps a later chunk in the judge input', () => {
    const chunks = Array.from({ length: 20 }, (_, index) => ({ label: `Source ${index}`, text: (index === 19 ? 'LATE-CHUNK-MARKER ' : '') + 'x'.repeat(500) }));
    const digest = digestRetrievedMaterial(chunks);
    expect(digest.length).toBeGreaterThan(8000);
    expect(digest).toContain('LATE-CHUNK-MARKER');
  });

  it('uses the existing evidence check when both judge calls fail', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    expect(materialStep({ judgement: null, judgeFailed: true, discoveryAvailable: true, extraPassUsed: false })).toBe('use_gate');
    expect(gateFallbackStep('rediscover', true, false)).toBe('discover_once');
    logger.warn('material_judgement_fell_back_to_source_gate', { action: 'sufficient', reason: 'sufficient' });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('a length nobody chose does not block growth to fit requested items', () => {
  it('treats only a user choice as explicit', () => {
    expect(userChosenWordTarget(4000, 'user')).toBe(4000);
    expect(userChosenWordTarget(4000, undefined)).toBe(4000);
    expect(userChosenWordTarget(undefined, undefined)).toBeUndefined();
    expect(userChosenWordTarget(105, 'planner')).toBeUndefined();
    expect(userChosenWordTarget(2200, 'default')).toBeUndefined();
  });

  it('passes the writer the length decided for the run and who decided it, for every run', () => {
    expect(synthesisLengthArgs({ target: 2200, source: 'default' })).toEqual({ targetWordCount: 2200, lengthSource: 'default' });
    expect(synthesisLengthArgs({ target: 4000, source: 'user' })).toEqual({ targetWordCount: 4000, lengthSource: 'user' });
    expect(synthesisLengthArgs({ target: 105, source: 'planner' })).toEqual({ targetWordCount: 105, lengthSource: 'planner' });
  });

  it('never hands the writer an undecided length', () => {
    const args = synthesisLengthArgs(resolveReportWordTarget({}));
    expect(args.targetWordCount).toBe(2200);
    expect(userChosenWordTarget(args.targetWordCount, args.lengthSource)).toBeUndefined();
  });
});

describe('material sufficiency: usable material with stated limits vs. off-subject material', () => {
  it('proceeds on an investor-fit request when company material is present and some non-public facts are missing, carrying limits into synthesis', async () => {
    const request =
      'Explore which investors would be best suited to work with https://acmephotonics.example, looking at all sub-projects (Helios Sensor and LumenGrid) including niche and wild-card investors.';
    const material = digestRetrievedMaterial([
      {
        label: 'Acme Photonics (https://acmephotonics.example) [supplied subject material]',
        text: 'Acme Photonics builds Helios Sensor (solid-state LiDAR optics) and LumenGrid (industrial photonics software).',
      },
      {
        label: 'Pre-Seed Deep-Tech Investor Directory (https://investors.example/deeptech)',
        text: 'Northstar DeepTech Ventures leads $500k-$2M pre-seed rounds in photonics, industrial sensors, and hardware-enabled software.',
      },
    ]);

    const capturedPrompts: string[] = [];
    const callModel = vi.fn(async (args: { messages: Array<{ role: string; content: string }> }) => {
      capturedPrompts.push(args.messages.map((m) => m.content).join('\n'));
      return {
        content: JSON.stringify({
          verdict: 'usable_with_limits',
          sufficient: false,
          reason:
            'Retrieved passages cover Acme Photonics products and relevant deep-tech investors, though private revenue and funding stage are not disclosed.',
          missing: [
            'Acme Photonics private revenue and current funding stage',
            'Detailed unit economics for Helios Sensor',
          ],
        }),
        model: 'deepseek/deepseek-v3.2',
        role: 'verifier' as const,
        promptTokens: 200,
        completionTokens: 80,
        durationMs: 120,
        usedFallback: false,
        primaryModel: 'deepseek/deepseek-v3.2',
      };
    });

    const judged = await judgeRetrievedMaterial({
      request,
      plan: { sub_questions: ['Identify investor profiles suited to Acme Photonics and its products'] },
      material,
      callModel: callModel as never,
    });

    expect(judged.failed).toBe(false);
    expect(judged.judgement).not.toBeNull();
    expect(effectiveMaterialVerdict(judged.judgement!)).toBe('usable_with_limits');

    // Prompt must ask for a useful report with stated limits and distinguish input from output.
    expect(capturedPrompts[0]).toMatch(/useful, honest report/i);
    expect(capturedPrompts[0]).toMatch(/INPUT/i);
    expect(capturedPrompts[0]).toMatch(/OUTPUT/i);

    // Pass 1 allows one extra search to look for missing facts; pass 2 proceeds rather than stopping.
    expect(
      materialStep({
        judgement: judged.judgement,
        judgeFailed: false,
        discoveryAvailable: true,
        extraPassUsed: false,
      })
    ).toBe('discover_once');
    expect(
      materialStep({
        judgement: judged.judgement,
        judgeFailed: false,
        discoveryAvailable: true,
        extraPassUsed: true,
      })
    ).toBe('proceed');
    expect(
      materialStep({
        judgement: judged.judgement,
        judgeFailed: false,
        discoveryAvailable: false,
        extraPassUsed: false,
      })
    ).toBe('proceed');

    // Unresolved gaps flow into a plain-language synthesis directive.
    const directive = buildMaterialLimitationsDirective(judged.judgement!.missing);
    expect(directive).not.toBeNull();
    expect(directive).toContain('Limits of this report');
    expect(directive).toContain('Acme Photonics private revenue and current funding stage');
    expect(directive).toContain('Detailed unit economics for Helios Sensor');
    expect(directive).toMatch(/Do NOT refuse/i);
    expect(directive).toMatch(/Do NOT invent/i);

    // Orchestrator wires unresolved material gaps into synthesis and discovery.
    const orchestrator = readFileSync(join(__dirname, '../services/reasoning/researchOrchestrator.ts'), 'utf8');
    expect(orchestrator).toContain('buildMaterialLimitationsDirective(materialUnresolvedGaps)');
    expect(orchestrator).toContain('[supplied subject material]');
    expect(orchestrator).toContain('Information gaps to look for:');
  });

  it('tells apart source inputs from requested report outputs such as novel ideas, matches, rankings, and recommendations', () => {
    const messages = buildMaterialJudgementMessages({
      request: 'Generate novel, non-incremental AI project ideas that could attract pre-seed investors.',
      plan: { sub_questions: ['Propose high-impact novel AI project concepts aligned with investor theses'] },
      material: '[CHUNK 1] VC Theses\nPre-seed investors look for verifiable automation and technical moats.',
    });
    const combined = messages.map((m) => m.content).join('\n');

    expect(combined).toMatch(/INPUT/i);
    expect(combined).toMatch(/OUTPUT/i);
    expect(combined).toMatch(/novel ideas/i);
    expect(combined).toMatch(/matches/i);
    expect(combined).toMatch(/rankings/i);
    expect(combined).toMatch(/recommendations/i);
    expect(combined).toMatch(/Never list requested output as "missing"/i);

    const parsed = parseMaterialJudgement(
      JSON.stringify({
        verdict: 'sufficient',
        sufficient: true,
        reason: 'Investor theses and market context are present as inputs for generating novel project ideas.',
        missing: ['Recent Q4 deal size medians'],
      })
    );
    expect(parsed?.verdict).toBe('sufficient');
    expect(parsed?.sufficient).toBe(true);
    expect(
      materialStep({
        judgement: parsed,
        judgeFailed: false,
        discoveryAvailable: true,
        extraPassUsed: false,
      })
    ).toBe('proceed');
  });

  it('still stops with the plain not-enough message when retrieved material is off-subject', async () => {
    const request = 'Evaluate pre-seed investor fit for Acme Photonics (https://acmephotonics.example).';
    const offSubjectMaterial = digestRetrievedMaterial([
      {
        label: 'Sourdough Bread Guide (https://baking.example/sourdough)',
        text: 'Maintain your starter at 24C with a 1:2:2 feeding ratio for an open crumb.',
      },
      {
        label: 'Backyard Tomato Pruning (https://garden.example/tomatoes)',
        text: 'Remove indeterminate suckers below the first flower cluster in early summer.',
      },
    ]);

    const messages = buildMaterialJudgementMessages({
      request,
      plan: { sub_questions: ['Identify investors aligned with Acme Photonics'] },
      material: offSubjectMaterial,
    });
    const combined = messages.map((m) => m.content).join('\n');
    expect(combined).toMatch(/absent, unreadable, or off-subject/i);

    const callModel = vi.fn(async () => ({
      content: JSON.stringify({
        verdict: 'insufficient',
        reason: 'The retrieved passages are about sourdough baking and gardening, unrelated to Acme Photonics or investors.',
        missing: ['Information about Acme Photonics', 'Relevant investor profiles'],
      }),
      model: 'deepseek/deepseek-v3.2',
      role: 'verifier' as const,
      promptTokens: 150,
      completionTokens: 60,
      durationMs: 100,
      usedFallback: false,
      primaryModel: 'deepseek/deepseek-v3.2',
    }));

    const judged = await judgeRetrievedMaterial({
      request,
      plan: { sub_questions: ['Identify investors aligned with Acme Photonics'] },
      material: offSubjectMaterial,
      callModel: callModel as never,
    });

    expect(judged.failed).toBe(false);
    expect(judged.judgement?.verdict).toBe('insufficient');
    expect(judged.judgement?.sufficient).toBe(false);
    expect(
      materialStep({
        judgement: judged.judgement,
        judgeFailed: false,
        discoveryAvailable: true,
        extraPassUsed: false,
      })
    ).toBe('discover_once');
    expect(
      materialStep({
        judgement: judged.judgement,
        judgeFailed: false,
        discoveryAvailable: true,
        extraPassUsed: true,
      })
    ).toBe('stop');

    const msg = readerInsufficientMessage(judged.judgement!.missing, 'search_ran');
    expect(msg).toContain('The supplied information is not enough to properly fulfil this request.');
    expect(msg).toContain('Outside search ran and did not find enough.');
  });
});
