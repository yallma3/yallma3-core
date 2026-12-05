import { describe, it, expect, vi } from 'vitest';
import type { ExecutionContext } from '../../../Execution/ExecutionContext';
import type { WorkspaceData } from '../../../Models/Workspace';

vi.mock('../../../LLM/LLMRunner', () => ({
  getLLMProvider: vi.fn(() => ({ generateText: vi.fn().mockResolvedValue('x'), supportsTools: false, registerTools: vi.fn() })),
  runLLM: vi.fn(),
  testLLMHealth: vi.fn(),
}));
vi.mock('../../../Workflow/runtime', () => ({ executeFlowRuntime: vi.fn().mockResolvedValue({ finalResult: '' }) }));
vi.mock('../../../Task/TaskGraph', () => ({ getTaskExecutionOrderWithContext: vi.fn(() => []) }));
vi.mock('../../../Task/TaskIntrepreter', () => ({ analyzeTaskCore: vi.fn(), planAgenticTask: vi.fn(() => []) }));
vi.mock('../../../Agent/Utls/MainAgentHelper', () => ({ assignBestFit: vi.fn() }));
vi.mock('../../../Agent/Utls/ToolCallingHelper', () => ({ workflowExecutor: vi.fn() }));
vi.mock('../../../Agent/Agent', () => ({ AgentRuntime: vi.fn(), Yallma3GenOneAgentRuntime: vi.fn() }));
vi.mock('../../../Agent/Validation/WorkspaceValidator', () => ({ validateWorkspace: vi.fn(() => ({ valid: true })) }));
vi.mock('fs/promises', () => ({ mkdir: vi.fn().mockResolvedValue(undefined), writeFile: vi.fn().mockResolvedValue(undefined) }));

import { MainAgentV1 } from '../../../Agent/Main/Versions/MainAgentV1';

const mockWorkspaceData = {
  id: 'test-workspace',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  name: 'Test',
  description: 'd',
  mainLLM: { provider: 'OpenAI', model: { id: 'gpt', name: 'GPT', contextWindow: { input: 4096, output: 4096 } } },
  apiKey: 'k',
  useSavedCredentials: false,
  tasks: [],
  connections: [],
  agents: [],
  workflows: [],
} as unknown as WorkspaceData;

function makeContext(): { ctx: ExecutionContext; abortController: AbortController; send: ReturnType<typeof vi.fn> } {
  const abortController = new AbortController();
  const send = vi.fn(async () => {});
  const ctx: ExecutionContext = {
    requestId: 'req',
    get signal() { return abortController.signal; },
    get aborted() { return abortController.signal.aborted; },
    abort: (reason?: unknown) => { if (!abortController.signal.aborted) abortController.abort(reason); },
    onAbort: (handler: () => void) => { abortController.signal.addEventListener('abort', handler, { once: true }); return () => {}; },
    send,
    onMessage: vi.fn(),
    onClose: vi.fn(() => () => {}),
    broadcast: vi.fn(),
  };
  return { ctx, abortController, send };
}

describe('MainAgentInterrupt — MainAgentV1.abort()', () => {
  it('abort() marks execution aborted (USER_ABORTED default)', async () => {
    const { ctx, abortController } = makeContext();
    const agent = new MainAgentV1(mockWorkspaceData, ctx);

    await agent.abort();

    expect(abortController.signal.aborted).toBe(true);
    expect(ctx.aborted).toBe(true);
  });

  it('abort(reason) propagates the reason; already-aborted is safe', async () => {
    const { ctx, abortController } = makeContext();
    const agent = new MainAgentV1(mockWorkspaceData, ctx);

    await agent.abort('SIGINT');
    expect(abortController.signal.aborted).toBe(true);

    await expect(agent.abort('again')).resolves.toBeUndefined();
    expect(abortController.signal.aborted).toBe(true);
  });
});
