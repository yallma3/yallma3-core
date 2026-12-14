import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Workflow } from '../../../Models/Workflow';
import type { LLMOption } from '../../../Models/LLM';
import type { ExecutionContext } from '../../../Execution/ExecutionContext';
import type { ExecutionTracer } from '../../../Execution/ExecutionTracer';

// Capture the context each node's process() is invoked with.
const { processSpy } = vi.hoisted(() => ({
  processSpy: vi.fn(async (_context: unknown) => 'ok'),
}));

// Provide a single synthetic node so we can observe the injected context
// without booting the full node registry.
vi.mock('../../../Workflow/utils/runtime', () => ({
  hydrateWorkflowNodes: vi.fn(() => [
    {
      id: 1,
      nodeType: 'TestNode',
      title: 'Test Node',
      sockets: [{ id: 1, title: 'output', type: 'output', nodeId: 1, dataType: 'string' }],
      process: processSpy,
    },
  ]),
}));

vi.mock('../../../Execution/WorkspaceRepository', () => ({
  WorkspaceRepository: {
    getInstance: () => ({
      getCurrent: () => 'ws-1',
      get: (id: string) =>
        id === 'ws-1'
          ? {
              mainLLM: {
                provider: 'OpenAI',
                model: {
                  id: 'gpt-4o',
                  name: 'GPT-4o',
                  contextWindow: { input: 1, output: 1 },
                },
              },
              apiKey: 'ws-key',
            }
          : undefined,
    }),
  },
}));

import { executeFlowRuntime } from '../../../Workflow/runtime';
import { hydrateWorkflowNodes } from '../../../Workflow/utils/runtime';
import { FatalMainLLMError } from '../../../LLM/LLMRunner';

const mockCtx = {
  requestId: 'req-1',
  send: vi.fn(async () => {}),
  onMessage: vi.fn(),
  onClose: vi.fn(() => () => {}),
  broadcast: vi.fn(),
} as unknown as ExecutionContext;

function makeWorkflow(id = 'wf-injection'): Workflow {
  return {
    id,
    name: 'Injection Workflow',
    description: 'noop',
    nodes: [
      {
        id: 1,
        category: 'Test',
        title: 'Test Node',
        nodeType: 'TestNode',
        sockets: [{ id: 1, title: 'output', type: 'output', nodeId: 1, dataType: 'string' }],
      },
    ],
    connections: [],
  };
}

interface CapturedContext {
  workflowId?: string;
  mainLLM?: { option: LLMOption; apiKey: string };
}

describe('executeFlowRuntime — NodeExecutionContext injection', () => {
  beforeEach(() => {
    processSpy.mockClear();
  });

  it('injects mainLLM and workflowId into the node context', async () => {
    await executeFlowRuntime(makeWorkflow('wf-injection'), mockCtx);

    expect(processSpy).toHaveBeenCalledTimes(1);
    const context = processSpy.mock.calls[0]![0] as CapturedContext;

    expect(context.workflowId).toBe('wf-injection');
    expect(context.mainLLM).toEqual({
      option: {
        provider: 'OpenAI',
        model: {
          id: 'gpt-4o',
          name: 'GPT-4o',
          contextWindow: { input: 1, output: 1 },
        },
      },
      apiKey: 'ws-key',
    });
  });

  it('leaves mainLLM undefined when there is no current workspace', async () => {
    const repoModule = await import('../../../Execution/WorkspaceRepository');
    const getInstanceSpy = vi
      .spyOn(repoModule.WorkspaceRepository, 'getInstance')
      .mockReturnValue({
        getCurrent: () => null,
        get: () => undefined,
      } as unknown as ReturnType<typeof repoModule.WorkspaceRepository.getInstance>);

    await executeFlowRuntime(makeWorkflow('wf-no-ws'), mockCtx);

    const context = processSpy.mock.calls[0]![0] as CapturedContext;
    expect(context.workflowId).toBe('wf-no-ws');
    expect(context.mainLLM).toBeUndefined();

    getInstanceSpy.mockRestore();
  });
});

describe('executeFlowRuntime — FatalMainLLMError propagation', () => {
  beforeEach(() => {
    processSpy.mockClear();
  });

  it('broadcasts workflow_error and returns the error when a node throws FatalMainLLMError', async () => {
    // The same branch that returns the error also re-broadcasts workflow_error,
    // so the returned value + broadcast are the observable contract here.
    processSpy.mockImplementationOnce(async () => {
      throw new FatalMainLLMError(
        'Main LLM failed during execution (workflow wf-fatal): boom'
      );
    });

    const broadcast = vi.fn();
    const result = await executeFlowRuntime(
      makeWorkflow('wf-fatal'),
      mockCtx,
      undefined,
      undefined,
      broadcast
    );

    expect(result).toBeInstanceOf(FatalMainLLMError);
    expect(broadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'workflow_error',
        workflowId: 'wf-fatal',
        error: expect.stringContaining('boom'),
      })
    );
  });

  it('does not broadcast workflow_error for non-fatal node errors', async () => {
    processSpy.mockImplementationOnce(async () => {
      throw new Error('ordinary node failure');
    });

    const broadcast = vi.fn();
    const result = await executeFlowRuntime(
      makeWorkflow('wf-nonfatal'),
      mockCtx,
      undefined,
      undefined,
      broadcast
    );

    expect(result).toBeInstanceOf(Error);
    expect(result).not.toBeInstanceOf(FatalMainLLMError);
    expect(broadcast).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'workflow_error' })
    );
  });

  it('records a failed workflow_node step in tracer when node.process throws', async () => {
    processSpy.mockImplementationOnce(async () => {
      throw new Error('processing explosion');
    });

    const mockTracer = {
      recordStep: vi.fn(),
      recordWorkflow: vi.fn(),
    } as unknown as ExecutionTracer;

    await executeFlowRuntime(
      makeWorkflow('wf-fail-trace'),
      mockCtx,
      undefined,
      undefined,
      undefined,
      mockTracer
    );

    expect(mockTracer.recordStep).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'workflow_node',
        status: 'failed',
        workflowId: 'wf-fail-trace',
        nodeId: 1,
        details: 'processing explosion',
      })
    );
  });

  it('halts DAG execution and skips downstream nodes when an upstream node throws', async () => {
    const node2ProcessSpy = vi.fn().mockResolvedValue('should not run');
    vi.mocked(hydrateWorkflowNodes).mockReturnValueOnce([
      {
        id: 1,
        nodeType: 'TestNode1',
        title: 'Failing Node',
        sockets: [{ id: 1, title: 'output', type: 'output', nodeId: 1, dataType: 'string' }],
        process: vi.fn().mockRejectedValue(new Error('upstream failure')),
      },
      {
        id: 2,
        nodeType: 'TestNode2',
        title: 'Downstream Node',
        sockets: [{ id: 2, title: 'input', type: 'input', nodeId: 2, dataType: 'string' }],
        process: node2ProcessSpy,
      },
    ]);

    const wf: Workflow = {
      id: 'wf-dag-halt',
      name: 'DAG Halt Workflow',
      description: 'Test DAG halting',
      nodes: [
        { id: 1, category: 'Test', title: 'Failing Node', nodeType: 'TestNode1', sockets: [{ id: 1, title: 'output', type: 'output', nodeId: 1, dataType: 'string' }] },
        { id: 2, category: 'Test', title: 'Downstream Node', nodeType: 'TestNode2', sockets: [{ id: 2, title: 'input', type: 'input', nodeId: 2, dataType: 'string' }] },
      ],
      connections: [
        {
          fromNodeId: 1,
          fromSocket: 1,
          fromSocketTitle: 'output',
          toNodeId: 2,
          toSocket: 2,
          toSocketTitle: 'input',
        },
      ],
    };

    const result = await executeFlowRuntime(wf, mockCtx);

    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe('upstream failure');
    expect(node2ProcessSpy).not.toHaveBeenCalled();
  });

  it('normalizes non-Error thrown exceptions to an Error instance', async () => {
    processSpy.mockImplementationOnce(async () => {
      throw 'string exception';
    });

    const result = await executeFlowRuntime(makeWorkflow('wf-string-err'), mockCtx);

    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe('string exception');
  });

  it('halts execution and skips downstream nodes when ctx.abort() is called mid-workflow', async () => {
    const { TriggerExecutionContext } = await import('../../../Execution/ExecutionContext');
    const ctx = new TriggerExecutionContext(vi.fn());
    const node2Spy = vi.fn().mockResolvedValue('should not run');

    vi.mocked(hydrateWorkflowNodes).mockReturnValueOnce([
      {
        id: 1,
        nodeType: 'TestNode1',
        title: 'Aborting Node',
        sockets: [{ id: 1, title: 'output', type: 'output', nodeId: 1, dataType: 'string' }],
        process: vi.fn(async (nodeCtx) => {
          // Combined signal (ctx.signal + run-local run controller) — ctx.abort
          // below must propagate through it.
          expect(nodeCtx.signal).toBeDefined();
          expect(nodeCtx.signal?.aborted).toBe(false);
          ctx.abort('USER_STOP');
          return 'node1-done';
        }),
      },
      {
        id: 2,
        nodeType: 'TestNode2',
        title: 'Downstream Node',
        sockets: [{ id: 2, title: 'input', type: 'input', nodeId: 2, dataType: 'string' }],
        process: node2Spy,
      },
    ]);

    const wf: Workflow = {
      id: 'wf-ctx-abort',
      name: 'Ctx Abort Workflow',
      description: 'Test ctx.abort halting',
      nodes: [
        { id: 1, category: 'Test', title: 'Aborting Node', nodeType: 'TestNode1', sockets: [{ id: 1, title: 'output', type: 'output', nodeId: 1, dataType: 'string' }] },
        { id: 2, category: 'Test', title: 'Downstream Node', nodeType: 'TestNode2', sockets: [{ id: 2, title: 'input', type: 'input', nodeId: 2, dataType: 'string' }] },
      ],
      connections: [
        {
          fromNodeId: 1,
          fromSocket: 1,
          fromSocketTitle: 'output',
          toNodeId: 2,
          toSocket: 2,
          toSocketTitle: 'input',
        },
      ],
    };

    const result = await executeFlowRuntime(wf, ctx);

    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe('Workflow aborted by user');
    expect(node2Spy).not.toHaveBeenCalled();
  });
});
