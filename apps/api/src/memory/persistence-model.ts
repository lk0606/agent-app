/**
 * 持久化领域模型（TS 类型，非 DB schema 文件）。
 * 表结构见 apps/api/infra/postgres/migrations/；API JSON 字段用 camelCase，DB 列用 snake_case。
 */
/**
 * cancelled = 主动取消或超时中止（E.8）
 * awaiting_confirmation = 危险工具执行前等人批准（E.10）；与 running 不同：HTTP 可观测挂起
 */
export type TaskStatus =
  | "pending"
  | "running"
  | "awaiting_confirmation"
  | "succeeded"
  | "failed"
  | "cancelled";

export type ToolCallStatus = "succeeded" | "failed" | "skipped";

/** Planner 单步结束时的结果类型，写入 planner_steps.outcome / GET /tasks plannerTrace[].outcome */
export type PlannerStepOutcome =
  | "direct_answer"
  | "tool_executed"
  | "tool_failed"
  | "budget_exceeded"
  | "duplicate_skipped"
  | "fallback_answer"
  /** E.10：人拒绝执行需确认的工具（未真正 execute） */
  | "human_rejected"
  /**
   * E.12：Supervisor 分诊一步（非真实工具执行）。
   * toolName = 专家 id（docs / files / general）；真实工具落在后续 step。
   */
  | "routed"
  /**
   * E.12.x：受限专家请求升级到 general（非真实工具执行）。
   * toolName 固定为 general；紧跟下一条 routed 才是 Supervisor 的二次分诊。
   */
  | "escalated"
  /**
   * E.15：Reflection 接受当前草稿答复（可结束本轮）。
   * 与 tool_executed / direct_answer 分开：后者是「产出草稿」，本 outcome 是「自检通过」。
   */
  | "reflection_passed"
  /**
   * E.15：Reflection 拒绝草稿，要求重新规划。
   * errorMessage 常带 critique；下一轮 plan 会看到 reflectionFeedback。
   */
  | "reflection_retry";

export type SessionStatus = "active" | "archived";

export interface SessionRecord {
  id: string;
  title: string | null;
  userId: string | null;
  status: SessionStatus;
  summary: string | null;
  summaryMessageCount: number;
  createdAt: string;
  updatedAt: string;
  lastTaskAt: string | null;
  summaryUpdatedAt: string | null;
}

export interface TaskRecord {
  id: string;
  sessionId?: string | null;
  input: string;
  status: TaskStatus;
  summary: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface MessageRecord {
  id: string;
  taskId: string;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  createdAt: string;
}

export interface ToolCallRecord {
  id: string;
  taskId: string;
  step: number;
  toolName: string;
  toolInput: string;
  toolOutput: string | null;
  status: ToolCallStatus;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/**
 * E.19：跨 Session 长期记忆的一行。
 * 与 SessionRecord.summary 的区别：summary 只服务单个会话；本记录跨会话复用（如「我叫李明」）。
 */
export interface LongTermMemoryRecord {
  id: string;
  /** 作用域；单用户学习项目默认 "default"，未来多用户按 user 隔离 */
  scope: string;
  content: string;
  sourceSessionId: string | null;
  sourceTaskId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PlannerStepRecord {
  id: string;
  taskId: string;
  step: number;
  needsTool: boolean;
  toolName: string | null;
  toolInput: string | null;
  outcome: PlannerStepOutcome;
  errorCode: string | null;
  errorMessage: string | null;
  durationMs: number;
  createdAt: string;
  finishedAt: string;
}
