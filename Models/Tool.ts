

export type Tool = {
  id?: string;
  type: "function" | "workflow" | "mcp" | "basic" | "McpClient";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type ToolCall = {
  id: string;
  name: string;
  input: Record<string, unknown>;
};

export interface LLMSpecTool {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  executor?: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown> | unknown; // optional actual function with cancellation support
}

/**
 * AC3 (plan_261204): outcome of a single tool call within one `generateText`, recorded at the
 * `executeToolWithCancellation` choke point in every provider. Used to detect missing/failed
 * required tool results before accepting agent output (no silent fabrication).
 */
export interface ToolCallRecord {
  callId: string;
  toolName: string;
  /** executor succeeded AND not `mcpIsError` AND result serializable. */
  success: boolean;
  error?: string;
  /** a registered tool with this name + executor existed. */
  toolFound: boolean;
  /** `JSON.stringify(result)` did not throw. */
  resultSerializable?: boolean;
  /** MCP result `{ isError: true }`. */
  mcpIsError?: boolean;
  source: "executor" | "not_found" | "timeout" | "aborted" | "mcp_isError";
  at: number;
}

export interface ToolExecutor {
  execute(toolName: string, args: Record<string, unknown>): Promise<unknown>;
}

export class ToolHandler implements ToolExecutor {
  private registry = new Map<
    string,
    (input: Record<string, unknown>) => Promise<unknown>
  >();

  register(name: string, fn: (input: Record<string, unknown>) => Promise<unknown>) {
    this.registry.set(name, fn);
  }

  async execute(toolName: string, input: Record<string, unknown>) {
    const fn = this.registry.get(toolName);
    if (!fn) throw new Error(`No tool registered with name ${toolName}`);
    return fn(input);
  }
}
