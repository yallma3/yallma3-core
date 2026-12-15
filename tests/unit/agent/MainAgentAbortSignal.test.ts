import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import type { ExecutionContext } from "../../../Execution/ExecutionContext";
import type { WorkspaceData } from "../../../Models/Workspace";
import type { Agent } from "../../../Models/Agent";
import type { Task, CoreTaskAnalysis } from "../../../Models/Task";
import type { MainAgent } from "../../../Agent/Main/MainAgent";

// ── Module mocks (mirror tests/unit/agent/MainAgentV1.test.ts) ────────────────

vi.mock("../../../LLM/LLMRunner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../LLM/LLMRunner")>();
  return { ...actual, getLLMProvider: vi.fn(), testLLMHealth: vi.fn(), runLLM: vi.fn() };
});
vi.mock("../../../Task/TaskGraph", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../Task/TaskGraph")>();
  return { ...actual, getTaskExecutionOrderWithContext: vi.fn() };
});
vi.mock("../../../Task/TaskIntrepreter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../Task/TaskIntrepreter")>();
  return { ...actual, analyzeTaskCore: vi.fn(), planAgenticTask: vi.fn() };
});
vi.mock("../../../Agent/Utls/MainAgentHelper", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../Agent/Utls/MainAgentHelper")>();
  return { ...actual, assignBestFit: vi.fn() };
});
vi.mock("../../../Agent/Validation/WorkspaceValidator", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../../Agent/Validation/WorkspaceValidator")
  >();
  return { ...actual, validateWorkspace: vi.fn(() => ({ valid: true })) };
});
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  return { ...actual, mkdir: vi.fn().mockResolvedValue(undefined), writeFile: vi.fn().mockResolvedValue(undefined) };
});
vi.mock("../../../Memory/AgentMemoryStore", () => ({
  FileAgentMemoryStore: class {
    recordOutcome = vi.fn();
  },
}));
vi.mock("../../../Utils/Runtime", () => ({
  createMainAgent: vi.fn(),
}));

import { MainAgentV1 } from "../../../Agent/Main/Versions/MainAgentV1";
import { Yallma3GenOneAgentRuntime } from "../../../Agent/Agent";
import { testLLMHealth, getLLMProvider } from "../../../LLM/LLMRunner";
import { getTaskExecutionOrderWithContext } from "../../../Task/TaskGraph";
import { analyzeTaskCore, planAgenticTask } from "../../../Task/TaskIntrepreter";
import { assignBestFit } from "../../../Agent/Utls/MainAgentHelper";
import { createMainAgent } from "../../../Utils/Runtime";
import { setupWebSocketServer, abortActiveExecution } from "../../../Websocket/socket";

// ── Fixtures ─────────────────────────────────────────────────────────────────

function makeContext() {
  const send = vi.fn(async () => {});
  const abortController = new AbortController();
  const ctx: ExecutionContext = {
    requestId: "req-phase4",
    get signal() { return abortController.signal; },
    get aborted() { return abortController.signal.aborted; },
    abort: (reason?: unknown) => {
      if (!abortController.signal.aborted) abortController.abort(reason);
    },
    onAbort: (handler: () => void) => {
      abortController.signal.addEventListener("abort", handler, { once: true });
      return () => abortController.signal.removeEventListener("abort", handler);
    },
    send,
    onMessage: vi.fn(),
    onClose: vi.fn(() => () => {}),
    broadcast: vi.fn(),
  };
  return { ctx, send };
}

const agentFixture = {
  id: "agent-1",
  name: "Agent One",
  role: "Tester",
  background: "bg",
  objective: "obj",
  capabilities: "caps",
  tools: [],
  maxIterations: 1,
} as unknown as Agent;

const taskFixture: Task = {
  id: "task-agent",
  title: "Agent Task",
  type: "agentic",
  description: "Do the thing",
  systemPrompt: "",
  assignedAgent: null,
  executorId: null,
  role: "test",
  expectedOutput: "output",
} as unknown as Task;

const workspace: WorkspaceData = {
  id: "ws-phase4",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  name: "Phase4",
  description: "d",
  mainLLM: {
    provider: "OpenAI",
    model: {
      id: "gpt-4o",
      name: "GPT-4o",
      contextWindow: { input: 4096, output: 4096 },
    },
  },
  apiKey: "test-key",
  useSavedCredentials: false,
  tasks: [taskFixture],
  connections: [],
  agents: [agentFixture],
  workflows: [],
} as WorkspaceData;

const ACCEPTED_REVIEW = JSON.stringify({ task_completion_status: "complete" });
const VALID_ANALYSIS: CoreTaskAnalysis = {
  taskId: "task-agent",
  intent: "do it",
  classification: "simple",
  needsDecomposition: false,
  userInput: null,
};

function makeProvider(): ReturnType<typeof getLLMProvider> & {
  generateText: ReturnType<typeof vi.fn>;
} {
  return {
    supportsTools: true,
    registerTools: vi.fn(),
    generateText: vi.fn(),
  } as unknown as ReturnType<typeof getLLMProvider> & {
    generateText: ReturnType<typeof vi.fn>;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(testLLMHealth).mockResolvedValue({ ok: true });
  vi.mocked(getLLMProvider).mockReturnValue(makeProvider());
  vi.mocked(getTaskExecutionOrderWithContext).mockReturnValue([
    { taskId: "task-agent", context: [] },
  ] as never);
  vi.mocked(analyzeTaskCore).mockResolvedValue(VALID_ANALYSIS);
  vi.mocked(planAgenticTask).mockResolvedValue([]);
  vi.mocked(assignBestFit).mockResolvedValue({
    type: "agent",
    id: "agent-1",
    name: "Agent One",
    confidence: 95,
    reasoning: "best",
  } as never);
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe("Yallma3GenOneAgentRuntime — setAbortSignal", () => {
  const runtimeSetup = () => {
    const provider = makeProvider();
    vi.mocked(getLLMProvider).mockReturnValue(provider);
    const runtime = new Yallma3GenOneAgentRuntime(
      agentFixture,
      taskFixture,
      "ctx",
      [],
      makeContext().ctx,
      "test-key",
      workspace.mainLLM,
      ""
    );
    return { provider, runtime };
  };

  it("forwards the abort signal into generateText and rejects in-flight work when aborted", async () => {
    const { provider, runtime } = runtimeSetup();
    const controller = new AbortController();
    let captured: AbortSignal | undefined;

    provider.generateText.mockImplementation(
      (_prompt: string, signal?: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          captured = signal;
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason),
            { once: true }
          );
        })
    );

    runtime.setAbortSignal(controller.signal);
    const pending = runtime.run();

    await vi.waitFor(() => expect(captured).toBeDefined());
    expect(captured).toBe(controller.signal);
    expect(captured!.aborted).toBe(false);

    controller.abort(new Error("USER_ABORTED"));
    await expect(pending).rejects.toThrow("USER_ABORTED");
    expect(captured!.aborted).toBe(true);
  });

  it("passes undefined when no signal was set (backward compatible)", async () => {
    const { provider, runtime } = runtimeSetup();
    provider.generateText
      .mockResolvedValueOnce("output")
      .mockResolvedValueOnce(ACCEPTED_REVIEW);

    const result = await runtime.run();

    expect(result.status).toBe("completed");
    expect(provider.generateText.mock.calls[0]![1]).toBeUndefined();
  });

  it("aborts between agent output and review LLM calls via abortSignal", async () => {
    const { provider, runtime } = runtimeSetup();
    const controller = new AbortController();

    provider.generateText.mockImplementationOnce(async () => {
      controller.abort(new Error("USER_ABORTED"));
      return "draft output";
    });

    runtime.setAbortSignal(controller.signal);
    await expect(runtime.run()).rejects.toThrow("Agent execution aborted");
    expect(provider.generateText).toHaveBeenCalledTimes(1);
  });
});

describe("MainAgentV1 — abort() wiring end-to-end", () => {
  it("abort(reason) aborts the exact signal the runtime passed to generateText", async () => {
    const provider = makeProvider();
    vi.mocked(getLLMProvider).mockReturnValue(provider);
    provider.generateText
      .mockResolvedValueOnce("task output")
      .mockResolvedValueOnce(ACCEPTED_REVIEW);

    const { ctx, send } = makeContext();
    const agent = new MainAgentV1(workspace, ctx);
    await agent.run();

    // The runtime handed its signal to the LLM call.
    expect(provider.generateText).toHaveBeenCalled();
    const signal = provider.generateText.mock.calls[0]![1] as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);

    await agent.abort("STOPPED");

    expect(signal.aborted).toBe(true);
    expect(signal.reason).toEqual(new Error("STOPPED"));
    // Existing abort side effects preserved.
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("Execution aborted by user"),
      })
    );
  });

  it("abort() without a reason defaults to USER_ABORTED", async () => {
    const provider = makeProvider();
    vi.mocked(getLLMProvider).mockReturnValue(provider);
    provider.generateText
      .mockResolvedValueOnce("task output")
      .mockResolvedValueOnce(ACCEPTED_REVIEW);

    const { ctx } = makeContext();
    const agent = new MainAgentV1(workspace, ctx);
    await agent.run();

    const signal = provider.generateText.mock.calls[0]![1] as AbortSignal;
    await agent.abort();

    expect(signal.aborted).toBe(true);
    expect(signal.reason).toEqual(new Error("USER_ABORTED"));
  });
});

describe("MainAgentV1 — abort during planning/assignment cancels the in-flight LLM call", () => {
  it("cancels in-flight task analysis (analyzeTaskCore receives the signal)", async () => {
    let captured: AbortSignal | undefined;
    vi.mocked(analyzeTaskCore).mockImplementation(
      (_llm, _task, _context, signal) =>
        new Promise<CoreTaskAnalysis>((_resolve, reject) => {
          captured = signal;
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason),
            { once: true }
          );
        })
    );

    const { ctx } = makeContext();
    const agent = new MainAgentV1(workspace, ctx);
    const pending = agent.run().catch(() => undefined);

    await vi.waitFor(() => expect(captured).toBeDefined());
    await agent.abort("STOPPED");
    await pending;

    expect(captured).toBeInstanceOf(AbortSignal);
    expect(captured!.aborted).toBe(true);
    expect(captured!.reason).toEqual(new Error("STOPPED"));
  });

  it("cancels in-flight plan creation (planAgenticTask receives the signal)", async () => {
    let captured: AbortSignal | undefined;
    vi.mocked(planAgenticTask).mockImplementation(
      (_llm, _analysis, _task, _context, signal) =>
        new Promise<never>((_resolve, reject) => {
          captured = signal;
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason),
            { once: true }
          );
        })
    );

    const { ctx } = makeContext();
    const agent = new MainAgentV1(workspace, ctx);
    const pending = agent.run().catch(() => undefined);

    await vi.waitFor(() => expect(captured).toBeDefined());
    await agent.abort("STOPPED");
    await pending;

    expect(captured!.aborted).toBe(true);
    expect(captured!.reason).toEqual(new Error("STOPPED"));
  });

  it("cancels in-flight executor assignment (assignBestFit receives the signal)", async () => {
    let captured: AbortSignal | undefined;
    vi.mocked(assignBestFit).mockImplementation(
      (_llm, _task, _workflows, _agents, signal) =>
        new Promise<never>((_resolve, reject) => {
          captured = signal;
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason),
            { once: true }
          );
        })
    );

    const { ctx } = makeContext();
    const agent = new MainAgentV1(workspace, ctx);
    const pending = agent.run().catch(() => undefined);

    await vi.waitFor(() => expect(captured).toBeDefined());
    await agent.abort("STOPPED");
    await pending;

    expect(captured!.aborted).toBe(true);
    expect(captured!.reason).toEqual(new Error("STOPPED"));
  });
});

describe("WebSocket dispatch & abortActiveExecution", () => {
  type Handler = (raw: unknown) => void | Promise<void>;
  function makeFakeWs() {
    const handlers: Record<string, Handler> = {};
    const sent: Array<Record<string, unknown>> = [];
    return {
      on: (event: string, cb: Handler) => {
        handlers[event] = cb;
      },
      send: (payload: string) => {
        sent.push(JSON.parse(payload) as Record<string, unknown>);
      },
      readyState: 1,
      handlers,
      sent,
    };
  }

  let message: Handler;
  let ws: ReturnType<typeof makeFakeWs>;
  let fakeAgent: { run: ReturnType<typeof vi.fn>; abort: ReturnType<typeof vi.fn> };

  beforeAll(() => {
    const fakeWss = { on: vi.fn() };
    setupWebSocketServer(fakeWss as never);
    const connection = fakeWss.on.mock.calls.find((c) => c[0] === "connection")!;
    const handler = connection[1] as (ws: unknown, req: unknown) => void;
    ws = makeFakeWs();
    handler(ws, { headers: {}, socket: { remoteAddress: "127.0.0.1" } });
    message = ws.handlers["message"]!;
  });

  beforeEach(() => {
    let resolveRun: (() => void) | null = null;
    const runPromise = new Promise((resolve) => { resolveRun = resolve as () => void; });
    fakeAgent = {
      run: vi.fn().mockReturnValue(runPromise),
      abort: vi.fn().mockImplementation(() => { resolveRun?.(); return Promise.resolve(); }),
    };
    vi.mocked(createMainAgent).mockReturnValue({
      version: "1.0.0",
      run: fakeAgent.run,
      abort: fakeAgent.abort,
    } as unknown as MainAgent);
  });

  it("abort_workspace dispatch cleanly triggers abort() and replies workspace_aborted", async () => {
    void message(
      JSON.stringify({ type: "run_workspace", requestId: "r1", data: { id: "ws" } })
    );
    await vi.waitFor(() => expect(createMainAgent).toHaveBeenCalled());

    await message(
      JSON.stringify({ type: "abort_workspace", requestId: "r2" })
    );

    expect(fakeAgent.abort).toHaveBeenCalled();
    expect(ws.sent).toContainEqual(
      expect.objectContaining({
        type: "workspace_aborted",
        requestId: "r2",
      })
    );
  });

  it("abortActiveExecution(reason) terminates the active workspace workload", async () => {
    void message(
      JSON.stringify({ type: "run_workspace", requestId: "r3", data: { id: "ws" } })
    );
    await vi.waitFor(() => expect(createMainAgent).toHaveBeenCalled());

    abortActiveExecution("SIGINT");

    expect(fakeAgent.abort).toHaveBeenCalledWith("SIGINT");
  });

  it("abortActiveExecution is a no-op when no workspace run is active", () => {
    expect(() => abortActiveExecution("SIGTERM")).not.toThrow();
  });
});
