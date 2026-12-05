import { describe, it, expect, vi, beforeEach } from "vitest";
import { toToolCallRecord, executeToolWithCancellation } from "../../../LLM/ToolExecutionHelper";
import { OpenAIProvider } from "../../../LLM/LLMProvider";
import type { LLMSpecTool, ToolCall } from "../../../Models/Tool";

const dummyCall: ToolCall = { id: "c1", name: "calculator", input: {} };

describe("toToolCallRecord (AC3)", () => {
  const tool: LLMSpecTool = { type: "function", name: "calculator", description: "", parameters: {}, executor: () => 1 };

  it("marks success when executor ok + tool found + serializable + not mcp isError", () => {
    const rec = toToolCallRecord(dummyCall, tool, { success: true, result: { sum: 30 } });
    expect(rec).toMatchObject({ callId: "c1", toolName: "calculator", success: true, toolFound: true, resultSerializable: true, mcpIsError: false, source: "executor" });
  });

  it("marks not-found tool as unsuccessful", () => {
    const rec = toToolCallRecord(dummyCall, undefined, { success: false, error: "Tool calculator not found or has no executor" });
    expect(rec.success).toBe(false);
    expect(rec.toolFound).toBe(false);
    expect(rec.source).toBe("not_found");
  });

  it("marks executor failure as unsuccessful", () => {
    const rec = toToolCallRecord(dummyCall, tool, { success: false, error: "boom" });
    expect(rec.success).toBe(false);
    expect(rec.toolFound).toBe(true);
    expect(rec.source).toBe("executor");
    expect(rec.error).toBe("boom");
  });

  it("marks timeout as unsuccessful source=timeout", () => {
    const rec = toToolCallRecord(dummyCall, tool, { success: false, error: "Tool execution timeout (30s exceeded)" });
    expect(rec.success).toBe(false);
    expect(rec.source).toBe("timeout");
  });

  it("marks aborted as unsuccessful source=aborted", () => {
    const rec = toToolCallRecord(dummyCall, tool, { success: false, error: "Tool execution aborted by user" });
    expect(rec.success).toBe(false);
    expect(rec.source).toBe("aborted");
  });

  it("marks MCP isError as unsuccessful source=mcp_isError (message payload unchanged)", () => {
    const rec = toToolCallRecord(dummyCall, tool, { success: true, result: { content: [], isError: true }, mcpIsError: true });
    expect(rec.success).toBe(false);
    expect(rec.mcpIsError).toBe(true);
    expect(rec.source).toBe("mcp_isError");
  });

  it("marks non-serializable result as unsuccessful", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const rec = toToolCallRecord(dummyCall, tool, { success: true, result: circular });
    expect(rec.success).toBe(false);
    expect(rec.resultSerializable).toBe(false);
  });
});

describe("executeToolWithCancellation MCP isError flag", () => {
  it("sets mcpIsError when result has isError===true but keeps success + passthrough", async () => {
    const mcpTool: LLMSpecTool = { type: "function", name: "x", description: "", parameters: {}, executor: () => ({ content: [], isError: true }) };
    const out = await executeToolWithCancellation(mcpTool, dummyCall, 1000);
    expect(out.success).toBe(true);
    expect(out.mcpIsError).toBe(true);
    expect(out.result).toEqual({ content: [], isError: true });
  });

  it("mcpIsError falsy when not isError", async () => {
    const t: LLMSpecTool = { type: "function", name: "x", description: "", parameters: {}, executor: () => ({ ok: 1 }) };
    const out = await executeToolWithCancellation(t, dummyCall, 1000);
    expect(out.mcpIsError).toBeFalsy();
  });
});

describe("provider records ToolCallRecord per generateText (OpenAI)", () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const OK = (body: unknown) => ({ ok: true, json: () => Promise.resolve(body) });

  const toolCallResponse = (name: string) => OK({ choices: [{ message: { content: null, tool_calls: [{ id: "call_1", type: "function", function: { name, arguments: "{}" } }] } }], usage: {} });
  const finalResponse = (text: string) => OK({ choices: [{ message: { content: text, tool_calls: null } }], usage: {} });

  beforeEach(() => fetchMock.mockReset());

  it("records successful tool call; clears on next generateText", async () => {
    const provider = new OpenAIProvider("gpt-4o", "k");
    const executor = vi.fn().mockResolvedValue({ ok: true });
    provider.registerTools([{ type: "function", name: "calculator", description: "", parameters: {}, executor }]);

    fetchMock.mockResolvedValueOnce(toolCallResponse("calculator")).mockResolvedValueOnce(finalResponse("done"));
    await provider.generateText("go");
    const results = provider.getToolResults();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ toolName: "calculator", success: true, toolFound: true });

    // second generateText with no tools clears
    fetchMock.mockResolvedValueOnce(finalResponse("again"));
    await provider.generateText("go2");
    expect(provider.getToolResults()).toHaveLength(0);
  });

  it("records unsuccessful tool call (executor throws)", async () => {
    const provider = new OpenAIProvider("gpt-4o", "k");
    provider.registerTools([{ type: "function", name: "calculator", description: "", parameters: {}, executor: () => { throw new Error("nope"); } }]);
    fetchMock.mockResolvedValueOnce(toolCallResponse("calculator")).mockResolvedValueOnce(finalResponse("done"));
    await provider.generateText("go");
    expect(provider.getToolResults()[0]).toMatchObject({ toolName: "calculator", success: false, error: "nope" });
  });

  it("records tool-not-found (unregistered tool name)", async () => {
    const provider = new OpenAIProvider("gpt-4o", "k");
    provider.registerTools([]);
    fetchMock.mockResolvedValueOnce(toolCallResponse("ghost")).mockResolvedValueOnce(finalResponse("done"));
    await provider.generateText("go");
    expect(provider.getToolResults()[0]).toMatchObject({ toolName: "ghost", success: false, toolFound: false, source: "not_found" });
  });
});

describe("ExecutionTracer.wrapLLM forwards getToolResults", () => {
  it("proxied provider exposes getToolResults", async () => {
    const { ExecutionTracer } = await import("../../../Execution/ExecutionTracer");
    const { OpenAIProvider } = await import("../../../LLM/LLMProvider");
    const tracer = new ExecutionTracer();
    const provider = new OpenAIProvider("gpt-4o", "k");
    const wrapped = tracer.wrapLLM(provider, { source: "main_agent", action: "t" }, {});
    expect(typeof (wrapped as unknown as { getToolResults?: unknown }).getToolResults).toBe("function");
    expect((wrapped as unknown as { getToolResults: () => unknown[] }).getToolResults()).toEqual([]);
  });
});
