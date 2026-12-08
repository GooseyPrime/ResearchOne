import { describe, expect, it } from 'vitest';
import { adminModelRoles } from '../services/openrouter/adminModelRoles';
import { REASONING_MODEL_ROLES } from '../services/reasoning/reasoningModelPolicy';
import { resolvePrimaryModelForCall } from '../services/openrouter/openrouterService';

describe('admin model page roles', () => {
  it('lists every role, each with the model a research run calls', () => {
    const rows = adminModelRoles({});
    expect(rows.map((r) => r.role)).toEqual([...REASONING_MODEL_ROLES]);
    for (const row of rows) {
      expect(row.researchModel.trim()).not.toBe('');
      expect(row.researchModel).toBe(
        resolvePrimaryModelForCall({ role: row.role, messages: [], engineVersion: 'v2' })
      );
      expect(row.override).toBeNull();
    }
  });

  it('reports an override set on the server and ignores a blank one', () => {
    const rows = adminModelRoles({ planner: { primary: ' some/model ' }, verifier: { primary: '  ' } });
    expect(rows.find((r) => r.role === 'planner')?.override).toBe('some/model');
    expect(rows.find((r) => r.role === 'verifier')?.override).toBeNull();
  });
});
