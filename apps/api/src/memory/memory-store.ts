/**
 * MemoryStore：Agent 运行时与 PostgreSQL 之间的抽象接口。
 * sessions / tasks / messages / tool_calls / planner_steps / task_metrics 的读写都经此接口，
 * 便于以后换存储实现（测试可用 in-memory-store）。
 */
import type { TaskMetricsRecord } from "../runtime/task-metrics.js";
import type {
  LongTermMemoryRecord,
  PlannerStepOutcome,
  PlannerStepRecord,
  SessionRecord,
  SessionStatus,
  TaskRecord,
  TaskStatus,
  ToolCallRecord,
  ToolCallStatus,
} from "./persistence-model.js";

export interface MemoryMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  timestamp: string;
}

export interface SessionMemoryMessage extends MemoryMessage {
  taskId: string;
}

export interface CreateTaskInput {
  id: string;
  sessionId?: string | null;
  input: string;
  status: TaskStatus;
}

export interface CreateSessionInput {
  id: string;
  title?: string | null;
  userId?: string | null;
  status?: SessionStatus;
}

export interface UpdateSessionInput {
  title?: string | null;
  status?: SessionStatus;
  lastTaskAt?: string | null;
  summary?: string | null;
  summaryMessageCount?: number;
  summaryUpdatedAt?: string | null;
}

export interface UpdateTaskInput {
  status: TaskStatus;
  summary?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  finishedAt?: string | null;
}

export interface RecordToolCallInput {
  taskId: string;
  step: number;
  toolName: string;
  toolInput: string;
  toolOutput?: string | null;
  status: ToolCallStatus;
  errorCode?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  finishedAt?: string | null;
}

export interface RecordPlannerStepInput {
  /** 对应 planner_steps 表一行；由 PlannerAgent 在每轮 plan 结束时写入 */
  taskId: string;
  step: number;
  needsTool: boolean;
  toolName?: string | null;
  toolInput?: string | null;
  outcome: PlannerStepOutcome;
  errorCode?: string | null;
  errorMessage?: string | null;
  durationMs: number;
  createdAt: string;
  finishedAt: string;
}

/**
 * E.19：写入一条跨会话长期记忆。
 * 幂等口径：同 scope + content 已存在时只刷新 updated_at，不新增行（对应唯一索引）。
 */
export interface SaveLongTermMemoryInput {
  id: string;
  scope: string;
  content: string;
  sourceSessionId?: string | null;
  sourceTaskId?: string | null;
  createdAt: string;
}

export interface MemoryStore {
  createSession(input: CreateSessionInput): Promise<void>;
  updateSession(sessionId: string, input: UpdateSessionInput): Promise<void>;
  getSession(sessionId: string): Promise<SessionRecord | null>;
  listSessions(input?: { status?: SessionStatus; limit?: number }): Promise<SessionRecord[]>;
  createTask(input: CreateTaskInput): Promise<void>;
  updateTask(taskId: string, input: UpdateTaskInput): Promise<void>;
  getTask(taskId: string): Promise<TaskRecord | null>;
  listSessionTasks(sessionId: string): Promise<TaskRecord[]>;
  append(taskId: string, message: MemoryMessage): Promise<void>;
  list(taskId: string): Promise<MemoryMessage[]>;
  listAllSessionMessages(sessionId: string): Promise<SessionMemoryMessage[]>;
  listSessionMessages(sessionId: string, limit: number): Promise<SessionMemoryMessage[]>;
  recordToolCall(input: RecordToolCallInput): Promise<void>;
  listTaskToolCalls(taskId: string): Promise<ToolCallRecord[]>;
  recordPlannerStep(input: RecordPlannerStepInput): Promise<void>;
  listTaskPlannerSteps(taskId: string): Promise<PlannerStepRecord[]>;
  /** E.9：任务结束后写入聚合观测；旧任务可能没有 metrics 行 */
  saveTaskMetrics(input: TaskMetricsRecord): Promise<void>;
  getTaskMetrics(taskId: string): Promise<TaskMetricsRecord | null>;
  /**
   * E.19：写/更新一条长期记忆（按 scope + content 去重）。
   * 返回 { duplicate: true } 表示已存在同内容，便于 Tool 如实回给模型「已记住过」。
   */
  saveLongTermMemory(input: SaveLongTermMemoryInput): Promise<{ duplicate: boolean }>;
  /** E.19：按 scope 取最近 N 条，新的在前（注入 prompt 用） */
  listLongTermMemories(input: { scope: string; limit: number }): Promise<LongTermMemoryRecord[]>;
}
