# ADR: R2 Tool-Execution Cooperative Cancellation and Resource Cleanup

- **Date**: 2026-11-29
- **Status**: Accepted
- **Context**:
  Tool execution during agent reasoning loops currently suffers from uncollected timer handles, zombie processes, and divergent provider behavior:
  1. `OpenAIProvider`, `DeepSeekProvider`, and `OllamaProvider` use `Promise.race([tool.executor(input), timeoutPromise])` against a 30s timer. When the timer fires, the promise rejects and an error is sent to the LLM, but the underlying tool execution continues in the background without being cancelled. If the tool is performing an HTTP request, spawning a child process, or executing a nested workflow, sockets and processes remain active indefinitely.
  2. `ClaudeProvider`, `GeminiProvider`, `GroqProvider`, and `OpenRouterProvider` contain no timeout protection or error boundary in `executeTools()`. A hanging tool freezes the entire agent turn indefinitely.
  3. `setTimeout` handles are uncleaned on successful tool runs, leaking event loop handles.
  4. `LLMSpecTool.executor` does not accept an `AbortSignal`, providing no cooperative cancellation channel for tool implementations (such as MCP SDK `client.callTool()` or workflow `requestStop()`).

- **Decision**:
  1. **Architectural Separation (LLM API Wrapper vs. Tool Execution Pipeline)**:
     Maintain a strict decoupling between:
     - **LLM Wrapper (`LLMRunner` / `callLLM`)**: Responsible solely for remote AI model communication, HTTP payload serialization, model health probes, token counting, and node-to-main fallback.
     - **Tool Execution Pipeline (`ToolExecutionHelper` / `executeToolWithCancellation`)**: Responsible for executing local functions, MCP tool processes, and sub-workflows. Enforces timeouts, lifecycle resource cleanup, error boundaries, and cooperative cancellation.
     The LLM loop drives the tool pipeline in a parent-child relationship without the provider classes knowing internal tool implementation details.
  2. **Centralized Tool Execution Runner**: Introduce a shared `executeToolWithCancellation()` helper in `LLM/ToolExecutionHelper.ts` that acts as the single modular entry point for all tool executions across all 7 LLM providers.
  3. **`AbortSignal` Protocol**: Extend `LLMSpecTool.executor` in `Models/Tool.ts` to accept `(args: Record<string, unknown>, signal?: AbortSignal)`.
  4. **Guaranteed Timer Cleanup**: Wrap execution in `try ... finally { clearTimeout(timer); }` to guarantee no dangling timer handles exist on success, error, or timeout.
  5. **Cooperative Cancellation Integration**:
     - MCP Tools: In `Agent/Utls/ToolCallingHelper.ts` and `Agent/Utls/McpUtils.ts`, pass `signal` into `@modelcontextprotocol/sdk` (`client.callTool({ tool, input }, undefined, { signal })`).
     - Workflow Tools: In `Agent/Utls/ToolCallingHelper.ts`, register a listener on `signal` to trigger `requestStop(workflowId)` so child workflow graphs abort immediately.
  6. **Uniform Provider Dispatch**: Refactor `executeTools()` in all 7 LLM providers (`OpenAI`, `Claude`, `Gemini`, `Groq`, `OpenRouter`, `Ollama`, `DeepSeek`) to delegate to the centralized runner, ensuring uniform timeout, error reporting, and crash prevention across all providers.
  7. **Modular Extensibility Guarantee**: Centralizing tool execution into `ToolExecutionHelper` provides a single interceptor point where future features (e.g., per-tool dynamic timeouts, automatic transient retries, execution telemetry/tracing, and argument validation) can be plugged in modularly without touching provider classes or tool definitions.

- **Consequences**:
  - Positive: Complete elimination of zombie processes, hanging sockets, and event loop timer leaks during tool execution.
  - Positive: Eliminates the bug where 4 LLM providers hang indefinitely on slow/deadlocked tools.
  - Positive: DRY consolidation of 7 divergent copies of `executeTools()` into a single well-tested helper.
  - Positive: Full backward compatibility; `signal?: AbortSignal` is optional so existing synchronous or non-signal-aware executors continue to function.
  - Neutral: Tool executors must inspect or forward `signal` to benefit from cooperative cancellation.

- **Rejected Alternatives**:
  - *Option B (Tool Attachment Wrapper)*: Rejected because it leaves `Claude`, `Gemini`, `Groq`, and `OpenRouter` vulnerable to unhandled exceptions and causes competing timers in the remaining 3 providers.
  - *Option C (BaseLLMProvider Class Hierarchy)*: Rejected as over-engineered; introduces unnecessary inheritance coupling across 7 distinct LLM transport implementations.
