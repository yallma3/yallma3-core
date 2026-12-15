import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import type { MainAgent } from '../../../Agent/Main/MainAgent';

vi.mock('../../../LLM/LLMRunner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../LLM/LLMRunner')>();
  return { ...actual, getLLMProvider: vi.fn(), testLLMHealth: vi.fn(), runLLM: vi.fn() };
});
vi.mock('../../../Task/TaskGraph', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../Task/TaskGraph')>();
  return { ...actual, getTaskExecutionOrderWithContext: vi.fn() };
});
vi.mock('../../../Task/TaskIntrepreter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../Task/TaskIntrepreter')>();
  return { ...actual, analyzeTaskCore: vi.fn(), planAgenticTask: vi.fn() };
});
vi.mock('../../../Agent/Utls/MainAgentHelper', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../Agent/Utls/MainAgentHelper')>();
  return { ...actual, assignBestFit: vi.fn() };
});
vi.mock('../../../Agent/Validation/WorkspaceValidator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../Agent/Validation/WorkspaceValidator')>();
  return { ...actual, validateWorkspace: vi.fn(() => ({ valid: true })) };
});
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, mkdir: vi.fn().mockResolvedValue(undefined), writeFile: vi.fn().mockResolvedValue(undefined) };
});
vi.mock('../../../Memory/AgentMemoryStore', () => ({ FileAgentMemoryStore: class { recordOutcome = vi.fn(); } }));
vi.mock('../../../Utils/Runtime', () => ({ createMainAgent: vi.fn() }));

import { setupWebSocketServer, abortActiveExecution } from '../../../Websocket/socket';
import { createMainAgent } from '../../../Utils/Runtime';

type Handler = (raw: unknown) => void | Promise<void>;
function makeFakeWs() {
  const handlers: Record<string, Handler> = {};
  const sent: Array<Record<string, unknown>> = [];
  return {
    on: (event: string, cb: Handler) => { handlers[event] = cb; },
    send: (payload: string) => { sent.push(JSON.parse(payload) as Record<string, unknown>); },
    readyState: 1,
    handlers,
    sent,
  };
}

let message: Handler;
let ws: ReturnType<typeof makeFakeWs>;
let fakeAgent: { run: ReturnType<typeof vi.fn>; abort: ReturnType<typeof vi.fn> };

beforeAll(() => {
  const fakeWss = { on: vi.fn() };
  setupWebSocketServer(fakeWss as never);
  const connection = fakeWss.on.mock.calls.find((c) => c[0] === 'connection')!;
  const handler = connection[1] as (ws: unknown, req: unknown) => void;
  ws = makeFakeWs();
  handler(ws, { headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  message = ws.handlers['message']!;
});

beforeEach(() => {
  vi.clearAllMocks();
  let resolveRun: (() => void) | null = null;
  const runPromise = new Promise<void>((resolve) => { resolveRun = resolve; });
  fakeAgent = {
    run: vi.fn().mockReturnValue(runPromise),
    abort: vi.fn().mockImplementation(() => { resolveRun?.(); return Promise.resolve(); }),
  };
  vi.mocked(createMainAgent).mockReturnValue({ version: '1.0.0', run: fakeAgent.run, abort: fakeAgent.abort } as unknown as MainAgent);
});

async function startWorkspace(id = 'ws-1') {
  void message(JSON.stringify({ type: 'run_workspace', requestId: 'r1', data: { id } }));
  await vi.waitFor(() => expect(createMainAgent).toHaveBeenCalled());
}

describe('interrupt-workspace — abort_workspace', () => {
  it('no active workspace -> graceful no-op, no workspace_aborted', async () => {
    ws.sent.length = 0;
    await message(JSON.stringify({ type: 'abort_workspace', requestId: 'r4' }));
    expect(fakeAgent.abort).not.toHaveBeenCalled();
    expect(ws.sent).not.toContainEqual(expect.objectContaining({ type: 'workspace_aborted' }));
  });

  it('one workspace at a time: matching workspaceId aborts + workspace_aborted', async () => {
    await startWorkspace('ws-1');
    await message(JSON.stringify({ type: 'abort_workspace', requestId: 'r2', workspaceId: 'ws-1' }));
    expect(fakeAgent.abort).toHaveBeenCalled();
    expect(ws.sent).toContainEqual(expect.objectContaining({ type: 'workspace_aborted', requestId: 'r2' }));
  });

  it('mismatched workspaceId -> VALIDATION_ERROR, no abort', async () => {
    await startWorkspace('ws-1');
    await message(JSON.stringify({ type: 'abort_workspace', requestId: 'r3', workspaceId: 'other' }));
    expect(fakeAgent.abort).not.toHaveBeenCalled();
    expect(ws.sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'VALIDATION_ERROR', requestId: 'r3' }));
  });

  it('reads the workspace id from a JSON-string payload so targeted abort works', async () => {
    // Production clients send `data` as a JSON string (createMainAgent parses
    // it); the id must come from that parsed payload, not the raw string.
    void message(JSON.stringify({ type: 'run_workspace', requestId: 'r5', data: JSON.stringify({ id: 'ws-str' }) }));
    await vi.waitFor(() => expect(createMainAgent).toHaveBeenCalledTimes(1));

    await message(JSON.stringify({ type: 'abort_workspace', requestId: 'r6', workspaceId: 'ws-str' }));
    expect(fakeAgent.abort).toHaveBeenCalled();
    expect(ws.sent).toContainEqual(expect.objectContaining({ type: 'workspace_aborted', requestId: 'r6' }));
  });

  it('rejects a wrong-typed nested workspaceId instead of aborting untargeted', async () => {
    await startWorkspace('ws-1');
    await message(JSON.stringify({ type: 'abort_workspace', requestId: 'r7', data: { workspaceId: 123 } }));
    expect(fakeAgent.abort).not.toHaveBeenCalled();
    expect(ws.sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'VALIDATION_ERROR', requestId: 'r7' }));
  });

  it('rejects a wrong-typed top-level workspaceId instead of aborting untargeted', async () => {
    await startWorkspace('ws-1');
    await message(JSON.stringify({ type: 'abort_workspace', requestId: 'r8', workspaceId: 456 }));
    expect(fakeAgent.abort).not.toHaveBeenCalled();
    expect(ws.sent).toContainEqual(expect.objectContaining({ type: 'error', code: 'VALIDATION_ERROR', requestId: 'r8' }));
  });

  it('abortActiveExecution is a no-op when no workspace run is active', () => {
    expect(() => abortActiveExecution('SIGTERM')).not.toThrow();
  });
});
