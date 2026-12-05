import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Agent } from '../../../Models/Agent';
import type { Task } from '../../../Models/Task';
import type { ExecutionContext } from '../../../Execution/ExecutionContext';
import type { LLMOption } from '../../../Models/LLM';

vi.mock('../../../LLM/LLMRunner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../LLM/LLMRunner')>();
  return { ...actual, getLLMProvider: vi.fn() };
});

import { getLLMProvider } from '../../../LLM/LLMRunner';
import { Yallma3GenOneAgentRuntime } from '../../../Agent/Agent';

const workspaceLLM: LLMOption = {
  provider: 'Groq',
  model: { id: 'llama-3.1-8b-instant', name: 'Llama', contextWindow: { input: 1000, output: 1000 } },
};

function makeCtx(): ExecutionContext {
  const ac = new AbortController();
  return {
    requestId: 'req',
    get signal() { return ac.signal; },
    get aborted() { return ac.signal.aborted; },
    abort: (reason?: unknown) => { if (!ac.signal.aborted) ac.abort(reason); },
    onAbort: (h: () => void) => { ac.signal.addEventListener('abort', h, { once: true }); return () => {}; },
    send: vi.fn(async () => {}),
    onMessage: vi.fn(),
    onClose: vi.fn(() => () => {}),
    broadcast: vi.fn(),
  } as ExecutionContext;
}

const agent = { id: 'a1', name: 'Agent', apiKey: 'k', tools: [] } as unknown as Agent;
const task = { id: 't1', type: 'x' } as Task;

describe('AgentRuntimeInterrupt — AbortSignal', () => {
  let llm: { generateText: ReturnType<typeof vi.fn>; supportsTools: boolean; registerTools: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    llm = { generateText: vi.fn().mockResolvedValue('ok'), supportsTools: false, registerTools: vi.fn() };
    vi.mocked(getLLMProvider).mockReturnValue(llm as never);
  });

  it('setAbortSignal forwards the signal into generateText', async () => {
    const rt = new Yallma3GenOneAgentRuntime(agent, task, '', [], makeCtx(), 'k', workspaceLLM);
    const ac = new AbortController();
    rt.setAbortSignal(ac.signal);

    await rt.run().catch(() => {});

    expect(llm.generateText).toHaveBeenCalled();
    for (const call of llm.generateText.mock.calls) {
      expect(call[1]).toBe(ac.signal);
    }
  });

  it('aborted signal stops execution (no successful fabrication)', async () => {
    const rt = new Yallma3GenOneAgentRuntime(agent, task, '', [], makeCtx(), 'k', workspaceLLM);
    const ac = new AbortController();
    rt.setAbortSignal(ac.signal);
    ac.abort(new Error('USER_ABORTED'));

    const result = await rt.run().catch(() => ({ status: 'failed' } as const));

    expect(result.status).not.toBe('completed');
  });
});
