import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import {
  TriggerExecutionContext,
  WebSocketContext,
} from "../../../Execution/ExecutionContext";

function createFakeWs() {
  return {
    send: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    close: vi.fn(),
    terminate: vi.fn(),
  };
}

describe("ExecutionContext abort contract", () => {
  it("WebSocketContext exposes signal, aborted, abort(), and onAbort() without closing ws", () => {
    const fakeWs = createFakeWs();
    const ctx = new WebSocketContext(fakeWs as unknown as WebSocket, vi.fn());

    expect(ctx.aborted).toBe(false);
    expect(ctx.signal.aborted).toBe(false);

    const onAbortSpy = vi.fn();
    ctx.onAbort(onAbortSpy);

    ctx.abort("USER_STOP");

    expect(ctx.aborted).toBe(true);
    expect(ctx.signal.aborted).toBe(true);
    expect(ctx.signal.reason).toBe("USER_STOP");
    expect(onAbortSpy).toHaveBeenCalledTimes(1);
    expect(fakeWs.close).not.toHaveBeenCalled();
    expect(fakeWs.terminate).not.toHaveBeenCalled();

    // Idempotent second abort does not re-fire
    ctx.abort("SECOND");
    expect(ctx.signal.reason).toBe("USER_STOP");
    expect(onAbortSpy).toHaveBeenCalledTimes(1);
  });

  it("WebSocketContext onAbort supports unsubscribe and immediate invoke when already aborted", () => {
    const fakeWs = createFakeWs();
    const ctx = new WebSocketContext(fakeWs as unknown as WebSocket, vi.fn());

    const unsubscribedSpy = vi.fn();
    const unsubscribe = ctx.onAbort(unsubscribedSpy);
    unsubscribe();

    ctx.abort("STOP");
    expect(unsubscribedSpy).not.toHaveBeenCalled();

    const lateSpy = vi.fn();
    const lateUnsub = ctx.onAbort(lateSpy);
    expect(lateSpy).toHaveBeenCalledTimes(1);
    expect(() => lateUnsub()).not.toThrow();
  });

  it("TriggerExecutionContext exposes identical signal, aborted, abort(), and onAbort() behavior", () => {
    const ctx = new TriggerExecutionContext(vi.fn());

    expect(ctx.aborted).toBe(false);
    expect(ctx.signal.aborted).toBe(false);

    const onAbortSpy = vi.fn();
    ctx.onAbort(onAbortSpy);

    const err = new Error("TRIGGER_ABORTED");
    ctx.abort(err);

    expect(ctx.aborted).toBe(true);
    expect(ctx.signal.aborted).toBe(true);
    expect(ctx.signal.reason).toBe(err);
    expect(onAbortSpy).toHaveBeenCalledTimes(1);
  });
});
