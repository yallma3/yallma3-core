import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ExecutionContext } from "../../../Execution/ExecutionContext";
import type { Tool } from "../../../Models/Tool";

const mockConnect = vi.fn();
const mockExecuteMcp = vi.fn();

vi.mock("../../../Agent/Utls/McpUtils", () => ({
  connectToMultipleMcpServers: (...a: unknown[]) => mockConnect(...a),
  executeMcpTool: (...a: unknown[]) => mockExecuteMcp(...a),
  normalizeTool: (t: unknown) => t,
}));

vi.mock("../../../Workflow/runtime", () => ({ executeFlowRuntime: vi.fn() }));

import { toolExecutorAttacher } from "../../../Agent/Utls/ToolCallingHelper";

const ctx = {} as ExecutionContext;

describe("toolExecutorAttacher — MCP tool types", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConnect.mockResolvedValue([
      { name: "discovered", description: "d", inputSchema: { type: "object", properties: {} }, serverName: "srv" },
    ]);
  });

  it('routes type:"McpClient" to MCP (not otherTools) and binds it for execution', async () => {
    const mcpClientTool = { type: "McpClient", name: "c", description: "", parameters: {} } as unknown as Tool;

    const out = await toolExecutorAttacher(ctx, [mcpClientTool]);

    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockConnect).toHaveBeenCalledWith([mcpClientTool]);
    expect(out.length).toBe(1);
    expect(out[0].name).toBe("discovered");
    expect(out[0].type).toBe("function");

    // executor dispatches to executeMcpTool with serverName
    await out[0].executor!({}, undefined);
    expect(mockExecuteMcp).toHaveBeenCalledWith("srv", "discovered", {}, undefined);
  });

  it('still routes type:"mcp" to MCP', async () => {
    const mcpTool = { type: "mcp", name: "c", description: "", parameters: {} } as unknown as Tool;
    await toolExecutorAttacher(ctx, [mcpTool]);
    expect(mockConnect).toHaveBeenCalledWith([mcpTool]);
  });

  it("non-MCP non-workflow tools are not routed to MCP", async () => {
    const other = { type: "something", name: "x", description: "", parameters: {} } as unknown as Tool;
    const out = await toolExecutorAttacher(ctx, [other]);
    expect(mockConnect).not.toHaveBeenCalled();
    expect(out.length).toBe(0);
  });
});
