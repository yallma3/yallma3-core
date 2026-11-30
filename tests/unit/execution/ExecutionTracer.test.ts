import { describe, it, expect, vi, afterEach } from "vitest";
import {
  ExecutionTracer,
  sanitizeWorkflowGraph,
  isVerboseOutputJson,
  logVerboseWorkflowGraph,
  logVerboseWorkspaceGraph,
} from "../../../Execution/ExecutionTracer";
import type { Workflow } from "../../../Models/Workflow";
import type { WorkspaceData } from "../../../Models/Workspace";
import type { LLMProvider } from "../../../Models/LLM";

describe("ExecutionTracer — sanitizeWorkflowGraph", () => {
  it("sanitizes workflow nodes and connections into clean, machine-readable representations", () => {
    const rawWorkflow: Workflow = {
      id: "wf-test-1",
      name: "Test Flow",
      description: "Sample description",
      nodes: [
        {
          id: 1,
          title: "Prompt Input",
          nodeType: "WorkflowInput",
          category: "Input",
          x: 100,
          y: 200,
          width: 250,
          height: 150,
          selected: true,
          processing: false,
          sockets: [
            { id: 10, title: "Context", type: "output", nodeId: 1, dataType: "string" },
          ],
          configParameters: [
            {
              parameterName: "PromptTemplate",
              parameterType: "string",
              defaultValue: "default prompt",
              paramValue: "custom prompt",
              valueSource: "UserInput",
              UIConfigurable: true,
              description: "template",
              i18n: { en: { Name: "Prompt Template", Description: "Desc" } },
            },
          ],
        },
        {
          id: 2,
          title: "Processor",
          nodeType: "JSONManipulator",
          category: "Transform",
          x: 400,
          y: 200,
          sockets: [
            { id: 20, title: "Input Data", type: "input", nodeId: 2, dataType: "json" },
            { id: 21, title: "Result", type: "output", nodeId: 2, dataType: "json" },
          ],
          nodeValue: { count: 42 },
        },
      ],
      connections: [
        {
          fromSocket: 10,
          toSocket: 20,
        },
      ],
    };

    const clean = sanitizeWorkflowGraph(rawWorkflow);

    expect(clean.id).toBe("wf-test-1");
    expect(clean.name).toBe("Test Flow");
    expect(clean.description).toBe("Sample description");

    // Nodes
    expect(clean.nodes).toHaveLength(2);

    const node1 = clean.nodes[0];
    expect(node1.id).toBe(1);
    expect(node1.type).toBe("WorkflowInput");
    expect(node1.title).toBe("Prompt Input");
    expect(node1.category).toBe("Input");
    expect(node1.config).toEqual({ PromptTemplate: "custom prompt" });
    expect(node1.outputs).toEqual([{ id: 10, name: "Context", dataType: "string" }]);
    expect(node1.inputs).toEqual([]);

    // Ensure UI clutter is not present
    expect((node1 as Record<string, unknown>).x).toBeUndefined();
    expect((node1 as Record<string, unknown>).y).toBeUndefined();
    expect((node1 as Record<string, unknown>).width).toBeUndefined();
    expect((node1 as Record<string, unknown>).selected).toBeUndefined();

    const node2 = clean.nodes[1];
    expect(node2.id).toBe(2);
    expect(node2.type).toBe("JSONManipulator");
    expect(node2.nodeValue).toEqual({ count: 42 });
    expect(node2.inputs).toEqual([{ id: 20, name: "Input Data", dataType: "json" }]);
    expect(node2.outputs).toEqual([{ id: 21, name: "Result", dataType: "json" }]);

    // Connections
    expect(clean.connections).toHaveLength(1);
    expect(clean.connections[0]).toEqual({
      fromNodeId: 1,
      fromSocket: 10,
      fromSocketTitle: "Context",
      toNodeId: 2,
      toSocket: 20,
      toSocketTitle: "Input Data",
    });
  });

  it("redacts sensitive config parameters and RuntimeVault values", () => {
    const rawWorkflow: Workflow = {
      id: "wf-secret",
      name: "Secret Flow",
      nodes: [
        {
          id: 1,
          title: "Chat Node",
          nodeType: "Chat",
          configParameters: [
            {
              parameterName: "API Key",
              paramValue: "sk-proj-supersecretkey12345",
              valueSource: "UserInput",
            },
            {
              parameterName: "Database Password",
              paramValue: "hunter2",
              valueSource: "UserInput",
            },
            {
              parameterName: "Auth_Token",
              paramValue: "bearer xyz",
              valueSource: "UserInput",
            },
            {
              parameterName: "Custom Header",
              paramValue: "vault-secret-val",
              valueSource: "RuntimeVault",
            },
            {
              parameterName: "Public Param",
              paramValue: "hello world",
              valueSource: "UserInput",
            },
          ],
        },
      ],
      connections: [],
    };

    const clean = sanitizeWorkflowGraph(rawWorkflow);
    expect(clean.nodes[0].config).toEqual({
      "API Key": "[REDACTED]",
      "Database Password": "[REDACTED]",
      Auth_Token: "[REDACTED]",
      "Custom Header": "[REDACTED]",
      "Public Param": "hello world",
    });
  });
});

describe("ExecutionTracer — Core Capabilities", () => {
  it("records workflows, steps, and logs", () => {
    const tracer = new ExecutionTracer();

    tracer.recordWorkflow({
      id: "wf-1",
      name: "Flow 1",
      description: "test",
      nodes: [],
      connections: [],
    });

    expect(tracer.getWorkflows()).toHaveLength(1);
    expect(tracer.getWorkflows()[0].name).toBe("Flow 1");

    tracer.recordStep({
      type: "task",
      name: "Task A",
      status: "started",
      taskId: "task-1",
    });

    tracer.recordStep({
      type: "task",
      name: "Task A",
      status: "success",
      taskId: "task-1",
      durationMs: 120,
      output: { result: "done" },
    });

    const steps = tracer.getSteps();
    expect(steps).toHaveLength(2);
    expect(steps[0].stepIndex).toBe(1);
    expect(steps[0].status).toBe("started");
    expect(steps[1].stepIndex).toBe(2);
    expect(steps[1].status).toBe("success");
    expect(steps[1].output).toEqual({ result: "done" });

    tracer.recordLog({
      level: "info",
      message: "Step executed successfully",
      details: { foo: "bar" },
    });

    const logs = tracer.getLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0].level).toBe("info");
    expect(logs[0].message).toBe("Step executed successfully");
  });

  it("transparently wraps an LLMProvider and records generateText interactions", async () => {
    const tracer = new ExecutionTracer();

    const mockProvider: LLMProvider = {
      supportsTools: true,
      registerTools: vi.fn(),
      generateText: vi.fn().mockResolvedValue("Mocked completion text"),
    };

    const wrapped = tracer.wrapLLM(
      mockProvider,
      {
        source: "agent",
        name: "ResearchAgent",
        action: "generate_text",
      },
      { providerName: "OpenAI", modelName: "gpt-4o" }
    );

    // Verifies passthrough properties
    expect(wrapped.supportsTools).toBe(true);

    const result = await wrapped.generateText("Analyze this problem");
    expect(result).toBe("Mocked completion text");
    expect(mockProvider.generateText).toHaveBeenCalledWith("Analyze this problem", undefined);

    const interactions = tracer.getLLMInteractions();
    expect(interactions).toHaveLength(1);
    expect(interactions[0].provider).toBe("OpenAI");
    expect(interactions[0].model).toBe("gpt-4o");
    expect(interactions[0].prompt).toBe("Analyze this problem");
    expect(interactions[0].response).toBe("Mocked completion text");
    expect(interactions[0].caller.name).toBe("ResearchAgent");
    expect(interactions[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it("transparently wraps an LLMProvider and records callLLM interactions with tool calls", async () => {
    const tracer = new ExecutionTracer();

    const mockProvider: LLMProvider = {
      supportsTools: true,
      registerTools: vi.fn(),
      generateText: vi.fn(),
      callLLM: vi.fn().mockResolvedValue({
        content: "Tool called",
        toolCalls: [{ id: "tc-1", name: "search", input: { q: "yallma3" } }],
      }),
    };

    const wrapped = tracer.wrapLLM(
      mockProvider,
      {
        source: "main_agent",
        action: "plan_task",
      },
      { providerName: "Anthropic", modelName: "claude-3-5-sonnet" }
    );

    const messages = [{ role: "user" as const, content: "Search web" }];
    const res = await wrapped.callLLM!(messages);
    expect(res.content).toBe("Tool called");

    const interactions = tracer.getLLMInteractions();
    expect(interactions).toHaveLength(1);
    expect(interactions[0].provider).toBe("Anthropic");
    expect(interactions[0].messages).toEqual(messages);
    expect(interactions[0].response).toBe("Tool called");
    expect(interactions[0].toolCalls).toEqual([
      { id: "tc-1", name: "search", input: { q: "yallma3" } },
    ]);
  });

  it("captures error response when provider throws during generateText", async () => {
    const tracer = new ExecutionTracer();

    const mockProvider: LLMProvider = {
      generateText: vi.fn().mockRejectedValue(new Error("Rate limit exceeded")),
      registerTools: vi.fn(),
    };

    const wrapped = tracer.wrapLLM(
      mockProvider,
      { source: "main_agent", action: "analyze_task" },
      { providerName: "Groq", modelName: "llama-3.3-70b" }
    );

    await expect(wrapped.generateText("Hello")).rejects.toThrow("Rate limit exceeded");

    const interactions = tracer.getLLMInteractions();
    expect(interactions).toHaveLength(1);
    expect(interactions[0].response).toContain("Error: Rate limit exceeded");
  });

  it("records token consumption usage on generateText and callLLM and rolls up getLLMUsageSummary()", async () => {
    const tracer = new ExecutionTracer();

    const mockProvider: LLMProvider = {
      supportsTools: true,
      registerTools: vi.fn(),
      getLastUsage: vi.fn().mockReturnValue({
        promptTokens: 150,
        completionTokens: 50,
        totalTokens: 200,
      }),
      generateText: vi.fn().mockResolvedValue("Generated answer"),
      callLLM: vi.fn().mockResolvedValue({
        content: "Call answer",
        usage: {
          promptTokens: 100,
          completionTokens: 25,
          totalTokens: 125,
        },
      }),
    };

    const wrapped = tracer.wrapLLM(
      mockProvider,
      { source: "agent", name: "Agent1" },
      { providerName: "DeepSeek", modelName: "deepseek-chat" }
    );

    const nowSpy = vi.spyOn(Date, "now");
    nowSpy
      .mockReturnValueOnce(1000) // generateText start
      .mockReturnValueOnce(1050) // generateText end (50ms)
      .mockReturnValueOnce(2000) // callLLM start
      .mockReturnValueOnce(2080); // callLLM end (80ms)

    try {
      await wrapped.generateText("Prompt 1");
      await wrapped.callLLM!([{ role: "user", content: "Prompt 2" }]);

      const interactions = tracer.getLLMInteractions();
      expect(interactions).toHaveLength(2);
      expect(interactions[0].durationMs).toBe(50);
      expect(interactions[0].usage).toEqual({
        promptTokens: 150,
        completionTokens: 50,
        totalTokens: 200,
      });
      expect(interactions[1].durationMs).toBe(80);
      expect(interactions[1].usage).toEqual({
        promptTokens: 100,
        completionTokens: 25,
        totalTokens: 125,
      });

      const summary = tracer.getLLMUsageSummary();
      expect(summary.totalCalls).toBe(2);
      expect(summary.promptTokens).toBe(250);
      expect(summary.completionTokens).toBe(75);
      expect(summary.totalTokens).toBe(325);
      expect(summary.totalDurationMs).toBe(130);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("captures token usage on failed generateText calls", async () => {
    const tracer = new ExecutionTracer();

    const mockProvider: LLMProvider = {
      supportsTools: false,
      registerTools: vi.fn(),
      getLastUsage: vi.fn().mockReturnValue({
        promptTokens: 80,
        completionTokens: 20,
        totalTokens: 100,
      }),
      generateText: vi.fn().mockRejectedValue(new Error("Network timeout")),
    };

    const wrapped = tracer.wrapLLM(
      mockProvider,
      { source: "agent", name: "AgentFail" },
      { providerName: "OpenAI", modelName: "gpt-4o" }
    );

    await expect(wrapped.generateText("Failing prompt")).rejects.toThrow("Network timeout");

    const interactions = tracer.getLLMInteractions();
    expect(interactions).toHaveLength(1);
    expect(interactions[0].response).toContain("Error: Network timeout");
    expect(interactions[0].usage).toEqual({
      promptTokens: 80,
      completionTokens: 20,
      totalTokens: 100,
    });

    const summary = tracer.getLLMUsageSummary();
    expect(summary.totalCalls).toBe(1);
    expect(summary.totalTokens).toBe(100);
  });

  it("truncates oversized prompts and responses exceeding 100,000 characters in recordLLMInteraction", () => {
    const tracer = new ExecutionTracer();

    const hugePrompt = "a".repeat(105_000);
    const hugeResponse = "b".repeat(110_000);

    tracer.recordLLMInteraction({
      id: "huge-1",
      timestamp: new Date().toISOString(),
      caller: { source: "agent", name: "TestAgent" },
      provider: "OpenAI",
      model: "gpt-4o",
      prompt: hugePrompt,
      response: hugeResponse,
    });

    const interactions = tracer.getLLMInteractions();
    expect(interactions).toHaveLength(1);
    expect(interactions[0].prompt?.length).toBeLessThan(105_000);
    expect(interactions[0].prompt).toContain("[Truncated: 105000 chars exceeds 100,000 char limit]");
    expect(interactions[0].response?.length).toBeLessThan(110_000);
    expect(interactions[0].response).toContain("[Truncated: 110000 chars exceeds 100,000 char limit]");
  });
});

describe("ExecutionTracer — Verbose stdio output on YALLMA3_OUTPUT_JSON", () => {
  const origEnv = process.env.YALLMA3_OUTPUT_JSON;

  afterEach(() => {
    if (origEnv === undefined) {
      delete process.env.YALLMA3_OUTPUT_JSON;
    } else {
      process.env.YALLMA3_OUTPUT_JSON = origEnv;
    }
    vi.restoreAllMocks();
  });

  it("detects isVerboseOutputJson correctly for true, 1, false, and unset", () => {
    process.env.YALLMA3_OUTPUT_JSON = "true";
    expect(isVerboseOutputJson()).toBe(true);

    process.env.YALLMA3_OUTPUT_JSON = "1";
    expect(isVerboseOutputJson()).toBe(true);

    process.env.YALLMA3_OUTPUT_JSON = "false";
    expect(isVerboseOutputJson()).toBe(false);

    delete process.env.YALLMA3_OUTPUT_JSON;
    expect(isVerboseOutputJson()).toBe(false);
  });

  it("prints workflow graph once received to stdio when YALLMA3_OUTPUT_JSON=true", () => {
    process.env.YALLMA3_OUTPUT_JSON = "true";
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const mockWf: Workflow = {
      id: "wf-verbose-1",
      name: "Verbose Test Flow",
      description: "Testing stdio output",
      nodes: [
        {
          id: 1,
          title: "Input Node",
          nodeType: "WorkflowInput",
          sockets: [{ id: 101, title: "Out", type: "output", nodeId: 1 }],
        },
      ],
      connections: [],
    };

    logVerboseWorkflowGraph(mockWf);

    expect(consoleSpy).toHaveBeenCalledTimes(1);
    const logged = consoleSpy.mock.calls[0][0];
    expect(logged).toContain("[Workflow Graph Received] 'Verbose Test Flow':");
    expect(logged).toContain('"id": "wf-verbose-1"');
    expect(logged).toContain('"type": "WorkflowInput"');
  });

  it("does not print workflow graph to stdio when YALLMA3_OUTPUT_JSON is not enabled", () => {
    delete process.env.YALLMA3_OUTPUT_JSON;
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const mockWf: Workflow = {
      id: "wf-silent",
      name: "Silent Flow",
      description: "",
      nodes: [],
      connections: [],
    };

    logVerboseWorkflowGraph(mockWf);

    expect(consoleSpy).not.toHaveBeenCalled();
  });

  it("prints workspace graph once received to stdio when YALLMA3_OUTPUT_JSON=true", () => {
    process.env.YALLMA3_OUTPUT_JSON = "true";
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const mockWs = {
      id: "ws-verbose",
      name: "Verbose Workspace",
      tasks: [
        {
          id: "task-1",
          title: "Ingest",
          type: "workflow",
          executorId: "wf-1",
        },
      ],
      connections: [],
    } as unknown as WorkspaceData;

    logVerboseWorkspaceGraph(mockWs, [
      {
        id: "wf-1",
        name: "Flow 1",
        nodes: [],
        connections: [],
      },
    ]);

    expect(consoleSpy).toHaveBeenCalledTimes(1);
    const logged = consoleSpy.mock.calls[0][0];
    expect(logged).toContain("[Workspace Graph Received] 'Verbose Workspace':");
    expect(logged).toContain('"workspace": "Verbose Workspace"');
    expect(logged).toContain('"title": "Ingest"');
  });

  it("verbosely logs steps and LLM interactions when enabled", () => {
    process.env.YALLMA3_OUTPUT_JSON = "true";
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const tracer = new ExecutionTracer();

    tracer.recordStep({
      type: "workflow_node",
      name: "ProcessData",
      status: "success",
      durationMs: 45,
    });

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("[Step 1] [workflow_node] 'ProcessData': success (45ms)")
    );

    tracer.recordLLMInteraction({
      id: "llm-test",
      timestamp: new Date().toISOString(),
      caller: { source: "agent", action: "generate_text" },
      provider: "OpenAI",
      model: "gpt-4o",
      response: "Done",
      durationMs: 150,
    });

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("[LLM Interaction] [OpenAI/gpt-4o] [agent:generate_text] (150ms)")
    );
  });
});
