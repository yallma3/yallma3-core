import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "../../../Execution/ExecutionContext";
import { TriggerExecutionContext } from "../../../Execution/ExecutionContext";
import type { WorkspaceData } from "../../../Models/Workspace";
import type { Workflow } from "../../../Models/Workflow";

vi.mock("../../../Workflow/runtime", () => ({
  executeFlowRuntime: vi.fn(),
  abortWorkflowRuns: vi.fn(() => false),
}));

vi.mock("../../../Utils/Runtime", () => ({
  createMainAgent: vi.fn(),
}));

vi.mock("../../../Trigger/ScheduledTriggerManager", () => ({
  scheduledTriggerManager: {
    getNextExecutionTime: vi.fn(() => undefined),
    setExecutionCallback: vi.fn(),
  },
}));

import { ExecutionOrchestrator } from "../../../Execution/Orchestrator";
import { executeFlowRuntime, abortWorkflowRuns } from "../../../Workflow/runtime";
import { createMainAgent } from "../../../Utils/Runtime";
import { WorkspaceRepository } from "../../../Execution/WorkspaceRepository";

function makeWorkflow(id: string): Workflow {
  return {
    id,
    name: `Workflow ${id}`,
    description: "",
    nodes: [],
    connections: [],
  };
}

function makeWorkspace(id: string): WorkspaceData {
  return {
    id,
    name: `Workspace ${id}`,
    description: "",
    apiKey: "k",
    mainLLM: {
      provider: "OpenAI",
      model: { id: "gpt-4o", name: "GPT-4o", contextWindow: { input: 1, output: 1 } },
    },
    tasks: [],
    agents: [],
    workflows: [],
    connections: [],
  } as unknown as WorkspaceData;
}

describe("ExecutionOrchestrator active-execution abort registry", () => {
  let repo: WorkspaceRepository;
  let broadcast: ReturnType<typeof vi.fn>;
  let orchestrator: ExecutionOrchestrator;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = {
      get: vi.fn((id: string) => makeWorkspace(id)),
      getCurrent: vi.fn(),
      set: vi.fn(),
      setCurrent: vi.fn(),
      getPath: vi.fn(),
    } as unknown as WorkspaceRepository;
    broadcast = vi.fn();
    orchestrator = new ExecutionOrchestrator(repo, broadcast);
  });

  it("abortWorkflow aborts an active runWorkflow ExecutionContext and cleans up on completion", async () => {
    type FlowResult = Error | { layers: number[][]; results: Record<string, unknown>; finalResult: unknown };
    let resolveFlow: ((val: FlowResult) => void) | null = null;
    vi.mocked(executeFlowRuntime).mockImplementation(
      () => new Promise<FlowResult>((resolve) => { resolveFlow = resolve; })
    );

    const ctx = new TriggerExecutionContext(broadcast);
    const runPromise = orchestrator.runWorkflow(makeWorkflow("wf-1"), ctx);

    await vi.waitFor(() => expect(executeFlowRuntime).toHaveBeenCalledTimes(1));

    expect(orchestrator.abortWorkflow("wf-1", "STOP_WF")).toBe(true);
    // Registry miss (nested runs) is covered by the runtime's run-local controllers.
    expect(abortWorkflowRuns).toHaveBeenCalledWith("wf-1", "STOP_WF");
    expect(ctx.aborted).toBe(true);
    expect(ctx.signal.reason).toBe("STOP_WF");

    resolveFlow!(new Error("Workflow aborted by user"));
    await runPromise;

    // Registry cleaned up after completion
    expect(orchestrator.abortWorkflow("wf-1")).toBe(false);
  });

  it("abortWorkspace aborts an active runWorkspace ExecutionContext and cleans up on error", async () => {
    let rejectAgent: ((err: Error) => void) | null = null;
    vi.mocked(createMainAgent).mockReturnValue({
      version: "1.0.0",
      run: vi.fn(() => new Promise<Record<string, string>>((_res, rej) => { rejectAgent = rej; })),
      abort: vi.fn(async () => {}),
    });

    const ctx = new TriggerExecutionContext(broadcast);
    const runPromise = orchestrator.runWorkspace("ws-1", ctx).catch((e) => e);

    await vi.waitFor(() => expect(createMainAgent).toHaveBeenCalledTimes(1));

    expect(orchestrator.abortWorkspace("ws-1", "STOP_WS")).toBe(true);
    expect(ctx.aborted).toBe(true);
    expect(ctx.signal.reason).toBe("STOP_WS");

    rejectAgent!(new Error("aborted"));
    await runPromise;

    expect(orchestrator.abortWorkspace("ws-1")).toBe(false);
  });

  it.each([
    ["onScheduledTrigger", (o: ExecutionOrchestrator) => o.onScheduledTrigger("ws-sched")],
    ["onWebhookTrigger", (o: ExecutionOrchestrator) => o.onWebhookTrigger("ws-hook", { a: 1 })],
    ["onTelegramTrigger", (o: ExecutionOrchestrator) => o.onTelegramTrigger("ws-tg", { update_id: 1 })],
  ])("%s registers TriggerExecutionContext so abortWorkspace cancels it", async (_label, invoke) => {
    let capturedCtx: ExecutionContext | undefined;
    let resolveAgent: ((val: Record<string, string>) => void) | null = null;

    vi.mocked(createMainAgent).mockImplementation((_data, ctx) => {
      capturedCtx = ctx;
      return {
        version: "1.0.0",
        run: vi.fn(() => new Promise<Record<string, string>>((resolve) => { resolveAgent = resolve; })),
        abort: vi.fn(async () => {}),
      };
    });

    const pending = invoke(orchestrator);
    await vi.waitFor(() => expect(capturedCtx).toBeDefined());

    const wsId = _label === "onScheduledTrigger"
      ? "ws-sched"
      : _label === "onWebhookTrigger"
        ? "ws-hook"
        : "ws-tg";

    expect(orchestrator.abortWorkspace(wsId, "TRIGGER_ABORT")).toBe(true);
    expect(capturedCtx!.aborted).toBe(true);
    expect(capturedCtx!.signal.reason).toBe("TRIGGER_ABORT");

    resolveAgent!({});
    await pending;

    expect(orchestrator.abortWorkspace(wsId)).toBe(false);
  });

  it("abortAll aborts every active workspace and workflow execution", async () => {
    type FlowResult = Error | { layers: number[][]; results: Record<string, unknown>; finalResult: unknown };
    let resolveFlow: ((val: FlowResult) => void) | null = null;
    let resolveAgent: ((val: Record<string, string>) => void) | null = null;
    vi.mocked(executeFlowRuntime).mockImplementation(
      () => new Promise<FlowResult>((resolve) => { resolveFlow = resolve; })
    );
    vi.mocked(createMainAgent).mockReturnValue({
      version: "1.0.0",
      run: vi.fn(() => new Promise<Record<string, string>>((resolve) => { resolveAgent = resolve; })),
      abort: vi.fn(async () => {}),
    });

    const wfCtx = new TriggerExecutionContext(broadcast);
    const wsCtx = new TriggerExecutionContext(broadcast);

    const p1 = orchestrator.runWorkflow(makeWorkflow("wf-all"), wfCtx);
    const p2 = orchestrator.runWorkspace("ws-all", wsCtx);

    await vi.waitFor(() => {
      expect(executeFlowRuntime).toHaveBeenCalled();
      expect(createMainAgent).toHaveBeenCalled();
    });

    orchestrator.abortAll("SIGINT");

    expect(wfCtx.aborted).toBe(true);
    expect(wfCtx.signal.reason).toBe("SIGINT");
    expect(wsCtx.aborted).toBe(true);
    expect(wsCtx.signal.reason).toBe("SIGINT");

    resolveFlow!({ layers: [], results: {}, finalResult: null });
    resolveAgent!({});
    await Promise.all([p1, p2]);
  });
});
