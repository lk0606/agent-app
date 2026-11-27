/**
 * E.18：请求级 traceId（追踪 ID，分布式链路追踪里唯一标识一次 HTTP 请求的 ID）。
 *
 * 名词解释：
 * - traceId：一次 HTTP 请求的唯一标识。后端处理这次请求时打出的所有日志都会带上它，
 *   用 `grep <traceId>` 就能把「HTTP 入口 → LLM 调用 → 工具执行」的日志串成一条线。
 *   未来接 OpenTelemetry / Jaeger 时可直接复用同一个名字，不用改字段语义。
 * - 与 plannerTrace 的区别：plannerTrace 是「Planner 决策链」（落库 planner_steps 表），
 *   回答"模型为什么调这个工具"；traceId 是日志关联键，不落库、不进 API 响应体（见 current-status.md【H 节】）。
 *
 * 本文件执行链路（成功路径）：
 * [1] server.ts 每收到一个 HTTP 请求 → resolveTraceId(req) 取 traceId
 *     （优先复用客户端带来的 x-trace-id 头，便于跨服务串联；没有则用 randomUUID 生成）
 * [2] server.ts → res.setHeader("x-trace-id", traceId) 回写响应头（客户端/网关可记录）
 * [3] server.ts → logger.child({ traceId }) 生成 requestLogger，本次请求内所有 HTTP 层日志
 *     以及传入 runner.run 的 taskId 子日志都带同一个 traceId
 * 失败/取消旁路：解析请求头出错不存在（只做字符串读取），无旁路；
 * 非法格式（空串/超长）一律不信任，回退为新生成的 UUID。
 */
import { randomUUID } from "node:crypto";

import type { IncomingMessage } from "node:http";

/** 请求/响应两侧行业通用的追踪头（OpenTelemetry / W3C Trace Context 生态的习惯小写名） */
export const TRACE_ID_HEADER = "x-trace-id";

/** 防止客户端塞超长垃圾字符串进日志：UUID 长度 36，给足余量但不放任意长度 */
const MAX_TRACE_ID_LENGTH = 128;

/**
 * 取本次请求的 traceId：客户端传了合法的 x-trace-id 就复用（跨服务串联），
 * 否则生成新 UUID。落库 / plannerTrace / metrics 均不使用此值（命名约定，防混淆）。
 */
export function resolveTraceId(req: IncomingMessage): string {
  const raw = req.headers[TRACE_ID_HEADER];
  // header 值可能是 string | string[]（同名多值）；取第一个并 trim
  const candidate = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";

  if (candidate.length > 0 && candidate.length <= MAX_TRACE_ID_LENGTH) {
    return candidate;
  }

  // 空串或超长 → 不信任客户端值，重新生成
  // 例：curl -H "x-trace-id: abc123" → 复用 "abc123"；无头 → 生成如 "d3b0c4f2-..."（36 字符）
  return randomUUID();
}
