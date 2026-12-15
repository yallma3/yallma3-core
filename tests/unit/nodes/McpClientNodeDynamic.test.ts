import { describe, it, expect, vi, beforeEach } from "vitest";
import { createMcpClientNode } from "../../../Workflow/Nodes/Mcp/McpClientNode";
import type { McpClientNode } from "../../../Workflow/Nodes/Mcp/McpClientNode";
import type { NodeExecutionContext } from "../../../Workflow/types/types";
import type { ExecutionContext } from "../../../Execution/ExecutionContext";

const mockInit = vi.fn();
const mockClose = vi.fn();
const mockCallTool = vi.fn();
const mockListTools = vi.fn();
const mockListResources = vi.fn();
const mockListPrompts = vi.fn();
const mockGenerateText = vi.fn();

vi.mock("../../../Utils/McpHttpClient", () => ({
  McpHttpClient: vi.fn().mockImplementation(() => ({
    init: mockInit,
    close: mockClose,
    callTool: mockCallTool,
    listTools: mockListTools,
    listResources: mockListResources,
    listPrompts: mockListPrompts,
  })),
}));

vi.mock("../../../Utils/McpStdioClient", () => ({
  McpSTDIOClient: vi.fn().mockImplementation(() => ({
    init: mockInit, close: mockClose, callTool: mockCallTool, listTools: mockListTools,
  })),
}));

// getLLMProvider returns an LLM whose generateText we control
vi.mock("../../../LLM/LLMRunner", () => ({
  getLLMProvider: vi.fn(() => ({ generateText: mockGenerateText })),
}));

// WorkspaceRepository -> workspace mainLLM
const mockGetCurrent = vi.fn(() => "ws1");
const mockRepoGet = vi.fn(() => ({ mainLLM: { provider: "OpenAI", model: "gpt-4o", modelId: "gpt-4o" }, apiKey: "k" }));
vi.mock("../../../Execution/WorkspaceRepository", () => ({
  WorkspaceRepository: { getInstance: () => ({ getCurrent: mockGetCurrent, get: mockRepoGet }) },
}));

const PARAMS: Record<string, string> = {
  "Transport Type": "http",
  "MCP Server URL": "http://localhost:9/mcp",
  "Selection Mode": "dynamic",
  "Dynamic Instructions": "",
  "Capability Type": "tool",
};

function makeNode(): McpClientNode {
  const node = createMcpClientNode(1, { x: 0, y: 0 });
  return Object.assign(node, {
    getConfigParameter(name: string) {
      const v = PARAMS[name];
      return v === undefined ? undefined : { name, paramValue: v, defaultValue: v };
    },
  }) as McpClientNode;
}

function makeContext(node: McpClientNode): NodeExecutionContext {
  const abortController = new AbortController();
  const ctx: ExecutionContext = {
    requestId: "t",
    get signal() { return abortController.signal; },
    get aborted() { return abortController.signal.aborted; },
    abort: () => {},
    onAbort: () => () => {},
    send: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn(() => () => {}),
    broadcast: vi.fn(),
  };
  return {
    node,
    inputs: { [node.id * 100 + 1]: "do the thing" },
    ctx,
    signal: abortController.signal,
  } as unknown as NodeExecutionContext;
}

describe("McpClientNode — dynamic mode uses workspace Main LLM (AC3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListTools.mockResolvedValue([{ name: "discovered", description: "d" }]);
    mockListResources.mockResolvedValue([]);
    mockListPrompts.mockResolvedValue([]);
    mockCallTool.mockResolvedValue({ ok: true });
    mockInit.mockResolvedValue(undefined);
    mockClose.mockResolvedValue(undefined);
    mockGetCurrent.mockReturnValue("ws1");
    mockRepoGet.mockReturnValue({ mainLLM: { provider: "OpenAI", model: "gpt-4o", modelId: "gpt-4o" }, apiKey: "k" });
    mockGenerateText.mockResolvedValue('{"type":"tool","name":"discovered","input":{},"reason":"best"}');
  });

  it("selects capability + synthesizes args via workspace mainLLM, then calls it", async () => {
    const node = makeNode();
    const out = await node.process!(makeContext(node));

    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    // prompt built from discovered capabilities; uses workspace Main LLM
    const prompt = mockGenerateText.mock.calls[0][0] as string;
    expect(prompt).toContain("MCP capability selector");
    expect(prompt).toContain("discovered");
    expect(prompt).toContain("do the thing");
    // chosen tool invoked
    expect(mockCallTool).toHaveBeenCalledWith({ tool: "discovered", input: {} }, expect.anything());
    expect(out).toBeDefined();
  });

  it("throws when the chosen tool returns isError", async () => {
    mockCallTool.mockResolvedValue({ isError: true, content: "boom" });
    const node = makeNode();
    await expect(node.process!(makeContext(node))).rejects.toThrow();
  });

  it("throws when AI selector returns no JSON", async () => {
    mockGenerateText.mockResolvedValue("not json");
    const node = makeNode();
    await expect(node.process!(makeContext(node))).rejects.toThrow(/AI selector returned no JSON/);
  });

  it("throws when workspace Main LLM is not configured", async () => {
    mockRepoGet.mockReturnValue({ apiKey: "k" });
    const node = makeNode();
    await expect(node.process!(makeContext(node))).rejects.toThrow(/Main LLM/);
  });
});
