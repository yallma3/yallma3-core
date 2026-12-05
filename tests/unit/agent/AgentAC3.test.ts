import { describe, it, expect, vi, beforeEach, afterEach, type MockedFunction } from 'vitest';
import { Yallma3GenOneAgentRuntime, findUnresolvedToolCalls } from '../../../Agent/Agent';
import type { Agent } from '../../../Models/Agent';
import type { Task, AgentStep } from '../../../Models/Task';
import type { LLMProvider } from '../../../Models/LLM';
import type { ExecutionContext } from '../../../Execution/ExecutionContext';
import type { ToolCallRecord } from '../../../Models/Tool';

vi.mock('../../../LLM/LLMRunner', () => ({ getLLMProvider: vi.fn() }));
vi.mock('../../../Agent/Utls/ToolCallingHelper', () => ({ toolExecutorAttacher: vi.fn() }));
vi.mock('../../../Agent/Utls/McpUtils', () => ({ closeMcpConnections: vi.fn() }));

import { getLLMProvider } from '../../../LLM/LLMRunner';
import { toolExecutorAttacher } from '../../../Agent/Utls/ToolCallingHelper';
import { closeMcpConnections } from '../../../Agent/Utls/McpUtils';

const rec = (over: Partial<ToolCallRecord>): ToolCallRecord => ({
  callId: 'c', toolName: 't', success: true, toolFound: true, source: 'executor', at: Date.now(), ...over,
});

describe('findUnresolvedToolCalls (AC3)', () => {
  it('empty -> none', () => expect(findUnresolvedToolCalls([])).toEqual([]));
  it('all success -> none', () => expect(findUnresolvedToolCalls([rec({}), rec({ toolName: 'x' })])).toEqual([]));
  it('unsuccessful with no later success -> unresolved', () => {
    const r = rec({ success: false, toolName: 'a', error: 'boom' });
    expect(findUnresolvedToolCalls([r])).toEqual([r]);
  });
  it('unsuccessful then later successful retry to SAME tool -> resolved', () => {
    expect(findUnresolvedToolCalls([rec({ success: false, toolName: 'a' }), rec({ success: true, toolName: 'a' })])).toEqual([]);
  });
  it('later success to a DIFFERENT tool does not clear', () => {
    const r = rec({ success: false, toolName: 'a' });
    expect(findUnresolvedToolCalls([r, rec({ success: true, toolName: 'b' })])).toEqual([r]);
  });
  it('mcp isError / not_found / timeout / aborted count as unsuccessful', () => {
    const recs = [
      rec({ success: false, toolName: 'm', mcpIsError: true, source: 'mcp_isError' }),
      rec({ success: false, toolName: 'n', toolFound: false, source: 'not_found' }),
      rec({ success: false, toolName: 't', source: 'timeout' }),
      rec({ success: false, toolName: 'x', source: 'aborted' }),
    ];
    expect(findUnresolvedToolCalls(recs)).toHaveLength(4);
  });
  it('non-serializable result counts as unsuccessful', () => {
    expect(findUnresolvedToolCalls([rec({ success: false, resultSerializable: false })])).toHaveLength(1);
  });
});

describe('Yallma3GenOneAgentRuntime AC3 pre-check', () => {
  let mockLLM: LLMProvider;
  let mockAgent: Agent;
  let mockTask: Task;
  let mockCtx: ExecutionContext;
  const plan: AgentStep[] = [{ id: '1', action: 'Step 1', rationale: 'r', expectedOutput: 'o' }];

  beforeEach(() => {
    mockLLM = { generateText: vi.fn(), supportsTools: true, registerTools: vi.fn() };
    mockAgent = {
      id: 'a', name: 'A', role: 'r', objective: '', background: '', capabilities: '', apiKey: 'k',
      llm: { provider: 'OpenAI' as const, model: { name: 'm', id: 'm', contextWindow: { input: 1, output: 1 } } }, tools: [],
    };
    mockTask = { id: 't', title: 'T', description: 'd', expectedOutput: 'o', type: 'test', executorId: 'e', position: '0', selected: false, sockets: [] };
    const ac = new AbortController();
    mockCtx = {
      get signal() { return ac.signal; }, get aborted() { return ac.signal.aborted; },
      abort: (r?: unknown) => { if (!ac.signal.aborted) ac.abort(r); },
      onAbort: (h: () => void) => { ac.signal.addEventListener('abort', h, { once: true }); return () => ac.signal.removeEventListener('abort', h); },
      send: vi.fn(), onMessage: vi.fn(), onClose: vi.fn(() => () => {}), broadcast: vi.fn(),
    };
    vi.mocked(getLLMProvider as MockedFunction<typeof getLLMProvider>).mockReturnValue(mockLLM as never);
    vi.mocked(toolExecutorAttacher).mockResolvedValue([]);
    vi.mocked(closeMcpConnections).mockResolvedValue(undefined);
  });

  afterEach(() => vi.clearAllMocks());

  const newRuntime = () => new Yallma3GenOneAgentRuntime(mockAgent, mockTask, 'ctx', plan, mockCtx);

  it('unresolved tool result -> status=blocked, accepted=false, structured, review/final-check NOT called, no push-back', async () => {
    const gen = vi.mocked(mockLLM.generateText);
    gen.mockResolvedValueOnce('agent output');
    (mockLLM as unknown as { getToolResults: () => ToolCallRecord[] }).getToolResults = () =>
      [rec({ success: false, toolName: 'send_email', error: 'MCP error', source: 'mcp_isError', mcpIsError: true })];

    const result = await newRuntime().run();

    expect(result.status).toBe('blocked');
    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('send_email');
    expect(result.blockedToolResults?.[0]?.toolName).toBe('send_email');
    expect(result.pushBack).toBeUndefined();
    // review + final-check NOT invoked after pre-check
    expect(gen).toHaveBeenCalledTimes(1);
  });

  it('no tools -> proceeds to review (not blocked)', async () => {
    const gen = vi.mocked(mockLLM.generateText);
    gen.mockResolvedValueOnce('agent output').mockResolvedValueOnce(JSON.stringify({ task_completion_status: 'complete', feedback: 'ok' }));
    const result = await newRuntime().run();
    expect(result.accepted).toBe(true);
    expect(result.status).toBe('completed');
  });

  it('successful tool -> proceeds (not blocked)', async () => {
    const gen = vi.mocked(mockLLM.generateText);
    gen.mockResolvedValueOnce('agent output').mockResolvedValueOnce(JSON.stringify({ task_completion_status: 'complete', feedback: 'ok' }));
    (mockLLM as unknown as { getToolResults: () => ToolCallRecord[] }).getToolResults = () => [rec({ success: true, toolName: 'x' })];
    const result = await newRuntime().run();
    expect(result.accepted).toBe(true);
    expect(result.status).toBe('completed');
  });

  it('failed-then-successful retry same tool -> NOT blocked', async () => {
    const gen = vi.mocked(mockLLM.generateText);
    gen.mockResolvedValueOnce('agent output').mockResolvedValueOnce(JSON.stringify({ task_completion_status: 'complete', feedback: 'ok' }));
    (mockLLM as unknown as { getToolResults: () => ToolCallRecord[] }).getToolResults = () =>
      [rec({ success: false, toolName: 'x', error: 'e' }), rec({ success: true, toolName: 'x' })];
    const result = await newRuntime().run();
    expect(result.accepted).toBe(true);
  });

  it('provider without getToolResults -> treated as no unresolved (not blocked)', async () => {
    const gen = vi.mocked(mockLLM.generateText);
    gen.mockResolvedValueOnce('agent output').mockResolvedValueOnce(JSON.stringify({ task_completion_status: 'complete', feedback: 'ok' }));
    const result = await newRuntime().run();
    expect(result.accepted).toBe(true);
  });

  it('cancellation -> NOT converted to blocked (throws/aborted preserved)', async () => {
    const gen = vi.mocked(mockLLM.generateText);
    gen.mockImplementationOnce(async () => { mockCtx.abort(new Error('USER_ABORTED')); return 'agent output'; });
    (mockLLM as unknown as { getToolResults: () => ToolCallRecord[] }).getToolResults = () => [rec({ success: false, toolName: 'x' })];
    await expect(newRuntime().run()).rejects.toThrow();
  });
});

describe('Yallma3GenOneAgentRuntime AC3 exhaustion edge', () => {
  let mockLLM: LLMProvider;
  let mockAgent: Agent;
  let mockTask: Task;
  let mockCtx: ExecutionContext;
  const plan: AgentStep[] = [{ id: '1', action: 's', rationale: 'r', expectedOutput: 'o' }];

  beforeEach(() => {
    mockLLM = { generateText: vi.fn(), supportsTools: true, registerTools: vi.fn() };
    mockAgent = { id: 'a', name: 'A', role: 'r', objective: '', background: '', capabilities: '', apiKey: 'k', llm: { provider: 'OpenAI' as const, model: { name: 'm', id: 'm', contextWindow: { input: 1, output: 1 } } }, tools: [] };
    mockTask = { id: 't', title: 'T', description: 'd', expectedOutput: 'o', type: 'test', executorId: 'e', position: '0', selected: false, sockets: [] };
    const ac = new AbortController();
    mockCtx = {
      get signal() { return ac.signal; }, get aborted() { return ac.signal.aborted; },
      abort: (r?: unknown) => { if (!ac.signal.aborted) ac.abort(r); },
      onAbort: (h: () => void) => { ac.signal.addEventListener('abort', h, { once: true }); return () => ac.signal.removeEventListener('abort', h); },
      send: vi.fn(), onMessage: vi.fn(), onClose: vi.fn(() => () => {}), broadcast: vi.fn(),
    };
    vi.mocked(getLLMProvider as MockedFunction<typeof getLLMProvider>).mockReturnValue(mockLLM as never);
    vi.mocked(toolExecutorAttacher).mockResolvedValue([]);
    vi.mocked(closeMcpConnections).mockResolvedValue(undefined);
  });
  afterEach(() => vi.clearAllMocks());
  const newRuntime = () => new Yallma3GenOneAgentRuntime(mockAgent, mockTask, 'ctx', plan, mockCtx);

  it('Maximum tool call iterations + unresolved tool results -> blocked (not failed)', async () => {
    vi.mocked(mockLLM.generateText).mockRejectedValueOnce(new Error('Maximum tool call iterations (10) exceeded'));
    (mockLLM as unknown as { getToolResults: () => ToolCallRecord[] }).getToolResults = () => [rec({ success: false, toolName: 'send_email', error: 'x' })];
    const result = await newRuntime().run();
    expect(result.status).toBe('blocked');
    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('send_email');
    expect(result.pushBack).toBeUndefined();
  });

  it('Maximum tool call iterations with NO unresolved tool results -> rethrows (not blocked)', async () => {
    vi.mocked(mockLLM.generateText).mockRejectedValueOnce(new Error('Maximum tool call iterations (10) exceeded'));
    (mockLLM as unknown as { getToolResults: () => ToolCallRecord[] }).getToolResults = () => [rec({ success: true, toolName: 'x' })];
    await expect(newRuntime().run()).rejects.toThrow('Maximum tool call iterations');
  });

  it('other generateText errors -> rethrown unchanged', async () => {
    vi.mocked(mockLLM.generateText).mockRejectedValueOnce(new Error('LLM transport error'));
    (mockLLM as unknown as { getToolResults: () => ToolCallRecord[] }).getToolResults = () => [rec({ success: false, toolName: 'x' })];
    await expect(newRuntime().run()).rejects.toThrow('LLM transport error');
  });

  it('FatalMainLLMError is not converted to blocked', async () => {
    class FatalMainLLMError extends Error { constructor(m: string) { super(m); this.name = 'FatalMainLLMError'; } }
    vi.mocked(mockLLM.generateText).mockRejectedValueOnce(new FatalMainLLMError('fatal'));
    (mockLLM as unknown as { getToolResults: () => ToolCallRecord[] }).getToolResults = () => [rec({ success: false, toolName: 'x' })];
    await expect(newRuntime().run()).rejects.toThrow('fatal');
  });

  it('FatalMainLLMError whose message mentions tool iterations is still not converted', async () => {
    class FatalMainLLMError extends Error { constructor(m: string) { super(m); this.name = 'FatalMainLLMError'; } }
    vi.mocked(mockLLM.generateText).mockRejectedValueOnce(new FatalMainLLMError('Main LLM failed during execution: Maximum tool call iterations (10) exceeded'));
    (mockLLM as unknown as { getToolResults: () => ToolCallRecord[] }).getToolResults = () => [rec({ success: false, toolName: 'x' })];
    await expect(newRuntime().run()).rejects.toThrow('Maximum tool call iterations');
  });

  it('cancellation during generateText -> rethrow, not blocked', async () => {
    vi.mocked(mockLLM.generateText).mockImplementationOnce(async () => { mockCtx.abort(new Error('USER_ABORTED')); throw new Error('Maximum tool call iterations (10) exceeded'); });
    (mockLLM as unknown as { getToolResults: () => ToolCallRecord[] }).getToolResults = () => [rec({ success: false, toolName: 'x' })];
    await expect(newRuntime().run()).rejects.toThrow();
  });
});
