---
purpose: "Plan implementation of R2 Tool-Execution Cancellation with AbortSignal propagation and resource cleanup"
agent: "Antigravity"
llm: "Gemini 3.8 Flash"
date: "261129"
design_option_ref: ".agents/design-options/design-options_261129_tool_execution_cancellation.md"
---

# Plan: R2 Tool-Execution Cancellation

## Context
- **Related specs**:
  - [product.md](file:///home/assem/work/yaLLMa3/yallma3-core/.agents/specs/product.md) (R2 — Tool-execution cancellation)
  - [system_llm.md](file:///home/assem/work/yaLLMa3/yallma3-core/.agents/specs/system_llm.md) (LLM Providers & Tool Calling)
  - [system_agent.md](file:///home/assem/work/yaLLMa3/yallma3-core/.agents/specs/system_agent.md) (Agent Runtime & Tool Attacher)
  - [system_workflow.md](file:///home/assem/work/yaLLMa3/yallma3-core/.agents/specs/system_workflow.md) (Workflow runtime & requestStop)
  - [adr_261129_tool_execution_cancellation.md](file:///home/assem/work/yaLLMa3/yallma3-core/.agents/research/adr_261129_tool_execution_cancellation.md)
  - [design-options_261129_tool_execution_cancellation.md](file:///home/assem/work/yaLLMa3/yallma3-core/.agents/design-options/design-options_261129_tool_execution_cancellation.md)
- **Design decision**: Selected Option A — Centralized Tool Execution Runner with `AbortSignal` Propagation and Resource Cleanup.
- **Architectural Boundary**: Maintain clear separation between the **LLM API Wrapper** (`LLMRunner` / `callLLM`, handling AI model HTTP communication, health probes, and model fallbacks) and the **Tool Execution Pipeline** (`ToolExecutionHelper` / `executeToolWithCancellation`, handling local code execution, timeouts, MCP subprocesses, and nested workflows). The two layers interact strictly via a parent-child delegation protocol coordinated by a unified `AbortSignal`.
- **Scope**:
  - *In scope*:
    - Update `LLMSpecTool` signature in `Models/Tool.ts` to accept optional `signal?: AbortSignal`.
    - Create centralized `executeToolWithCancellation()` helper with per-tool 30s timeout, dual-signal linking (`parentSignal` + timeout), and guaranteed `clearTimeout` in `finally`.
    - Refactor all 7 LLM providers (`OpenAIProvider`, `ClaudeProvider`, `GeminiProvider`, `GroqProvider`, `OpenRouterProvider`, `OllamaProvider`, `DeepSeekProvider`) in `LLM/LLMProvider.ts` to use the centralized runner.
    - Wire `signal` into `Agent/Utls/ToolCallingHelper.ts` and `Agent/Utls/McpUtils.ts` (`executeMcpTool` and `workflowExecutor`).
    - Connect WebSocket user abort and OS termination signals (`SIGINT` / `SIGTERM`) via `MainAgentV1`'s `AbortController` and `index.ts` cleanup into `AgentRuntime` and `generateText()`.
    - Unit and integration tests covering timeout cancellation, user abort, MCP signal propagation, workflow `requestStop()`, and timer cleanup.
  - *Out of scope*:
    - Modifying external MCP server implementations.
    - Changing client-side WebSocket protocols or message types.

## Acceptance Criteria
- [ ] `LLMSpecTool.executor` accepts `(args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown> | unknown`.
- [ ] Centralized helper `executeToolWithCancellation()` enforces 30,000ms timeout, passes `AbortSignal` to executor, and always clears timer handles in `finally`.
- [ ] If a tool times out, execution is actively aborted via `signal`, and a structured error `{ error: "Tool execution timeout (30s exceeded)" }` is returned to the LLM turn without crashing the process.
- [ ] All 7 LLM providers (`OpenAI`, `Claude`, `Gemini`, `Groq`, `OpenRouter`, `Ollama`, `DeepSeek`) exhibit identical timeout and error-handling behavior; `Claude`, `Gemini`, `Groq`, and `OpenRouter` no longer hang indefinitely on deadlocked tools.
- [ ] MCP tool executions pass `signal` into `@modelcontextprotocol/sdk` (`client.callTool(..., { signal })`).
- [ ] Workflow tool executions register `signal.addEventListener("abort", () => requestStop(workflowId))`.
- [ ] When a WebSocket client sends `{ type: "abort_workspace" }` OR when the engine receives OS signals (`SIGINT` / `SIGTERM`), `MainAgentV1`'s `AbortController` fires and open MCP connections close, immediately terminating active tool calls, subprocesses, and LLM requests (<50ms).
- [ ] Full regression suite passes with zero new type or lint errors.

---

## Assumptions & Tradeoffs
- **Assumptions**: The runtime environment (Node.js 20+ / Bun) supports `AbortController` and `AbortSignal`.
- **Tradeoffs**: Using a shared functional runner in the LLM layer rather than an abstract base class keeps changes compositional, avoids refactoring provider transport mechanics, and minimizes regression risk.

---

## Phases

### Phase 1: Contract & Centralized Tool Execution Runner
- **Goal**: Extend the tool executor contract to accept `AbortSignal` and implement a unified, thoroughly tested tool execution helper with automatic timeout and timer cleanup.
- **Risk**: Low
- **Complexity**: Low
- **Tasks**:
  - [ ] Update `Models/Tool.ts`: add `signal?: AbortSignal` to `LLMSpecTool.executor`.
  - [ ] Create `LLM/ToolExecutionHelper.ts` with `executeToolWithCancellation(tool, call, timeoutMs = 30000, parentSignal?)`.
  - [ ] Implement `AbortSignal.any([parentSignal, timeoutSignal])` (or manual event linking fallback) and guaranteed `clearTimeout(timer)` in `finally`.
  - [ ] Return `{ success: boolean; result: unknown }` with structured error handling.
- **Test Planning**:
  - Create `tests/unit/llm/ToolExecutionHelper.test.ts`:
    - Fast tool succeeds and clears timer handle immediately.
    - Tool taking >30s is aborted with `signal.aborted === true` and returns timeout error.
    - Parent signal aborts ongoing tool execution immediately before 30s timeout.
    - Tool throwing error is caught and formatted without crashing.
    - Non-signal-aware tool function runs normally without error.
- **Verification Gate**: `npm run lint && npx vitest run tests/unit/llm/ToolExecutionHelper.test.ts`
- **Spec updates**: `system_llm.md`

### Phase 2: Refactor All 7 LLM Providers in `LLMProvider.ts`
- **Goal**: Eliminate divergent `executeTools()` implementations across all providers by standardizing on `executeToolWithCancellation()`.
- **Risk**: Low
- **Complexity**: Medium
- **Tasks**:
  - [ ] Update `OpenAIProvider.executeTools()` to delegate to `executeToolWithCancellation()`.
  - [ ] Update `ClaudeProvider.executeTools()` to delegate to helper, adding missing timeout & try/catch.
  - [ ] Update `GeminiProvider.executeTools()` to delegate to helper, adding missing timeout & try/catch.
  - [ ] Update `GroqProvider.executeTools()` to delegate to helper, adding missing timeout & try/catch.
  - [ ] Update `OpenRouterProvider.executeTools()` to delegate to helper, adding missing timeout & try/catch.
  - [ ] Update `OllamaProvider.executeTools()` to delegate to helper.
  - [ ] Update `DeepSeekProvider.executeTools()` to delegate to helper.
  - [ ] Thread optional `signal?: AbortSignal` through `generateText(prompt: string, signal?: AbortSignal)` and pass it as `parentSignal` to `executeTools`.
- **Test Planning**:
  - Create `tests/unit/llm/LLMProviderToolCancellation.test.ts`:
    - Test `ClaudeProvider` terminates and returns error response when tool hangs.
    - Test `OpenAIProvider`, `GeminiProvider`, and `GroqProvider` format tool responses correctly after timeout/error.
    - Test `generateText(prompt, parentSignal)` aborts immediately when `parentSignal` is aborted.
- **Verification Gate**: `npm run lint && npx vitest run tests/unit/llm/`
- **Spec updates**: `system_llm.md`

### Phase 3: Wire Cooperative Cancellation to MCP and Workflow Tool Executors
- **Goal**: Propagate `signal` from tool executor into MCP client calls and nested workflow execution.
- **Risk**: Low
- **Complexity**: Low
- **Tasks**:
  - [ ] Update `Agent/Utls/ToolCallingHelper.ts`:
    - In `mcpTool` executor: pass `signal` into `executeMcpTool(serverName, toolName, args, signal)`.
    - In `workflowTool` executor: register `signal?.addEventListener("abort", () => requestStop(workflowID), { once: true })`.
  - [ ] Update `Agent/Utls/McpUtils.ts`:
    - In `executeMcpTool`: pass `signal` into `client.callTool({ tool: toolName, input: args }, signal)`.
  - [ ] Update `Utils/McpHttpClient.ts` & `Utils/McpStdioClient.ts` if needed to accept and forward `signal` to `client.callTool(..., { signal, timeout: 30000 })`.
- **Test Planning**:
  - Create `tests/unit/agent/ToolCancellationPropagation.test.ts`:
    - Verify MCP tool executor forwards `AbortSignal` to MCP client.
    - Verify workflow tool executor triggers `requestStop(workflowId)` when signal aborts.
- **Verification Gate**: `npm run lint && npx vitest run tests/unit/agent/ToolCancellationPropagation.test.ts`
- **Spec updates**: `system_agent.md`, `system_workflow.md`

### Phase 4: Wire WebSocket & OS Signals (SIGINT/SIGTERM) into `MainAgentV1`, `AgentRuntime` & Server Lifecycle
- **Goal**: Enable end-to-end cancellation from both incoming WebSocket `"abort_workspace"` messages and operating system termination signals (`SIGINT` / `SIGTERM`) down to running tools and LLM queries.
- **Risk**: Low
- **Complexity**: Medium
- **Tasks**:
  - [ ] In `Agent/Main/Versions/MainAgentV1.ts`:
    - Add `private abortController = new AbortController()`.
    - In `abort(reason?: string)`: invoke `this.abortController.abort(new Error(reason || "USER_ABORTED"))` in addition to `this.aborted = true`.
    - Pass `this.abortController.signal` to `Yallma3GenOneAgentRuntime`.
  - [ ] In `Agent/Agent.ts` (`Yallma3GenOneAgentRuntime`):
    - Add `setAbortSignal(signal: AbortSignal)` method or parameter.
    - Forward `signal` into `this.llm.generateText(prompt, this.abortSignal)`.
  - [ ] In `Websocket/socket.ts`:
    - Export `abortActiveExecution(reason?: string): void` allowing server lifecycle to abort active workspace runs.
  - [ ] In `index.ts`:
    - In `cleanup(signal: string)`: invoke `abortActiveExecution(signal)` and `await closeMcpConnections()` before `server.close()`, ensuring running tools, subprocesses, and MCP connections terminate immediately on `SIGINT` (Ctrl+C) and `SIGTERM` (container stop).
- **Test Planning**:
  - Create `tests/unit/agent/MainAgentAbortSignal.test.ts`:
    - Call `agent.run()`, simulate tool execution, invoke `agent.abort()`, verify tool receives signal and aborts immediately.
    - Verify WebSocket dispatch in `Websocket/socket.ts` cleanly triggers `abort()` and returns `"workspace_aborted"`.
    - Verify `abortActiveExecution()` terminates active workspace workloads and permits graceful server shutdown.
- **Verification Gate**: `npm run lint && npx vitest run tests/unit/agent/`
- **Spec updates**: `system_agent.md`, `system_websocket.md`, `system_entry.md`

### Phase 5: Regression Suite, Spec Synchronization & Indexing
- **Goal**: Verify full test suite passes, ensure zero lint/type regressions, and update documentation and spec index per Spec Update Plan.
- **Risk**: Low
- **Complexity**: Low
- **Tasks**:
  - [ ] Update `.agents/specs/product.md` marking R2 as completed.
  - [ ] Update `.agents/specs/system_llm.md`, `system_agent.md`, `system_workflow.md`, `system_websocket.md`.
  - [ ] Update `.agents/specs/spec-index.json`.
  - [ ] Run full project test suite (`bun run test`) and typecheck.
- **Verification Gate**: `npm run lint && bunx tsc --noEmit (no new errors) && bun run test`
- **Spec updates**: `product.md`, `system_llm.md`, `system_agent.md`, `system_workflow.md`, `system_websocket.md`, `spec-index.json`

---

## Risks & Mitigations
- **Risk**: Divergent error message formats between LLM providers when tool fails or times out.
  - *Mitigation*: The centralized helper returns a normalized `{ error: string }` object stringified consistently as JSON across all providers.
- **Risk**: Event listener memory leak on `signal` if listeners are attached repeatedly.
  - *Mitigation*: Use `{ once: true }` and remove event listeners in `finally` blocks when promises resolve.

## Dependencies
- Native Node.js 20+ / Bun `AbortController` and `AbortSignal`.
- `@modelcontextprotocol/sdk` client `callTool` options support.
