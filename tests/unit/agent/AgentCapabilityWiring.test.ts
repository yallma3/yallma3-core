/**
 * Gap #7 — plan_260620_agent_capability_memory Phase 4 Step 3 (:71)
 * On successful task completion, `memoryStore.addCapabilities(hashAgent(agent), tags)`
 * must be called in production; not called on rejected/blocked/errored outcomes;
 * best-effort (never breaks recordOutcome or the task result); tag source = task.type.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Agent } from "../../../Models/Agent";
import type { Task, AgentStep } from "../../../Models/Task";
import type { LLMProvider } from "../../../Models/LLM";
import type { ExecutionContext } from "../../../Execution/ExecutionContext";

vi.mock("../../../LLM/LLMRunner", () => ({
  getLLMProvider: vi.fn(),
  getAvailableLLMs: vi.fn(() => []),
  testLLMHealth: vi.fn(),
}));
vi.mock("../../../Agent/Utls/McpUtils", () => ({ closeMcpConnections: vi.fn() }));
vi.mock("../../../Agent/Utls/ToolCallingHelper", () => ({ toolExecutorAttacher: vi.fn() }));

import { Yallma3GenOneAgentRuntime, deriveCapabilityTags } from "../../../Agent/Agent";
import { getLLMProvider } from "../../../LLM/LLMRunner";
import { toolExecutorAttacher } from "../../../Agent/Utls/ToolCallingHelper";
import { closeMcpConnections } from "../../../Agent/Utls/McpUtils";
import { FileAgentMemoryStore } from "../../../Memory/AgentMemoryStore";
import { hashAgent } from "../../../Memory/AgentHasher";
import type { MockedFunction } from "vitest";

const REVIEW_COMPLETE = JSON.stringify({
  valid: true, complete: true, accuracy: true, clarity: true, overall_score: 100,
  feedback: { strengths: "", weaknesses: "", missing_elements: "", improvement_suggestions: "" },
  task_completion_status: "complete",
});
const REVIEW_NEEDS_REVISION = JSON.stringify({
  valid: true, complete: false, accuracy: true, clarity: true, overall_score: 50,
  feedback: { strengths: "", weaknesses: "", missing_elements: "", improvement_suggestions: "" },
  task_completion_status: "needs_revision",
});
const FINAL_ACCEPT = JSON.stringify({ accept: true, reason: "ok", next_action: "deliver" });
const FINAL_REJECT = JSON.stringify({ accept: false, reason: "no", next_action: "revise" });

function makeAgent(): Agent {
  return {
    id: "a", name: "A", role: "r", objective: "", background: "", capabilities: "", apiKey: "k",
    llm: { provider: "OpenAI" as const, model: { name: "m", id: "m", contextWindow: { input: 1, output: 1 } } },
    tools: [],
  };
}
function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "t", title: "T", description: "d", expectedOutput: "o", type: "agent",
    executorId: "e", position: "0", selected: false, sockets: [], ...overrides,
  };
}
function makeCtx(): ExecutionContext {
  const ac = new AbortController();
  return {
    get signal() { return ac.signal; },
    get aborted() { return ac.signal.aborted; },
    abort: (r?: unknown) => { if (!ac.signal.aborted) ac.abort(r); },
    onAbort: (h: () => void) => { ac.signal.addEventListener("abort", h, { once: true }); return () => ac.signal.removeEventListener("abort", h); },
    send: vi.fn(), onMessage: vi.fn(), onClose: vi.fn(() => () => {}), broadcast: vi.fn(),
  } as unknown as ExecutionContext;
}

const plan: AgentStep[] = [{ id: "1", action: "Step 1", rationale: "r", expectedOutput: "o" }];

let mockLLM: LLMProvider;
let mockAgent: Agent;
let mockTask: Task;
let mockCtx: ExecutionContext;
let addCapabilitiesSpy: ReturnType<typeof vi.spyOn>;
let recordOutcomeSpy: ReturnType<typeof vi.spyOn>;

function newRuntime(taskOverrides: Partial<Task> = {}) {
  mockTask = makeTask(taskOverrides);
  return new Yallma3GenOneAgentRuntime(mockAgent, mockTask, "ctx", plan, mockCtx);
}

beforeEach(() => {
  mockLLM = { generateText: vi.fn(), supportsTools: true, registerTools: vi.fn() } as unknown as LLMProvider;
  mockAgent = makeAgent();
  mockCtx = makeCtx();
  vi.mocked(getLLMProvider as MockedFunction<typeof getLLMProvider>).mockReturnValue(mockLLM as never);
  vi.mocked(toolExecutorAttacher).mockResolvedValue([]);
  vi.mocked(closeMcpConnections).mockResolvedValue(undefined);
  addCapabilitiesSpy = vi.spyOn(FileAgentMemoryStore.prototype, "addCapabilities").mockImplementation(() => {});
  recordOutcomeSpy = vi.spyOn(FileAgentMemoryStore.prototype, "recordOutcome").mockImplementation(() => {});
});

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

// ── pure helper ──────────────────────────────────────────────────────────────
describe("deriveCapabilityTags", () => {
  it("returns [normalized task.type] when discernible", () => {
    expect(deriveCapabilityTags(makeTask({ type: "Agent" }))).toEqual(["agent"]);
    expect(deriveCapabilityTags(makeTask({ type: "  Specific-Agent  " }))).toEqual(["specific-agent"]);
  });
  it("returns [] when task.type empty / missing / non-string", () => {
    expect(deriveCapabilityTags(makeTask({ type: "" }))).toEqual([]);
    expect(deriveCapabilityTags(makeTask({ type: "   " }))).toEqual([]);
    expect(deriveCapabilityTags(makeTask({ type: undefined as unknown as string }))).toEqual([]);
    expect(deriveCapabilityTags(makeTask({ type: null as unknown as string }))).toEqual([]);
    expect(deriveCapabilityTags(makeTask({ type: 5 as unknown as string }))).toEqual([]);
    expect(deriveCapabilityTags({} as Task)).toEqual([]);
  });
});

// ── production wiring ────────────────────────────────────────────────────────
describe("Yallma3GenOneAgentRuntime — addCapabilities wiring (gap #7)", () => {
  it("accepted===true (reviewer complete) → addCapabilities called once with (hashAgent(agent), [task.type]); recordOutcome(agent,true)", async () => {
    const gen = vi.mocked(mockLLM.generateText);
    gen.mockResolvedValueOnce("OUTPUT").mockResolvedValueOnce(REVIEW_COMPLETE);

    const res = await newRuntime({ type: "Agent" }).run();

    expect(res.accepted).toBe(true);
    expect(addCapabilitiesSpy).toHaveBeenCalledTimes(1);
    expect(addCapabilitiesSpy).toHaveBeenCalledWith(hashAgent(mockAgent), ["agent"]);
    expect(recordOutcomeSpy).toHaveBeenCalledWith(mockAgent, true);
    // ordering: recordOutcome before addCapabilities
    expect(recordOutcomeSpy.mock.invocationCallOrder[0]!).toBeLessThan(addCapabilitiesSpy.mock.invocationCallOrder[0]!);
  });

  it("accepted===true (final-check accept) → addCapabilities called once", async () => {
    const gen = vi.mocked(mockLLM.generateText);
    gen.mockResolvedValueOnce("OUTPUT").mockResolvedValueOnce(REVIEW_NEEDS_REVISION).mockResolvedValueOnce(FINAL_ACCEPT);

    const res = await newRuntime().run();

    expect(res.accepted).toBe(true);
    expect(addCapabilitiesSpy).toHaveBeenCalledTimes(1);
    expect(addCapabilitiesSpy).toHaveBeenCalledWith(hashAgent(mockAgent), ["agent"]);
  });

  it("empty task.type on success → addCapabilities NOT called (no-op []); recordOutcome(agent,true) still called", async () => {
    const gen = vi.mocked(mockLLM.generateText);
    gen.mockResolvedValueOnce("OUTPUT").mockResolvedValueOnce(REVIEW_COMPLETE);

    const res = await newRuntime({ type: "" }).run();

    expect(res.accepted).toBe(true);
    expect(addCapabilitiesSpy).not.toHaveBeenCalled();
    expect(recordOutcomeSpy).toHaveBeenCalledWith(mockAgent, true);
  });

  it("accepted===false (push-back) → addCapabilities NOT called; recordOutcome(agent,false)", async () => {
    const gen = vi.mocked(mockLLM.generateText);
    // maxIterations=1 → one iteration; review needs revision + final reject → pushed_back
    gen.mockResolvedValueOnce("OUTPUT").mockResolvedValueOnce(REVIEW_NEEDS_REVISION).mockResolvedValueOnce(FINAL_REJECT);

    const res = await newRuntime().run();

    expect(res.accepted).toBe(false);
    expect(res.status).toBe("pushed_back");
    expect(addCapabilitiesSpy).not.toHaveBeenCalled();
    expect(recordOutcomeSpy).toHaveBeenCalledWith(mockAgent, false);
  });

  it("exception → addCapabilities NOT called; recordOutcome(agent,false); rethrows", async () => {
    vi.mocked(mockLLM.generateText).mockRejectedValueOnce(new Error("boom"));

    await expect(newRuntime().run()).rejects.toThrow("boom");
    expect(addCapabilitiesSpy).not.toHaveBeenCalled();
    expect(recordOutcomeSpy).toHaveBeenCalledWith(mockAgent, false);
  });

  it("addCapabilities throwing → swallowed; recordOutcome still called; run() resolves accepted=true", async () => {
    addCapabilitiesSpy.mockImplementation(() => { throw new Error("store boom"); });
    const gen = vi.mocked(mockLLM.generateText);
    gen.mockResolvedValueOnce("OUTPUT").mockResolvedValueOnce(REVIEW_COMPLETE);

    const res = await newRuntime().run();

    expect(res.accepted).toBe(true);
    expect(addCapabilitiesSpy).toHaveBeenCalledTimes(1);
    expect(recordOutcomeSpy).toHaveBeenCalledWith(mockAgent, true);
  });
});
