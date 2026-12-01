import { describe, it, expect, vi } from "vitest";
import {
  executeToolWithCancellation,
  formatOpenAIToolMessage,
  formatClaudeToolResult,
  formatGeminiFunctionResponse,
} from "../../../LLM/ToolExecutionHelper";
import type { LLMSpecTool, ToolCall } from "../../../Models/Tool";

describe("ToolExecutionHelper", () => {
  const dummyCall: ToolCall = {
    id: "call_123",
    name: "calculator",
    input: { a: 10, b: 20 },
  };

  it("successfully executes a tool and returns its result", async () => {
    const tool: LLMSpecTool = {
      type: "function",
      name: "calculator",
      description: "Adds numbers",
      parameters: {},
      executor: vi.fn().mockResolvedValue({ sum: 30 }),
    };

    const outcome = await executeToolWithCancellation(tool, dummyCall, 1000);

    expect(outcome.success).toBe(true);
    expect(outcome.result).toEqual({ sum: 30 });
    expect(outcome.error).toBeUndefined();
    expect(tool.executor).toHaveBeenCalledWith(dummyCall.input, expect.any(AbortSignal));
  });

  it("handles non-signal-aware synchronous and asynchronous executors", async () => {
    const syncTool: LLMSpecTool = {
      type: "function",
      name: "sync_tool",
      description: "Sync tool",
      parameters: {},
      executor: (input) => ({ echo: input }),
    };

    const outcome = await executeToolWithCancellation(syncTool, dummyCall, 1000);
    expect(outcome.success).toBe(true);
    expect(outcome.result).toEqual({ echo: dummyCall.input });
  });

  it("returns an error when tool or executor is missing", async () => {
    const outcomeMissingTool = await executeToolWithCancellation(undefined, dummyCall);
    expect(outcomeMissingTool.success).toBe(false);
    expect(outcomeMissingTool.error).toContain("Tool calculator not found or has no executor");

    const toolWithoutExecutor: LLMSpecTool = {
      type: "function",
      name: "calculator",
      description: "No executor",
      parameters: {},
    };
    const outcomeMissingExec = await executeToolWithCancellation(toolWithoutExecutor, dummyCall);
    expect(outcomeMissingExec.success).toBe(false);
    expect(outcomeMissingExec.error).toContain("Tool calculator not found or has no executor");
  });

  it("catches thrown tool exceptions without crashing", async () => {
    const failingTool: LLMSpecTool = {
      type: "function",
      name: "calculator",
      description: "Failing tool",
      parameters: {},
      executor: vi.fn().mockRejectedValue(new Error("Database connection lost")),
    };

    const outcome = await executeToolWithCancellation(failingTool, dummyCall, 1000);
    expect(outcome.success).toBe(false);
    expect(outcome.error).toBe("Database connection lost");
  });

  it("times out and passes an aborted signal when tool exceeds timeout limit", async () => {
    let capturedSignal: AbortSignal | undefined;

    const slowTool: LLMSpecTool = {
      type: "function",
      name: "calculator",
      description: "Slow tool",
      parameters: {},
      executor: (input, signal) => {
        capturedSignal = signal;
        return new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new Error("aborted internally"));
          });
          // Do not resolve normally
        });
      },
    };

    const outcome = await executeToolWithCancellation(slowTool, dummyCall, 50);

    expect(outcome.success).toBe(false);
    expect(outcome.error).toContain("Tool execution timeout");
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("aborts immediately when parentSignal is triggered", async () => {
    const parentController = new AbortController();
    let capturedSignal: AbortSignal | undefined;

    const cooperativeTool: LLMSpecTool = {
      type: "function",
      name: "calculator",
      description: "Cooperative tool",
      parameters: {},
      executor: (input, signal) => {
        capturedSignal = signal;
        return new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new Error("user cancellation"));
          });
        });
      },
    };

    const executionPromise = executeToolWithCancellation(
      cooperativeTool,
      dummyCall,
      { timeoutMs: 10000, parentSignal: parentController.signal }
    );

    // Abort after 30ms (well before the 10000ms timeout)
    setTimeout(() => parentController.abort(), 30);

    const outcome = await executionPromise;

    expect(outcome.success).toBe(false);
    expect(outcome.error).toContain("Tool execution aborted by user");
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("returns immediately without calling executor if parentSignal is already aborted", async () => {
    const parentController = new AbortController();
    parentController.abort();

    const tool: LLMSpecTool = {
      type: "function",
      name: "calculator",
      description: "Never called",
      parameters: {},
      executor: vi.fn(),
    };

    const outcome = await executeToolWithCancellation(tool, dummyCall, {
      parentSignal: parentController.signal,
    });

    expect(outcome.success).toBe(false);
    expect(outcome.error).toBe("Tool execution aborted by user");
    expect(tool.executor).not.toHaveBeenCalled();
  });

  it("times out even when the executor is not signal-aware and never settles", async () => {
    const stubbornTool: LLMSpecTool = {
      type: "function",
      name: "deadlock",
      description: "Ignores signals and never settles",
      parameters: {},
      executor: () => new Promise(() => {}),
    };

    const outcome = await executeToolWithCancellation(stubbornTool, dummyCall, 50);

    expect(outcome.success).toBe(false);
    expect(outcome.error).toContain("Tool execution timeout");
  });

  it("returns a structured user-abort error even when the executor ignores the signal", async () => {
    const parentController = new AbortController();
    const stubbornTool: LLMSpecTool = {
      type: "function",
      name: "deadlock",
      description: "Ignores signals and never settles",
      parameters: {},
      executor: () => new Promise(() => {}),
    };

    const pending = executeToolWithCancellation(stubbornTool, dummyCall, {
      timeoutMs: 10000,
      parentSignal: parentController.signal,
    });
    setTimeout(() => parentController.abort(), 30);

    const outcome = await pending;

    expect(outcome.success).toBe(false);
    expect(outcome.error).toBe("Tool execution aborted by user");
  });

  describe("Message Formatters", () => {
    it("formats OpenAI tool messages correctly for success and error", () => {
      const successMsg = formatOpenAIToolMessage("call_1", {
        success: true,
        result: { value: 42 },
      });
      expect(successMsg).toEqual({
        role: "tool",
        tool_call_id: "call_1",
        content: JSON.stringify({ value: 42 }),
      });

      const errorMsg = formatOpenAIToolMessage("call_2", {
        success: false,
        error: "Execution failed",
      });
      expect(errorMsg).toEqual({
        role: "tool",
        tool_call_id: "call_2",
        content: JSON.stringify({ error: "Execution failed" }),
      });
    });

    it("formats Claude tool results correctly with is_error flag", () => {
      const successResult = formatClaudeToolResult("call_1", {
        success: true,
        result: { value: 42 },
      });
      expect(successResult).toEqual({
        type: "tool_result",
        tool_use_id: "call_1",
        content: JSON.stringify({ value: 42 }),
        is_error: false,
      });

      const errorResult = formatClaudeToolResult("call_2", {
        success: false,
        error: "Execution failed",
      });
      expect(errorResult).toEqual({
        type: "tool_result",
        tool_use_id: "call_2",
        content: JSON.stringify({ error: "Execution failed" }),
        is_error: true,
      });
    });

    it("formats Gemini function responses correctly", () => {
      const successResponse = formatGeminiFunctionResponse("calculator", {
        success: true,
        result: { value: 42 },
      });
      expect(successResponse).toEqual({
        functionResponse: {
          name: "calculator",
          response: { value: 42 },
        },
      });

      const errorResponse = formatGeminiFunctionResponse("calculator", {
        success: false,
        error: "Execution failed",
      });
      expect(errorResponse).toEqual({
        functionResponse: {
          name: "calculator",
          response: { error: "Execution failed" },
        },
      });
    });
  });
});
