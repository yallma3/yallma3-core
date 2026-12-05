import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BasicAgentRuntime, yallma3GenSeqential } from '../../../Agent/MainAgents';
import type { WorkspaceData } from '../../../Models/Workspace';

// Mock dependencies
vi.mock('../../../LLM/LLMRunner', () => ({
  getLLMProvider: vi.fn(() => ({
    generateText: vi.fn().mockResolvedValue('Mock response'),
    supportsTools: false,
    registerTools: vi.fn(),
  })),
  runLLM: vi.fn(),
}));

vi.mock('../../../Agent/Agent', () => ({
  AgentRuntime: vi.fn(() => ({
    run: vi.fn().mockResolvedValue('Agent result'),
  })),
  Yallma3GenOneAgentRuntime: vi.fn(() => ({
    run: vi.fn().mockResolvedValue('Agent result'),
  })),
}));

vi.mock('../../../Workflow/runtime', () => ({
  executeFlowRuntime: vi.fn().mockResolvedValue({ finalResult: 'Workflow result' }),
}));

vi.mock('../../../Task/TaskGraph', () => ({
  getTaskExecutionOrderWithContext: vi.fn(() => [{ taskId: 'test-task', context: [] }]),
}));

vi.mock('../../../Task/TaskIntrepreter', () => ({
  analyzeTaskCore: vi.fn(() => ({
    taskId: 'test-task',
    intent: 'Test intent',
    classification: 'simple' as const,
    needsDecomposition: false,
    userInput: null,
  })),
  planAgenticTask: vi.fn(() => [{
    id: '1',
    action: 'Test action',
    rationale: 'Test reasoning',
    expectedOutput: 'Test outcome',
  }]),
}));

vi.mock('../../../Agent/Utls/MainAgentHelper', () => ({
  assignBestFit: vi.fn(() => ({
    type: 'agent' as const,
    id: 'test-agent',
    name: 'Test Agent',
    confidence: 0.9,
    reasoning: 'Test reasoning',
  })),
}));

vi.mock('../../../Agent/Utls/ToolCallingHelper', () => ({
  workflowExecutor: vi.fn().mockResolvedValue('Workflow result'),
}));

vi.mock('fs/promises', () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('path', () => ({
  join: vi.fn(() => '/mock/path/result.txt'),
}));

const mockWorkspaceData: WorkspaceData = {
  id: 'test-workspace',
  createdAt: Date.now(),
  updatedAt: Date.now(),
  name: 'Test Workspace',
  description: 'Test description',
  mainLLM: { provider: 'OpenAI', model: { name: 'gpt-3.5-turbo', id: 'gpt-3.5-turbo' } },
  apiKey: 'test-key',
  useSavedCredentials: false,
  tasks: [],
  connections: [],
  agents: [],
  workflows: [],
};

describe('MainAgents', () => {
  const mockWebSocket = {
    send: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  describe('BasicAgentRuntime', () => {
    it('should return early if workspaceData is not provided', async () => {
      await BasicAgentRuntime(null, mockWebSocket);
      expect(mockWebSocket.send).not.toHaveBeenCalled();
    });

    it('should execute successfully with valid workspace data', async () => {
      // Mock the LLM to return a valid plan
      const { runLLM } = await import('../../../LLM/LLMRunner');
      vi.mocked(runLLM).mockResolvedValueOnce(
        '{"project":{"name":"Test","objective":"Test"},"steps":[{"step":1,"task":"test-task","type":"agentic","agent":"test-agent","description":"Test"}]}'
      );

      await BasicAgentRuntime(mockWorkspaceData, mockWebSocket);

      expect(mockWebSocket.send).toHaveBeenCalledWith(
        expect.stringContaining('Creating Plan...')
      );
      expect(mockWebSocket.send).toHaveBeenCalledWith(
        expect.stringContaining('Plan Created Successfully')
      );
    });
  });

  describe('yallma3GenSeqential', () => {
    it('should return early if workspaceData is not provided', async () => {
      const result = await yallma3GenSeqential(null, mockWebSocket);
      expect(result).toBeUndefined();
    });

    it('should execute successfully with valid workspace data', async () => {
      const result = await yallma3GenSeqential(mockWorkspaceData, mockWebSocket);

      expect(result).toBeDefined();
      expect(mockWebSocket.send).toHaveBeenCalledWith(
        expect.stringContaining('completed successfully')
      );
    });
  });
});


// --- Unified error signaling (audit Tier-1 #4; plan_260609_error-signaling-websocket L89/L93) ---
describe('MainAgents unified error signaling', () => {
  const UNIFIED_CODES = ['VALIDATION_ERROR', 'EXECUTION_ERROR', 'TIMEOUT', 'NOT_FOUND', 'INTERNAL_ERROR'];
  const mockWs = { send: vi.fn() } as any; // eslint-disable-line @typescript-eslint/no-explicit-any

  beforeEach(() => mockWs.send.mockClear());

  const sentPayloads = (): Record<string, unknown>[] =>
    mockWs.send.mock.calls
      .map((c: unknown[]) => {
        try { return JSON.parse(c[0] as string); } catch { return null; }
      })
      .filter((p: unknown): p is Record<string, unknown> => p !== null);

  const errorPayloads = () => sentPayloads().filter((p: Record<string, unknown>) => p.type === 'error');

  const expectUnifiedError = (p: Record<string, unknown>, code: string, msgMatch?: RegExp) => {
    expect(p.type).toBe('error');
    expect(p.commandType).toBe('run_workspace');
    expect(typeof p.commandType).toBe('string');
    expect((p.commandType as string).length).toBeGreaterThan(0);
    expect(p.code).toBe(code);
    expect(UNIFIED_CODES).toContain(p.code);
    expect(typeof p.message).toBe('string');
    expect((p.message as string).length).toBeGreaterThan(0);
    if (msgMatch) expect(p.message as string).toMatch(msgMatch);
    expect(typeof p.timestamp).toBe('string');
    // no legacy shapes
    expect(p).not.toHaveProperty('data');
    expect(p.type).not.toBe('message');
    // unified timestamp parseable
    expect(Number.isNaN(Date.parse(p.timestamp as string))).toBe(false);
  };

  const baseWs = (over: Record<string, unknown> = {}): WorkspaceData => ({
    ...mockWorkspaceData,
    tasks: [], connections: [], agents: [], workflows: [],
    ...over,
  } as WorkspaceData);

  it('site :234 BasicAgentRuntime workflow failure → EXECUTION_ERROR unified', async () => {
    const { runLLM } = await import('../../../LLM/LLMRunner');
    const { executeFlowRuntime } = await import('../../../Workflow/runtime');
    vi.mocked(runLLM).mockResolvedValueOnce(JSON.stringify({
      steps: [{ step: 1, task: 'x', type: 'workflow', workflow: JSON.stringify({ id: 'wf1' }) }],
    }));
    vi.mocked(executeFlowRuntime).mockRejectedValueOnce(new Error('boom'));
    const wsData = baseWs({ workflows: [{ id: 'wf1' }] });

    await BasicAgentRuntime(wsData, mockWs);

    const errs = errorPayloads();
    expect(errs.length).toBe(1);
    expectUnifiedError(errs[0]!, 'EXECUTION_ERROR', /Workflow execution failed/);
  });

  it('site :376 workflow not found → NOT_FOUND unified', async () => {
    const { getTaskExecutionOrderWithContext } = await import('../../../Task/TaskGraph');
    vi.mocked(getTaskExecutionOrderWithContext).mockReturnValueOnce([{ taskId: 'test-task', context: [] }] as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const wsData = baseWs({
      tasks: [{ id: 'test-task', title: 'T', type: 'workflow', executorId: 'nope' }],
      workflows: [],
    });

    await yallma3GenSeqential(wsData, mockWs);

    const errs = errorPayloads();
    expect(errs.length).toBeGreaterThanOrEqual(1);
    expectUnifiedError(errs[0]!, 'NOT_FOUND', /Workflow not found/);
    // no legacy {type:"message", data:{type:"error"}}
    expect(sentPayloads().some((p: Record<string, unknown>) => p.type === 'message' && (p.data as any)?.type === 'error')).toBe(false); // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  it('site :422 task failed in workflow branch → EXECUTION_ERROR unified', async () => {
    const { getTaskExecutionOrderWithContext } = await import('../../../Task/TaskGraph');
    const { executeFlowRuntime } = await import('../../../Workflow/runtime');
    vi.mocked(getTaskExecutionOrderWithContext).mockReturnValueOnce([{ taskId: 'test-task', context: [] }] as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.mocked(executeFlowRuntime).mockRejectedValueOnce(new Error('node exploded'));
    const wsData = baseWs({
      tasks: [{ id: 'test-task', title: 'T', type: 'workflow', executorId: 'wf1' }],
      workflows: [{ id: 'wf1' }],
    });

    await yallma3GenSeqential(wsData, mockWs);

    const errs = errorPayloads();
    expect(errs.length).toBe(1);
    expectUnifiedError(errs[0]!, 'EXECUTION_ERROR', /Task 'T' failed/);
    expect(sentPayloads().some((p: Record<string, unknown>) => p.type === 'message' && (p.data as any)?.type === 'error')).toBe(false); // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  it('site :524 agent plan creation threw → EXECUTION_ERROR unified', async () => {
    const { getTaskExecutionOrderWithContext } = await import('../../../Task/TaskGraph');
    const { planAgenticTask } = await import('../../../Task/TaskIntrepreter');
    vi.mocked(getTaskExecutionOrderWithContext).mockReturnValueOnce([{ taskId: 'test-task', context: [] }] as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.mocked(planAgenticTask).mockRejectedValueOnce(new Error('planner down'));
    const wsData = baseWs({
      tasks: [{ id: 'test-task', title: 'T', type: 'specific-agent', executorId: 'a1' }],
      agents: [{ id: 'a1', name: 'A' }],
    });

    await yallma3GenSeqential(wsData, mockWs);

    const errs = errorPayloads();
    expect(errs.length).toBeGreaterThanOrEqual(1);
    expectUnifiedError(errs[0]!, 'EXECUTION_ERROR', /Agent plan creation failed/);
  });

  it('site :540 agent plan empty → INTERNAL_ERROR unified', async () => {
    const { getTaskExecutionOrderWithContext } = await import('../../../Task/TaskGraph');
    const { planAgenticTask } = await import('../../../Task/TaskIntrepreter');
    vi.mocked(getTaskExecutionOrderWithContext).mockReturnValueOnce([{ taskId: 'test-task', context: [] }] as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.mocked(planAgenticTask).mockResolvedValueOnce(null as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const wsData = baseWs({
      tasks: [{ id: 'test-task', title: 'T', type: 'specific-agent', executorId: 'a1' }],
      agents: [{ id: 'a1', name: 'A' }],
    });

    await yallma3GenSeqential(wsData, mockWs);

    const errs = errorPayloads();
    // :524 not emitted (no throw); :540 emitted
    const last = errs[errs.length - 1];
    expectUnifiedError(last!, 'INTERNAL_ERROR', /Agent plan creation failed\./);
  });

  it('site :588 agent task produced no result → EXECUTION_ERROR unified', async () => {
    const { getTaskExecutionOrderWithContext } = await import('../../../Task/TaskGraph');
    const { Yallma3GenOneAgentRuntime } = await import('../../../Agent/Agent');
    vi.mocked(getTaskExecutionOrderWithContext).mockReturnValueOnce([{ taskId: 'test-task', context: [] }] as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.mocked(Yallma3GenOneAgentRuntime).mockImplementationOnce(() => ({ run: vi.fn().mockResolvedValue('') } as any)); // eslint-disable-line @typescript-eslint/no-explicit-any
    const wsData = baseWs({
      tasks: [{ id: 'test-task', title: 'T', type: 'specific-agent', executorId: 'a1' }],
      agents: [{ id: 'a1', name: 'A' }],
    });

    await yallma3GenSeqential(wsData, mockWs);

    const errs = errorPayloads();
    expect(errs.length).toBe(1);
    expectUnifiedError(errs[0]!, 'EXECUTION_ERROR', /Task 'T' failed\./);
  });

  it('site :663 failed to save results → EXECUTION_ERROR unified', async () => {
    const { getTaskExecutionOrderWithContext } = await import('../../../Task/TaskGraph');
    const fs = await import('fs/promises');
    vi.mocked(getTaskExecutionOrderWithContext).mockReturnValueOnce([{ taskId: 'test-task', context: [] }] as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    vi.mocked(fs.writeFile).mockRejectedValueOnce(new Error('disk full'));
    const wsData = baseWs();

    await yallma3GenSeqential(wsData, mockWs);

    const errs = errorPayloads();
    expect(errs.length).toBe(1);
    expectUnifiedError(errs[0]!, 'EXECUTION_ERROR', /Failed to save results/);
  });

  it('no legacy un-unified error shapes anywhere in emissions', async () => {
    const { getTaskExecutionOrderWithContext } = await import('../../../Task/TaskGraph');
    vi.mocked(getTaskExecutionOrderWithContext).mockReturnValueOnce([{ taskId: 'test-task', context: [] }] as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    const wsData = baseWs({ tasks: [{ id: 'test-task', title: 'T', type: 'workflow', executorId: 'nope' }] });

    await yallma3GenSeqential(wsData, mockWs);

    const all = sentPayloads();
    // every type:"error" has commandType + valid code
    for (const p of all.filter((x: Record<string, unknown>) => x.type === 'error')) {
      expect(p).toHaveProperty('commandType');
      expect(UNIFIED_CODES).toContain(p.code);
      expect(p).toHaveProperty('message');
      expect(p).toHaveProperty('timestamp');
      expect(p).not.toHaveProperty('data');
    }
    // no {type:"message", data:{type:"error"}}
    expect(all.some((p: Record<string, unknown>) => p.type === 'message' && (p.data as any)?.type === 'error')).toBe(false); // eslint-disable-line @typescript-eslint/no-explicit-any
    // no legacy {type:"error", data:string, timestamp} without commandType/code
    expect(all.some((p: Record<string, unknown>) => p.type === 'error' && p.data !== undefined && p.code === undefined)).toBe(false);
  });
});
