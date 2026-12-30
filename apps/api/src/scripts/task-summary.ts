/**
 * 任务摘要行：读取 `GET /tasks/:id` 的响应 JSON，按任务状态着色打印一行摘要。
 *
 * 用法（手测块末尾，替代原来无颜色的 `node -e` 一行）：
 *   curl -sS "$BASE/tasks/$TASK_ID" -o /tmp/e16-case02.json
 *   pnpm run --silent task:summary /tmp/e16-case02.json
 *   参数为 `-` 时从 stdin 读。输出重定向或再接管道时自动关闭颜色。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** `GET /tasks/:id` 响应中本脚本用到的字段 */
interface TaskQueryResponse {
  task?: { status?: string; errorCode?: string | null } | null;
  toolCalls?: unknown[];
  plannerTrace?: { outcome?: string }[];
}

const ANSI = {
  reset: "\x1b[0m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
} as const;

type AnsiKind = keyof typeof ANSI;

function paint(kind: AnsiKind, text: string): string {
  return `${ANSI[kind]}${text}${ANSI.reset}`;
}

/** 状态 → 颜色：成功绿、失败/取消红、其余（进行中等）黄 */
function statusColor(status: string): AnsiKind {
  if (status === "succeeded") {
    return "green";
  }
  if (status === "failed" || status === "cancelled") {
    return "red";
  }
  return "yellow";
}

/** 生成摘要行：`task=状态 errorCode=... toolCalls=N outcomes=a|b` */
export function formatTaskSummary(response: TaskQueryResponse, color = false): string {
  const task = response.task ?? {};
  const status = task.status ?? "unknown";
  const errorCode = task.errorCode ?? "-";
  const toolCalls = Array.isArray(response.toolCalls) ? response.toolCalls.length : 0;
  const outcomes = Array.isArray(response.plannerTrace)
    ? response.plannerTrace.map((item) => item?.outcome ?? "-").join("|")
    : "";

  // 与手测文档「期望摘要行」保持同一格式（单空格分隔），便于肉眼比对
  const text = `task=${status} errorCode=${errorCode} toolCalls=${toolCalls} outcomes=${outcomes}`;
  return color ? paint(statusColor(status), text) : text;
}

function main(): void {
  const input = process.argv[2];
  if (!input) {
    console.error("用法：pnpm run --silent task:summary <任务 JSON 文件路径> [-]");
    process.exitCode = 1;
    return;
  }

  const raw = input === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(input), "utf8");
  const response = JSON.parse(raw) as TaskQueryResponse;
  const color = process.stdout.isTTY ?? false;
  console.log(formatTaskSummary(response, color));
}

// 仅作为入口直接运行时才读文件；被测试 import 时不触发
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    main();
  } catch (error: unknown) {
    console.error(error);
    process.exitCode = 1;
  }
}
