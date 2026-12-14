import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ExecutionContext } from "../../../Execution/ExecutionContext";
import type { Workflow } from "../../../Models/Workflow";
import type { Tool } from "../../../Models/Tool";
import type { NodeExecutionContext } from "../../../Workflow/types/types";

// ── Module mocks ──────────────────────────────────────────────────────────────

const { processSpy, repoState } = vi.hoisted(() => ({
  processSpy: vi.fn(async (_ctx: unknown) => "ok"),
  repoState: { workflows: [] as unknown[] },
}));

// Provide a single synthetic node so we can observe the injected context
// without booting the full node registry (same pattern as the integration
// runtime tests).
vi.mock("../../../Workflow/utils/runtime", () => ({
  hydrateWorkflowNodes: vi.fn(() => [
    {
      id: 1,
      nodeType: "TestNode",
      title: "Test Node",
      sockets: [
        { id: 1, title: "output", type: "output", nodeId: 1, dataType: "string" },
      ],
      process: processSpy,
    },
  ]),
}));

vi.mock("../../../Execution/WorkspaceRepository", () => ({
  WorkspaceRepository: {
    getInstance: () => ({
      getCurrent: () => "ws-test",
      get: () => ({
        id: "ws-test",
        name: "Test",
        workflows: repoState.workflows,
        mainLLM: {
          provider: "OpenAI",
          model: {
            id: "gpt-4o",
            name: "GPT-4o",
            contextWindow: { input: 1, output: 1 },
          },
        },
        apiKey: "ws-key",
      }),
    }),
  },
}));

vi.mock("../../../Agent/Utls/McpUtils", () => ({
  connectToMultipleMcpServers: vi.fn(),
  executeMcpTool: vi.fn(),
  normalizeTool: (t: unknown) => t,
}));

const { fakeMcpClient } = vi.hoisted(() => ({
  fakeMcpClient: {
    init: vi.fn(async () => undefined),
    listTools: vi.fn(async () => []),
    listResources: vi.fn(async () => []),
    listPrompts: vi.fn(async () => []),
    callTool: vi.fn(async () => ({ content: [], isError: false })),
    close: vi.fn(async () => undefined),
  },
}));

vi.mock("../../../Utils/McpHttpClient", () => ({
  McpHttpClient: vi.fn(() => fakeMcpClient),
}));
vi.mock("../../../Utils/McpStdioClient", () => ({
  McpSTDIOClient: vi.fn(() => fakeMcpClient),
}));

import { toolExecutorAttacher } from "../../../Agent/Utls/ToolCallingHelper";
import { executeFlowRuntime, abortWorkflowRuns } from "../../../Workflow/runtime";
import { executeToolWithCancellation, toToolCallRecord } from "../../../LLM/ToolExecutionHelper";
import { ExecutionOrchestrator } from "../../../Execution/Orchestrator";
import { TriggerExecutionContext } from "../../../Execution/ExecutionContext";
import type { ToolCall } from "../../../Models/Tool";
import {
  connectToMultipleMcpServers,
  executeMcpTool,
} from "../../../Agent/Utls/McpUtils";
import { createMcpClientNode } from "../../../Workflow/Nodes/Mcp/McpClientNode";
import { createHttpCallNode } from "../../../Workflow/Nodes/HttpCallNode";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

let mockCtx: ExecutionContext = new TriggerExecutionContext(vi.fn());
mockCtx.requestId = "req-phase3";

function makeWorkflow(id: string): Workflow {
  return {
    id,
    name: "Signal Workflow",
    description: "noop",
    nodes: [
      {
        id: 1,
        category: "Test",
        title: "Test Node",
        nodeType: "TestNode",
        sockets: [
          { id: 1, title: "output", type: "output", nodeId: 1, dataType: "string" },
        ],
      },
    ],
    connections: [],
  };
}

const OPENAI_DECISION = JSON.stringify({
  type: "tool",
  name: "t1",
  input: { a: 1 },
  reason: "because",
});

const openAIResponse = (content: string) => ({
  ok: true,
  json: () =>
    Promise.resolve({
      choices: [{ message: { content, tool_calls: null } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
});

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  repoState.workflows = [makeWorkflow("wf-123")];
  mockCtx = new TriggerExecutionContext(vi.fn());
  mockCtx.requestId = "req-phase3";
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe("MCP tool executor — AbortSignal forwarding", () => {
  it("forwards the signal as the 4th argument to executeMcpTool", async () => {
    vi.mocked(connectToMultipleMcpServers).mockResolvedValue([
      {
        serverName: "srv1",
        name: "search_tool",
        description: "",
        inputSchema: { type: "object", properties: {} },
      },
    ] as never);
    vi.mocked(executeMcpTool).mockResolvedValue({ ok: true } as never);

    const tools = [
      { type: "mcp", name: "search_tool", description: "", parameters: {} },
    ] as unknown as Tool[];
    const attached = await toolExecutorAttacher(mockCtx, tools);
    expect(attached).toHaveLength(1);

    const controller = new AbortController();
    await attached[0]!.executor!({ q: "x" }, controller.signal);

    expect(executeMcpTool).toHaveBeenCalledWith(
      "srv1",
      "search_tool",
      { q: "x" },
      controller.signal
    );
  });
});

describe("workflow tool executor — combined AbortSignal propagation", () => {
  it("combines ctx.signal and tool signal so aborting tool signal cancels executeFlowRuntime", async () => {
    const tools = [
      {
        type: "workflow",
        name: "wf_tool",
        description: "",
        parameters: { workflowId: "wf-123" },
      },
    ] as unknown as Tool[];
    const attached = await toolExecutorAttacher(mockCtx, tools);

    const controller = new AbortController();
    const pending = attached[0]!.executor!({ workflowInput: "hello" }, controller.signal);
    controller.abort(new Error("stop"));

    // Failed/aborted outcomes reject instead of resolving with the wrapper.
    await expect(pending).rejects.toThrow("Workflow aborted by user");

    expect(processSpy).toHaveBeenCalledTimes(1);
    const nodeCtx = processSpy.mock.calls[0]![0] as NodeExecutionContext;
    expect(nodeCtx.signal?.aborted).toBe(true);
  });

  it("also cancels nested workflow when parent ctx.abort() is invoked", async () => {
    const tools = [
      {
        type: "workflow",
        name: "wf_tool",
        description: "",
        parameters: { workflowId: "wf-123" },
      },
    ] as unknown as Tool[];
    const attached = await toolExecutorAttacher(mockCtx, tools);

    const toolController = new AbortController();
    const pending = attached[0]!.executor!({ workflowInput: "hello" }, toolController.signal);
    mockCtx.abort(new Error("workspace-abort"));

    // Failed/aborted outcomes reject instead of resolving with the wrapper.
    await expect(pending).rejects.toThrow("Workflow aborted by user");

    expect(processSpy).toHaveBeenCalledTimes(1);
    const nodeCtx = processSpy.mock.calls[0]![0] as NodeExecutionContext;
    expect(nodeCtx.signal?.aborted).toBe(true);
  });

  it("falls back to ctx.signal when no tool signal is provided", async () => {
    const tools = [
      {
        type: "workflow",
        name: "wf_tool",
        description: "",
        parameters: { workflowId: "wf-123" },
      },
    ] as unknown as Tool[];
    const attached = await toolExecutorAttacher(mockCtx, tools);

    await attached[0]!.executor!({ workflowInput: "hello" });

    expect(processSpy).toHaveBeenCalledTimes(1);
    const nodeCtx = processSpy.mock.calls[0]![0] as NodeExecutionContext;
    // Combined signal (ctx.signal + run-local controller) mirrors ctx.signal.
    expect(nodeCtx.signal).toBeDefined();
    expect(nodeCtx.signal?.aborted).toBe(false);
    mockCtx.abort(new Error("ctx-stop"));
    expect(nodeCtx.signal?.aborted).toBe(true);
  });
});

describe("executeFlowRuntime — NodeExecutionContext.signal", () => {
  it("links ctx.signal and explicit signal into the node context", async () => {
    const controller = new AbortController();

    await executeFlowRuntime(
      makeWorkflow("wf-signal"),
      mockCtx,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      controller.signal
    );

    expect(processSpy).toHaveBeenCalledTimes(1);
    const nodeCtx = processSpy.mock.calls[0]![0] as NodeExecutionContext;
    expect(nodeCtx.signal).toBeDefined();
    expect(nodeCtx.signal?.aborted).toBe(false);

    controller.abort(new Error("explicit-abort"));
    expect(nodeCtx.signal?.aborted).toBe(true);
  });

  it("uses ctx.signal when explicit signal is omitted, and the run controller when neither exists", async () => {
    await executeFlowRuntime(makeWorkflow("wf-ctx-signal"), mockCtx);

    expect(processSpy).toHaveBeenCalledTimes(1);
    const nodeCtx = processSpy.mock.calls[0]![0] as NodeExecutionContext;
    expect(nodeCtx.signal).toBeDefined();
    expect(nodeCtx.signal?.aborted).toBe(false);
    mockCtx.abort(new Error("ctx-stop"));
    expect(nodeCtx.signal?.aborted).toBe(true);

    processSpy.mockClear();
    const legacyBareCtx = {
      send: vi.fn(),
      onMessage: vi.fn(),
      onClose: vi.fn(() => () => {}),
      broadcast: vi.fn(),
    } as unknown as ExecutionContext;
    await executeFlowRuntime(makeWorkflow("wf-no-signal"), legacyBareCtx);

    const legacyNodeCtx = processSpy.mock.calls[0]![0] as NodeExecutionContext;
    // No ctx/tool signal: nodes still receive the run-local controller signal.
    expect(legacyNodeCtx.signal).toBeDefined();
    expect(legacyNodeCtx.signal?.aborted).toBe(false);
  });
});

describe("McpClientNode — signal on LLM selection and callTool", () => {
  function makeNode() {
    const node = createMcpClientNode(1, { x: 0, y: 0 });
    node.setConfigParameter!("Transport Type", "http");
    node.setConfigParameter!("MCP Server URL", "http://mcp.local");
    return node;
  }

  function makeNodeContext(
    node: ReturnType<typeof createMcpClientNode>,
    signal?: AbortSignal,
    input = "do something"
  ) {
    return {
      node,
      inputs: { 101: input },
      ctx: mockCtx,
      ...(signal ? { signal } : {}),
    } as NodeExecutionContext;
  }

  function makeDynamicNode() {
    const node = makeNode();
    node.setConfigParameter!("Selection Mode", "dynamic");
    return node;
  }

  it("dynamic mode: forwards signal to the LLM selection fetch and to client.callTool", async () => {
    const node = makeDynamicNode();
    fetchMock.mockResolvedValue(openAIResponse(OPENAI_DECISION));
    const controller = new AbortController();

    await node.process!(makeNodeContext(node, controller.signal));

    // LLM selection request received the signal.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({
      signal: controller.signal,
    });
    // The selected action received the signal.
    expect(fakeMcpClient.callTool).toHaveBeenCalledWith(
      { tool: "t1", input: { a: 1 } },
      controller.signal
    );
    expect(fakeMcpClient.close).toHaveBeenCalled();
  });

  it("dynamic mode: skips the action when the signal aborts during selection", async () => {
    const node = makeDynamicNode();
    const controller = new AbortController();
    fetchMock.mockImplementation(() => {
      controller.abort(new Error("USER_ABORTED"));
      return Promise.resolve(openAIResponse(OPENAI_DECISION));
    });

    await expect(
      node.process!(makeNodeContext(node, controller.signal))
    ).rejects.toThrow("USER_ABORTED");

    expect(fakeMcpClient.callTool).not.toHaveBeenCalled();
  });

  it("manual mode: forwards signal to client.callTool", async () => {
    const node = makeNode();
    const controller = new AbortController();

    await node.process!(makeNodeContext(node, controller.signal, "t1"));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(fakeMcpClient.callTool).toHaveBeenCalledWith(
      { tool: "t1", input: {} },
      controller.signal
    );
  });

  it("manual mode: skips callTool when the signal is already aborted", async () => {
    const node = makeNode();
    const controller = new AbortController();
    controller.abort(new Error("USER_ABORTED"));

    await expect(
      node.process!(makeNodeContext(node, controller.signal, "t1"))
    ).rejects.toThrow("USER_ABORTED");

    expect(fakeMcpClient.callTool).not.toHaveBeenCalled();
  });
});

describe("HttpCallNode — parent signal linkage", () => {
  it("passes context.signal through to fetch (linked to the node's timeout controller)", async () => {
    const node = createHttpCallNode(2, { x: 0, y: 0 });
    const controller = new AbortController();
    let fetchSignal: AbortSignal | undefined;

    fetchMock.mockImplementation(
      (_url: string, init: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          fetchSignal = init.signal;
          init.signal?.addEventListener(
            "abort",
            () =>
              reject(
                Object.assign(new Error("USER_ABORTED"), { name: "AbortError" })
              ),
            { once: true }
          );
        })
    );

    const context = {
      node,
      inputs: { 201: "https://example.com/api" },
      ctx: mockCtx,
      signal: controller.signal,
    } as NodeExecutionContext;

    const pending = node.process!(context);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

    controller.abort(new Error("USER_ABORTED"));
    const result = await pending;

    expect(fetchSignal?.aborted).toBe(true);
    expect((result as Record<number, unknown>)[303]).toBe(false);
  });
});

describe("workflow tool executor — failed outcome rejection", () => {
  it("rejects failed workflow outcomes instead of resolving with the failure wrapper", async () => {
    const tools = [
      {
        type: "workflow",
        name: "wf_tool",
        description: "",
        parameters: { workflowId: "missing-id" },
      },
    ] as unknown as Tool[];
    const attached = await toolExecutorAttacher(mockCtx, tools);

    await expect(
      attached[0]!.executor!({ workflowInput: "hi" })
    ).rejects.toThrow("Workflow not found: missing-id");

    // Through the tool pipeline the failed workflow must be recorded as a
    // failure — never as success:true carrying a serializable failure wrapper
    // (which would let the AC3 pre-check pass review despite the failure).
    const call: ToolCall = { id: "c1", name: "wf_tool", input: { workflowInput: "hi" } };
    const outcome = await executeToolWithCancellation(attached[0], call, 5000);
    expect(outcome.success).toBe(false);

    const record = toToolCallRecord(call, attached[0], outcome);
    expect(record.success).toBe(false);
    expect(record.source).toBe("executor");
    expect(record.error).toContain("Workflow not found: missing-id");
  });
});

describe("workflow-ID cancellation reaches nested runs", () => {
  it("orchestrator.abortWorkflow stops an in-flight run without aborting its parent ctx, then cleans up", async () => {
    processSpy.mockImplementationOnce(
      (nodeCtx: unknown) =>
        new Promise<string>((resolve) => {
          (nodeCtx as NodeExecutionContext).signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
        })
    );

    const parentCtx = new TriggerExecutionContext(vi.fn());
    const orchestrator = new ExecutionOrchestrator({} as never, vi.fn());

    // Started directly (as workflow tools do) — never registered in
    // activeWorkflows, so only the run-local controller can stop it.
    const run = executeFlowRuntime(makeWorkflow("wf-nested-stop"), parentCtx);
    await vi.waitFor(() => expect(processSpy).toHaveBeenCalled());

    expect(orchestrator.abortWorkflow("wf-nested-stop", new Error("STOP_WF"))).toBe(true);
    // Stopping the nested run must not abort the parent workspace context.
    expect(parentCtx.aborted).toBe(false);

    const result = await run;
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe("Workflow aborted by user");

    // Registration removed in finally — a later stop is a no-op.
    expect(orchestrator.abortWorkflow("wf-nested-stop")).toBe(false);
    expect(abortWorkflowRuns("wf-nested-stop")).toBe(false);
  });
});
