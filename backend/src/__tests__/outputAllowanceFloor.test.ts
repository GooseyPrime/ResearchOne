import { describe, expect, it, vi, beforeEach } from 'vitest';
import axios from 'axios';
import {
  callRoleModel,
  MAX_OUTPUT_TOKENS_CEILING,
  resolveMaxTokens,
} from '../services/openrouter/openrouterService';

/**
 * Run 69059aa7 (8 Dec 2026): the search planner asked for 2,048 output tokens.
 * Its model reasons before it answers and the reasoning counts against that
 * limit, so all three plans came back empty and every search round fell back
 * to five generic searches. A call site can no longer ask for less than the
 * role's allowance, and an empty answer is asked again with more room rather
 * than "continued".
 */

vi.mock('axios');
const mockedAxios = axios as unknown as { post: ReturnType<typeof vi.fn>; isAxiosError: typeof axios.isAxiosError };

const plannerCall = {
  role: 'planner' as const,
  engineVersion: 'v2',
  researchObjective: 'GENERAL_EPISTEMIC_RESEARCH' as const,
  messages: [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: 'q' },
  ],
};

describe('output allowance', () => {
  beforeEach(() => {
    mockedAxios.isAxiosError = ((_e: unknown) => false) as typeof axios.isAxiosError;
  });

  it('never goes below the role allowance, and still lets a caller ask for more', () => {
    expect(resolveMaxTokens({ role: 'planner', maxTokens: 2048 })).toBe(16384);
    expect(resolveMaxTokens({ role: 'retriever', maxTokens: 1024 })).toBe(16384);
    expect(resolveMaxTokens({ role: 'planner' })).toBe(16384);
    expect(resolveMaxTokens({ role: 'planner', maxTokens: 24000 })).toBe(24000);
  });

  it('sends the role allowance when a call site asks for 2,048 tokens', async () => {
    mockedAxios.post = vi.fn(async () => ({
      data: { choices: [{ message: { content: '{"queries":[]}' }, finish_reason: 'stop' }], usage: {} },
    }));
    await callRoleModel({ ...plannerCall, maxTokens: 2048 });
    const body = mockedAxios.post.mock.calls[0][1] as { max_tokens: number };
    expect(body.max_tokens).toBe(16384);
  });

  it('asks an empty, cut-off answer again with twice the room and the same messages', async () => {
    mockedAxios.post = vi
      .fn()
      .mockResolvedValueOnce({ data: { choices: [{ message: { content: '' }, finish_reason: 'length' }], usage: {} } })
      .mockResolvedValueOnce({
        data: { choices: [{ message: { content: '{"queries":["a"]}' }, finish_reason: 'stop' }], usage: {} },
      });
    const result = await callRoleModel(plannerCall);

    expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    const first = mockedAxios.post.mock.calls[0][1] as { max_tokens: number; messages: unknown[] };
    const second = mockedAxios.post.mock.calls[1][1] as { max_tokens: number; messages: unknown[] };
    expect(second.max_tokens).toBe(Math.min(first.max_tokens * 2, MAX_OUTPUT_TOKENS_CEILING));
    // No empty assistant turn and no "continue" turn: there was nothing to continue.
    expect(second.messages).toEqual(first.messages);
    expect(result.content).toBe('{"queries":["a"]}');
  });

  it('still continues an answer that was cut off part-way', async () => {
    mockedAxios.post = vi
      .fn()
      .mockResolvedValueOnce({ data: { choices: [{ message: { content: 'first half ' }, finish_reason: 'length' }], usage: {} } })
      .mockResolvedValueOnce({ data: { choices: [{ message: { content: 'second half' }, finish_reason: 'stop' }], usage: {} } });
    const result = await callRoleModel(plannerCall);

    const first = mockedAxios.post.mock.calls[0][1] as { max_tokens: number; messages: unknown[] };
    const second = mockedAxios.post.mock.calls[1][1] as { max_tokens: number; messages: unknown[] };
    expect(second.max_tokens).toBe(first.max_tokens);
    expect(second.messages.length).toBe(first.messages.length + 2);
    expect(result.content).toBe('first half second half');
  });
});
