import { afterEach, describe, expect, it, vi } from "vitest";
import {
  combineAbortSignals,
  createLinkedTimeoutSignal,
} from "../../../Workflow/utils/abortSignal";

describe("Workflow/utils/abortSignal", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("combineAbortSignals", () => {
    it("returns undefined when no signals are provided", () => {
      expect(combineAbortSignals()).toBeUndefined();
      expect(combineAbortSignals(undefined, undefined)).toBeUndefined();
    });

    it("returns the single signal directly without wrapping", () => {
      const c = new AbortController();
      expect(combineAbortSignals(c.signal)).toBe(c.signal);
      expect(combineAbortSignals(undefined, c.signal, c.signal)).toBe(c.signal);
    });

    it("combines multiple distinct signals so aborting either aborts the result", () => {
      const c1 = new AbortController();
      const c2 = new AbortController();
      const combined = combineAbortSignals(c1.signal, c2.signal);

      expect(combined).toBeDefined();
      expect(combined!.aborted).toBe(false);

      c2.abort("tool-timeout");
      expect(combined!.aborted).toBe(true);
      expect(combined!.reason).toBe("tool-timeout");

      const c3 = new AbortController();
      const c4 = new AbortController();
      const combined2 = combineAbortSignals(c3.signal, c4.signal);
      c3.abort("workspace-stop");
      expect(combined2!.aborted).toBe(true);
      expect(combined2!.reason).toBe("workspace-stop");
    });
  });

  describe("createLinkedTimeoutSignal", () => {
    it("aborts when timeout expires and reports timedOut() === true", () => {
      vi.useFakeTimers();
      const parent = new AbortController();
      const linked = createLinkedTimeoutSignal(parent.signal, 5000);

      expect(linked.signal.aborted).toBe(false);
      expect(linked.timedOut()).toBe(false);

      vi.advanceTimersByTime(5000);

      expect(linked.signal.aborted).toBe(true);
      expect(linked.timedOut()).toBe(true);
      linked.cleanup();
    });

    it("aborts immediately on parent abort with timedOut() === false and clears timer on cleanup()", () => {
      vi.useFakeTimers();
      const clearSpy = vi.spyOn(globalThis, "clearTimeout");
      const parent = new AbortController();
      const linked = createLinkedTimeoutSignal(parent.signal, 10000);

      parent.abort(new Error("USER_ABORTED"));

      expect(linked.signal.aborted).toBe(true);
      expect(linked.timedOut()).toBe(false);
      expect(linked.signal.reason).toBeInstanceOf(Error);

      linked.cleanup();
      expect(clearSpy).toHaveBeenCalledTimes(1);
      clearSpy.mockRestore();
    });

    it("works when parentSignal is undefined", () => {
      vi.useFakeTimers();
      const linked = createLinkedTimeoutSignal(undefined, 1000);

      expect(linked.signal.aborted).toBe(false);
      vi.advanceTimersByTime(1000);
      expect(linked.signal.aborted).toBe(true);
      expect(linked.timedOut()).toBe(true);
      linked.cleanup();
    });
  });
});
