---
purpose: "Explore architectural design options for R2 Tool-Execution Cancellation"
agent: "Antigravity"
llm: "Gemini 3.8 Flash"
date: "261129"
ticket: "R2-tool-execution-cancellation"
---

# Design Options: R2 Tool-Execution Cancellation

## 1. Context & Baseline Analysis

### Problem Statement
Currently, tool execution initiated by LLM providers during agent reasoning loops suffers from inconsistent timeout enforcement, uncollected timer handles, and uncancelled background execution:
1. **Uncancelled Execution (Zombie Tools)**: In `OpenAIProvider`, `DeepSeekProvider`, and `OllamaProvider`, timeout is implemented via `Promise.race([tool.executor(input), timeoutPromise])`. When the 30-second timer fires, the promise is rejected and an error is sent to the LLM, but the underlying tool executor continues executing in the background. If the tool is performing an HTTP call, an MCP subprocess task, or running a nested workflow, sockets and child processes remain active.
2. **Missing Timeout in Providers**: In `ClaudeProvider`, `GeminiProvider`, `GroqProvider`, and `OpenRouterProvider`, `executeTools()` contains no timeout protection and no try/catch wrapper at all (`await tool.executor(call.input)`). A hanging tool call will freeze the agent turn indefinitely.
3. **Timer Leakage**: Providers using `setTimeout` in `Promise.race` do not clear timeout handles when the executor resolves quickly, keeping node/bun event loop handles alive unnecessarily.
4. **No Cancellation Protocol**: `LLMSpecTool.executor` in `Models/Tool.ts` only accepts `(args: Record<string, unknown>) => Promise<unknown> | unknown`, providing no standard `AbortSignal` channel for tool implementations to detect cancellation.

### Baseline (Current State)
- **Contracts**:
  - `Models/Tool.ts`:
    ```typescript
    export interface LLMSpecTool {
      type: "function";
      name: string;
      description: string;
      parameters: Record<string, unknown>;
      executor?: (args: Record<string, unknown>) => Promise<unknown> | unknown;
    }
    ```
  - `LLM/LLMProvider.ts`: All 7 providers implement duplicate, divergent `executeTools()` methods.
  - `Agent/Utls/ToolCallingHelper.ts`: `executeMcpTool` and `workflowExecutor` wrap tools for execution, but neither receives or handles `AbortSignal`.
  - `Workflow/runtime.ts`: Exposes `requestStop(workflowId)` for cancelling workflows, but it is not hooked into tool execution.
  - `Utils/Mcp.ts` & `@modelcontextprotocol/sdk`: `client.callTool()` natively supports `{ signal?: AbortSignal, timeout?: number }`, but is currently called with a static 300s timeout and no signal.

### Design Goal (Target State)
1. **Active Cancellation**: When a tool call exceeds its timeout (default: 30s) or when an overarching abort occurs, execution must be actively cancelled via `AbortSignal`, aborting active fetch/stream connections, killing MCP subprocesses/HTTP requests, and calling `requestStop(workflowId)` for workflow tools.
2. **Unified & Consistent**: All 7 LLM providers (`OpenAI`, `Claude`, `Gemini`, `Groq`, `OpenRouter`, `Ollama`, `DeepSeek`) must enforce identical timeout, cancellation, error formatting, and timer cleanup behavior.
3. **Structured Reporting**: When a tool times out or fails, a structured error message (`Tool execution timeout (30s exceeded)`) must be returned to the LLM tool conversation turn rather than crashing the runtime.

---

## 2. Scope, Constraints & Design Parameters

### Scope
- **In Scope**:
  - `Models/Tool.ts`: Update `LLMSpecTool.executor` signature to accept `(args, signal?: AbortSignal)`.
  - `LLM/LLMProvider.ts`: Normalize and centralize tool execution and timeout logic across all 7 providers.
  - `Agent/Utls/ToolCallingHelper.ts` & `Agent/Utls/McpUtils.ts`: Wire `signal` into `executeMcpTool` and `workflowExecutor`.
  - `Utils/Mcp.ts` / `Utils/McpHttpClient.ts` / `Utils/McpStdioClient.ts`: Propagate `signal` into MCP client tool calls.
- **Out of Scope**:
  - Changing external MCP server internal implementations.
  - Changing workflow node internals (beyond triggering `requestStop`).

### Agreed Constraints
- Must remain 100% backward-compatible with any existing synchronous or non-signal-aware tool executors (`signal?: AbortSignal` must be optional).
- Must work within Node.js / Bun runtime standards without external cancellation libraries (using native `AbortController` and `AbortSignal`).
- Tool timeout remains 30,000ms by default.

### Key Design Parameters
1. **Architectural Cohesion & DRY**: Eliminating 7-way code duplication across LLM providers.
2. **Cancellation Thoroughness**: True cooperative cancellation down to OS processes, HTTP fetch requests, and nested workflows.
3. **Simplicity & Blast Radius**: Minimizing intrusive changes while maximizing reliability.
4. **Observability & Diagnostics**: Clear logging when a tool is aborted due to timeout vs user cancellation.

---

## 3. Options Specification

### Option A: Centralized Tool Runner (`executeToolWithTimeout`) with Optional Parent Signal Propagation

#### Approach
1. Update `LLMSpecTool` signature in `Models/Tool.ts`:
   ```typescript
   export interface LLMSpecTool {
     type: "function";
     name: string;
     description: string;
     parameters: Record<string, unknown>;
     executor?: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown> | unknown;
   }
   ```
2. Create a shared helper function in `LLM/ToolExecutionHelper.ts` (or within `LLM/LLMProvider.ts`):
   ```typescript
   export async function executeToolWithCancellation(
     tool: LLMSpecTool,
     call: ToolCall,
     timeoutMs: number = 30000,
     parentSignal?: AbortSignal
   ): Promise<{ success: boolean; result: unknown }> { ... }
   ```
   - Instantiates an `AbortController`.
   - Sets a timer that calls `controller.abort(new Error("TOOL_TIMEOUT"))` and cleans up via `try...finally { clearTimeout(timer); }`.
   - If `parentSignal` is provided, links it via `parentSignal.addEventListener("abort", ...)`.
   - Passes `controller.signal` to `tool.executor(call.input, controller.signal)`.
3. In `Agent/Utls/ToolCallingHelper.ts`:
   - `executeMcpTool(serverName, toolName, args, signal)`: passes `signal` to `client.callTool({ tool: toolName, input: args }, signal)`.
   - `workflowTool.executor(args, signal)`: registers `signal?.addEventListener("abort", () => requestStop(workflowId))`.
4. In all 7 providers in `LLM/LLMProvider.ts`:
   - Replace the divergent inline loops with calls to the shared runner, mapping the structured result into each provider's expected message format (e.g. OpenAI/Ollama `role: "tool"`, Claude `type: "tool_result"`, Gemini `functionResponse`).

- **Pros**:
  - **Clean Architectural Separation**: Keeps remote LLM API calls (`LLMRunner` / `callLLM`) cleanly decoupled from local tool execution (`ToolExecutionHelper`), connected solely via parent-child delegation and a shared `AbortSignal`.
  - **Modular Extensibility**: Centralizing tool dispatch enables plugging in future capabilities (custom per-tool timeouts, automatic transient retries, tracing/diagnostics, argument validation) in a single middleware layer without touching any LLM provider.
  - **Eliminates Duplication**: Consolidates 7 divergent implementations into one rigorously tested runner.
  - **Zero Leakage**: Guarantees `clearTimeout` on all paths (success, error, or timeout).
  - **True Cooperative Cancellation**: Propagates cancellation directly into MCP SDK (`client.callTool(..., { signal })`) and workflows (`requestStop`).
  - **Dual Abort Support**: Handles both local 30s execution timeout and global workspace/agent cancellation if parent signal is wired.
- **Cons**:
  - Requires updating all 7 provider classes to delegate to the new helper.
- **Fit**: Perfect fit with the current provider hierarchy and native web standard APIs.
- **Impact**: `Models/Tool.ts`, `LLM/LLMProvider.ts`, `Agent/Utls/ToolCallingHelper.ts`, `Agent/Utls/McpUtils.ts`, `Utils/Mcp.ts`.

---

### Option B: Tool-Level Wrapper Pattern (`wrapWithTimeout`) at Attachment Time

#### Approach
1. Do not touch `LLMProvider.ts` or its 7 provider classes. Keep each provider calling `tool.executor(call.input)`.
2. Update `toolExecutorAttacher()` in `Agent/Utls/ToolCallingHelper.ts` to wrap every attached tool's `executor` in a higher-order function:
   ```typescript
   function withCancellation(executor: ToolExecutorFn, timeoutMs = 30000): ToolExecutorFn {
     return async (args) => {
       const controller = new AbortController();
       const timer = setTimeout(() => controller.abort(new Error("TOOL_TIMEOUT")), timeoutMs);
       try {
         return await executor(args, controller.signal);
       } finally {
         clearTimeout(timer);
       }
     };
   }
   ```
3. Wire `controller.signal` into `executeMcpTool` and `workflowExecutor`.

- **Pros**:
  - **Zero Provider Changes**: `LLMProvider.ts` is untouched; providers simply invoke `await tool.executor(...)`.
  - **Extremely Low Blast Radius**: Confined almost entirely to `Agent/Utls/ToolCallingHelper.ts`.
- **Cons**:
  - **Incomplete Fix**: Does not fix the 4 providers (`Claude`, `Gemini`, `Groq`, `OpenRouter`) lacking try/catch in `executeTools()`. If an executor throws on timeout, those providers will still crash instead of reporting `{ error: ... }` to the LLM.
  - **Duplicate Timeouts**: In `OpenAIProvider`, `DeepSeekProvider`, and `OllamaProvider`, the existing `Promise.race` (30s) would still remain, leading to competing timers.
  - Cannot easily accept an overarching workspace abort signal from the LLM turn.
- **Fit**: Medium. Clean at the attacher level, but leaves the provider layer inconsistent and fragile.
- **Impact**: `Models/Tool.ts`, `Agent/Utls/ToolCallingHelper.ts`, `Agent/Utls/McpUtils.ts`.

---

### Option C: Provider Base Class (`BaseLLMProvider`) Inheritance with Integrated Tool Dispatcher

#### Approach
1. Introduce an abstract `BaseLLMProvider` class from which `OpenAIProvider`, `ClaudeProvider`, `GeminiProvider`, etc., inherit.
2. Implement `executeTools()` once on `BaseLLMProvider` with full `AbortController` lifecycle management, parameterizing only the provider-specific message serialization via an abstract method `formatToolMessage(toolCall, result, isError)`.
3. Wire cancellation signals to MCP and Workflow executors.

- **Pros**:
  - High OOP architectural purity; eliminates repeated class scaffolding across providers.
  - Enforces uniform tool handling and message framing.
- **Cons**:
  - **Over-engineered for R2**: Refactoring 7 mature provider classes into an inheritance hierarchy introduces unnecessary regression risk across API payload formats.
  - Heavier blast radius than required to solve the cancellation problem.
- **Fit**: Moderate to poor; the project currently favors compositional helpers (like `accumulateUsage`, `parseOpenAIUsage`) over deep class inheritance.
- **Impact**: Major refactor across all provider classes in `LLM/LLMProvider.ts`.

---

## 4. Evaluation of Options

| Criterion | Weight | Option A (Centralized Helper) | Option B (Attachment Wrapper) | Option C (Base Class Hierarchy) |
|---|---|---|---|---|
| **Technical Feasibility** | 25% | **5/5** (Clean, native standard APIs) | **4/5** (Leaves provider crashes unhandled) | **4/5** (High refactoring overhead) |
| **Design Parameters Fit** | 25% | **5/5** (Solves timeout, cleanup, signal, and consistency) | **3/5** (Doesn't fix provider divergence or timer leak) | **4/5** (Solves problem but adds hierarchy) |
| **Keeping Things Simple** | 10% | **4/5** (Single helper function, straightforward) | **5/5** (Smallest lines touched) | **2/5** (Heavy OO inheritance restructuring) |
| **Reduce Dependencies** | 10% | **5/5** (Native Web APIs: `AbortController`, `AbortSignal`) | **5/5** (Native Web APIs) | **5/5** (Native Web APIs) |
| **Software Design Best Practices** | 10% | **5/5** (DRY, explicit resource lifecycle, composition) | **3/5** (Leaves known bugs in 4 providers) | **4/5** (Clean OOP but higher coupling) |
| **Effort / Cost to Implement** | 10% | **4/5** (Moderate: helper + provider dispatch) | **5/5** (Low effort) | **2/5** (High effort, risk of regression) |
| **Risks and Side Effects** | 10% | **5/5** (Low risk, clear unit test boundaries) | **2/5** (Unhandled timeout rejections in 4 providers) | **3/5** (Potential regression across 7 LLM transports) |
| **Weighted Total** | 100% | **4.75 / 5.0** | **3.85 / 5.0** | **3.65 / 5.0** |

---

## 5. Recommendation

### Recommended: **Option A (Centralized Tool Execution Helper with Signal Propagation)**

#### Rationale:
1. **Fixes the Root Vulnerability Everywhere**: Option A is the only approach that fixes the critical bug where `Claude`, `Gemini`, `Groq`, and `OpenRouter` completely lack timeout and try/catch protection, while simultaneously eliminating zombie processes in `OpenAI`, `DeepSeek`, and `Ollama`.
2. **True Cancellation**: By passing `signal?: AbortSignal` into `LLMSpecTool.executor`, MCP tool calls can pass the signal directly to `@modelcontextprotocol/sdk` (`client.callTool(..., { signal })`), and workflow tools can trigger `requestStop(workflowId)`.
3. **No Zombie Timers**: Using a disciplined `try ... finally { clearTimeout(timer); }` pattern guarantees no dangling event loop handles.
4. **Follows Core Codebase Conventions**: Matches the functional helper pattern already established in `LLMProvider.ts` (`parseOpenAIUsage`, `accumulateUsage`).


---

## Selected Option

- **Option**: Option A — Centralized Tool Execution Runner with `AbortSignal` Propagation and Resource Cleanup
- **Selected By**: Antigravity (Gemini 3.8 Flash)
- **Timestamp**: 2026-11-29T21:47:10+02:00
- **User**: assem
- **Rationale**: Cleanly eliminates 7-way duplicated and divergent `executeTools()` implementations across providers, guarantees timer cleanup (`clearTimeout` in `finally`) to avoid event loop leakage, resolves crash and unhandled hang vulnerabilities in `ClaudeProvider`, `GeminiProvider`, `GroqProvider`, and `OpenRouterProvider`, and provides true cooperative cancellation to MCP processes and workflows via standard `AbortSignal`.
- **Reference**: `.agents/design-options/design-options_261129_tool_execution_cancellation.md`
- **Spec Update Plan**:
  - `product.md`: Update R2 status and acceptance criteria to document cooperative cancellation and timer/resource cleanup guarantees.
  - `system_llm.md`: Document `executeToolWithCancellation()` contract, `LLMSpecTool.executor` signature update with `signal?: AbortSignal`, timer lifecycle (`clearTimeout` in finally), and unified error formatting across all 7 LLM providers.
  - `system_agent.md`: Document tool executor attachment updates in `ToolCallingHelper.ts` connecting `signal` to `client.callTool()` in MCP clients and `requestStop(workflowId)` in workflow execution.
  - `spec-index.json`: Update spec index tracking for R2 tool execution cancellation.
