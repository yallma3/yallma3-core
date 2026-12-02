import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from "vitest";
import type { WorkspaceData } from "../../../Models/Workspace";
import type { ExecutionContext } from "../../../Execution/ExecutionContext";
import { MainAgentV1 } from "../../../Agent/Main/Versions/MainAgentV1";
import { writeFile } from "fs/promises";
import { initFlowSystem } from "../../../Workflow/initFlowSystem";

// Mock external LLM health & file writing
vi.mock("../../../LLM/LLMRunner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../LLM/LLMRunner")>();
  return {
    ...actual,
    testLLMHealth: vi.fn().mockResolvedValue({ ok: true }),
    getLLMProvider: vi.fn(() => ({
      supportsTools: false,
      registerTools: vi.fn(),
      getLastUsage: vi.fn().mockReturnValue({
        promptTokens: 100,
        completionTokens: 25,
        totalTokens: 125,
      }),
      generateText: vi.fn().mockResolvedValue(
        JSON.stringify({
          task_completion_status: "complete",
          feedback: "Great job",
          confidence: 0.95,
          reasoning: "Matched executor",
          plan: [{ step: 1, action: "execute" }],
          intent: "process data",
        })
      ),
      callLLM: vi.fn().mockResolvedValue({
        content: JSON.stringify({
          task_completion_status: "complete",
          feedback: "Great job",
        }),
        usage: {
          promptTokens: 100,
          completionTokens: 25,
          totalTokens: 125,
        },
      }),
    })),
  };
});

vi.mock("fs/promises", () => ({
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

function createMockContext() {
  const sentMessages: unknown[] = [];
  const abortController = new AbortController();
  const ctx: ExecutionContext = {
    requestId: "req-sidecar-1",
    get signal() { return abortController.signal; },
    get aborted() { return abortController.signal.aborted; },
    abort: (reason?: unknown) => {
      if (!abortController.signal.aborted) abortController.abort(reason);
    },
    onAbort: (handler: () => void) => {
      abortController.signal.addEventListener("abort", handler, { once: true });
      return () => abortController.signal.removeEventListener("abort", handler);
    },
    send: vi.fn(async (msg) => {
      sentMessages.push(msg);
    }),
    onMessage: vi.fn(),
    onClose: vi.fn(() => () => {}),
    broadcast: vi.fn(),
  };
  return { ctx, sentMessages };
}

describe("Integration: YALLMA3_OUTPUT_JSON Sidecar Generation", () => {
  const originalEnv = process.env.YALLMA3_OUTPUT_JSON;

  beforeAll(() => {
    initFlowSystem();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.YALLMA3_OUTPUT_JSON;
    } else {
      process.env.YALLMA3_OUTPUT_JSON = originalEnv;
    }
  });

  it("writes enriched, machine-readable JSON sidecar with clean workflow graph, LLM interactions, and steps", async () => {
    process.env.YALLMA3_OUTPUT_JSON = "true";

    const workspace: WorkspaceData = {
      id: "ws-sidecar-demo",
      name: "Demo Analytics Workspace",
      description: "Demonstration of clean sidecar serialization",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mainLLM: {
        provider: "OpenAI",
        model: {
          id: "gpt-4o",
          name: "GPT-4o",
          contextWindow: { input: 128000, output: 4096 },
        },
      },
      apiKey: "sk-test",
      useSavedCredentials: false,
      workflows: [
        {
          id: "wf-clean-1",
          name: "Clean Ingestion Flow",
          description: "Data preparation workflow",
          nodes: [
            {
              id: 1,
              title: "Input Node",
              nodeType: "WorkflowInput",
              category: "Input",
              x: 120,
              y: 240,
              width: 200,
              height: 100,
              selected: true,
              processing: false,
              sockets: [
                { id: 101, title: "Context", type: "output", nodeId: 1, dataType: "string" },
              ],
              configParameters: [
                {
                  parameterName: "MaxTokens",
                  parameterType: "number",
                  defaultValue: 1000,
                  paramValue: 2000,
                  valueSource: "UserInput",
                  UIConfigurable: true,
                  description: "Maximum tokens",
                  i18n: { en: { Name: "Max Tokens", Description: "Desc" } },
                },
              ],
              process: async () => "Source data payload",
            },
            {
              id: 2,
              title: "Text Transformer",
              nodeType: "JSONManipulator",
              category: "Transformation",
              x: 450,
              y: 240,
              width: 220,
              height: 120,
              selected: false,
              processing: false,
              sockets: [
                { id: 201, title: "Input", type: "input", nodeId: 2, dataType: "string" },
                { id: 202, title: "Output", type: "output", nodeId: 2, dataType: "string" },
              ],
              process: async (c) => `Transformed: ${c.inputs[201]}`,
            },
          ],
          connections: [
            {
              fromSocket: 101,
              toSocket: 201,
            },
          ],
        },
      ],
      agents: [
        {
          id: "agent-eval-1",
          name: "SummarizerAgent",
          role: "Executive Analyst",
          background: "Experienced in executive summaries and data synthesis",
          description: "Produces summaries",
          systemPrompt: "You are an executive analyst.",
          tools: [],
          llm: {
            provider: "OpenAI",
            model: {
              id: "gpt-4o-mini",
              name: "GPT-4o Mini",
              contextWindow: { input: 128000, output: 4096 },
            },
          },
        },
      ],
      tasks: [
        {
          id: "task-wf-1",
          title: "Run Ingestion Workflow",
          description: "Ingest and transform source data",
          expectedOutput: "transformed string",
          type: "workflow",
          executorId: "wf-clean-1",
          position: "0",
          selected: false,
          sockets: [
            { id: 501, title: "Out", type: "output" },
          ],
        },
        {
          id: "task-agent-2",
          title: "Generate Summary",
          description: "Analyze ingested data",
          expectedOutput: "summary report",
          type: "specific-agent",
          executorId: "agent-eval-1",
          position: "1",
          selected: false,
          sockets: [
            { id: 502, title: "In", type: "input" },
          ],
        },
      ],
      connections: [
        {
          fromSocket: 501,
          toSocket: 502,
        },
      ],
    };

    const consoleSpy = vi.spyOn(console, "log");

    const { ctx, sentMessages } = createMockContext();
    const agent = new MainAgentV1(workspace, ctx);
    const results = await agent.run();

    expect(results).toBeDefined();
    expect(writeFile).toHaveBeenCalled();

    // Verify stdio verbose graph output
    const allLogs = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(allLogs).toContain("[Workspace Graph Received] 'Demo Analytics Workspace':");
    expect(allLogs).toContain("[Workflow Graph Received] 'Clean Ingestion Flow':");

    // Find the call for the .json sidecar
    const jsonCall = vi.mocked(writeFile).mock.calls.find((call) =>
      String(call[0]).endsWith(".json")
    );
    expect(jsonCall).toBeDefined();

    const jsonPath = String(jsonCall![0]);
    expect(jsonPath).toContain("Output/Demo_Analytics_Workspace_");

    const payload = JSON.parse(String(jsonCall![1]));

    // 1. Workspace metadata and truthful status
    expect(payload.meta.workspace).toBe("Demo Analytics Workspace");
    expect(payload.meta.version).toBe("2.0.0");
    expect(payload.meta.startTime).toBeDefined();
    expect(payload.meta.endTime).toBeDefined();
    expect(payload.meta.durationMs).toBeGreaterThanOrEqual(0);

    expect(payload.result.exitStatus).toBe("success");
    expect(payload.result.status).toBe("completed");
    expect(payload.result.statusReason).toBe("Workspace completed successfully.");
    expect(payload.result.summary).toEqual({
      totalTasks: 2,
      succeededTasks: 2,
      failedTasks: 0,
      blockedTasks: 0,
    });
    expect(payload.blueprint.taskConnections).toEqual([
      { fromTask: "task-wf-1", toTask: "task-agent-2" },
    ]);

    // 2. Clean Workflow Graph verification
    expect(payload.blueprint.workflows).toBeInstanceOf(Array);
    expect(payload.blueprint.workflows).toHaveLength(1);

    const wf = payload.blueprint.workflows[0];
    expect(wf.id).toBe("wf-clean-1");
    expect(wf.name).toBe("Clean Ingestion Flow");
    expect(wf.description).toBe("Data preparation workflow");
    expect(wf.nodes).toHaveLength(2);

    const node1 = wf.nodes[0];
    expect(node1.id).toBe(1);
    expect(node1.type).toBe("WorkflowInput");
    expect(node1.title).toBe("Input Node");
    expect(node1.category).toBe("Input");
    expect(node1.config).toEqual({ MaxTokens: 2000 });
    expect(node1.outputs).toEqual([{ id: 101, name: "Context", dataType: "string" }]);
    expect(node1.inputs).toEqual([]);

    // Clutter check: Ensure UI coordinates and editor states are stripped
    expect(node1.x).toBeUndefined();
    expect(node1.y).toBeUndefined();
    expect(node1.width).toBeUndefined();
    expect(node1.height).toBeUndefined();
    expect(node1.selected).toBeUndefined();
    expect(node1.processing).toBeUndefined();
    expect(node1.i18n).toBeUndefined();

    // Semantic connections
    expect(wf.connections).toHaveLength(1);
    expect(wf.connections[0]).toEqual({
      fromNodeId: 1,
      fromSocket: 101,
      fromSocketTitle: "Context",
      toNodeId: 2,
      toSocket: 201,
      toSocketTitle: "Input",
    });

    // 3. LLM Interactions verification
    expect(payload.telemetry.llmInteractions).toBeInstanceOf(Array);
    expect(payload.telemetry.llmInteractions.length).toBeGreaterThanOrEqual(1);

    for (const interaction of payload.telemetry.llmInteractions) {
      expect(interaction.id).toBeDefined();
      expect(interaction.timestamp).toBeDefined();
      expect(interaction.caller).toBeDefined();
      expect(interaction.caller.source).toBeDefined();
      expect(interaction.provider).toBeDefined();
      expect(interaction.model).toBeDefined();
      expect(interaction.response).toBeDefined();
      expect(interaction.durationMs).toBeGreaterThanOrEqual(0);
    }

    // LLM Usage summary verification
    expect(payload.telemetry.llmUsage).toBeDefined();
    expect(payload.telemetry.llmUsage.totalCalls).toBeGreaterThanOrEqual(1);

    // 4. Steps Logging verification
    expect(payload.telemetry.steps).toBeInstanceOf(Array);
    expect(payload.telemetry.steps.length).toBeGreaterThanOrEqual(2);

    // Should contain task steps and workflow node steps
    const taskSteps = payload.telemetry.steps.filter((s: { type: string }) => s.type === "task");
    const nodeSteps = payload.telemetry.steps.filter((s: { type: string }) => s.type === "workflow_node");

    expect(taskSteps.length).toBeGreaterThanOrEqual(2);
    expect(nodeSteps.length).toBeGreaterThanOrEqual(2);

    const executedNode1 = nodeSteps.find((s: { nodeId: number }) => s.nodeId === 1);
    expect(executedNode1).toBeDefined();
    expect(executedNode1.status).toBe("success");
    expect(executedNode1.output).toBe("Source data payload");

    const executedNode2 = nodeSteps.find((s: { nodeId: number }) => s.nodeId === 2);
    expect(executedNode2).toBeDefined();
    expect(executedNode2.status).toBe("success");
    expect(executedNode2.output).toBe("Transformed: Source data payload");

    // 5. Autonomous Agent Optimization Specimen: Agents and Tasks Blueprint
    expect(payload.blueprint.agents).toHaveLength(1);
    expect(payload.blueprint.agents[0]).toMatchObject({
      id: "agent-eval-1",
      name: "SummarizerAgent",
      role: "Executive Analyst",
      background: "Experienced in executive summaries and data synthesis",
      systemPrompt: "You are an executive analyst.",
      tools: [],
      provider: "OpenAI",
      model: "GPT-4o Mini",
    });

    expect(payload.blueprint.tasks).toHaveLength(2);
    expect(payload.blueprint.tasks[0]).toMatchObject({
      taskId: "task-wf-1",
      title: "Run Ingestion Workflow",
      description: "Ingest and transform source data",
      expectedOutput: "transformed string",
    });
    expect(payload.blueprint.tasks[1]).toMatchObject({
      taskId: "task-agent-2",
      title: "Generate Summary",
      description: "Analyze ingested data",
      expectedOutput: "summary report",
    });

    // Telemetry taskResults verification
    expect(payload.telemetry.taskResults["task-wf-1"]).toMatchObject({
      status: "success",
      reason: null,
    });
    expect(payload.telemetry.taskResults["task-agent-2"]).toMatchObject({
      status: "success",
      reason: null,
    });

    // 6. Diagnostics verification
    expect(payload.diagnostics).toEqual({
      hasFailures: false,
      rootCauses: [],
      impactedTasks: [],
    });

    // 7. Verify text file header contains executive summary
    const txtCall = vi.mocked(writeFile).mock.calls.find((call) =>
      String(call[0]).endsWith(".txt")
    );
    expect(txtCall).toBeDefined();
    const txtContent = String(txtCall![1]);
    expect(txtContent).toContain("WORKSPACE EXECUTION REPORT: Demo Analytics Workspace");
    expect(txtContent).toContain("Status: COMPLETED | Exit: success");
    expect(txtContent).toContain("Tasks: 2 total (2 succeeded, 0 failed, 0 blocked)");
    expect(txtContent).toContain("LLM:");

    // 7. Verify workspace_artifacts WebSocket event
    const artifactsMsg = (
      sentMessages as Array<{
        type: string;
        data: {
          workspace: string;
          artifacts: Array<{
            filename: string;
            format: string;
            downloadUrl: string;
            viewUrl: string;
          }>;
        };
      }>
    ).find((m) => m.type === "workspace_artifacts");
    expect(artifactsMsg).toBeDefined();
    expect(artifactsMsg!.data.workspace).toBe("Demo Analytics Workspace");
    expect(artifactsMsg!.data.artifacts).toHaveLength(2);

    const txtArtifact = artifactsMsg!.data.artifacts.find((a) => a.format === "text");
    expect(txtArtifact).toBeDefined();
    expect(txtArtifact!.filename).toMatch(/\.txt$/);
    expect(txtArtifact!.downloadUrl).toMatch(/^\/output\/download\/.*[?&]token=/);
    expect(txtArtifact!.viewUrl).toMatch(/^\/output\/view\/.*[?&]token=/);

    const jsonArtifact = artifactsMsg!.data.artifacts.find((a) => a.format === "json");
    expect(jsonArtifact).toBeDefined();
    expect(jsonArtifact!.filename).toMatch(/\.json$/);
    expect(jsonArtifact!.downloadUrl).toMatch(/^\/output\/download\/.*[?&]token=/);
    expect(jsonArtifact!.viewUrl).toMatch(/^\/output\/view\/.*[?&]token=/);
  });

  it("does not write JSON sidecar file when YALLMA3_OUTPUT_JSON is not enabled", async () => {
    delete process.env.YALLMA3_OUTPUT_JSON;

    const workspace: WorkspaceData = {
      id: "ws-no-json",
      name: "No Sidecar Workspace",
      description: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mainLLM: {
        provider: "OpenAI",
        model: { id: "gpt-4o", name: "GPT-4o", contextWindow: { input: 128000, output: 4096 } },
      },
      apiKey: "sk-test",
      useSavedCredentials: false,
      workflows: [],
      agents: [
        {
          id: "agent-1",
          name: "Agent 1",
          role: "Assistant",
          background: "Helper agent",
          description: "Helper",
          systemPrompt: "Helper",
          tools: [],
          llm: {
            provider: "OpenAI",
            model: { id: "gpt-4o", name: "GPT-4o", contextWindow: { input: 128000, output: 4096 } },
          },
        },
      ],
      tasks: [
        {
          id: "task-1",
          title: "Simple Task",
          description: "Test task",
          expectedOutput: "output",
          type: "specific-agent",
          executorId: "agent-1",
          position: "0",
          selected: false,
          sockets: [],
        },
      ],
      connections: [],
    };

    const consoleSpy = vi.spyOn(console, "log");

    const { ctx, sentMessages } = createMockContext();
    const agent = new MainAgentV1(workspace, ctx);
    await agent.run();

    // Verify .txt was written but NO .json
    const calls = vi.mocked(writeFile).mock.calls;
    const txtCall = calls.find((c) => String(c[0]).endsWith(".txt"));
    const jsonCall = calls.find((c) => String(c[0]).endsWith(".json"));

    expect(txtCall).toBeDefined();
    expect(jsonCall).toBeUndefined();

    // Verify workspace_artifacts event contains only 1 artifact (.txt)
    const artifactsMsg = (
      sentMessages as Array<{
        type: string;
        data: {
          artifacts: Array<{ filename: string; format: string }>;
        };
      }>
    ).find((m) => m.type === "workspace_artifacts");
    expect(artifactsMsg).toBeDefined();
    expect(artifactsMsg!.data.artifacts).toHaveLength(1);
    expect(artifactsMsg!.data.artifacts[0].format).toBe("text");

    // Verify stdio did not print verbose graph dumps
    const allLogs = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(allLogs).not.toContain("[Workspace Graph Received]");
    expect(allLogs).not.toContain("[Workflow Graph Received]");
  });

  it("applies custom outputTokenTtl and maxUses from OutputTokenManager configuration", async () => {
    const { OutputTokenManager } = await import("../../../Execution/OutputTokenManager");
    const manager = OutputTokenManager.getInstance();
    manager.setDefaultMaxUses(3);
    manager.setDefaultTtl("15m");

    const workspace: WorkspaceData = {
      id: "ws-custom-ttl",
      name: "Custom TTL Workspace",
      description: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mainLLM: {
        provider: "OpenAI",
        model: { id: "gpt-4o", name: "GPT-4o", contextWindow: { input: 128000, output: 4096 } },
      },
      apiKey: "sk-test",
      useSavedCredentials: false,
      workflows: [],
      agents: [
        {
          id: "agent-1",
          name: "Agent 1",
          role: "Worker",
          background: "Worker agent",
          description: "Worker agent",
          systemPrompt: "Worker prompt",
          tools: [],
          llm: {
            provider: "OpenAI",
            model: { id: "gpt-4o", name: "GPT-4o", contextWindow: { input: 128000, output: 4096 } },
          },
        },
      ],
      tasks: [
        {
          id: "task-1",
          title: "Simple Task",
          description: "Test task",
          expectedOutput: "output",
          type: "specific-agent",
          executorId: "agent-1",
          position: "0",
          selected: false,
          sockets: [],
        },
      ],
      connections: [],
    };

    const { ctx, sentMessages } = createMockContext();
    const agent = new MainAgentV1(workspace, ctx);
    await agent.run();

    const artifactsMsg = (
      sentMessages as Array<{
        type: string;
        data: {
          artifacts: Array<{ filename: string; format: string; downloadUrl: string }>;
        };
      }>
    ).find((m) => m.type === "workspace_artifacts");

    expect(artifactsMsg).toBeDefined();
    const artifact = artifactsMsg!.data.artifacts[0];
    const urlMatch = artifact.downloadUrl.match(/token=([a-f0-9-]+)/);
    expect(urlMatch).toBeDefined();

    const token = urlMatch![1];

    // Verify token can be consumed exactly 3 times (custom maxUses)
    expect(manager.validateAndConsumeToken(token, artifact.filename).valid).toBe(true);
    expect(manager.validateAndConsumeToken(token, artifact.filename).valid).toBe(true);
    expect(manager.validateAndConsumeToken(token, artifact.filename).valid).toBe(true);
    // 4th time fails
    expect(manager.validateAndConsumeToken(token, artifact.filename).valid).toBe(false);
  });

  it("writes sidecar with truthful 'failed' status, diagnostic root-cause, and impacted tasks on workflow failure", async () => {
    process.env.YALLMA3_OUTPUT_JSON = "true";

    const workspace: WorkspaceData = {
      id: "ws-sidecar-failure",
      name: "Failing Pipeline Workspace",
      description: "Demonstration of truthful failure recording",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mainLLM: {
        provider: "OpenAI",
        model: {
          id: "gpt-4o",
          name: "GPT-4o",
          contextWindow: { input: 128000, output: 4096 },
        },
      },
      apiKey: "sk-test",
      useSavedCredentials: false,
      workflows: [
        {
          id: "wf-fail-1",
          name: "Broken MCP Flow",
          description: "Workflow with failing MCP client node",
          nodes: [
            {
              id: 1,
              title: "MCP Client Node",
              nodeType: "WorkflowInput",
              category: "Input",
              x: 100,
              y: 100,
              width: 200,
              height: 100,
              selected: false,
              processing: false,
              sockets: [
                { id: 101, title: "Client", type: "output", nodeId: 1, dataType: "object" },
              ],
              process: async () => {
                throw new Error("SSE error: Unable to connect. Is the computer able to access the url?");
              },
            },
          ],
          connections: [],
        },
      ],
      agents: [
        {
          id: "agent-downstream",
          name: "DependentAgent",
          role: "Consumer",
          background: "Consumer agent waiting for workflow results",
          description: "Consumer agent",
          systemPrompt: "You consume upstream output.",
          tools: [],
          llm: {
            provider: "OpenAI",
            model: {
              id: "gpt-4o-mini",
              name: "GPT-4o Mini",
              contextWindow: { input: 128000, output: 4096 },
            },
          },
        },
      ],
      tasks: [
        {
          id: "task-failing-wf",
          title: "Connect to MCP Server",
          description: "Attempt connection to remote MCP server",
          expectedOutput: "MCP client instance",
          type: "workflow",
          executorId: "wf-fail-1",
          position: "0",
          selected: false,
          sockets: [
            { id: 901, title: "Out", type: "output" },
          ],
        },
        {
          id: "task-blocked-agent",
          title: "Process MCP Tools",
          description: "Downstream task dependent on task-failing-wf",
          expectedOutput: "Tool execution report",
          type: "specific-agent",
          executorId: "agent-downstream",
          position: "1",
          selected: false,
          sockets: [
            { id: 902, title: "In", type: "input" },
          ],
        },
      ],
      connections: [
        {
          fromSocket: 901,
          toSocket: 902,
        },
      ],
    };

    const { ctx, sentMessages } = createMockContext();
    const agent = new MainAgentV1(workspace, ctx);
    const results = await agent.run();

    // Final result should be omitted/undefined on failure in results map
    expect(results["__final__"]).toBeUndefined();

    // Verify .json and .txt files were written
    const calls = vi.mocked(writeFile).mock.calls;
    const jsonCall = calls.find((call) => String(call[0]).endsWith(".json"));
    const txtCall = calls.find((call) => String(call[0]).endsWith(".txt"));

    expect(jsonCall).toBeDefined();
    expect(txtCall).toBeDefined();

    // Verify JSON sidecar content
    const payload = JSON.parse(String(jsonCall![1]));
    expect(payload.meta.workspace).toBe("Failing Pipeline Workspace");
    expect(payload.meta.version).toBe("2.0.0");
    expect(payload.result.status).toBe("failed");
    expect(payload.result.exitStatus).toBe("blocked");
    expect(payload.result.statusReason).toBe("Workspace execution failed: 1 task failed, 1 blocked.");
    expect(payload.result.finalOutput).toBeNull();
    expect(payload.result.summary).toEqual({
      totalTasks: 2,
      succeededTasks: 0,
      failedTasks: 1,
      blockedTasks: 1,
    });

    expect(payload.blueprint.taskConnections).toEqual([
      { fromTask: "task-failing-wf", toTask: "task-blocked-agent" },
    ]);

    // Tasks status in telemetry.taskResults and blueprint.tasks
    expect(payload.blueprint.tasks).toHaveLength(2);
    expect(payload.telemetry.taskResults["task-failing-wf"].status).toBe("failed");
    expect(payload.telemetry.taskResults["task-failing-wf"].reason).toContain("SSE error: Unable to connect");

    expect(payload.telemetry.taskResults["task-blocked-agent"].status).toBe("blocked");

    // Diagnostics schema for autonomous optimizer agents
    expect(payload.diagnostics.hasFailures).toBe(true);
    expect(payload.diagnostics.rootCauses).toHaveLength(1);
    expect(payload.diagnostics.rootCauses[0]).toMatchObject({
      source: "workflow_node",
      taskId: "task-failing-wf",
      workflowId: "wf-fail-1",
      nodeId: 1,
      nodeTitle: "MCP Client Node",
      errorCategory: "TRANSPORT_ERROR",
      suggestedRemediation: "Verify that the external server endpoint is running and reachable from the host network.",
    });
    expect(payload.diagnostics.rootCauses[0].message).toContain("SSE error");

    expect(payload.diagnostics.impactedTasks).toHaveLength(1);
    expect(payload.diagnostics.impactedTasks[0]).toMatchObject({
      taskId: "task-blocked-agent",
      title: "Process MCP Tools",
      impact: "BLOCKED",
    });

    // Verify TXT file contains executive summary header with FAILED status and blocked annotations
    const txtContent = String(txtCall![1]);
    expect(txtContent).toContain("WORKSPACE EXECUTION REPORT: Failing Pipeline Workspace");
    expect(txtContent).toContain("Status: FAILED | Exit: blocked");
    expect(txtContent).toContain("[FAILED]");
    expect(txtContent).toContain("SSE error: Unable to connect");
    expect(txtContent).toContain("[BLOCKED]");

    // Verify WebSocket messages: WORKSPACE_FAILED emitted, NO false success
    const failedMsg = (
      sentMessages as Array<{
        type: string;
        code?: string;
        message?: string;
      }>
    ).find((m) => m.type === "error" && m.code === "WORKSPACE_FAILED");
    expect(failedMsg).toBeDefined();

    const falseSuccessMsg = (
      sentMessages as Array<{
        type: string;
        data?: { type?: string; message?: string };
      }>
    ).find(
      (m) =>
        m.type === "message" &&
        m.data?.type === "success" &&
        m.data?.message?.includes("Workspace completed successfully")
    );
    expect(falseSuccessMsg).toBeUndefined();
  });

  it("writes sidecar with 'validation_error' exitStatus and diagnostics when workspace validation fails", async () => {
    process.env.YALLMA3_OUTPUT_JSON = "true";

    // Invalid workspace missing tasks / having empty tasks
    const invalidWorkspace: WorkspaceData = {
      id: "ws-invalid-schema",
      name: "Invalid Workspace",
      description: "Invalid workspace for validation failure test",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mainLLM: {
        provider: "OpenAI",
        model: { id: "gpt-4o", name: "GPT-4o", contextWindow: { input: 128000, output: 4096 } },
      },
      apiKey: "sk-test",
      useSavedCredentials: false,
      workflows: [],
      agents: [],
      tasks: [], // empty tasks triggers validation error
      connections: [],
    };

    const { ctx, sentMessages } = createMockContext();
    const agent = new MainAgentV1(invalidWorkspace, ctx);
    const results = await agent.run();

    expect(results).toEqual({});

    // Verify .json sidecar was written with validation_error exitStatus
    const calls = vi.mocked(writeFile).mock.calls;
    const jsonCall = calls.find((call) => String(call[0]).endsWith(".json"));
    expect(jsonCall).toBeDefined();

    const payload = JSON.parse(String(jsonCall![1]));
    expect(payload.meta.workspace).toBe("Invalid Workspace");
    expect(payload.result.exitStatus).toBe("validation_error");
    expect(payload.result.status).toBe("failed");
    expect(payload.result.statusReason).toContain("Workspace Validation Failed");
    expect(payload.diagnostics.hasFailures).toBe(true);
    expect(payload.diagnostics.rootCauses[0]).toMatchObject({
      source: "task",
      errorCategory: "CONFIGURATION_ERROR",
    });
    expect(payload.diagnostics.rootCauses[0].message).toContain("Workspace must have at least one task");

    // Verify the validation failure is recorded as a failed system step in the tracer
    const validationStep = (
      payload.telemetry.steps as Array<{
        type: string;
        name: string;
        status: string;
        details?: unknown;
      }>
    ).find((step) => step.name === "Workspace validation");
    expect(validationStep).toBeDefined();
    expect(validationStep).toMatchObject({
      type: "system",
      status: "failed",
    });
    expect(String(validationStep!.details)).toContain("Workspace must have at least one task");

    // Verify error event was sent
    const errorMsg = (
      sentMessages as Array<{
        type: string;
        message?: string;
      }>
    ).find((m) => m.type === "error");
    expect(errorMsg).toBeDefined();
    expect(errorMsg!.message).toContain("Workspace must have at least one task");
  });

  it("writes sidecar with 'aborted' exitStatus when workspace execution is aborted", async () => {
    process.env.YALLMA3_OUTPUT_JSON = "true";

    const workspace: WorkspaceData = {
      id: "ws-abort-test",
      name: "Aborted Workspace",
      description: "Testing aborted exitStatus",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mainLLM: {
        provider: "OpenAI",
        model: { id: "gpt-4o", name: "GPT-4o", contextWindow: { input: 128000, output: 4096 } },
      },
      apiKey: "sk-test",
      useSavedCredentials: false,
      workflows: [],
      agents: [
        {
          id: "agent-1",
          name: "Agent 1",
          role: "Worker",
          background: "Worker agent",
          description: "Worker agent",
          systemPrompt: "Worker prompt",
          tools: [],
          llm: {
            provider: "OpenAI",
            model: { id: "gpt-4o", name: "GPT-4o", contextWindow: { input: 128000, output: 4096 } },
          },
        },
      ],
      tasks: [
        {
          id: "task-1",
          title: "Task 1",
          description: "Task to be aborted",
          expectedOutput: "output",
          type: "specific-agent",
          executorId: "agent-1",
          position: "0",
          selected: false,
          sockets: [],
        },
      ],
      connections: [],
    };

    const { ctx } = createMockContext();
    const agent = new MainAgentV1(workspace, ctx);
    // Abort before run
    await agent.abort();
    await agent.run();

    const calls = vi.mocked(writeFile).mock.calls;
    const jsonCall = calls.find((call) => String(call[0]).endsWith(".json"));
    expect(jsonCall).toBeDefined();

    const payload = JSON.parse(String(jsonCall![1]));
    expect(payload.meta.workspace).toBe("Aborted Workspace");
    expect(payload.result.exitStatus).toBe("aborted");
    expect(payload.result.status).toBe("aborted");
    // Verify blueprint preserves tasks even when execution is aborted early before layers run
    expect(payload.blueprint.tasks).toHaveLength(1);
    expect(payload.blueprint.tasks[0].taskId).toBe("task-1");
    expect(payload.blueprint.tasks[0].title).toBe("Task 1");
  });

  it("traces token consumption across LLM interactions, rolls up telemetry.llmUsage, and parses customMeta as a native object", async () => {
    process.env.YALLMA3_OUTPUT_JSON = "true";

    const workspace: WorkspaceData = {
      id: "ws-token-test",
      name: "Token Telemetry Workspace",
      description: "Testing token tracking and customMeta parsing",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      mainLLM: {
        provider: "DeepSeek",
        model: { id: "deepseek-chat", name: "DeepSeek Chat", contextWindow: { input: 64000, output: 4096 } },
      },
      apiKey: "sk-test",
      useSavedCredentials: false,
      workflows: [],
      agents: [
        {
          id: "agent-1",
          name: "Agent 1",
          role: "Analyst",
          background: "Data analyst",
          description: "Data analyst",
          systemPrompt: "Analyze data",
          tools: [],
          llm: {
            provider: "DeepSeek",
            model: { id: "deepseek-chat", name: "DeepSeek Chat", contextWindow: { input: 64000, output: 4096 } },
          },
        },
      ],
      tasks: [
        {
          id: "task-1",
          title: "Token Task",
          description: "Task to measure tokens",
          expectedOutput: "data",
          type: "specific-agent",
          executorId: "agent-1",
          position: "0",
          selected: false,
          sockets: [],
        },
      ],
      connections: [],
    };

    const { ctx } = createMockContext();
    const agent = new MainAgentV1(workspace, ctx);
    await agent.run();

    const calls = vi.mocked(writeFile).mock.calls;
    const jsonCall = calls.find(
      (call) => String(call[0]).endsWith(".json") && String(call[0]).includes("Token_Telemetry_Workspace_")
    );
    expect(jsonCall).toBeDefined();

    const payload = JSON.parse(String(jsonCall![1]));
    expect(payload.meta.workspace).toBe("Token Telemetry Workspace");
    expect(payload.meta.version).toBe("2.0.0");
    expect(payload.meta.durationMs).toBeGreaterThanOrEqual(0);

    // Verify customMeta parsed as native object
    expect(payload.meta.customMeta).toMatchObject({
      version: "2.0.0",
    });
    expect(typeof (payload.meta.customMeta as { timestamp: number }).timestamp).toBe("number");

    // Verify telemetry namespaces and exact token usage rollup
    expect(payload.telemetry).toBeDefined();
    expect(payload.telemetry.llmInteractions).toBeDefined();
    expect(payload.telemetry.llmInteractions.length).toBe(4);
    for (const interaction of payload.telemetry.llmInteractions) {
      expect(interaction.usage).toEqual({
        promptTokens: 100,
        completionTokens: 25,
        totalTokens: 125,
      });
    }

    expect(payload.telemetry.llmUsage).toEqual({
      totalCalls: 4,
      totalDurationMs: expect.any(Number),
      promptTokens: 400,
      completionTokens: 100,
      totalTokens: 500,
    });

    // Verify text report executive summary
    const txtCall = calls.find((call) => String(call[0]).endsWith(".txt") && String(call[0]).includes("Token_Telemetry_Workspace_"));
    expect(txtCall).toBeDefined();
    const txtContent = String(txtCall![1]);
    expect(txtContent).toContain("WORKSPACE EXECUTION REPORT: Token Telemetry Workspace");
    expect(txtContent).toContain("Status: COMPLETED | Exit: success");
    expect(txtContent).toContain("LLM: 4 calls | 500 tokens (400 prompt, 100 completion)");
  });
});
