/**
 * HTTP 服务入口（`pnpm run dev:server` 启动此文件）。
 *
 * 请求大致分四类：
 * 1. Agent 执行：POST /agent/run（一次性 JSON）、POST /agent/stream（SSE 推送进度）
 * 2. Session 查询：GET /sessions、GET /sessions/:id、GET .../messages、PATCH .../archive
 * 3. Task 观测与控制：GET /tasks/:id；POST /tasks/:id/cancel（E.8）；POST /tasks/:id/confirm（E.10）
 * 4. 健康检查：GET /health
 *
 * 编排链：本文件 → prepareAgentRun → TaskRunner → SupervisorAgent(可选) / PlannerAgent → LlmClient / Tools → MemoryStore(Postgres)
 *
 * E.13：除 /health 外的所有路由先过 rate-limiter（按 IP 计数）再过 auth.ts（Bearer token）；
 * 两者都是进程内状态，鉴权 token 未配置时视为学习环境显式关闭（详见 config/env.ts apiAuthToken 注释）。
 *
 * E.18：每个请求先 resolveTraceId 生成/复用 traceId → requestLogger = logger.child({ traceId })；
 * 请求内所有日志共用该 id，并经 runner.run 透传进任务层；响应头回写 x-trace-id 供客户端排查。
 */
import "dotenv/config";

import {
  ConfirmTaskRequestSchema,
  ListMemoriesQuerySchema,
  ListSessionsQuerySchema,
  RunAgentRequestSchema,
} from "@agent-app/api-contract";
import type { AgentStreamEvent } from "@agent-app/api-contract";
import { createServer } from "node:http";

import { createAgentRuntime } from "./app/create-agent-runtime.js";
import { loadConfig } from "./config/env.js";
import { requireApiAuth } from "./http/auth.js";
import { getPathSegments, readJsonBody } from "./http/http-request.js";
import { buildErrorPayload, HTTP_STATUS, statusForError, writeJson } from "./http/http-response.js";
import { prepareAgentRun } from "./http/prepare-agent-run.js";
import { RateLimiter } from "./http/rate-limiter.js";
import { endSseResponse, initSseResponse, writeSseEvent } from "./http/sse-response.js";
import { TRACE_ID_HEADER, resolveTraceId } from "./http/trace-id.js";
import { parseSchema } from "./http/validation.js";
import { AppError, classifyError } from "./shared/app-error.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const { runner, logger, memory, pool, runningTasks, confirmations } = createAgentRuntime(config);
  const rateLimiter = new RateLimiter(config.rateLimitWindowMs, config.rateLimitMaxRequests);

  // E.13：这是保护本服务对外接口的开关，未设置时明确 warn——不要和 dev 惯性下的“反正本地跑”混淆
  if (config.apiAuthToken === null) {
    logger.error("API_AUTH_TOKEN is not set — all HTTP endpoints are unauthenticated (local learning use only).");
  }

  const server = createServer(async (req, res) => {
    // E.18：每个请求先确定 traceId（追踪 ID，标识一次 HTTP 请求的日志关联键，见 trace-id.ts）；
    // requestLogger 让本次请求内所有日志（HTTP 层 + 透传给 TaskRunner 的）都带同一 traceId，
    // grep 一个 id 即可串起「HTTP 入口 → LLM 调用 → 工具执行」。不落库、不进响应体（【H 节】命名约定）。
    const traceId = resolveTraceId(req);
    const requestLogger = logger.child({ traceId });
    res.setHeader(TRACE_ID_HEADER, traceId);

    try {
      // 浏览器跨域预检；本地前端 dev 需要
      if (req.method === "OPTIONS") {
        writeJson(res, HTTP_STATUS.noContent, null);
        return;
      }

      const requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const pathSegments = getPathSegments(requestUrl);

      if (req.method === "GET" && requestUrl.pathname === "/health") {
        writeJson(res, HTTP_STATUS.ok, { ok: true, time: new Date().toISOString() });
        return;
      }

      // E.13：健康检查之外的所有接口都要过限流 + 鉴权；顺序故意先限流再鉴权——
      // 避免无 token 的暴力尝试也能无限占用请求处理（限流以 IP 计数，鉴权失败一样计数）
      rateLimiter.check(req.socket.remoteAddress ?? "unknown");
      requireApiAuth(req, config.apiAuthToken);

      // --- Agent 执行（同步 JSON vs SSE 流式，共用 prepareAgentRun 建 session/task）---
      if (req.method === "POST" && requestUrl.pathname === "/agent/run") {
        const body = await readJsonBody(req);
        const agentRequest = parseSchema(RunAgentRequestSchema, body, "Request body");
        const { sessionId, taskId } = await prepareAgentRun(memory, agentRequest);
        // E.18：traceId 透传给 TaskRunner，任务内（Planner / LLM / 工具）日志与 HTTP 层共用同一 id
        const result = await runner.run({ taskId, sessionId, input: agentRequest.input }, { traceId });

        writeJson(res, HTTP_STATUS.ok, { sessionId, taskId, result });
        return;
      }

      if (req.method === "POST" && requestUrl.pathname === "/agent/stream") {
        const body = await readJsonBody(req);
        const agentRequest = parseSchema(RunAgentRequestSchema, body, "Request body");
        const { sessionId, taskId } = await prepareAgentRun(memory, agentRequest);

        initSseResponse(res);

        // E.8 手测：首帧立刻带上 taskId，不必等 LLM；取消时终端 B 可直接抄
        writeSseEvent(res, "thinking", {
          type: "thinking",
          taskId,
          step: 1,
        });

        // E.8：客户端断开 SSE 时 abort，避免关页后后端继续空跑
        const disconnectController = new AbortController();
        const onRequestClose = () => {
          if (!res.writableFinished && !disconnectController.signal.aborted) {
            disconnectController.abort(new AppError("CANCELLED", "SSE client disconnected."));
          }
        };
        req.on("close", onRequestClose);

        const emitStream = (event: AgentStreamEvent) => {
          writeSseEvent(res, event.type, event);
        };

        try {
          const result = await runner.run(
            { taskId, sessionId, input: agentRequest.input },
            { emitStream, signal: disconnectController.signal, traceId },
          );

          writeSseEvent(res, "done", {
            type: "done",
            sessionId,
            taskId,
            result,
          });
        } catch (error: unknown) {
          const appError = classifyError(error);

          // E.18：requestLogger 带 traceId；同请求内 stream 失败日志可与任务内日志对上
          requestLogger.error("Agent stream failed", {
            taskId,
            code: appError.code,
            message: appError.message,
          });

          writeSseEvent(res, "error", {
            type: "error",
            taskId,
            code: appError.code,
            message: appError.message,
          });
        } finally {
          req.off("close", onRequestClose);
          endSseResponse(res);
        }

        return;
      }

      // --- E.19：跨会话长期记忆（只读排查；写入只走 remember_fact 工具）---
      if (req.method === "GET" && requestUrl.pathname === "/memories") {
        const query = parseSchema(
          ListMemoriesQuerySchema,
          Object.fromEntries(requestUrl.searchParams),
          "Query parameters",
        );
        const memories = await memory.listLongTermMemories({
          // 不传 scope 时用服务端配置，避免手测查错作用域
          scope: query.scope ?? config.longTermMemoryScope,
          limit: query.limit,
        });

        writeJson(res, HTTP_STATUS.ok, { memories });
        return;
      }

      // --- Session 查询与归档（只读/软删，不触发 Agent）---
      if (req.method === "GET" && requestUrl.pathname === "/sessions") {
        const query = parseSchema(
          ListSessionsQuerySchema,
          Object.fromEntries(requestUrl.searchParams),
          "Query parameters",
        );
        const sessions = await memory.listSessions(query);

        writeJson(res, HTTP_STATUS.ok, { sessions });
        return;
      }

      if (req.method === "GET" && pathSegments[0] === "sessions" && pathSegments.length === 2) {
        const sessionId = pathSegments[1];
        const [session, tasks] = await Promise.all([
          memory.getSession(sessionId),
          memory.listSessionTasks(sessionId),
        ]);

        if (!session) {
          throw new AppError("NOT_FOUND", `Session "${sessionId}" was not found.`);
        }

        writeJson(res, HTTP_STATUS.ok, { session, tasks });
        return;
      }

      if (req.method === "GET" && pathSegments[0] === "sessions" && pathSegments[2] === "messages") {
        const sessionId = pathSegments[1];
        const session = await memory.getSession(sessionId);

        if (!session) {
          throw new AppError("NOT_FOUND", `Session "${sessionId}" was not found.`);
        }

        const messages = await memory.listAllSessionMessages(sessionId);
        writeJson(res, HTTP_STATUS.ok, { sessionId, messages });
        return;
      }

      if (req.method === "PATCH" && pathSegments[0] === "sessions" && pathSegments[2] === "archive") {
        const sessionId = pathSegments[1];
        const session = await memory.getSession(sessionId);

        if (!session) {
          throw new AppError("NOT_FOUND", `Session "${sessionId}" was not found.`);
        }

        await memory.updateSession(sessionId, { status: "archived" });
        const updatedSession = await memory.getSession(sessionId);
        writeJson(res, HTTP_STATUS.ok, { session: updatedSession });
        return;
      }

      // --- Task 详情：对话、工具、规划决策链、E.9 成本/耗时、E.10 待确认载荷 ---
      if (req.method === "GET" && pathSegments[0] === "tasks" && pathSegments.length === 2) {
        const taskId = pathSegments[1];
        const [task, messages, toolCalls, plannerTrace, metrics] = await Promise.all([
          memory.getTask(taskId),
          memory.list(taskId),
          memory.listTaskToolCalls(taskId),
          // plannerTrace = planner_steps 决策链；toolCalls = 实际执行过的工具（非分布式 traceId）。
          memory.listTaskPlannerSteps(taskId),
          // metrics = task_metrics 聚合观测（token/成本）；与 plannerTrace / traceId 都不同。
          memory.getTaskMetrics(taskId),
        ]);

        if (!task) {
          throw new AppError("NOT_FOUND", `Task "${taskId}" was not found.`);
        }

        // E.10：pendingConfirmation 来自进程内 Registry，不是 DB 列
        // 例：挂起中 → { step, toolName, toolInput }；已结束 / 孤儿 → null（即便 status 仍可能是 awaiting）
        writeJson(res, HTTP_STATUS.ok, {
          task,
          messages,
          toolCalls,
          plannerTrace,
          metrics,
          pendingConfirmation: confirmations.getPending(taskId),
        });
        return;
      }

      // --- E.10：批准/拒绝待确认工具（仅 awaiting_confirmation 且本进程有 waiter）---
      if (
        req.method === "POST" &&
        pathSegments[0] === "tasks" &&
        pathSegments[2] === "confirm" &&
        pathSegments.length === 3
      ) {
        const taskId = pathSegments[1]!;
        const body = await readJsonBody(req);
        const { decision } = parseSchema(ConfirmTaskRequestSchema, body, "Request body");
        const task = await memory.getTask(taskId);

        if (!task) {
          throw new AppError("NOT_FOUND", `Task "${taskId}" was not found.`);
        }

        // 已 ended / 还在 running（未到门控）→ 软失败，不抛 4xx，便于客户端轮询
        // 例：对 succeeded 的 task confirm → accepted:false
        if (task.status !== "awaiting_confirmation") {
          writeJson(res, HTTP_STATUS.ok, {
            taskId,
            accepted: false,
            decision: null,
            status: task.status,
          });
          return;
        }

        const accepted = confirmations.resolve(taskId, decision);

        if (!accepted) {
          // 孤儿：DB 仍是 awaiting_confirmation，但进程重启后无 waiter → 硬错误，提示 cancel
          throw new AppError(
            "BAD_REQUEST",
            `Task "${taskId}" is awaiting_confirmation but has no in-process waiter (server may have restarted). Cancel it or re-run.`,
          );
        }

        // accepted:true 只表示 Promise 已唤醒；最终 status 仍须再 GET（approve 后会先变 running）
        writeJson(res, HTTP_STATUS.ok, {
          taskId,
          accepted: true,
          decision,
          status: task.status,
        });
        return;
      }

      // --- E.8 / E.10：取消 running 或 awaiting_confirmation 任务 ---
      if (
        req.method === "POST" &&
        pathSegments[0] === "tasks" &&
        pathSegments[2] === "cancel" &&
        pathSegments.length === 3
      ) {
        const taskId = pathSegments[1]!;
        const task = await memory.getTask(taskId);

        if (!task) {
          throw new AppError("NOT_FOUND", `Task "${taskId}" was not found.`);
        }

        // 终态不可取消：succeeded / failed / cancelled / pending
        if (task.status !== "running" && task.status !== "awaiting_confirmation") {
          writeJson(res, HTTP_STATUS.ok, {
            taskId,
            cancelled: false,
            status: task.status,
          });
          return;
        }

        const abortReason = new AppError("CANCELLED", `Task "${taskId}" was cancelled by client.`);
        const aborted = runningTasks.abort(taskId, abortReason);

        // 本进程仍有 AbortController（含挂在 confirmation wait 上的 signal）→ abort 即可，TaskRunner catch 落库
        if (aborted) {
          writeJson(res, HTTP_STATUS.ok, {
            taskId,
            cancelled: true,
            status: task.status,
          });
          return;
        }

        // 孤儿 awaiting_confirmation（重启后无 AbortController）：没有人会 catch，必须直接写 DB
        if (task.status === "awaiting_confirmation") {
          await memory.updateTask(taskId, {
            status: "cancelled",
            errorCode: "CANCELLED",
            errorMessage: abortReason.message,
            finishedAt: new Date().toISOString(),
          });
          confirmations.clear(taskId);

          writeJson(res, HTTP_STATUS.ok, {
            taskId,
            cancelled: true,
            status: "awaiting_confirmation",
          });
          return;
        }

        // running 但本进程无 controller（极少见，多实例/错进程）→ 无法 abort
        writeJson(res, HTTP_STATUS.ok, {
          taskId,
          cancelled: false,
          status: task.status,
        });
        return;
      }

      writeJson(res, HTTP_STATUS.notFound, { error: "Not found" });
    } catch (error: unknown) {
      const appError = classifyError(error);

      // E.18：兜底 catch 也用 requestLogger——查 4xx/5xx 日志时先拿响应头里的 x-trace-id 再 grep
      requestLogger.error("HTTP request failed", {
        code: appError.code,
        message: appError.message,
        details: appError.details,
      });

      writeJson(res, statusForError(appError.code), buildErrorPayload(appError));
    }
  });

  server.listen(config.port, () => {
    logger.info("HTTP server started", {
      port: config.port,
      healthUrl: `http://localhost:${config.port}/health`,
      runUrl: `http://localhost:${config.port}/agent/run`,
      streamUrl: `http://localhost:${config.port}/agent/stream`,
    });
  });

  let shuttingDown = false;

  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    logger.info("Shutting down HTTP server", { signal });

    rateLimiter.dispose();
    server.closeAllConnections?.();

    const finish = () => {
      void pool.end().finally(() => {
        process.exit(0);
      });
    };

    server.close(finish);

    // nodemon 重启时若 close 被 SSE 长连接拖住，强制释放端口
    setTimeout(finish, 500).unref();
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  const appError = classifyError(error);
  console.error(
    JSON.stringify(
      {
        level: "error",
        message: appError.message,
        code: appError.code,
        details: appError.details,
      },
      null,
      2,
    ),
  );
  process.exitCode = 1;
});
