import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

/**
 * Run 69059aa7: the UPDATE that records a failed run was refused by Postgres
 * (42804, "column resume_job_payload is of type jsonb but expression is of type
 * text") because a parameter inside CASE with no cast is read as text. Every
 * failed run then took the fallback UPDATE, which always writes 'failed'.
 */
describe('failed-run UPDATE', () => {
  it('casts the resume payload parameter to jsonb inside the CASE', () => {
    const source = readFileSync(
      path.join(__dirname, '../services/reasoning/researchOrchestrator.ts'),
      'utf8'
    );
    expect(source).toContain("THEN NULL ELSE $6::jsonb END");
    expect(source).not.toMatch(/THEN NULL ELSE \$6 END/);
  });
});
