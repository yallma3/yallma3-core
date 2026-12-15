import { describe, it, expect } from "vitest";
import type { CommandErrorCode } from "../../../Websocket/socket";

describe("CommandErrorCode", () => {
  it("includes WORKSPACE_FAILED (MainAgentV1 terminal failure) as a member", () => {
    const workspaceFailed: CommandErrorCode = "WORKSPACE_FAILED";
    expect(workspaceFailed).toBe("WORKSPACE_FAILED");
  });

  it("retains the original 5 members", () => {
    const members: CommandErrorCode[] = [
      "VALIDATION_ERROR",
      "EXECUTION_ERROR",
      "TIMEOUT",
      "NOT_FOUND",
      "INTERNAL_ERROR",
      "WORKSPACE_FAILED",
    ];
    expect(members).toContain("WORKSPACE_FAILED");
    expect(members.slice(0, 5)).toEqual([
      "VALIDATION_ERROR",
      "EXECUTION_ERROR",
      "TIMEOUT",
      "NOT_FOUND",
      "INTERNAL_ERROR",
    ]);
  });
});
