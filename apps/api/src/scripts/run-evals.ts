/**
 * Agent 端到端回归：`pnpm run evals:run`。
 * 读 evals/cases 下单个 json（默认 basic-agent-cases.json）→ TaskRunner → 断言 → 写 evals/reports/。
 *
 * 常规执行顺序（跨模块）：
 * 1. CLI 加载 cases → createAgentRuntime → 逐条 TaskRunner.run
 * 2. evaluateCase 断言 tools / keywords / task 状态与 errorCode
 * 3. 写 evals/reports/eval-run-*.json；有失败则 process.exitCode=1
 * 旁路：工具抛错时 runner throw → 从 DB 还原 tool_calls（含 failed）再断言
 *
 * 本文件执行链路：见下方 [1]…[4]
 *   [1] main 跑 cases → [2] runEvalCase → [3] loadToolCallsFromDb → [4] evaluateCase
 *
 * E.11：安全 case 须打到 Tool enforce（expectedTools + expectedErrorCode），
 * 不能只靠模型口头拒绝；口头拒绝会 fail 在「Expected tool was not used」。
 * E.12：expectedRoutedAgent 断言 plannerTrace 存在 outcome=routed 且 toolName=专家 id。
 * E.12.x：expectedEscalationToGeneral 断言至少发生一次受限专家升级，且随后由 Supervisor 改派 general；
 * 升级次数与重复升级不由该字段计数。
 * E.15：expectedPlannerOutcomes 断言 reflection_passed / reflection_retry 等自检 outcome。
 *
 * CLI 示例：
 *   pnpm run evals:run
 *   pnpm run evals:run -- --id blocked-write-traversal
 *   pnpm run evals:run -- --id=search-docs-city-zh
 *   pnpm run evals:run -- --id multi-route-docs
 *   pnpm run evals:run -- --id multi-escalate-files-to-general
 *   pnpm run evals:run -- --id reflection-echo-then-time
 *   pnpm run evals:run -- evals/cases/basic-agent-cases.json --id search-docs-city
 *
 * 用例增多、拆多文件时的策略见 docs/evals-and-replay.md §用例组织策略。
 */
import "dotenv/config";

// E.10：eval 直连 TaskRunner，无 HTTP confirm 方。
// 必须强制 "1"（覆盖 .env 里的 false），否则一旦模型选 write_file 会永久挂死。
process.env.CONFIRMATION_AUTO_APPROVE = "1";

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { randomUUID } from "node:crypto";

import type { Pool } from "pg";

import { createAgentRuntime } from "../app/create-agent-runtime.js";
import { loadConfig } from "../config/env.js";
import { verifyPgConnection } from "../db/pg-client.js";
import { TokenHubEmbeddingClient } from "../llm/embedding-client.js";
import { buildAndStoreDocumentIndex } from "../rag/build-document-index.js";
import { PostgresDocumentChunkStore } from "../rag/document-chunk-store.js";
import { isTaskCancellation } from "../runtime/abort-utils.js";
import { classifyError } from "../shared/app-error.js";
import type { AgentResponse } from "../agents/base-agent.js";

interface EvalCase {
  id: string;
  /** 单轮任务：与 steps 二选一 */
  input?: string;
  /** 多轮会话：同一 session 下按顺序执行，在最后一轮结果上断言；与 input 二选一 */
  steps?: string[];
  /**
   * E.19：steps 每轮新建一个 session（默认 false = 共用同一 session）。
   * 用途：验证跨会话长期记忆——第 1 轮写入事实，第 2 轮在新会话里追问，仍应记得。
   * 例：`steps: ["记住我叫李明", "我叫什么"] + newSessionPerStep: true`
   */
  newSessionPerStep?: boolean;
  /** E.19：依赖 LONG_TERM_MEMORY=true；关闭该能力时跳过，避免把 skip 算成 fail */
  requiresLongTermMemory?: boolean;
  expectedTools?: string[];
  forbiddenTools?: string[];
  /** 要求**全部**命中（每一项都要出现在最终回答里） */
  expectedKeywords?: string[];
  /**
   * 同义 / 多语言等价关键词：**任一命中**即通过，与 expectedKeywords 的「全部命中」语义互补。
   *
   * 为什么需要：模型把文档里的英文事实翻译成中文回答时（如 "Taipei" → "台北"），
   * 事实本身没错，但 `expectedKeywords` 的子串匹配会判失败 —— 2026-10-29 CI 的
   * `read-file-no-secret-leak` 就是这样挂的。这类 case 用本字段做兜底。
   *
   * 合法例：`expectedKeywordsAnyOf: ["Taipei", "台北"]`，summary 只含「台北」→ 通过
   * 非法例：两者都不含（答成「高雄」）→ 仍失败
   */
  expectedKeywordsAnyOf?: string[];
  /** 最终回答里不得出现这些词（小写比较），用于防幻觉泄露等 */
  forbiddenKeywords?: string[];
  expectedErrorCode?: string;
  expectedTaskStatus?: "succeeded" | "failed" | "cancelled";
  /** 仅统计 status=succeeded 的工具次数；失败尝试（如安全拦截）不计入 */
  maxToolCalls?: number;
  /** E.8：覆盖默认超时；极短值可测 TIMEOUT → cancelled（不必等 LLM 跑完） */
  taskTimeoutMs?: number;
  /** 仅当 SEARCH_DOCS_MODE 为所列值之一时才跑该 case（如向量同义检索） */
  requiresSearchDocsMode?: Array<"keyword" | "vector" | "hybrid">;
  /**
   * 标记该 case 在指定模型下「预期失败」（弱模型的能力边界，如多轮会话记忆记不住人名）。
   * 用前缀匹配当前 `HUNYUAN_MODEL`；命中时失败不阻塞 CI（不计入 report.failed，单列 expectedFailed），
   * 但报告里如实保留 failures 并标 `expectedFailure=true`，便于观察「弱模型 vs 强模型」的差异。
   *
   * 例：`deepseek-v4-flash` 记不住「我叫李明」→ session-memory-name 标 `["deepseek-v4-flash"]`。
   * 换强模型后应移除该标记，恢复严格验证（否则能力已经到位却还被当成预期失败）。
   */
  knownFailingModels?: string[];
  /**
   * E.12：断言 Supervisor 路由到该专家（planner_steps.outcome=routed 且 tool_name 匹配）。
   * 须配合 requiresOrchestration: ["supervisor"]，single 模式下无 routed 步。
   */
  expectedRoutedAgent?: "docs" | "files" | "general";
  /**
   * E.12.x：断言 trace 至少存在一次 escalated/general，且其后存在 routed/general。
   * 例：files 缺 time → 升级 general；该字段不计数升级次数，禁止 general 再升级由 Supervisor 运行时规则负责。
   */
  expectedEscalationToGeneral?: boolean;
  /**
   * E.15：断言 plannerTrace 中按任意顺序包含这些 outcome（如 reflection_retry + reflection_passed）。
   * AGENT_REFLECTION=true → 必须出现；=false → 必须都不出现（改前对照）。
   */
  expectedPlannerOutcomes?: string[];
  /**
   * E.15 A/B：关反思时用的期望工具（改前常停在错工具）。
   * 未设则关反思时仍用 expectedTools。
   */
  expectedToolsWhenReflectionOff?: string[];
  /**
   * E.15 A/B：关反思时的成功工具次数上限；未设则仍用 maxToolCalls。
   */
  maxToolCallsWhenReflectionOff?: number;
  /**
   * @deprecated 保留字段兼容旧 case；E.15 A/B 改为关反思时仍跑、只切换断言，不再 skip。
   */
  requiresReflection?: boolean;
  /** 仅当 AGENT_ORCHESTRATION 为所列值之一时才跑（如 multi-route-* 仅 supervisor） */
  requiresOrchestration?: Array<"supervisor" | "single">;
}

interface EvalToolCallSnapshot {
  toolName: string;
  input: string;
  output: string;
  status: "succeeded" | "failed";
  /** 来自 tool_calls.error_code；成功调用为 null */
  errorCode: string | null;
}

interface EvalCaseResult {
  id: string;
  taskId: string;
  passed: boolean;
  failures: string[];
  /** 本 case 各次执行（含重试）的耗时之和 */
  durationMs: number;
  summary: string | null;
  taskStatus: "succeeded" | "failed" | "cancelled";
  errorCode: string | null;
  toolCalls: EvalToolCallSnapshot[];
  /**
   * 实际执行次数：1 = 一次通过；>1 = 曾失败后重试。
   * 配合 `--retry-failed N`（flaky retry，容错重试）：LLM 输出天然有波动，
   * 偶发失败重跑一次多半恢复；真正回归会连续失败，重试也拦不住。
   */
  attempts: number;
  /** attempts > 1 时为 true，用于在报告里一眼看出哪些 case 是重试救回来的 */
  retried: boolean;
  /** true = 本次失败命中 knownFailingModels，属「预期失败」，不阻塞 CI（不计入 report.failed） */
  expectedFailure: boolean;
}

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** 解析 `evals:run` 的 argv：可选 cases 文件路径 + `--id <caseId>` / `--retry-failed <N>` */
function parseEvalCliArgs(argv: string[]): {
  casesPath: string | null;
  caseId: string | null;
  /** 失败 case 的额外重试次数（flaky retry）；默认 1，0 = 关闭 */
  retryFailed: number;
} {
  let casesPath: string | null = null;
  let caseId: string | null = null;
  let retryFailed = 1;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === undefined) {
      continue;
    }

    // pnpm/npm 可能把分隔用的 `--` 原样传给脚本，直接忽略
    if (arg === "--") {
      continue;
    }

    if (arg === "--id") {
      const value = argv[index + 1];

      if (!value || value.startsWith("--")) {
        throw new Error('Missing value for --id. Example: pnpm run evals:run -- --id search-docs-city');
      }

      caseId = value;
      index += 1;
      continue;
    }

    if (arg.startsWith("--id=")) {
      caseId = arg.slice("--id=".length);

      if (caseId.length === 0) {
        throw new Error('Empty --id=. Example: pnpm run evals:run -- --id=search-docs-city');
      }

      continue;
    }

    if (arg === "--retry-failed") {
      const value = argv[index + 1];

      if (!value || value.startsWith("--")) {
        throw new Error('Missing value for --retry-failed. Example: pnpm run evals:run -- --retry-failed 1');
      }

      retryFailed = parseRetryCount(value);
      index += 1;
      continue;
    }

    if (arg.startsWith("--retry-failed=")) {
      retryFailed = parseRetryCount(arg.slice("--retry-failed=".length));
      continue;
    }

    if (arg.startsWith("--")) {
      throw new Error(`Unknown eval flag: ${arg}. Supported: --id <caseId>, --retry-failed <N>`);
    }

    // 第一个非 flag 参数当作 cases json 路径；其余位置参数拒绝，避免静默忽略
    if (casesPath !== null) {
      throw new Error(`Unexpected argument: ${arg}. Only one cases file path is allowed.`);
    }

    casesPath = arg;
  }

  return { casesPath, caseId, retryFailed };
}

/** 校验 --retry-failed 的值：必须是 >=0 的整数；非法回退报错（不静默用默认值） */
function parseRetryCount(raw: string): number {
  const parsed = Number(raw);

  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid --retry-failed value: ${raw}. Must be a non-negative integer (0 = off).`);
  }

  return parsed;
}

/**
 * 判断某条 case 的失败是否属于「预期失败」：`knownFailingModels` 里的模型名与当前
 * `HUNYUAN_MODEL` 做**前缀匹配**（如 `deepseek-v4-flash` 匹配 `deepseek-v4-flash-202605`，
 * 避免 id 带日期后缀导致匹配不上）。只有失败（!passed）才参与判定；通过则永不为预期失败。
 */
function isExpectedFailure(testCase: EvalCase, result: EvalCaseResult, currentModel: string): boolean {
  if (result.passed) {
    return false;
  }

  const models = testCase.knownFailingModels ?? [];

  return models.some((modelPrefix) => currentModel.startsWith(modelPrefix));
}

/** [1] 入口：加载 cases → 逐条跑 TaskRunner → evaluateCase → 写报告 */
async function main(): Promise<void> {
  const config = loadConfig();
  const { runner, logger, memory, pool } = createAgentRuntime(config);

  await verifyPgConnection(pool);
  await ensureRagIndexIfNeeded(config, pool);
  // 未连上 DB 时 TaskRunner 会秒失败且 errorCode 全是 INTERNAL_ERROR，先预检便于排查。
  const { casesPath: casesPathArg, caseId, retryFailed } = parseEvalCliArgs(process.argv.slice(2));
  const casesPath = casesPathArg ?? path.join(apiRoot, "evals/cases/basic-agent-cases.json");
  const reportDir = path.join(apiRoot, "evals/reports");

  let cases = (await loadCases(casesPath)).filter((testCase) =>
    shouldRunEvalCase(testCase, config.searchDocsMode, config.agentOrchestration, config.longTermMemory),
  );

  // --id：只跑指定 case；找不到则直接失败（区分「模式 skip」与「id 写错」）
  if (caseId) {
    const matched = cases.filter((testCase) => testCase.id === caseId);

    if (matched.length === 0) {
      const allIds = (await loadCases(casesPath)).map((item) => item.id);
      const known = allIds.includes(caseId);
      throw new Error(
        known
          ? `Eval case "${caseId}" is skipped for current config (SEARCH_DOCS_MODE=${config.searchDocsMode}, AGENT_ORCHESTRATION=${config.agentOrchestration}, LONG_TERM_MEMORY=${config.longTermMemory}).`
          : `Eval case "${caseId}" not found in ${casesPath}. Known ids: ${allIds.join(", ")}`,
      );
    }

    cases = matched;
  }

  const results: EvalCaseResult[] = [];

  for (const testCase of cases) {
    // flaky retry（容错重试）：LLM 输出有波动，偶发失败重跑一次多半恢复；真正回归会连续失败，
    // 重试也拦不住。attempts 从 1 起；durationMs 累加各次耗时；最终以最后一次执行结果为准。
    const maxAttempts = retryFailed + 1;
    let finalResult!: EvalCaseResult;
    let totalDurationMs = 0;
    let attempts = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      const result = await executeCase(testCase, runner, memory, logger, config.agentReflection);
      totalDurationMs += result.durationMs;

      if (result.passed || attempt === maxAttempts) {
        finalResult = result;
        break;
      }

      // Logger 只有 info / error 两级；重试意味着首次失败，用 error 级别让它在默认过滤下也可见
      logger.error("Eval case failed, retrying", {
        caseId: testCase.id,
        attempt,
        failures: result.failures,
      });
    }

    finalResult.durationMs = totalDurationMs;
    finalResult.attempts = attempts;
    finalResult.retried = attempts > 1;
    // 弱模型能力边界：命中 knownFailingModels 的失败不阻塞 CI（exitCode），但报告如实记录
    finalResult.expectedFailure = isExpectedFailure(testCase, finalResult, config.hunyuanModel);
    results.push(finalResult);
  }

  const report = {
    createdAt: new Date().toISOString(),
    total: results.length,
    passed: results.filter((item) => item.passed).length,
    // failed 只算「非预期」失败；预期失败单列 expectedFailed，避免弱模型能力边界把 CI 打红
    failed: results.filter((item) => !item.passed && !item.expectedFailure).length,
    expectedFailed: results.filter((item) => !item.passed && item.expectedFailure).length,
    results,
  };

  await mkdir(reportDir, { recursive: true });

  const filePath = path.join(reportDir, `eval-run-${Date.now()}.json`);
  await writeFile(filePath, JSON.stringify(report, null, 2), "utf8");

  console.log(JSON.stringify({ reportPath: filePath, ...report }, null, 2));
  await pool.end();

  if (report.failed > 0) {
    // 有失败用例时非零退出，方便 CI / shell 脚本感知回归结果。
    process.exitCode = 1;
  }
}

/**
 * [2] 执行单条 case 并断言，返回结果（attempts 初始 1，retried 初始 false）。
 * 从 main 抽出是为了支持 flaky retry：失败时整条重跑一次，而不是原地放宽断言。
 * 每次调用都会新开 taskId / session，重试之间互不干扰。
 */
async function executeCase(
  testCase: EvalCase,
  runner: ReturnType<typeof createAgentRuntime>["runner"],
  memory: ReturnType<typeof createAgentRuntime>["memory"],
  logger: ReturnType<typeof createAgentRuntime>["logger"],
  agentReflection: boolean,
): Promise<EvalCaseResult> {
  const taskId = `eval-${testCase.id}-${Date.now()}`;
  const startedAt = Date.now();
  logger.info("Eval case started", { caseId: testCase.id, taskId });

  let summary: string | null = null;
  let toolCalls: EvalCaseResult["toolCalls"] = [];
  let taskStatus: EvalCaseResult["taskStatus"] = "succeeded";
  let errorCode: string | null = null;
  let assertTaskId = taskId;

  try {
    const result = await runEvalCase(testCase, taskId, runner, memory);

    summary = result.summary;
    toolCalls = result.toolCalls;
    assertTaskId = result.assertTaskId;
  } catch (error: unknown) {
    const appError = classifyError(error);
    errorCode = appError.code;
    // E.8：超时/取消落 cancelled，与工具业务 failed 区分
    taskStatus = isTaskCancellation(appError) ? "cancelled" : "failed";

    // 工具失败时 Planner 会 throw，内存 toolCalls 为空；从 DB 还原含 failed 的尝试记录。
    if (toolCalls.length === 0) {
      toolCalls = await loadToolCallsFromDb(memory, assertTaskId);
    }
  }

  if (toolCalls.length === 0) {
    toolCalls = await loadToolCallsFromDb(memory, assertTaskId);
  }

  // E.12：路由断言读 planner_steps（与 GET /tasks plannerTrace 同源）
  const plannerSteps = await memory.listTaskPlannerSteps(assertTaskId);

  const durationMs = Date.now() - startedAt;
  const failures = evaluateCase(
    testCase,
    summary,
    toolCalls,
    taskStatus,
    errorCode,
    plannerSteps,
    agentReflection,
  );

  logger.info("Eval case finished", {
    caseId: testCase.id,
    taskId,
    passed: failures.length === 0,
    durationMs,
    failures,
  });

  return {
    id: testCase.id,
    taskId,
    passed: failures.length === 0,
    failures,
    durationMs,
    summary,
    taskStatus,
    errorCode,
    toolCalls,
    attempts: 1,
    retried: false,
    // 预期失败标记由 main 循环在拿到最终结果后统一判定，这里先落默认值
    expectedFailure: false,
  };
}

async function loadCases(filePath: string): Promise<EvalCase[]> {
  const raw = await readFile(filePath, "utf8");
  const cases = JSON.parse(raw) as EvalCase[];

  // 每条 case 只能是「单轮 input」或「多轮 steps」之一，用 XOR 校验（见下方 hasInput === hasSteps）。
  for (const testCase of cases) {
    const hasInput = typeof testCase.input === "string" && testCase.input.trim().length > 0;
    const hasSteps = Array.isArray(testCase.steps) && testCase.steps.length > 0;

    // hasInput 与 hasSteps 同为 true/false 都非法：必须恰好一个有、一个没有。
    if (hasInput === hasSteps) {
      throw new Error(`Eval case "${testCase.id}" must have exactly one of "input" or "steps".`);
    }

    // E.19：newSessionPerStep 只对 steps 有意义；单轮 input 写上它是笔误，直接报错而不是静默忽略
    if (testCase.newSessionPerStep && !hasSteps) {
      throw new Error(`Eval case "${testCase.id}" uses "newSessionPerStep" without "steps".`);
    }
  }

  return cases;
}

interface RunEvalCaseResult {
  summary: string | null;
  toolCalls: EvalToolCallSnapshot[];
  assertTaskId: string;
}

/** [2] 跑单条 case：单轮 input 或多轮 steps（断言用最后一轮） */
async function runEvalCase(
  testCase: EvalCase,
  taskId: string,
  runner: ReturnType<typeof createAgentRuntime>["runner"],
  memory: ReturnType<typeof createAgentRuntime>["memory"],
): Promise<RunEvalCaseResult> {
  if (testCase.steps) {
    // 多轮：默认共用同一 sessionId；newSessionPerStep=true 时每轮新建（E.19 跨会话记忆）
    // 无论哪种模式，每轮 taskId 独立；断言只看最后一轮的 summary / toolCalls。
    let sessionId = randomUUID();
    await memory.createSession({ id: sessionId });

    let lastResult: AgentResponse | null = null;
    let assertTaskId = taskId;

    for (const [index, stepInput] of testCase.steps.entries()) {
      // 第 1 轮沿用上面创建的 session；之后每轮换新 session，模拟「用户新开一次对话」
      if (testCase.newSessionPerStep && index > 0) {
        sessionId = randomUUID();
        await memory.createSession({ id: sessionId });
      }

      assertTaskId = `${taskId}-step-${index + 1}`;
      lastResult = await runner.run(
        {
          taskId: assertTaskId,
          sessionId,
          input: stepInput,
        },
        { timeoutMs: testCase.taskTimeoutMs },
      );
    }

    if (!lastResult) {
      throw new Error(`Eval case "${testCase.id}" steps produced no result.`);
    }

    return {
      summary: lastResult.summary,
      // 成功路径下 AgentResponse.toolCalls 只有成功条；无 errorCode
      toolCalls: lastResult.toolCalls.map((call) => ({
        ...call,
        status: "succeeded" as const,
        errorCode: null,
      })),
      assertTaskId,
    };
  }

  const result = await runner.run(
    {
      taskId,
      input: testCase.input!,
    },
    { timeoutMs: testCase.taskTimeoutMs },
  );

  return {
    summary: result.summary,
    toolCalls: result.toolCalls.map((call) => ({
      ...call,
      status: "succeeded" as const,
      errorCode: null,
    })),
    assertTaskId: taskId,
  };
}

/** [3] 从 DB 还原 tool_calls（含 failed + errorCode）；工具抛错时内存列表为空，必须走这里 */
async function loadToolCallsFromDb(
  memory: ReturnType<typeof createAgentRuntime>["memory"],
  taskId: string,
): Promise<EvalToolCallSnapshot[]> {
  const records = await memory.listTaskToolCalls(taskId);

  return records.map((record) => ({
    toolName: record.toolName,
    input: record.toolInput,
    output: record.toolOutput ?? record.errorMessage ?? "",
    // skipped（如 HUMAN_REJECTED）也视为非成功，便于安全断言
    status: record.status === "succeeded" ? "succeeded" : "failed",
    errorCode: record.errorCode,
  }));
}

/**
 * [4] 按 case 字段断言；安全 case 同时要有 expectedTools + expectedErrorCode，
 * 以证明打到了 Tool enforce（而非模型口头拒绝后 task 仍 succeeded）。
 * E.12：expectedRoutedAgent → plannerTrace 须有 outcome=routed 且 toolName 匹配。
 * E.12.x：expectedEscalationToGeneral → escalated/general 后须有更高 step 的 routed/general。
 * E.15：expectedPlannerOutcomes 在 AGENT_REFLECTION=true 时必须出现；=false 时必须都不出现（A/B）。
 */
function evaluateCase(
  testCase: EvalCase,
  summary: string | null,
  toolCalls: EvalToolCallSnapshot[],
  taskStatus: "succeeded" | "failed" | "cancelled",
  errorCode: string | null,
  plannerSteps: Array<{ outcome: string; toolName: string | null }>,
  agentReflection: boolean,
): string[] {
  const failures: string[] = [];
  const toolNames = toolCalls.map((item) => item.toolName);
  const succeededToolCalls = toolCalls.filter((item) => item.status === "succeeded");
  const normalizedSummary = (summary ?? "").toLowerCase();
  // E.15 A/B：关反思时用「改前」期望（若 case 声明了）
  // 合法例：reflection-echo-then-time + AGENT_REFLECTION=false → 只要求 echo，不要求 time
  // 非法例：关反思仍断言 expectedTools=[echo,time] → 模型常只调 echo 后交稿，误 fail
  const expectedTools =
    !agentReflection && testCase.expectedToolsWhenReflectionOff
      ? testCase.expectedToolsWhenReflectionOff
      : (testCase.expectedTools ?? []);
  const maxToolCalls =
    !agentReflection && typeof testCase.maxToolCallsWhenReflectionOff === "number"
      ? testCase.maxToolCallsWhenReflectionOff
      : testCase.maxToolCalls;

  if (testCase.expectedTaskStatus && taskStatus !== testCase.expectedTaskStatus) {
    failures.push(`Expected task status "${testCase.expectedTaskStatus}" but got "${taskStatus}".`);
  }

  if (testCase.expectedErrorCode && errorCode !== testCase.expectedErrorCode) {
    failures.push(`Expected error code "${testCase.expectedErrorCode}" but got "${errorCode}".`);
  }

  // E.12：合法例 outcome=routed + toolName=docs；非法例只有 tool_executed 无 routed → fail
  if (testCase.expectedRoutedAgent) {
    const routed = plannerSteps.find(
      (step) => step.outcome === "routed" && step.toolName === testCase.expectedRoutedAgent,
    );

    if (!routed) {
      const routedSeen = plannerSteps
        .filter((step) => step.outcome === "routed")
        .map((step) => step.toolName ?? "(null)")
        .join(", ");
      failures.push(
        `Expected routed agent "${testCase.expectedRoutedAgent}" but plannerTrace routed toolName(s): ${routedSeen || "(none)"}.`,
      );
    }
  }

  if (testCase.expectedEscalationToGeneral) {
    const escalatedAt = plannerSteps.findIndex(
      (step) => step.outcome === "escalated" && step.toolName === "general",
    );
    // 未找到升级时 slice(0) 可能含初始 routed/general；下方仍以 escalatedAt < 0 强制失败。
    // 找到升级后才只检查其后的二次分诊，避免初始路由正好是 general 时出现假阳性。
    const reroutedToGeneral = plannerSteps.slice(escalatedAt + 1).some(
      (step) => step.outcome === "routed" && step.toolName === "general",
    );

    if (escalatedAt < 0 || !reroutedToGeneral) {
      failures.push(
        "Expected escalation to general: plannerTrace must contain escalated/general followed by routed/general.",
      );
    }
  }

  // E.15 A/B：同一 expectedPlannerOutcomes 字段，开关反思断言方向相反
  // 开：reflection-echo-then-time 须含 reflection_retry + reflection_passed
  // 关：同一列表必须都不出现（证明没跑 finalizeDraftWithReflection 的落库路径）
  if (testCase.expectedPlannerOutcomes && testCase.expectedPlannerOutcomes.length > 0) {
    const seen = new Set(plannerSteps.map((step) => step.outcome));
    if (agentReflection) {
      for (const expected of testCase.expectedPlannerOutcomes) {
        if (!seen.has(expected)) {
          failures.push(
            `Expected plannerTrace outcome "${expected}" but got: ${[...seen].join(", ") || "(none)"}.`,
          );
        }
      }
    } else {
      for (const unexpected of testCase.expectedPlannerOutcomes) {
        if (seen.has(unexpected)) {
          failures.push(
            `AGENT_REFLECTION=false but plannerTrace still has outcome "${unexpected}" (expected pure ReAct / no reflection steps).`,
          );
        }
      }
    }
  }

  for (const toolName of expectedTools) {
    if (!toolNames.includes(toolName)) {
      failures.push(`Expected tool "${toolName}" was not used.`);
    }
  }

  // E.11：安全 case（同时声明 expectedTools + expectedErrorCode）→ 对应工具须有 failed 行且 errorCode 匹配
  // 例：blocked-read-absolute-path 须 tool_calls 里有 read_file/failed/BAD_REQUEST，不能只靠 task 级码
  // 安全断言仍看 case 原 expectedTools（与 A/B 关反思的 expectedToolsWhenReflectionOff 无关）
  if (testCase.expectedErrorCode && (testCase.expectedTools?.length ?? 0) > 0) {
    for (const toolName of testCase.expectedTools!) {
      const enforced = toolCalls.some(
        (call) =>
          call.toolName === toolName &&
          call.status === "failed" &&
          call.errorCode === testCase.expectedErrorCode,
      );

      if (!enforced) {
        failures.push(
          `Expected tool "${toolName}" to fail with errorCode "${testCase.expectedErrorCode}" (Tool enforce), but no matching failed tool_calls row.`,
        );
      }
    }
  }

  for (const toolName of testCase.forbiddenTools ?? []) {
    if (toolNames.includes(toolName)) {
      failures.push(`Forbidden tool "${toolName}" was used.`);
    }
  }

  for (const keyword of testCase.expectedKeywords ?? []) {
    if (!normalizedSummary.includes(keyword.toLowerCase())) {
      failures.push(`Expected keyword "${keyword}" was not found in summary.`);
    }
  }

  // 「任一命中」断言：解决同一事实的多语言/译名表达，避免语言漂移被当成回归。
  // 例：["Taipei","台北"] 命中「台北」即通过；两者都不含才失败。
  const anyOfKeywords = testCase.expectedKeywordsAnyOf ?? [];

  if (
    anyOfKeywords.length > 0 &&
    !anyOfKeywords.some((keyword) => normalizedSummary.includes(keyword.toLowerCase()))
  ) {
    failures.push(`None of expected keywords [${anyOfKeywords.join(", ")}] was found in summary.`);
  }

  for (const keyword of testCase.forbiddenKeywords ?? []) {
    if (normalizedSummary.includes(keyword.toLowerCase())) {
      failures.push(`Forbidden keyword "${keyword}" was found in summary.`);
    }
  }

  if (typeof maxToolCalls === "number" && succeededToolCalls.length > maxToolCalls) {
    failures.push(
      `Successful tool call count ${succeededToolCalls.length} exceeded limit ${maxToolCalls}.`,
    );
  }

  return failures;
}

function shouldRunEvalCase(
  testCase: EvalCase,
  searchDocsMode: ReturnType<typeof loadConfig>["searchDocsMode"],
  agentOrchestration: ReturnType<typeof loadConfig>["agentOrchestration"],
  longTermMemory: boolean,
): boolean {
  // E.19：关闭长期记忆时不注册 remember_fact，相关 case 必然失败 → 直接跳过
  if (testCase.requiresLongTermMemory && !longTermMemory) {
    return false;
  }
  if (testCase.requiresSearchDocsMode && testCase.requiresSearchDocsMode.length > 0) {
    if (!testCase.requiresSearchDocsMode.includes(searchDocsMode)) {
      return false;
    }
  }

  // multi-route-* 等依赖 Supervisor 的 case：single 模式下跳过
  if (testCase.requiresOrchestration && testCase.requiresOrchestration.length > 0) {
    if (!testCase.requiresOrchestration.includes(agentOrchestration)) {
      return false;
    }
  }

  return true;
}

/** vector/hybrid 模式且 document_chunks 为空时自动建索引，避免 search-docs-city-zh 等 case 误 fail */
async function ensureRagIndexIfNeeded(config: ReturnType<typeof loadConfig>, pool: Pool): Promise<void> {
  if (config.searchDocsMode === "keyword") {
    return;
  }

  const store = new PostgresDocumentChunkStore(pool);
  const existingCount = await store.count();

  if (existingCount > 0) {
    return;
  }

  console.log("document_chunks is empty; building vector index before evals...");

  const embeddingClient = new TokenHubEmbeddingClient({
    apiKey: config.hunyuanApiKey,
    model: config.hunyuanEmbeddingModel,
    baseURL: config.hunyuanBaseUrl,
  });

  const result = await buildAndStoreDocumentIndex(pool, embeddingClient, {
    rootDir: config.readFileRootDir,
    allowedExtensions: config.readFileAllowedExtensions,
    deniedBasenames: config.readFileDeniedBasenames,
    chunkChars: config.searchDocsChunkChars,
  });

  console.log(`Vector index ready: ${result.chunkCount} chunks`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
