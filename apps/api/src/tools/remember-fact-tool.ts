/**
 * E.19：跨 Session 长期记忆写入工具 `remember_fact`。
 *
 * 与 session summary 的分工：
 * - summary：单个会话内的旧消息压缩，换 session 就看不到了（见 sessions.summary）
 * - 本工具：把「用户明确要求记住」的稳定事实写进 long_term_memories，后续任意会话都能读到
 * 合法例：用户说「记住，我叫李明」→ 模型调 remember_fact，input = "我叫李明"
 * 非法例（不该写）：一次性的临时上下文「这次先看 3 条」——换会话就不成立，写进去会污染记忆
 *
 * 常规执行顺序（跨模块）：
 * 1. create-agent-runtime 在 LONG_TERM_MEMORY 开启时注册本工具（general 专家可见）
 * 2. Planner llm.plan 选中 remember_fact → 本类 execute()（无人工确认：只写内部表，不碰文件系统）
 * 3. execute → 归一化文本 → memory.saveLongTermMemory()（同 scope + content 幂等去重）
 * 4. 返回摘要字符串 → Planner 记 tool_calls → 后续任务 buildLongTermMemory() 读取并注入 prompt
 *
 * 本文件执行链路：见下方 [1]…[3]
 *   [1] execute → [2] parseInput → [3] normalizeFact → 写库
 */
import { randomUUID } from "node:crypto";

import type { MemoryStore } from "../memory/memory-store.js";
import { AppError } from "../shared/app-error.js";
import type { Tool, ToolInput } from "./tool.js";

export class RememberFactTool implements Tool {
  readonly name = "remember_fact";
  /**
   * 幂等：同 scope + 同 content 重复写入只保留一行（DB 唯一索引保证）。
   * E.16 的重试门控因此允许它在 NETWORK_ERROR 时重试——重试不会产生重复事实。
   */
  readonly idempotent = true;
  readonly description =
    'Stores one durable user fact across sessions (for example "My name is Li Ming" or "I live in Taipei"). Use it only when the user explicitly asks to remember something or states a stable personal preference. Input is either the fact itself or JSON {"fact":"..."}.';

  constructor(
    private readonly options: {
      memory: MemoryStore;
      /** 记忆作用域；单用户学习项目默认 "default" */
      scope: string;
      /** 单条字符上限；超长拒绝而非截断 */
      maxChars: number;
    },
  ) {}

  /** [1] 入口：解析 → 归一化 → 幂等写库，返回可读摘要给模型 */
  async execute(input: ToolInput): Promise<string> {
    const parsed = this.parseInput(input.input);
    const fact = this.normalizeFact(parsed);

    const { duplicate } = await this.options.memory.saveLongTermMemory({
      id: randomUUID(),
      scope: this.options.scope,
      content: fact,
      // 来源由 Planner 在 ToolInput 里注入（见 tool.ts）；脱离 HTTP 的脚本调用可为空
      sourceSessionId: input.sessionId ?? null,
      sourceTaskId: input.taskId ?? null,
      createdAt: new Date().toISOString(),
    });

    // 摘要同时回给模型与落 tool_calls，手测/DB 对照都能看到「记住了什么、是不是重复」
    return [
      `Fact: ${fact}`,
      `Scope: ${this.options.scope}`,
      // duplicate=true 不是错误：说明这条事实之前已经记住过
      `Status: ${duplicate ? "already remembered" : "remembered"}`,
    ].join("\n");
  }

  /**
   * [2] 支持两种输入形态（模型有时给纯文本，有时给 JSON 字符串）：
   * 合法例：`我叫李明` / `{"fact":"我叫李明"}`
   * 非法例：`{}`（缺 fact）→ BAD_REQUEST；空字符串 → BAD_REQUEST
   */
  private parseInput(rawInput: string): string {
    const trimmed = rawInput.trim();

    if (trimmed.length === 0) {
      throw new AppError("BAD_REQUEST", "remember_fact requires a non-empty fact.");
    }

    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as { fact?: unknown };

        if (typeof parsed.fact === "string") {
          return parsed.fact;
        }
      } catch {
        // 以 { 开头却不是合法 JSON：明确报错，避免把半截 JSON 当事实存进去
        throw new AppError("BAD_REQUEST", "remember_fact received invalid JSON input.");
      }

      throw new AppError("BAD_REQUEST", 'remember_fact JSON input must be {"fact":"..."}.');
    }

    return trimmed;
  }

  /**
   * [3] 归一化：合并换行/连续空白成单空格，避免同一事实因排版不同重复入库。
   * 例：`我 叫\n李  明` → `我 叫 李 明`？不——按空白切分后 join，得到 "我 叫 李 明" 仍是稳定形态。
   */
  private normalizeFact(rawFact: string): string {
    const normalized = rawFact.replace(/\s+/g, " ").trim();

    if (normalized.length === 0) {
      throw new AppError("BAD_REQUEST", "remember_fact requires a non-empty fact.");
    }

    if (normalized.length > this.options.maxChars) {
      throw new AppError(
        "BAD_REQUEST",
        `remember_fact blocked fact longer than ${this.options.maxChars} characters. Store a short standalone fact instead.`,
      );
    }

    return normalized;
  }
}
