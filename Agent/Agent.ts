import type { Agent } from "../Models/Agent";
import type { AgentStep, Task, TaskPushBackSignal } from "../Models/Task";
import type { ToolCallRecord } from "../Models/Tool";
import { getLLMProvider } from "../LLM/LLMRunner";
import type { LLMProvider, LLMOption } from "../Models/LLM";
import type { ExecutionContext } from "../Execution/ExecutionContext";
import { toolExecutorAttacher } from "../Agent/Utls/ToolCallingHelper";
import { closeMcpConnections } from "./Utls/McpUtils";
import { Helper } from "../Utils/Helper";
import { FileAgentMemoryStore } from "../Memory/AgentMemoryStore";
import { hashAgent } from "../Memory/AgentHasher";
import type { AgentMemoryStore } from "../Models/AgentMemory";
import type { ExecutionTracer } from "../Execution/ExecutionTracer";

const memoryStore: AgentMemoryStore = new FileAgentMemoryStore();

export interface AgentExecutionResult {
  status: "completed" | "failed" | "pushed_back" | "blocked";
  output: string;
  accepted: boolean;
  reason?: string;
  iterations: number;
  pushBack?: TaskPushBackSignal;
  /** AC3: unresolved tool calls (issued, no matching successful result / no later successful retry). */
  blockedToolResults?: ToolCallRecord[];
  toString(): string;
}

interface Review {
  task_completion_status: string;
  feedback: string | Record<string, unknown>;
}

interface FinalCheck {
  accept: boolean;
  reason?: string;
  next_action?: string;
}

/**
 * Gap #7 / plan_260620_agent_capability_memory Phase 4 Step 3: capability-tag source.
 * Returns `[task.type.trim().toLowerCase()]` when `task.type` is a non-empty string, else `[]` (no-op).
 */
export function deriveCapabilityTags(task: Task): string[] {
  const raw = task?.type;
  const type = typeof raw === "string" ? raw.trim() : "";
  return type ? [type.toLowerCase()] : [];
}

/**
 * AC3: a tool call is "unresolved" if it was not successful AND no later call to the same
 * tool succeeded (no later successful retry). Returns the unresolved records.
 */
export function findUnresolvedToolCalls(records: ToolCallRecord[]): ToolCallRecord[] {
  const unresolved: ToolCallRecord[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.success) continue;
    const laterSuccess = records.slice(i + 1).some((r) => r && r.toolName === rec.toolName && r.success);
    if (!laterSuccess) unresolved.push(rec);
  }
  return unresolved;
}

export class AgentRuntime {
  private agent: Agent;
  private task: Task;
  private context: string = "";
  private llm: LLMProvider;
  private apiKey: string;
  private maxIterations = 5;

  /**
   * Initializes the AgentRuntime with executor agent metadata, target task, context, and optional execution tracer.
   */
  constructor(
    agent: Agent,
    task: Task,
    context: string,
    workspaceKey?: string,
    workspaceLLM?: LLMOption,
    private tracer?: ExecutionTracer
  ) {
    this.agent = agent;
    this.task = task;
    this.context = context;
    this.apiKey = agent.apiKey || workspaceKey || "No Key Provided";

    const llmOption = agent.llm || workspaceLLM;
    let provider = getLLMProvider(llmOption, this.apiKey);
    if (this.tracer && llmOption) {
      provider = this.tracer.wrapLLM(
        provider,
        {
          source: "agent",
          name: agent.name,
          taskId: task.id,
          action: "agent_runtime",
        },
        {
          providerName: llmOption.provider,
          modelName: llmOption.model.name,
        }
      );
    }
    this.llm = provider;
  }
  /**
   * Executes the agent review loop until completion or maximum iterations are reached.
   */
  async run(): Promise<string> {
    console.log("CONTEXRTT", this.context);
    let iteration = 0;
    let output = "";
    let feedback = "";

    try {
      while (iteration < this.maxIterations) {
        console.log("Iteration:", iteration);

        this.tracer?.recordStep({
          type: "agent_iteration",
          name: `${this.agent.name} (Iteration ${iteration + 1})`,
          status: "started",
          taskId: this.task.id,
          details: { iteration: iteration + 1, feedback },
        });

        const prompt = this.buildPrompt(iteration, output, feedback);
        output = await this.llm.generateText(prompt);
        console.log(`🧠 Agent Response [${this.agent.name}]: `, output);

        const reviewPrompt = this.buildReviewPrompt(output);
        const reviewResult = await this.llm.generateText(reviewPrompt);
        const reviewResultParsed = Helper.JsonParser.parse<Review>(reviewResult);
        if (reviewResultParsed.task_completion_status === "complete") {
          this.tracer?.recordStep({
            type: "agent_iteration",
            name: `${this.agent.name} (Iteration ${iteration + 1})`,
            status: "success",
            taskId: this.task.id,
            output,
            details: { review: reviewResultParsed },
          });
          break;
        }
        feedback = reviewResultParsed.feedback;

        iteration++;
      }
      try { memoryStore.recordOutcome(this.agent, true); } catch { /* best-effort */ }
      return output;
    } catch (e) {
      try { memoryStore.recordOutcome(this.agent, false); } catch { /* best-effort */ }
      throw e;
    }
  }

  private buildPrompt(
    iteration: number,
    previousResult: string,
    feedback: string | Record<string, unknown>
  ): string {
    let intro: string;

    if (iteration === 0) {
      intro = `You are ${this.agent.name}, a ${this.agent.role}.

            TASK: ${this.task.title}
            DESCRIPTION: ${this.task.description}

            Your objective is to deliver a high-quality response that meets all specified requirements.`;
    } else {
      // Parse feedback if it's a JSON object
      const parsedFeedback =
        typeof feedback === "string"
          ? feedback
          : JSON.stringify(feedback, null, 2);

      intro = `You are ${this.agent.name}, a ${this.agent.role}. You need to improve your previous response based on detailed feedback.

                TASK: ${this.task.title}
                DESCRIPTION: ${this.task.description}

                PREVIOUS RESULT:
                ${previousResult}

                DETAILED FEEDBACK:
                ${parsedFeedback}

                IMPROVEMENT INSTRUCTIONS:
                - Address all weaknesses and missing elements identified in the feedback
                - Implement the specific improvement suggestions provided
                - Maintain and build upon the strengths mentioned in the feedback
                - Ensure the response meets all accuracy and clarity standards
                - Focus particularly on areas marked as incomplete or inadequate`;
    }

    if (this.context) {
      intro += `Here is the input you should solve the task based on ${JSON.stringify(
        this.context,
        null,
        2
      )}`;
    }

    const completionInstructions = `
                EXPECTED OUTPUT FORMAT: ${this.task.expectedOutput}

                QUALITY STANDARDS:
                - Ensure your response is complete, accurate, and directly addresses the task
                - Structure your response clearly and logically
                - Provide comprehensive coverage of all required elements
                - Double-check that your output matches the expected format exactly
                - If examples or specific details are requested, include them
                - Maintain professional quality throughout your response

                Deliver a polished, final-quality response that fully satisfies the task requirements.`;

    return `${intro}\n${completionInstructions}`;
  }
  private buildReviewPrompt(response: string): string {
    return `You are a quality reviewer. Your task is to evaluate a response against specific requirements and provide your assessment as a JSON object.

        TASK NAME: ${this.task.title}
        TASK DESCRIPTION: ${this.task.description}
        EXPECTED OUTPUT: ${this.task.expectedOutput}

        RESPONSE TO REVIEW:
        ${response}

        EVALUATION CRITERIA:
        - VALID: Does the response directly address the core task requirements and stay on topic?
        - COMPLETE: Does the response fully satisfy all aspects of the expected output format, content depth, and scope?
        - ACCURACY: Is the information provided correct and reliable?
        - CLARITY: Is the response well-structured, clear, and easy to understand?

        Provide your assessment as a JSON object with this exact structure (no additional text, formatting, or code blocks):

        {
            "valid": true/false,
            "complete": true/false,
            "accuracy": true/false,
            "clarity": true/false,
            "overall_score": 0-100,
            "feedback": {
                "strengths": "List specific positive aspects of the response",
                "weaknesses": "List specific issues or gaps in the response", 
                "missing_elements": "Identify what key components are missing from the expected output",
                "improvement_suggestions": "Provide specific, actionable recommendations for the next iteration"
            },
            "task_completion_status": "complete"/"needs_revision"/"inadequate"
        }`;
  }

  agentProfile(): string {
    return "Agents info for Main Agent to help assigning to tasks";
  }
}

export class Yallma3GenOneAgentRuntime {
  private agent: Agent;
  private task: Task;
  private intent: string;
  private plan: AgentStep[];
  private context: string = "";
  private llm: LLMProvider;
  private apiKey: string;
  private ctx: ExecutionContext;
  private maxIterations = 1;
  private retryIteration?: number;
  private correctiveSuggestions?: string;
  private upstreamTaskIds: string[] = [];

  /**
   * Initializes the GenOne runtime with execution context, tool specs, planning steps, and optional tracer.
   */
  constructor(
    agent: Agent,
    task: Task,
    context: string,
    plan: AgentStep[],
    ctx: ExecutionContext,
    workspaceKey?: string,
    workspaceLLM?: LLMOption,
    intent?: string,
    private tracer?: ExecutionTracer,
    upstreamTaskIds: string[] = []
  ) {
    this.agent = agent;
    this.task = task;
    this.plan = plan;
    this.context = context;
    this.apiKey = agent.apiKey || workspaceKey || "No Key Provided";
    this.maxIterations = agent.maxIterations && agent.maxIterations > 0 ? agent.maxIterations : 1;
    this.upstreamTaskIds = upstreamTaskIds;

    const llmOption = agent.llm || workspaceLLM;
    let provider = getLLMProvider(llmOption, this.apiKey);
    if (this.tracer && llmOption) {
      provider = this.tracer.wrapLLM(
        provider,
        {
          source: "agent",
          name: agent.name,
          taskId: task.id,
          action: "agent_execution",
        },
        {
          providerName: llmOption.provider,
          modelName: llmOption.model.name,
        }
      );
    }
    this.llm = provider;
    this.intent = intent || "";
    this.ctx = ctx;
  }

  setRetryContext(retryIteration?: number, correctiveSuggestions?: string) {
    this.retryIteration = retryIteration;
    this.correctiveSuggestions = correctiveSuggestions;
  }

  /**
   * AC3: emit `blocked` for missing required tool result(s); no fabrication, no review/follow-up,
   * no push-back. Used both by the pre-check on returned output and the tool-loop-exhaustion edge.
   */
  private emitBlocked(
    iteration: number,
    output: string,
    unresolved: ToolCallRecord[],
    extra?: string
  ): AgentExecutionResult {
    const missing = unresolved.map((u) => u.toolName).join(", ");
    const reason = `Missing required tool result(s): ${missing}` + (extra ? ` (${extra})` : "");
    console.warn(`⛔ ${reason}`);
    this.tracer?.recordStep({
      type: "agent_iteration",
      name: `${this.agent.name} (Iteration ${iteration + 1})`,
      status: "blocked",
      taskId: this.task.id,
      output,
      details: { reason, blockedToolResults: unresolved },
    });
    const blockedResult: AgentExecutionResult = {
      status: "blocked",
      output,
      accepted: false,
      reason,
      iterations: Math.min(iteration + 1, this.maxIterations),
      blockedToolResults: unresolved,
      toString(): string { return this.output; },
    };
    try { memoryStore.recordOutcome(this.agent, false); } catch { /* best-effort */ }
    return blockedResult;
  }

  private abortSignal?: AbortSignal;

  /** Unified cancellation: the signal gates between turns and cancels in-flight generateText calls. */
  setAbortSignal(signal: AbortSignal) {
    this.abortSignal = signal;
  }

  private ensureNotAborted() {
    if (this.abortSignal?.aborted || this.ctx.aborted) {
      throw new Error("Agent execution aborted");
    }
  }

  /**
   * Executes the agent review loop until completion or maximum iterations are reached.
   */
  async run(): Promise<AgentExecutionResult> {
    let iteration = 0;
    let output = "";
    let feedback: string | Record<string, unknown> | null = null;
    let accepted = false;
    let finalReason: string | undefined;
    let pushBackSignal: TaskPushBackSignal | undefined;

    if (this.agent.tools.length > 0) {
      const attachedTools = await toolExecutorAttacher(
        this.ctx,
        this.agent.tools
      );

      this.llm.registerTools(attachedTools);
    }

    try {
      while (iteration < this.maxIterations) {
        console.log(`\n🔄 Iteration ${iteration + 1}/${this.maxIterations}`);

        this.tracer?.recordStep({
          type: "agent_iteration",
          name: `${this.agent.name} (Iteration ${iteration + 1})`,
          status: "started",
          taskId: this.task.id,
          details: { iteration: iteration + 1, feedback },
        });

        // Step 1: Agent generates output
        const prompt = this.buildPrompt(iteration, output, feedback);
        this.ensureNotAborted();
        let agentOutput: string;
        try {
          agentOutput = await this.llm.generateText(prompt, this.abortSignal);
        } catch (genErr) {
          // Cancellation always wins — never convert an abort into `blocked`.
          if (this.abortSignal?.aborted || this.ctx.aborted) throw genErr;
          // AC3 (exhaustion edge): tool-loop ended without satisfying required tool results
          // (e.g. provider `Maximum tool call iterations ... exceeded`) -> `blocked`, not `failed`.
          // Narrowly scoped: only re-map THIS provider error when tool calls are unresolved;
          // all other errors (LLM/transport/FatalMainLLMError/etc.) propagate unchanged.
          const isToolLoopExhaustion =
            genErr instanceof Error &&
            genErr.message.includes("Maximum tool call iterations") &&
            (genErr as { name?: string }).name !== "FatalMainLLMError";
          if (isToolLoopExhaustion && !this.ctx.aborted && !this.abortSignal?.aborted) {
            const unresolved = findUnresolvedToolCalls(this.llm.getToolResults?.() ?? []);
            if (unresolved.length > 0) {
              return this.emitBlocked(iteration, output, unresolved, genErr.message);
            }
          }
          throw genErr;
        }
        output = agentOutput;
        console.log(`🧠 Agent Response [${this.agent.name}]:\n`, output);

        // AC3: pre-check for missing required tool results BEFORE review/follow-ups/acceptance.
        // A tool call issued without a matching successful result (and no later successful retry
        // to the same tool) means the task is `blocked` — do not fabricate, do not run review.
        this.ensureNotAborted();
        const toolResults = this.llm.getToolResults?.() ?? [];
        const unresolved = findUnresolvedToolCalls(toolResults);
        if (unresolved.length > 0 && !this.ctx.aborted && !this.abortSignal?.aborted) {
          return this.emitBlocked(iteration, output, unresolved);
        }

        // Step 2: Review the output
        const reviewPrompt = this.buildReviewPrompt(output);
        this.ensureNotAborted();
        const reviewRaw = await this.llm.generateText(reviewPrompt, this.abortSignal);

        const parsedReview = Helper.JsonParser.safeParse<Review>(reviewRaw);
        if (!parsedReview.success) {
          throw new Error(`❌ Failed to parse review JSON: ${parsedReview.error}\nRaw output: ${reviewRaw.slice(0, 500)}`);
        }
        const review = parsedReview.data;

        console.log("🔍 Review Result:", JSON.stringify(review, null, 2));

        const completionStatus = review.task_completion_status?.toLowerCase();

        // If the review says the task is complete → accept immediately
        if (completionStatus === "complete") {
          console.log("🎉 Task marked complete by reviewer.");
          accepted = true;
          this.tracer?.recordStep({
            type: "agent_iteration",
            name: `${this.agent.name} (Iteration ${iteration + 1})`,
            status: "success",
            taskId: this.task.id,
            output,
            details: { review },
          });
          break;
        }

        // Step 3: Final acceptance check — only if revision is suggested or status is not complete
        {
          const finalCheckPrompt = this.buildFinalCheckPrompt(output);
          const checkRaw = await this.llm.generateText(finalCheckPrompt, this.abortSignal);

          const parsedCheck = Helper.JsonParser.safeParse<FinalCheck>(checkRaw);
          if (!parsedCheck.success) {
            throw new Error(`❌ Failed to parse final check JSON: ${parsedCheck.error}\nRaw output: ${checkRaw.slice(0, 500)}`);
          }
          const finalCheck = parsedCheck.data;

          console.log("✅ Final Check:", JSON.stringify(finalCheck, null, 2));

          if (finalCheck.accept) {
            console.log("🎉 Task accepted by final check.");
            accepted = true;
            this.tracer?.recordStep({
              type: "agent_iteration",
              name: `${this.agent.name} (Iteration ${iteration + 1})`,
              status: "success",
              taskId: this.task.id,
              output,
              details: { review, finalCheck },
            });
            break;
          } else {
            finalReason = finalCheck.reason || (typeof review.feedback === "string" ? review.feedback : JSON.stringify(review.feedback));
            if (iteration + 1 < this.maxIterations) {
              console.log("⚠️ Needs revision, applying feedback...");
              feedback = review.feedback;
            } else {
              accepted = false;
              const contextStr = typeof this.context === "string" ? this.context : JSON.stringify(this.context);
              const hasUpstreamDefect =
                contextStr.includes("MCP error") ||
                contextStr.includes("isError") ||
                contextStr.includes("[FAILED]") ||
                contextStr.includes("Invalid arguments");

              const feedbackObj = typeof review.feedback === "object" && review.feedback !== null ? review.feedback : {};
              const suggestions = "improvement_suggestions" in feedbackObj
                ? String(feedbackObj.improvement_suggestions)
                : finalReason;

              const relatedTaskId = hasUpstreamDefect && this.upstreamTaskIds.length > 0 ? this.upstreamTaskIds[0] : undefined;

              pushBackSignal = {
                type: "push_back",
                reason: finalReason ?? "Output rejected by quality evaluation",
                relatedTaskId,
                correctiveSuggestions: suggestions,
                agentId: this.agent.id,
              };
            }
          }
        }

        iteration++;
      }

      if (iteration >= this.maxIterations && !accepted) {
        console.warn("⚠️ Max iterations reached without acceptance, signaling push-back.");
        if (!pushBackSignal) {
          finalReason ??= "Reviewer returned an unrecognized completion status or rejected output";
          const contextStr = typeof this.context === "string" ? this.context : JSON.stringify(this.context);
          const hasUpstreamDefect =
            contextStr.includes("MCP error") ||
            contextStr.includes("isError") ||
            contextStr.includes("[FAILED]") ||
            contextStr.includes("Invalid arguments");
          const relatedTaskId = hasUpstreamDefect && this.upstreamTaskIds.length > 0 ? this.upstreamTaskIds[0] : undefined;

          pushBackSignal = {
            type: "push_back",
            reason: finalReason,
            relatedTaskId,
            correctiveSuggestions: finalReason,
            agentId: this.agent.id,
          };
        }
      }

      try {
        memoryStore.recordOutcome(this.agent, accepted);
      } catch {
        /* best-effort */
      }

      // Gap #7 / plan_260620 Phase 4 Step 3: capability-tag assignment on successful task completion.
      // Best-effort; never changes recordOutcome, the result, or ordering. Not called on rejected/blocked/failed.
      if (accepted) {
        try {
          const capabilityTags = deriveCapabilityTags(this.task);
          if (capabilityTags.length > 0) {
            memoryStore.addCapabilities(hashAgent(this.agent), capabilityTags);
          }
        } catch {
          /* best-effort */
        }
      }

      const resultObj: AgentExecutionResult = {
        status: accepted ? "completed" : pushBackSignal ? "pushed_back" : "failed",
        output,
        accepted,
        reason: finalReason,
        iterations: Math.min(iteration + 1, this.maxIterations),
        pushBack: pushBackSignal,
        toString() {
          return this.output;
        },
      };

      return resultObj;
    } catch (e) {
      try {
        memoryStore.recordOutcome(this.agent, false);
      } catch {
        /* best-effort */
      }
      throw e;
    } finally {
      // Clean up MCP connections
      await this.cleanup();
    }
  }

  private buildPrompt(
    iteration: number,
    previousResult: string,
    feedback: string | Record<string, unknown> | null
  ): string {
    let intro = `You are ${this.agent.name}, a highly skilled ${
      this.agent.role
    }.
    
  TASK INFORMATION:
  - TITLE: ${this.task.title}
  - INTENT: ${this.intent}
  - DESCRIPTION: ${this.task.description}
  - CONTEXT: ${
    this.context ? JSON.stringify(this.context, null, 2) : "No context provided"
  }
  
  Your objective is to deliver the best possible output by strictly following this plan:
  ${JSON.stringify(this.plan, null, 2)}
  `;

    if (this.retryIteration && this.retryIteration > 1) {
      intro += `\nRETRY ITERATION: ${this.retryIteration}
`;
      if (this.correctiveSuggestions) {
        intro += `\nCORRECTIVE ACTIONS & FEEDBACK FROM PREVIOUS ATTEMPT:
${this.correctiveSuggestions}
Please address all weaknesses and incorporate the corrective suggestions above.
`;
      }
    }

    if (iteration !== 0) {
      const parsedFeedback =
        typeof feedback === "string"
          ? feedback
          : JSON.stringify(feedback, null, 2);

      intro += `\nREVISION ROUND: You must now improve upon your previous response.
  
  PREVIOUS RESULT:
  ${previousResult}
  
  FEEDBACK TO APPLY:
  ${parsedFeedback}
  
  REVISION INSTRUCTIONS:
  - Fix all weaknesses and missing elements highlighted in the feedback
  - Apply all improvement suggestions exactly
  - Keep and strengthen the good parts of your last response
  - Ensure the new version is more complete, accurate, and clear than before
  - Focus particularly on elements marked as incomplete or inadequate`;
    }

    const completionInstructions = `
  EXPECTED OUTPUT FORMAT: ${this.task.expectedOutput}
  
  QUALITY STANDARDS:
  - Fully satisfy the expected format, structure, and requirements
  - Provide clear, logical, and professional output
  - Be comprehensive: cover all required elements in depth
  - Double-check accuracy, correctness, and formatting
  - Do not include reasoning steps, explanations, or extra commentary outside the final response
  
  Now deliver a polished, final-quality response.`;

    return `${intro}\n${completionInstructions}`;
  }
  private buildReviewPrompt(response: string): string {
    return `You are a strict quality reviewer. Your role is to evaluate the response against the task requirements and return JSON only (no text, no formatting, no commentary outside the JSON).
  
  TASK TITLE: ${this.task.title}
  TASK DESCRIPTION: ${this.task.description}
  EXPECTED OUTPUT FORMAT: ${this.task.expectedOutput}
  
  RESPONSE TO REVIEW:
  ${response}
  
  EVALUATION CRITERIA:
  - VALID: Does the response stay on-topic and address the task requirements?
  - COMPLETE: Does it cover all elements required in the expected output?
  - ACCURACY: Is the information factually correct and reliable?
  - CLARITY: Is it well-structured, concise, and easy to understand?
  
  STRICTLY RETURN JSON WITH THIS EXACT SHAPE:
  {
    "valid": true/false,
    "complete": true/false,
    "accuracy": true/false,
    "clarity": true/false,
    "overall_score": 0-100,
    "feedback": {
      "strengths": "List specific positive aspects of the response",
      "weaknesses": "List specific issues or flaws in the response",
      "missing_elements": "List the missing requirements from the expected output",
      "improvement_suggestions": "Provide actionable next steps to improve the response"
    },
    "task_completion_status": "complete" | "needs_revision" | "inadequate"
  }`;
  }
  private buildFinalCheckPrompt(response: string): string {
    return `You are the final evaluator. Your task is to decide if the current response is good enough to stop the iteration loop, or if more revisions are required. 
  
  TASK TITLE: ${this.task.title}
  TASK DESCRIPTION: ${this.task.description}
  EXPECTED OUTPUT FORMAT: ${this.task.expectedOutput}
  
  CURRENT RESPONSE:
  ${response}
  
  DECISION CRITERIA:
  - COMPLETE: Does the response fully meet the expected output format and requirements?
  - ACCURATE: Is it factually correct and reliable?
  - CLEAR: Is it structured, logical, and easy to understand?
  - QUALITY: Is it professional, polished, and ready for final delivery?
  
  You must return STRICT JSON only (no commentary, no extra text) with this exact shape:
  
  {
    "accept": true/false,            // true if the response is final-quality and no more iterations are needed
    "reason": "string",              // explain why it is acceptable or why it needs more work
    "next_action": "deliver" | "revise" // "deliver" if accept=true, "revise" if accept=false
  }`;
  }

  async cleanup() {
    // Close MCP connections when agent finishes
    await closeMcpConnections();
  }

  agentProfile(): string {
    return "Agents info for Main Agent to help assigning to tasks";
  }
}
