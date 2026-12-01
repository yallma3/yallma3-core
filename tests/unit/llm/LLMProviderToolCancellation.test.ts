import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  OpenAIProvider,
  GroqProvider,
  GeminiProvider,
  ClaudeProvider,
  DeepSeekProvider,
} from "../../../LLM/LLMProvider";
import { ExecutionTracer } from "../../../Execution/ExecutionTracer";
import { analyzeTaskCore, planAgenticTask } from "../../../Task/TaskIntrepreter";
import { assignBestFit } from "../../../Agent/Utls/MainAgentHelper";
import type { LLMProvider, LLMMessage } from "../../../Models/LLM";
import type { Task } from "../../../Models/Task";
import type { Agent } from "../../../Models/Agent";

// Mock fetch
const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

const OK_JSON = (body: unknown) => ({ ok: true, json: () => Promise.resolve(body) });

/** OpenAI/Groq/OpenRouter/DeepSeek-shaped response that requests a tool call. */
const openAIToolCallResponse = (toolName: string) =>
  OK_JSON({
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: toolName, arguments: "{}" },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });

/** OpenAI/Groq/OpenRouter/DeepSeek-shaped final text response. */
const openAIFinalResponse = (text: string) =>
  OK_JSON({
    choices: [{ message: { content: text, tool_calls: null } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });

const claudeToolCallResponse = (toolName: string) =>
  OK_JSON({
    content: [{ type: "tool_use", id: "tool_1", name: toolName, input: {} }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });

const geminiToolCallResponse = (toolName: string) =>
  OK_JSON({
    candidates: [
      { content: { parts: [{ functionCall: { name: toolName, args: {} } }] } },
    ],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
    },
  });

describe("LLMProvider tool cancellation (R2 Phase 2)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("structured tool-error formatting across providers", () => {
    it("OpenAI: formats a throwing tool as a structured tool message and continues the turn", async () => {
      const provider = new OpenAIProvider("gpt-4o", "key");
      provider.registerTools([
        {
          type: "function",
          name: "mytool",
          description: "",
          parameters: {},
          executor: () => Promise.reject(new Error("boom")),
        },
      ]);
      fetchMock
        .mockResolvedValueOnce(openAIToolCallResponse("mytool"))
        .mockResolvedValueOnce(openAIFinalResponse("done"));

      const result = await provider.generateText("hi");

      expect(result).toBe("done");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const body = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string);
      const toolMsg = body.messages.find((m: LLMMessage) => m.role === "tool");
      expect(JSON.parse(toolMsg.content as string)).toEqual({ error: "boom" });
    });

    it("Groq: no longer crashes or hangs on a throwing tool — returns error tool message", async () => {
      const provider = new GroqProvider("llama", "key");
      provider.registerTools([
        {
          type: "function",
          name: "mytool",
          description: "",
          parameters: {},
          executor: () => Promise.reject(new Error("boom")),
        },
      ]);
      fetchMock
        .mockResolvedValueOnce(openAIToolCallResponse("mytool"))
        .mockResolvedValueOnce(openAIFinalResponse("done"));

      const result = await provider.generateText("hi");

      expect(result).toBe("done");
      const body = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string);
      const toolMsg = body.messages.find((m: LLMMessage) => m.role === "tool");
      expect(JSON.parse(toolMsg.content as string)).toEqual({ error: "boom" });
    });

    it("DeepSeek: formats a throwing tool as a structured tool message and continues the turn", async () => {
      const provider = new DeepSeekProvider("deepseek-chat", "key");
      provider.registerTools([
        {
          type: "function",
          name: "mytool",
          description: "",
          parameters: {},
          executor: () => Promise.reject(new Error("boom")),
        },
      ]);
      fetchMock
        .mockResolvedValueOnce(openAIToolCallResponse("mytool"))
        .mockResolvedValueOnce(openAIFinalResponse("done"));

      const result = await provider.generateText("hi");

      expect(result).toBe("done");
      const body = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string);
      const toolMsg = body.messages.find((m: LLMMessage) => m.role === "tool");
      expect(JSON.parse(toolMsg.content as string)).toEqual({ error: "boom" });
    });

    it("Gemini: formats a throwing tool as functionResponse { error } and continues the turn", async () => {
      const provider = new GeminiProvider("gemini-pro", "key");
      provider.registerTools([
        {
          type: "function",
          name: "mytool",
          description: "",
          parameters: {},
          executor: () => Promise.reject(new Error("boom")),
        },
      ]);
      fetchMock
        .mockResolvedValueOnce(geminiToolCallResponse("mytool"))
        .mockResolvedValueOnce(
          OK_JSON({
            candidates: [{ content: { parts: [{ text: "done" }] } }],
            usageMetadata: {
              promptTokenCount: 1,
              candidatesTokenCount: 1,
              totalTokenCount: 2,
            },
          })
        );

      const result = await provider.generateText("hi");

      expect(result).toBe("done");
      const body = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string);
      const toolResultMsg = body.contents.find((c: { parts: Array<{ text?: string }> }) =>
        String(c.parts[0]?.text ?? "").startsWith("Tool results:")
      );
      expect(toolResultMsg.parts[0].text).toContain('"error":"boom"');
    });
  });

  describe("deadlocked tools and user abort", () => {
    it("Claude: terminates promptly when a signal-deaf hanging tool is aborted mid-execution, without issuing new LLM requests", async () => {
      const provider = new ClaudeProvider("claude-x", "key");
      provider.registerTools([
        {
          type: "function",
          name: "mytool",
          description: "",
          parameters: {},
          // Deadlocked: never settles and ignores the AbortSignal entirely.
          executor: () => new Promise(() => {}),
        },
      ]);
      fetchMock.mockResolvedValueOnce(claudeToolCallResponse("mytool"));

      const controller = new AbortController();
      const pending = provider.generateText("hi", controller.signal);
      setTimeout(() => controller.abort(new Error("USER_ABORTED")), 10);

      await expect(pending).rejects.toThrow("USER_ABORTED");
      // No second LLM request may be issued after the abort.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("rejects immediately and issues no LLM request when the signal is already aborted", async () => {
      const provider = new OpenAIProvider("gpt-4o", "key");
      const controller = new AbortController();
      controller.abort(new Error("USER_ABORTED"));

      await expect(provider.generateText("hi", controller.signal)).rejects.toThrow(
        "USER_ABORTED"
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("AbortSignal forwarding into provider HTTP requests", () => {
    it("forwards the signal as fetch init.signal (OpenAI)", async () => {
      const provider = new OpenAIProvider("gpt-4o", "key");
      fetchMock.mockResolvedValueOnce(openAIFinalResponse("hi"));
      const controller = new AbortController();

      await provider.generateText("hello", controller.signal);

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.openai.com/v1/chat/completions",
        expect.objectContaining({ signal: controller.signal })
      );
    });

    it("forwards the signal as fetch init.signal (Claude)", async () => {
      const provider = new ClaudeProvider("claude-x", "key");
      fetchMock.mockResolvedValue(
        OK_JSON({ content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1, output_tokens: 1 } })
      );
      const controller = new AbortController();

      await provider.generateText("hello", controller.signal);

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.anthropic.com/v1/messages",
        expect.objectContaining({ signal: controller.signal })
      );
    });

    it("forwards the signal as fetch init.signal (Gemini)", async () => {
      const provider = new GeminiProvider("gemini-pro", "key");
      fetchMock.mockResolvedValue(
        OK_JSON({
          candidates: [{ content: { parts: [{ text: "hi" }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        })
      );
      const controller = new AbortController();

      await provider.generateText("hello", controller.signal);

      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("generativelanguage.googleapis.com"),
        expect.objectContaining({ signal: controller.signal })
      );
    });
  });

  describe("ExecutionTracer.wrapLLM signal forwarding (precondition)", () => {
    it("forwards signal to the wrapped provider's generateText", async () => {
      const tracer = new ExecutionTracer();
      const mockProvider: LLMProvider = {
        supportsTools: false,
        registerTools: vi.fn(),
        generateText: vi.fn().mockResolvedValue("ok"),
      };
      const wrapped = tracer.wrapLLM(mockProvider, {
        source: "main_agent",
        action: "analyze_task_core",
      });
      const controller = new AbortController();

      await wrapped.generateText("p", controller.signal);

      expect(mockProvider.generateText).toHaveBeenCalledWith("p", controller.signal);
    });

    it("forwards signal to the wrapped provider's callLLM", async () => {
      const tracer = new ExecutionTracer();
      const mockProvider: LLMProvider = {
        supportsTools: false,
        registerTools: vi.fn(),
        generateText: vi.fn().mockResolvedValue("ok"),
        callLLM: vi.fn().mockResolvedValue({ content: "x", toolCalls: null }),
      };
      const wrapped = tracer.wrapLLM(mockProvider, {
        source: "main_agent",
        action: "plan_task",
      });
      const controller = new AbortController();
      const messages: LLMMessage[] = [{ role: "user", content: "hi" }];

      await wrapped.callLLM!(messages, controller.signal);

      expect(mockProvider.callLLM).toHaveBeenCalledWith(messages, controller.signal);
    });
  });

  describe("side-path LLM calls honor and forward signal", () => {
    const task = {
      id: "t1",
      title: "Do thing",
      description: "desc",
      expectedOutput: "out",
    } as unknown as Task;

    const agent = {
      id: "a1",
      name: "Agent One",
      role: "Helper",
      background: "bg",
      objective: "obj",
      capabilities: "caps",
      tools: [],
    } as unknown as Agent;

    it("analyzeTaskCore forwards signal to llm.generateText", async () => {
      const llm: LLMProvider = {
        supportsTools: false,
        registerTools: vi.fn(),
        generateText: vi
          .fn()
          .mockResolvedValue(
            JSON.stringify({
              taskId: "t1",
              intent: "x",
              classification: "simple",
              needsDecomposition: false,
              userInput: null,
            })
          ),
      };
      const controller = new AbortController();

      await analyzeTaskCore(llm, task, "ctx", controller.signal);

      expect(llm.generateText).toHaveBeenCalledWith(
        expect.any(String),
        controller.signal
      );
    });

    it("planAgenticTask forwards signal to llm.generateText", async () => {
      const llm: LLMProvider = {
        supportsTools: false,
        registerTools: vi.fn(),
        generateText: vi
          .fn()
          .mockResolvedValue(
            JSON.stringify([
              { id: "step1", action: "a", rationale: "r", expectedOutput: "o" },
            ])
          ),
      };
      const controller = new AbortController();

      await planAgenticTask(
        llm,
        {
          taskId: "t1",
          intent: "x",
          classification: "simple",
          needsDecomposition: false,
          userInput: null,
        },
        task,
        "ctx",
        controller.signal
      );

      expect(llm.generateText).toHaveBeenCalledWith(
        expect.any(String),
        controller.signal
      );
    });

    it("assignBestFit forwards signal to every llm.generateText call", async () => {
      const combined = JSON.stringify({
        typicalInput: "in",
        assumedCapabilities: "caps",
        typicalOutput: "out",
        type: "agent",
        id: "a1",
        name: "Agent One",
        confidence: 95,
        reasoning: "best",
      });
      const llm: LLMProvider = {
        supportsTools: false,
        registerTools: vi.fn(),
        generateText: vi.fn().mockResolvedValue(combined),
      };
      const controller = new AbortController();

      const result = await assignBestFit(
        llm,
        task,
        [],
        [agent],
        controller.signal
      );

      expect(result?.id).toBe("a1");
      expect(llm.generateText).toHaveBeenCalled();
      for (const call of (llm.generateText as ReturnType<typeof vi.fn>).mock.calls) {
        expect(call[1]).toBe(controller.signal);
      }
    });
  });
});
