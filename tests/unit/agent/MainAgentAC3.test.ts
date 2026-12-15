import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ExecutionContext } from '../../../Execution/ExecutionContext';
import type { WorkspaceData } from '../../../Models/Workspace';

vi.mock('../../../LLM/LLMRunner', () => ({
  getLLMProvider: vi.fn(() => ({ generateText: vi.fn().mockResolvedValue('x'), supportsTools: false, registerTools: vi.fn() })),
  runLLM: vi.fn(),
  testLLMHealth: vi.fn(),
}));
vi.mock('../../../Workflow/runtime', () => ({ executeFlowRuntime: vi.fn().mockResolvedValue({ finalResult: 'wf' }) }));
vi.mock('../../../Task/TaskGraph', () => ({ getTaskExecutionOrderWithContext: vi.fn(() => []) }));
vi.mock('../../../Task/TaskIntrepreter', () => ({ analyzeTaskCore: vi.fn(), planAgenticTask: vi.fn(() => []) }));
vi.mock('../../../Agent/Utls/MainAgentHelper', () => ({ assignBestFit: vi.fn() }));
vi.mock('../../../Agent/Utls/ToolCallingHelper', () => ({ workflowExecutor: vi.fn() }));
vi.mock('../../../Agent/Agent', () => ({ AgentRuntime: vi.fn(), Yallma3GenOneAgentRuntime: vi.fn() }));
vi.mock('../../../Agent/Validation/WorkspaceValidator', () => ({ validateWorkspace: vi.fn(() => ({ valid: true })) }));
vi.mock('fs/promises', () => ({ mkdir: vi.fn().mockResolvedValue(undefined), writeFile: vi.fn().mockResolvedValue(undefined) }));

import { MainAgentV1 } from '../../../Agent/Main/Versions/MainAgentV1';
import { testLLMHealth } from '../../../LLM/LLMRunner';
import { getTaskExecutionOrderWithContext } from '../../../Task/TaskGraph';
import { Yallma3GenOneAgentRuntime } from '../../../Agent/Agent';

const ws: WorkspaceData = {
  id: 'ws', createdAt: Date.now(), updatedAt: Date.now(), name: 'W', description: '', apiKey: 'k', useSavedCredentials: false,
  mainLLM: { provider: 'OpenAI', model: { id: 'm', name: 'M', contextWindow: { input: 1, output: 1 } } },
  tasks: [
    { id: 'task-agent', title: 'Agent Task', type: 'specific-agent', description: '', systemPrompt: '', assignedAgent: null, executorId: 'agent-1', role: 'r', expectedOutput: 'o' } as never,
    { id: 'task-down', title: 'Downstream', type: 'specific-agent', description: '', systemPrompt: '', assignedAgent: null, executorId: 'agent-1', role: 'r', expectedOutput: 'o' } as never,
  ],
  connections: [],
  agents: [{ id: 'agent-1', name: 'A1', role: 'r', background: '', description: '', systemPrompt: '', tools: [] } as never],
  workflows: [],
};

function makeContext() {
  const send = vi.fn(async () => {});
  const ac = new AbortController();
  const ctx: ExecutionContext = {
    requestId: 'r', get signal() { return ac.signal; }, get aborted() { return ac.signal.aborted; },
    abort: (r?: unknown) => { if (!ac.signal.aborted) ac.abort(r); },
    onAbort: (h: () => void) => { ac.signal.addEventListener('abort', h, { once: true }); return () => ac.signal.removeEventListener('abort', h); },
    send, onMessage: vi.fn(), onClose: vi.fn(() => () => {}), broadcast: vi.fn(),
  };
  return { ctx, send };
}

describe('MainAgentV1 AC3 agent-blocked task', () => {
  beforeEach(() => vi.clearAllMocks());

  it('agent status=blocked -> task blocked, no retry/push-back, downstream blocked, structured WS', async () => {
    vi.mocked(testLLMHealth).mockResolvedValue({ ok: true });
    vi.mocked(getTaskExecutionOrderWithContext).mockReturnValue([
      { taskId: 'task-agent', context: [] },
      { taskId: 'task-down', context: ['task-agent'] },
    ]);
    const run = vi.fn(async () => ({
      status: 'blocked' as const, output: '', accepted: false, reason: 'Missing required tool result(s): send_email',
      blockedToolResults: [{ callId: 'c', toolName: 'send_email', success: false, toolFound: true, source: 'executor' as const, at: 1 }],
      toString(): string { return ''; },
    }));
    vi.mocked(Yallma3GenOneAgentRuntime).mockImplementation((() => ({ setRetryContext: vi.fn(), setAbortSignal: vi.fn(), run })) as never);

    const { ctx, send } = makeContext();
    const agent = new MainAgentV1(ws, ctx);
    await agent.run();

    // exactly one agent invocation: no retry, no push-back re-run
    expect(run).toHaveBeenCalledTimes(1);
    // agent task blocked info
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', data: expect.objectContaining({ type: 'info', message: expect.stringContaining("Task 'Agent Task' blocked") }) }));
    // downstream auto-blocked
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', data: expect.objectContaining({ type: 'info', message: expect.stringContaining("Task 'Downstream' skipped") }) }));
    // no false success
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ type: 'success', message: 'Workspace completed successfully.' }) }));
  });
});
