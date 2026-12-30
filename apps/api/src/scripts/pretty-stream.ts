/**
 * SSE 流美化：从 stdin 读取 POST /agent/stream 的原始 SSE 文本，每个事件输出
 * 「一行带颜色的标题 + 完整格式化（2 空格缩进、语法着色）的 JSON」。
 *
 * 原始帧形如 `event: tool_end\ndata: {"taskId":"...","step":1,...}`，JSON 挤在一行不好看；
 * 本脚本只做「展示层」排版，不删减任何字段，不改变服务端协议，也不发任何请求。
 *
 * 用法（接在 curl 后面，tee 仍负责落盘原始日志供 grep taskId）：
 *   curl -N -sS -X POST "$BASE/agent/stream" ... | tee "$LOG" | pnpm run --silent stream:pretty
 *   加 `--tokens` 把每个 token 事件的 JSON 也逐条打印（默认攒成一段回答在末尾输出）。
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** SSE 帧：event 名 + 未解析的 data 文本 */
export interface SseFrame {
  event: string;
  data: string;
}

/**
 * 增量 SSE 帧解析器。SSE 以空行（`\n\n`）分隔帧，`:` 开头是注释（服务端用 2KB 注释做防缓冲填充），
 * 网络分块可能把一帧切成多段，所以保留未完成的尾巴等下一个 chunk。
 */
export class SseFrameParser {
  private buffer = "";

  /** 喂入一段新文本，返回其中已经完整的帧 */
  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const parts = this.buffer.split("\n\n");
    this.buffer = parts.pop() ?? "";
    return parts.map(parseFrame).filter((frame): frame is SseFrame => frame !== null);
  }

  /** 流结束时取出残留（最后一帧可能没有结尾空行） */
  flush(): SseFrame[] {
    const rest = this.buffer.trim() ? parseFrame(this.buffer) : null;
    this.buffer = "";
    return rest ? [rest] : [];
  }
}

function parseFrame(raw: string): SseFrame | null {
  let event = "message";
  const dataLines: string[] = [];

  for (const line of raw.split("\n")) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    // 规范规定 `data: x` 的冒号后最多一个空格属于分隔符
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      event = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return { event, data: dataLines.join("\n") };
}

export interface PrettyOptions {
  /** 输出是否带 ANSI 颜色 */
  color: boolean;
  /** 是否逐条打印 token 事件的 JSON（默认攒成一段回答在末尾输出） */
  tokens: boolean;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
} as const;

type AnsiKind = keyof typeof ANSI;

function paint(kind: AnsiKind, text: string): string {
  return `${ANSI[kind]}${text}${ANSI.reset}`;
}

/**
 * 给已经格式化的 JSON 文本按语法着色：键 cyan、字符串 green、数字 yellow、true/false/null magenta。
 * 只匹配 JSON 的 4 种字面量，不改动任何字符，去掉颜色码后与原文逐字相同。
 */
export function colorizeJson(prettyJson: string): string {
  return prettyJson.replace(
    /("(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(?:\s*:)?)|\b(true|false|null)\b|(-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
    (match) => {
      if (match.startsWith('"')) {
        return paint(match.endsWith(":") ? "cyan" : "green", match);
      }
      if (match === "true" || match === "false" || match === "null") {
        return paint("magenta", match);
      }
      return paint("yellow", match);
    },
  );
}

/**
 * 有状态的流打印机：按顺序吃 SSE 帧，产出「标题行 + 完整 JSON」。
 * - 标题行只放「第几步 / 事件名 / 关键状态」并按成败着色，便于一眼扫读；
 * - JSON 是 data 解析后按 2 空格缩进原样输出，字段一个不少；
 * - token 事件默认只累积 delta，流结束（finish）时作为「回答」整段输出，避免几十条小 JSON 刷屏。
 */
export class PrettyStreamPrinter {
  private readonly color: boolean;
  private readonly tokens: boolean;
  private answer = "";
  private tokenCount = 0;
  private toolCalls = 0;
  private sawFailure = false;
  private sawDone = false;

  constructor(options: Partial<PrettyOptions> = {}) {
    this.color = options.color ?? false;
    this.tokens = options.tokens ?? false;
  }

  /** 处理一帧，返回要打印的行（token 被攒起来时为 0 行） */
  handle(frame: SseFrame): string[] {
    let payload: unknown;
    try {
      payload = JSON.parse(frame.data);
    } catch {
      return [this.paint("red", `!! ${frame.event} 的 data 不是合法 JSON`), ...frame.data.split("\n").map((line) => `  ${line}`)];
    }
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return [this.paint("red", `!! ${frame.event} 的 data 不是 JSON 对象`), ...this.jsonBlock(payload)];
    }

    const header = this.header(frame.event, payload as Record<string, unknown>);
    if (header === null) {
      return [];
    }
    return [header, ...this.jsonBlock(payload)];
  }

  /** 流结束：输出攒好的回答与一行总计 */
  finish(): string[] {
    const lines: string[] = [];
    if (this.tokenCount > 0) {
      lines.push(this.paint("cyan", `answer  （${this.tokenCount} 个 token 事件的 delta 拼接）`));
      lines.push(...this.answer.split("\n").map((line) => `  ${line}`));
    }
    const verdict = this.sawFailure ? "FAILED" : this.sawDone ? "OK" : "ENDED";
    const kind: AnsiKind = this.sawFailure ? "red" : this.sawDone ? "green" : "yellow";
    lines.push(this.paint(kind, `-- ${verdict}  toolCalls=${this.toolCalls}`));
    return lines;
  }

  /** 标题行：`#步号 事件名 关键状态`，按成败着色；token 默认不输出（返回 null） */
  private header(event: string, payload: Record<string, unknown>): string | null {
    const step = typeof payload.step === "number" ? `#${String(payload.step)}` : "  ";
    const kv = (key: string, value: unknown): string => `  ${key}=${String(value)}`;

    switch (event) {
      case "thinking":
        return this.paint("cyan", `${step} thinking`);
      case "planner_decision":
        return this.paint("cyan", `${step} planner_decision${kv("needsTool", payload.needsTool)}${kv("tool", payload.toolName)}`);
      case "awaiting_confirmation":
        return this.paint("yellow", `${step} awaiting_confirmation${kv("tool", payload.toolName)}`);
      case "tool_start":
        this.toolCalls += 1;
        return this.paint("cyan", `${step} tool_start${kv("tool", payload.toolName)}`);
      case "tool_end": {
        const failed = payload.status === "failed";
        if (failed) {
          this.sawFailure = true;
        }
        const code = payload.errorCode ? kv("errorCode", payload.errorCode) : "";
        return this.paint(failed ? "red" : "green", `${step} tool_end${kv("tool", payload.toolName)}${kv("status", payload.status)}${code}`);
      }
      case "token":
        if (typeof payload.delta === "string") {
          this.answer += payload.delta;
        }
        this.tokenCount += 1;
        return this.tokens ? this.paint("dim", "  token") : null;
      case "done":
        this.sawDone = true;
        return this.paint("green", "done");
      case "error":
        this.sawFailure = true;
        return this.paint("red", `error${kv("code", payload.code)}`);
      default:
        return this.paint("yellow", `${step} ${event}`);
    }
  }

  /** 完整 JSON：2 空格缩进；带颜色时键/字符串/数字/字面量分别着色 */
  private jsonBlock(value: unknown): string[] {
    const pretty = JSON.stringify(value, null, 2) ?? String(value);
    return (this.color ? colorizeJson(pretty) : pretty).split("\n");
  }

  private paint(kind: AnsiKind, text: string): string {
    if (!this.color) {
      return text;
    }
    return paint(kind, text);
  }
}

/** 纯函数版本：把整段原始 SSE 文本格式化成行数组，便于测试 */
export function prettyStream(raw: string, options: Partial<PrettyOptions> = {}): string[] {
  const parser = new SseFrameParser();
  const printer = new PrettyStreamPrinter(options);
  const lines: string[] = [];
  for (const frame of [...parser.push(raw), ...parser.flush()]) {
    lines.push(...printer.handle(frame));
  }
  lines.push(...printer.finish());
  return lines;
}

async function main(): Promise<void> {
  const printer = new PrettyStreamPrinter({
    color: process.stdout.isTTY ?? false,
    tokens: process.argv.includes("--tokens"),
  });
  const parser = new SseFrameParser();
  process.stdin.setEncoding("utf8");
  // 下游（如 `| head`）提前关闭时静默退出，这是过滤器的正常结束方式
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") {
      process.exit(0);
    }
    throw error;
  });

  const print = (frame: SseFrame): void => {
    const lines = printer.handle(frame);
    for (const line of lines) {
      console.log(line);
    }
    // 事件之间空一行，分隔相邻的 JSON 块
    if (lines.length > 0) {
      console.log();
    }
  };

  for await (const chunk of process.stdin) {
    for (const frame of parser.push(String(chunk))) {
      print(frame);
    }
  }
  for (const frame of parser.flush()) {
    print(frame);
  }
  for (const line of printer.finish()) {
    console.log(line);
  }
}

// 仅作为入口直接运行时才读 stdin；被测试 import 时不触发
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
