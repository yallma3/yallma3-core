import type { Workflow } from "../Models/Workflow";
import { hydrateWorkflowNodes } from "./utils/runtime";
import type { NodeExecutionContext } from "./types/types";
import type { ExecutionContext } from "../Execution/ExecutionContext";
import { WorkspaceRepository } from "../Execution/WorkspaceRepository";
import { FatalMainLLMError } from "../LLM/LLMRunner";
import { buildLayeredTopoSort } from "../Execution/toposort";
import { logVerboseWorkflowGraph } from "../Execution/ExecutionTracer";
import type { ExecutionTracer } from "../Execution/ExecutionTracer";
import { combineAbortSignals } from "./utils/abortSignal";

const CHAT_LOOP_NODE_TYPES = new Set([
  "GeminiChat",
  "ClaudeChat",
  "GroqChat",
  "OpenAIChat",
  "OpenRouterChat",
]);

/**
 * Run-local cancellation controllers keyed by workflow id. Every run registers
 * one, so `stop_workflow` (via ExecutionOrchestrator.abortWorkflow) reaches
 * nested runs launched outside the orchestrator registries — e.g. workflow
 * tools started from Agent/Utls/ToolCallingHelper — without aborting the
 * parent workspace's execution context. Entries are removed in `finally`.
 */
const runAbortControllers = new Map<string, Set<AbortController>>();

/**
 * Aborts every active run of `workflowId` (top-level and nested) through its
 * run-local controller. Returns true when at least one run was cancelled,
 * false when no run with that id is active.
 */
export function abortWorkflowRuns(workflowId: string, reason?: unknown): boolean {
  const controllers = runAbortControllers.get(String(workflowId));
  if (!controllers || controllers.size === 0) return false;
  for (const controller of [...controllers]) {
    controller.abort(reason ?? new Error(`Workflow ${workflowId} stopped by user`));
  }
  return true;
}

/**
 * Executes a full workflow graph runtime, resolving layers, executing nodes,
 * supporting chat loops, and recording granular execution tracing.
 */
export const executeFlowRuntime = async (
  workflow: Workflow,
  ctx: ExecutionContext,
  context?: string,
  triggerData?: unknown,
  broadcast?: (data: unknown) => void,
  tracer?: ExecutionTracer,
  taskId?: string,
  signal?: AbortSignal,
) => {
  const workflowId = String(workflow.id ?? "default");
  const runController = new AbortController();
  let runControllers = runAbortControllers.get(workflowId);
  if (!runControllers) {
    runControllers = new Set<AbortController>();
    runAbortControllers.set(workflowId, runControllers);
  }
  runControllers.add(runController);
  const effectiveSignal = combineAbortSignals(ctx?.signal, signal, runController.signal);

  logVerboseWorkflowGraph(workflow);

  if (tracer) {
    tracer.recordWorkflow(workflow);
  }

  // Thread the current workspace's Main LLM credentials into node contexts so
  // nodes never need to query ambient singletons themselves.
  const repo = WorkspaceRepository.getInstance();
  const currentId = repo.getCurrent();
  const wsData = currentId ? repo.get(currentId) : undefined;
  const mainLLM = wsData ? { option: wsData.mainLLM, apiKey: wsData.apiKey } : undefined;

  try {
    const nodes = hydrateWorkflowNodes(workflow);
    const connections = workflow.connections;
    const savedSocketToNode: Record<number, number> = {};
    for (const nodeData of workflow.nodes) {
      for (const s of nodeData.sockets ?? []) {
        savedSocketToNode[s.id] = nodeData.id;
      }
    }
    for (const node of nodes) {
      for (const s of node.sockets ?? []) {
        if (savedSocketToNode[s.id] === undefined) {
          savedSocketToNode[s.id] = node.id;
        }
      }
    }

    type EdgeInfo = {
      fromNodeId: number;
      toNodeId: number;
      fromSocketTitle: string;
      toSocketTitle: string;
    };
    const edges: EdgeInfo[] = [];

    for (const conn of connections) {
      const fromNodeId = savedSocketToNode[conn.fromSocket];
      const toNodeId   = savedSocketToNode[conn.toSocket];
      if (fromNodeId === undefined || toNodeId === undefined) continue;

      const fromNode = nodes.find(n => n.id === fromNodeId);
      const toNode   = nodes.find(n => n.id === toNodeId);
      const fromWireNode = workflow.nodes.find(n => n.id === fromNodeId);
      const toWireNode   = workflow.nodes.find(n => n.id === toNodeId);

      const fromSocket = fromNode?.sockets?.find(s => s.id === conn.fromSocket) ??
                         fromWireNode?.sockets?.find(s => s.id === conn.fromSocket);
      const toSocket   = toNode?.sockets?.find(s => s.id === conn.toSocket) ??
                         toWireNode?.sockets?.find(s => s.id === conn.toSocket);

      edges.push({
        fromNodeId,
        toNodeId,
        fromSocketTitle: fromSocket?.title ?? "",
        toSocketTitle:   toSocket?.title  ?? "",
      });
    }

    const upstreamEdges: Record<number, EdgeInfo[]> = {};
    for (const node of nodes) upstreamEdges[node.id] = [];
    for (const edge of edges) {
      upstreamEdges[edge.toNodeId]?.push(edge);
    }

    const executionLayers = buildLayeredTopoSort(
      nodes,
      edges.map(e => ({ fromId: e.fromNodeId, toId: e.toNodeId })),
    );

    const results = new Map<number, unknown>();
    const skippedNodes = new Set<number>();

    const loopNodeIds = new Set(
      nodes
        .filter(n => {
          if (n.nodeType !== "Loop") return false;
          const runMode = String(
            (n as unknown as { getConfigParameter?: (k: string) => { paramValue?: string; defaultValue?: string } })
              .getConfigParameter?.("Run Mode")?.paramValue ??
            (n as unknown as { getConfigParameter?: (k: string) => { paramValue?: string; defaultValue?: string } })
              .getConfigParameter?.("Run Mode")?.defaultValue ??
            "single"
          );
          return runMode === "all";
        })
        .map(n => n.id)
    );

    type ChatLoopPair = { userInputId: number; chatNodeId: number };
    const chatLoopPairs: ChatLoopPair[] = [];

    for (const edge of edges) {
      const fromNode = nodes.find(n => n.id === edge.fromNodeId);
      const toNode   = nodes.find(n => n.id === edge.toNodeId);
      if (
        fromNode?.nodeType === "UserPrompt" &&
        toNode?.nodeType !== undefined &&
        CHAT_LOOP_NODE_TYPES.has(toNode.nodeType) &&
        edge.fromSocketTitle === "User Input" &&
        edge.toSocketTitle   === "Prompt Loop"
      ) {
        chatLoopPairs.push({ userInputId: edge.fromNodeId, chatNodeId: edge.toNodeId });
      }
    }
    const chatLoopNodeIds = new Set<number>();
    for (const pair of chatLoopPairs) {
      chatLoopNodeIds.add(pair.userInputId);
      chatLoopNodeIds.add(pair.chatNodeId);
    }
    /**
     * Traverses downstream edges to find all node IDs belonging to a loop body.
     */
    function getLoopBodyIds(startId: number): Set<number> {
      const visited = new Set<number>();
      const queue = [startId];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        for (const edge of edges) {
          if (edge.fromNodeId === cur && edge.fromSocketTitle !== "Done" && !visited.has(edge.toNodeId)) {
            queue.push(edge.toNodeId);
          }
        }
      }
      visited.delete(startId);
      return visited;
    }

    /**
     * Checks if a target node is positioned inside any active loop body.
     */
    function isInsideLoopBody(nodeId: number): boolean {
      for (const loopId of loopNodeIds) {
        if (getLoopBodyIds(loopId).has(nodeId)) return true;
      }
      return false;
    }

    /**
     * Executes a single workflow node by resolving input values from upstream results
     * and recording execution step outcomes in the tracer.
     */
    async function executeNode(nodeId: number): Promise<void> {
      if (effectiveSignal?.aborted) return;

      const node = nodes.find(n => n.id === nodeId);
      if (!node) return;

      const inputs: Record<number, unknown> = {};

      if (node.nodeType === "WorkflowInput") inputs[0] = context;

      const myUpstream = upstreamEdges[nodeId] ?? [];

      for (const edge of myUpstream) {
        const sourceResult = results.get(edge.fromNodeId);
        let value: unknown;

        if (
          sourceResult !== null &&
          sourceResult !== undefined &&
          typeof sourceResult === "object" &&
          !Array.isArray(sourceResult)
        ) {
          const obj = sourceResult as Record<string | number, unknown>;
          const srcNode = nodes.find(n => n.id === edge.fromNodeId);
          const sock = srcNode?.sockets.find(s => s.title === edge.fromSocketTitle && s.type === "output");
          value = sock && sock.id in obj ? obj[sock.id] : sourceResult;
        } else {
          value = sourceResult;
        }

        const destSock = node.sockets.find(s => s.title === edge.toSocketTitle && s.type === "input");
        if (destSock) inputs[destSock.id] = value;
      }

      const nodeStart = Date.now();
      if (myUpstream.length > 0) {
        const fedBySkipped = myUpstream.some(e => skippedNodes.has(e.fromNodeId));
        const allUndefined = myUpstream.every(e => {
          const srcNode = nodes.find(n => n.id === e.fromNodeId);
          const sock = srcNode?.sockets.find(s => s.title === e.fromSocketTitle && s.type === "output");
          const sourceResult = results.get(e.fromNodeId);
          if (sourceResult !== null && sourceResult !== undefined && typeof sourceResult === "object" && !Array.isArray(sourceResult) && sock) {
            const obj = sourceResult as Record<number, unknown>;
            return sock.id in obj ? obj[sock.id] === undefined : false;
          }
          return sourceResult === undefined;
        });

        console.log(`[skip check] node ${nodeId} (${node.title}): fedBySkipped=${fedBySkipped} allUndefined=${allUndefined}`);

        if (fedBySkipped || allUndefined) {
          skippedNodes.add(nodeId);
          console.log(`Node ${nodeId} (${node.title}) skipped — branch not taken.`);
          broadcast?.({ type: "workflow_output", data: { id: Date.now().toString(), timestamp: Date.now(), type: "info", message: `Node ${node.title || nodeId} skipped (branch not taken).`, details: null } });
          tracer?.recordStep({
            type: "workflow_node",
            name: node.title || String(nodeId),
            status: "skipped",
            workflowId,
            taskId,
            nodeId,
            details: "Branch not taken",
          });
          return;
        }
      }

      let output: unknown;
      if (node.process) {
        const execContext: NodeExecutionContext = {
          node, inputs, ctx, triggerData,
          mainLLM, workflowId, tracer, signal: effectiveSignal,
          ...(node.nodeType === "Loop" ? { workflow, allNodes: nodes } : {}),
        } as NodeExecutionContext;
        try {
          output = await node.process(execContext);
        } catch (err) {
          tracer?.recordStep({
            type: "workflow_node",
            name: node.title || String(nodeId),
            status: "failed",
            workflowId,
            taskId,
            nodeId,
            inputs,
            durationMs: Date.now() - nodeStart,
            details: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      } else {
        output = node.nodeValue ?? null;
      }

      results.set(nodeId, output);
      console.log(`[workflow ${workflowId} (${(workflow as {name?: string})?.name || "unnamed"})] Node ${nodeId} (${node.title || node.nodeType}) executed. Output:`, typeof output === "object" ? JSON.stringify(output).substring(0, 120) : String(output).substring(0, 120));
      broadcast?.({ type: "workflow_output", data: { id: Date.now().toString(), timestamp: Date.now(), type: "info", message: `Node ${node.title || nodeId} executed.`, details: JSON.stringify(output, null, 2) } });
      tracer?.recordStep({
        type: "workflow_node",
        name: node.title || String(nodeId),
        status: "success",
        workflowId,
        taskId,
        nodeId,
        inputs,
        output,
        durationMs: Date.now() - nodeStart,
      });
    }
    /**
     * Executes a node with explicitly provided input values, such as in chat loop iterations.
     */
    async function executeNodeWithInputs(nodeId: number, extraInputs: Record<number, unknown>): Promise<void> {
      if (effectiveSignal?.aborted) return;

      const node = nodes.find(n => n.id === nodeId);
      if (!node) return;

      const nodeStart = Date.now();
      const inputs: Record<number, unknown> = { ...extraInputs };
      const myUpstream = upstreamEdges[nodeId] ?? [];
      for (const edge of myUpstream) {
        if (edge.fromSocketTitle === "User Input" && edge.toSocketTitle === "Prompt Loop") continue;

        const sourceResult = results.get(edge.fromNodeId);
        let value: unknown;

        if (sourceResult !== null && sourceResult !== undefined && typeof sourceResult === "object" && !Array.isArray(sourceResult)) {
          const obj = sourceResult as Record<string | number, unknown>;
          const srcNode = nodes.find(n => n.id === edge.fromNodeId);
          const sock = srcNode?.sockets.find(s => s.title === edge.fromSocketTitle && s.type === "output");
          value = sock && sock.id in obj ? obj[sock.id] : sourceResult;
        } else {
          value = sourceResult;
        }

        const destSock = node.sockets.find(s => s.title === edge.toSocketTitle && s.type === "input");
        if (destSock && !(destSock.id in inputs)) inputs[destSock.id] = value;
      }

      let output: unknown;
      if (node.process) {
        const execContext: NodeExecutionContext = { node, inputs, ctx, triggerData, mainLLM, workflowId, tracer, signal: effectiveSignal } as NodeExecutionContext;
        try {
          output = await node.process(execContext);
        } catch (err) {
          tracer?.recordStep({
            type: "workflow_node",
            name: node.title || String(nodeId),
            status: "failed",
            workflowId,
            taskId,
            nodeId,
            inputs,
            durationMs: Date.now() - nodeStart,
            details: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      } else {
        output = node.nodeValue ?? null;
      }

      results.set(nodeId, output);
      console.log(`[workflow ${workflowId} (${(workflow as {name?: string})?.name || "unnamed"})] Node ${nodeId} (${node.title || node.nodeType}) (chat) executed. Output:`, typeof output === "object" ? JSON.stringify(output).substring(0, 120) : String(output).substring(0, 120));
      broadcast?.({ type: "workflow_output", data: { id: Date.now().toString(), timestamp: Date.now(), type: "info", message: `Node ${node.title || nodeId} executed.`, details: JSON.stringify(output, null, 2) } });
      tracer?.recordStep({
        type: "workflow_node",
        name: node.title || String(nodeId),
        status: "success",
        workflowId,
        taskId,
        nodeId,
        inputs,
        output,
        durationMs: Date.now() - nodeStart,
      });
    }

    /**
     * Broadcasts current workflow results for a specific loop iteration.
     */
    function broadcastIterationResults(iterationIndex: number): void {
      const iterResults: Record<string, unknown> = {};
      for (const [nodeId, result] of results.entries()) iterResults[String(nodeId)] = result;
      broadcast?.({ type: "workflow_iteration", data: { workflowId, iterationIndex, results: iterResults } });
    }

    /**
     * Executes interactive conversational turn loop between a UserPrompt node and ChatNode.
     */
    async function runChatLoop(pair: ChatLoopPair): Promise<void> {
      const { userInputId, chatNodeId } = pair;

      const userInputNode = nodes.find(n => n.id === userInputId)!;
      const chatNode      = nodes.find(n => n.id === chatNodeId)!;

      const uiUserInputSocketId  = userInputNode.sockets.find(s => s.title === "User Input"  && s.type === "output")?.id;
      const uiMessageSocketId    = userInputNode.sockets.find(s => s.title === "Message"     && s.type === "input")?.id;
      const gcPromptLoopSocketId = chatNode.sockets.find(s => s.title === "Prompt Loop"      && s.type === "input")?.id;
      const gcResponseSocketId   = chatNode.sockets.find(s => s.title === "Response"         && s.type === "output")?.id;

      const MAX_TURNS = 10000;
      let turn = 0;
      let chatResponse = ""; 

      await ctx.send({
        type: "message",
        data: { id: crypto.randomUUID(), timestamp: Date.now(), type: "info", message: `💬 Chat loop started (${chatNode.title})` },
      });

      while (turn < MAX_TURNS) {
        if (effectiveSignal?.aborted) {
          console.log(`[Chat] Stopped at turn ${turn}.`);
          break;
        }

        const uiExtra: Record<number, unknown> = {};
        if (uiMessageSocketId !== undefined && chatResponse) {
          uiExtra[uiMessageSocketId] = chatResponse;
        }
        await executeNodeWithInputs(userInputId, uiExtra);

        const uiResult = results.get(userInputId) as Record<number, unknown> | undefined;

        const userInputValue =
          uiResult && uiUserInputSocketId !== undefined
            ? uiResult[uiUserInputSocketId]
            : undefined;

        if (userInputValue === undefined || userInputValue === null || userInputValue === "") {
          console.log(`[Chat] Exit detected. Ending after ${turn} turn(s).`);
          await ctx.send({
            type: "message",
            data: { id: crypto.randomUUID(), timestamp: Date.now(), type: "success", message: `💬 Chat ended after ${turn} turn(s)` },
          });
          break;
        }

        const userText = String(userInputValue);
        if (effectiveSignal?.aborted) break;
        const gcExtra: Record<number, unknown> = {};
        if (gcPromptLoopSocketId !== undefined) gcExtra[gcPromptLoopSocketId] = userText;
        await executeNodeWithInputs(chatNodeId, gcExtra);

        const gcResult = results.get(chatNodeId) as Record<number, unknown> | undefined;
        chatResponse =
          gcResult && gcResponseSocketId !== undefined
            ? String(gcResult[gcResponseSocketId] ?? "")
            : "";

        await ctx.send({
          type: "message",
          data: { id: crypto.randomUUID(), timestamp: Date.now(), type: "info", message: `💬 Turn ${turn + 1} completed` },
        });

        broadcastIterationResults(turn);
        turn++;
      }

      if (turn >= MAX_TURNS) console.warn(`[Chat] Hit MAX_TURNS safety cap.`);
    }

    for (const layer of executionLayers) {
      if (effectiveSignal?.aborted) { console.log(`[Stop] Workflow ${workflowId} stopped before layer.`); break; }

      for (const nodeId of layer) {
        if (effectiveSignal?.aborted) { console.log(`[Stop] Workflow ${workflowId} stopped at node ${nodeId}.`); break; }

        const node = nodes.find(n => n.id === nodeId);

        if (loopNodeIds.has(nodeId)) {
          const loopBodyIds     = getLoopBodyIds(nodeId);
          const orderedLoopBody = executionLayers.flat().filter(id => loopBodyIds.has(id));
          const MAX_ITERATIONS  = 10000;
          let iterations        = 0;

          while (iterations < MAX_ITERATIONS) {
            if (effectiveSignal?.aborted) { console.log(`[Stop] Loop ${nodeId} stopped at iteration ${iterations}.`); break; }

            await executeNode(nodeId);

            const loopResult         = results.get(nodeId) as Record<number, unknown> | undefined;
            const loopNode           = nodes.find(n => n.id === nodeId)!;
            const loopOutputSocketId = loopNode.sockets.find(s => s.title === "Loop" && s.type === "output")?.id;
            const doneOutputSocketId = loopNode.sockets.find(s => s.title === "Done" && s.type === "output")?.id;
            const loopValue = loopResult && loopOutputSocketId !== undefined ? loopResult[loopOutputSocketId] : undefined;
            const doneValue = loopResult && doneOutputSocketId !== undefined ? loopResult[doneOutputSocketId] : undefined;

            if (doneValue !== undefined && loopValue === undefined) {
              console.log(`[Loop] Node ${nodeId} done after ${iterations} iteration(s).`);
              break;
            }

            for (const downId of orderedLoopBody) {
              if (effectiveSignal?.aborted) break;
              skippedNodes.delete(downId);
              results.delete(downId);
              await executeNode(downId);
            }

            broadcastIterationResults(iterations);
            iterations++;
          }

          if (iterations >= MAX_ITERATIONS) console.warn(`[Loop] Node ${nodeId} hit MAX_ITERATIONS safety cap.`);

        // UserPrompt that starts a chat loop
        } else if (
          chatLoopNodeIds.has(nodeId) &&
          node?.nodeType === "UserPrompt"
        ) {
          const pair = chatLoopPairs.find(p => p.userInputId === nodeId);
          if (pair) await runChatLoop(pair);

        } else if (
          chatLoopNodeIds.has(nodeId) &&
          node?.nodeType !== undefined &&
          CHAT_LOOP_NODE_TYPES.has(node.nodeType)
        ) {
          console.log(`[Chat] Skipping ${node.nodeType} node ${nodeId} — handled by chat loop.`);

        } else if (!isInsideLoopBody(nodeId)) {
          await executeNode(nodeId);
        }
      }
    }

    if (effectiveSignal?.aborted) {
      throw new Error("Workflow aborted by user");
    }

    const lastNodeId = executionLayers[executionLayers.length - 1]?.[0] || 0;
    const finalResult = results.get(lastNodeId);
    const resultsObject = Object.fromEntries(results.entries());
    return { layers: executionLayers, results: resultsObject, finalResult };
  } catch (error) {
    if (error instanceof FatalMainLLMError) {
      broadcast?.({ type: "workflow_error", workflowId, error: error.message });
      return error;
    }
    console.error(`[workflow ${workflowId}] Runtime error:`, error);
    return error instanceof Error ? error : new Error(String(error));
  } finally {
    // Unregister the run-local controller so a later stop_workflow for the same
    // id cannot abort a finished run (and the registry stays empty when idle).
    const controllers = runAbortControllers.get(workflowId);
    if (controllers) {
      controllers.delete(runController);
      if (controllers.size === 0) runAbortControllers.delete(workflowId);
    }
  }
};