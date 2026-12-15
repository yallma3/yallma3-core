import { WebSocket } from "ws";
import { Helper } from "../Utils/Helper";

export interface WorkflowMessage {
  type: string;
  id?: string;
  requestId?: string;
  data?: unknown;
  context?: string;
  message?: string;
  timestamp?: string;
}

export interface ExecutionContext {
  requestId?: string;
  readonly signal: AbortSignal;
  readonly aborted: boolean;
  abort(reason?: unknown): void;
  onAbort(handler: () => void): () => void;
  send(message: WorkflowMessage): Promise<void>;
  onMessage(handler: (msg: WorkflowMessage) => void): void;
  onClose(handler: () => void): () => void;
  broadcast(data: unknown): void;
  triggerData?: unknown;
}

abstract class BaseExecutionContext implements ExecutionContext {
  requestId?: string;
  triggerData?: unknown;
  private readonly abortController = new AbortController();

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get aborted(): boolean {
    return this.abortController.signal.aborted;
  }

  abort(reason?: unknown): void {
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(reason);
    }
  }

  onAbort(handler: () => void): () => void {
    if (this.abortController.signal.aborted) {
      handler();
      return () => {};
    }
    this.abortController.signal.addEventListener("abort", handler, { once: true });
    return () => {
      this.abortController.signal.removeEventListener("abort", handler);
    };
  }

  abstract send(message: WorkflowMessage): Promise<void>;
  abstract onMessage(handler: (msg: WorkflowMessage) => void): void;
  abstract onClose(handler: () => void): () => void;
  abstract broadcast(data: unknown): void;
}

export class WebSocketContext extends BaseExecutionContext {
  constructor(
    private ws: WebSocket,
    private broadcastFn: (data: unknown) => void
  ) {
    super();
  }

  async send(message: WorkflowMessage): Promise<void> {
    this.ws.send(JSON.stringify(message));
  }

  onMessage(handler: (msg: WorkflowMessage) => void): void {
    this.ws.on("message", (raw: WebSocket.RawData) => {
      const parsed = Helper.JsonParser.safeParse(raw.toString());
      if (parsed.success) {
        handler(parsed.data as WorkflowMessage);
      }
    });
  }

  onClose(handler: () => void): () => void {
    this.ws.on("close", handler);
    this.ws.on("error", handler);
    return () => {
      this.ws.off("close", handler);
      this.ws.off("error", handler);
    };
  }

  broadcast(data: unknown): void {
    this.broadcastFn(data);
  }
}

export class TriggerExecutionContext extends BaseExecutionContext {
  private handlers: Array<(msg: WorkflowMessage) => void> = [];

  constructor(private broadcastFn: (data: unknown) => void) {
    super();
  }

  async send(message: WorkflowMessage): Promise<void> {
    for (const handler of this.handlers) {
      handler(message);
    }
  }

  onMessage(handler: (msg: WorkflowMessage) => void): void {
    this.handlers.push(handler);
  }

  onClose(): () => void {
    return () => {};
  }

  broadcast(data: unknown): void {
    this.broadcastFn(data);
  }
}
