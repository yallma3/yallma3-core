import type { LLMSpecTool, ToolCall } from "../Models/Tool";
import type { LLMMessage } from "../Models/LLM";

export interface ToolExecutionOptions {
  timeoutMs?: number;
  parentSignal?: AbortSignal;
}

export interface ToolExecutionResult {
  success: boolean;
  result?: unknown;
  error?: string;
  durationMs?: number;
}

/**
 * Centralized tool execution pipeline enforcing timeouts, resource cleanup,
 * cooperative cancellation via AbortSignal, and normalized error boundaries.
 */
export async function executeToolWithCancellation(
  tool: LLMSpecTool | undefined,
  call: ToolCall,
  optionsOrTimeout: ToolExecutionOptions | number = 30000,
  fallbackSignal?: AbortSignal
): Promise<ToolExecutionResult> {
  const timeoutMs =
    typeof optionsOrTimeout === "number"
      ? optionsOrTimeout
      : optionsOrTimeout?.timeoutMs ?? 30000;

  const parentSignal =
    typeof optionsOrTimeout === "number"
      ? fallbackSignal
      : optionsOrTimeout?.parentSignal ?? fallbackSignal;

  const startTime = Date.now();

  // Fast path: already aborted
  if (parentSignal?.aborted) {
    return {
      success: false,
      error: "Tool execution aborted by user",
      durationMs: 0,
    };
  }

  // Guard: tool missing or has no executor
  if (!tool?.executor) {
    return {
      success: false,
      error: `Tool ${call.name} not found or has no executor`,
      durationMs: 0,
    };
  }

  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Tool execution timeout (${Math.round(timeoutMs / 1000)}s exceeded)`));
  }, timeoutMs);

  let onParentAbort: (() => void) | undefined;
  if (parentSignal) {
    onParentAbort = () => {
      controller.abort(parentSignal.reason || new Error("Tool execution aborted by user"));
    };
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  // Race the executor against the abort: even a signal-deaf, deadlocked executor
  // cannot hold the pipeline hostage — abort wins and the caller gets a
  // structured error instead of a hang.
  const abortPromise = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => {
        reject(
          controller.signal.reason instanceof Error
            ? controller.signal.reason
            : new Error("Tool execution aborted")
        );
      },
      { once: true }
    );
  });

  try {
    const result = await Promise.race([
      tool.executor(call.input, controller.signal),
      abortPromise,
    ]);
    return {
      success: true,
      result,
      durationMs: Date.now() - startTime,
    };
  } catch (err) {
    const durationMs = Date.now() - startTime;

    if (timedOut) {
      return {
        success: false,
        error: `Tool execution timeout (${Math.round(timeoutMs / 1000)}s exceeded)`,
        durationMs,
      };
    }

    if (parentSignal?.aborted) {
      return {
        success: false,
        error: "Tool execution aborted by user",
        durationMs,
      };
    }

    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      durationMs,
    };
  } finally {
    clearTimeout(timer);
    if (parentSignal && onParentAbort) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

/**
 * Formats a normalized ToolExecutionResult into OpenAI / Ollama / DeepSeek tool message shape.
 */
export function formatOpenAIToolMessage(callId: string, outcome: ToolExecutionResult): LLMMessage {
  let content: string;
  if (outcome.success) {
    try {
      content = JSON.stringify(outcome.result);
    } catch (err) {
      content = JSON.stringify({ error: `Tool result serialization failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  } else {
    content = JSON.stringify({ error: outcome.error });
  }

  return {
    role: "tool",
    tool_call_id: callId,
    content,
  };
}

/**
 * Formats a normalized ToolExecutionResult into Claude tool_result content item.
 */
export function formatClaudeToolResult(
  callId: string,
  outcome: ToolExecutionResult
): { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean } {
  let content: string;
  let isError = !outcome.success;
  if (outcome.success) {
    try {
      content = JSON.stringify(outcome.result);
    } catch (err) {
      content = JSON.stringify({ error: `Tool result serialization failed: ${err instanceof Error ? err.message : String(err)}` });
      isError = true;
    }
  } else {
    content = JSON.stringify({ error: outcome.error });
  }

  return {
    type: "tool_result",
    tool_use_id: callId,
    content,
    is_error: isError,
  };
}

/**
 * Formats a normalized ToolExecutionResult into Gemini / Groq functionResponse shape.
 */
export function formatGeminiFunctionResponse(
  toolName: string,
  outcome: ToolExecutionResult
): { functionResponse: { name: string; response: unknown } } {
  const response = outcome.success
    ? outcome.result
    : { error: outcome.error };

  return {
    functionResponse: {
      name: toolName,
      response,
    },
  };
}
