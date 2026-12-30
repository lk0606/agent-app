# HTTP API

这份文档记录当前后端给前端使用的最小 HTTP API。

## 鉴权与限流（E.13）

除 `GET /health` 外，所有接口都会先过限流、再过鉴权：

| 检查 | 行为 |
|---|---|
| **限流** | 按客户端 IP 固定窗口计数（默认 60 请求 / 60 秒，见 `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX_REQUESTS`）；超限返回 `429`，鉴权失败的请求同样计数，避免无 token 暴力枚举绕开限流 |
| **鉴权** | 请求头须带 `Authorization: Bearer <API_AUTH_TOKEN>`；**若未设置 `API_AUTH_TOKEN`（默认留空），鉴权整体关闭**——这是仅限本地学习环境的默认值，server 启动时会打一条 warn 日志提醒 |

401 响应示例（缺 header 或 token 不匹配）：

```json
{
  "error": {
    "code": "UNAUTHORIZED",
    "message": "Missing or malformed Authorization header. Expected: Bearer <token>."
  }
}
```

429 响应示例：

```json
{
  "error": {
    "code": "RATE_LIMITED",
    "message": "Rate limit exceeded. Retry after 42s."
  }
}
```

前端联调：`apps/web/.env.local` 配 `NEXT_PUBLIC_AGENT_API_TOKEN`（与后端 `API_AUTH_TOKEN` 一致），`apps/web/src/lib/api/api-utils.ts` 的 `getAuthHeaders()` 会自动带上。

## 请求追踪头 `x-trace-id`（E.18）

每个请求后端会确定一个 **traceId（追踪 ID：标识一次 HTTP 请求的日志关联键，不落库、不进响应体）**：

- 客户端可带请求头 `x-trace-id: <自定义值>`（网关/上游生成的场景）；后端校验非空且 ≤128 字符后复用，否则生成新 UUID
- 所有响应（含 `OPTIONS` / `/health`）回写响应头 `x-trace-id: <值>`
- 后端本次请求的所有日志（HTTP 层 + Agent 任务层的 Task started / Planner step / Tool execution / metrics 等）都带同一 `traceId` 字段，`grep <traceId>` 可还原全链路
- 注意区分：`traceId` 只在**日志**里；`GET /tasks/:id` 响应中的 `plannerTrace` 是落库的 Planner 决策链，两者不同（见 `docs/current-status.md`【H 节】命名约定）

## Health

```http
GET /health
```

返回：

```json
{
  "ok": true,
  "time": "2026-05-21T00:00:00.000Z"
}
```

## Run Agent

```http
POST /agent/run
```

请求：

```json
{
  "sessionId": "optional-existing-session-id",
  "input": "请记住：我喜欢东京。"
}
```

返回：

```json
{
  "sessionId": "...",
  "taskId": "...",
  "result": {
    "summary": "...",
    "toolCalls": []
  }
}
```

说明：

- 不传 `sessionId` 时，后端会自动创建一个 session。
- 传入已有 `sessionId` 时，会复用该 session 的上下文。

### 请求校验失败（400）

body 不是合法 JSON：

```json
{
  "error": {
    "code": "BAD_REQUEST",
    "message": "Request body must be valid JSON."
  }
}
```

字段名或类型不符合 `RunAgentRequestSchema`（契约在 `packages/api-contract`）：

```json
{
  "error": {
    "code": "BAD_REQUEST",
    "message": "Request body is invalid.",
    "details": [
      "input: Invalid input: expected string, received number"
    ]
  }
}
```

错字段名示例 `{"input1":"test"}` 还会在 `details` 里出现 `Unrecognized key: "input1"`（schema 使用 `.strict()`）。

手测与原理见 [`docs/backend-learning/request-validation-errors.md`](backend-learning/request-validation-errors.md)。

## 跨会话长期记忆（E.19）

```http
GET /memories?scope=default&limit=20
```

只读接口，用于排查「记住了什么、哪次任务写进来的」；**写入只能经 Agent 的 `remember_fact` 工具**（没有 HTTP 写入口，避免绕过归一化/长度校验）。

| 查询参数 | 说明 |
|---|---|
| `scope` | 可选；默认用服务端 `LONG_TERM_MEMORY_SCOPE`（学习项目为 `default`） |
| `limit` | 可选；1–100，默认 20 |

响应：

```json
{
  "memories": [
    {
      "id": "3700aa24-c699-4fb3-ba25-8bf9e80c61e0",
      "scope": "default",
      "content": "我的工号是 E19-001",
      "sourceSessionId": "04762ae1-ff84-4eeb-bbb3-66afa6ca67d5",
      "sourceTaskId": "a3df2ed2-720b-4251-af0c-6edca2750813",
      "createdAt": "2026-11-27T09:31:13.534Z",
      "updatedAt": "2026-11-27T09:31:13.535Z"
    }
  ]
}
```

注意：`content` 会进入后续每次会话的 prompt（隔离包装后作为 DATA）；写重复内容只刷新 `updatedAt`，不新增行。
手测见 [`docs/e19-manual-tests.md`](e19-manual-tests.md)。

## List Sessions

```http
GET /sessions
GET /sessions?status=active&limit=20
```

返回：

```json
{
  "sessions": [
    {
      "id": "...",
      "title": null,
      "status": "active",
      "summary": "...",
      "lastTaskAt": "..."
    }
  ]
}
```

说明：

- `status` 可选：`active | archived`
- `limit` 可选，最大值为 `100`

## Get Session

```http
GET /sessions/:sessionId
```

返回：

```json
{
  "session": {
    "id": "...",
    "status": "active",
    "summary": "..."
  },
  "tasks": []
}
```

## Get Session Messages

```http
GET /sessions/:sessionId/messages
```

返回：

```json
{
  "sessionId": "...",
  "messages": [
    {
      "taskId": "...",
      "role": "user",
      "content": "...",
      "timestamp": "..."
    }
  ]
}
```

## Archive Session

```http
PATCH /sessions/:sessionId/archive
```

返回：

```json
{
  "session": {
    "id": "...",
    "status": "archived"
  }
}
```

## Get Task Detail

```http
GET /tasks/:taskId
```

返回：

```json
{
  "task": {
    "id": "...",
    "status": "succeeded",
    "summary": "..."
  },
  "messages": [],
  "toolCalls": [],
  "plannerTrace": [
    {
      "step": 1,
      "needsTool": true,
      "toolName": "time",
      "toolInput": "...",
      "outcome": "tool_executed",
      "errorCode": null,
      "errorMessage": null,
      "durationMs": 842
    }
  ],
  "metrics": {
    "taskId": "...",
    "durationMs": 2100,
    "llmCallCount": 2,
    "promptTokens": 800,
    "completionTokens": 120,
    "totalTokens": 920,
    "toolCallCount": 1,
    "plannerStepCount": 2,
    "estimatedCostUsd": 0.00058,
    "llmCalls": [
      { "purpose": "plan", "model": "minimax-m2.5", "promptTokens": 500, "completionTokens": 40, "totalTokens": 540, "durationMs": 900 }
    ]
  },
  "pendingConfirmation": null
}
```

`plannerTrace` 为 **Planner 决策链**（每轮 `llm.plan` 的结果），**不是** OpenTelemetry / 分布式链路里的 `traceId`。命名规则见 `docs/current-status.md` 【H 节】。

`metrics` 为 **任务级观测**（表 `task_metrics`）：总耗时、LLM token、估算成本；与 `plannerTrace` / 未来 `traceId` 分开。旧任务可能为 `null`。

`pendingConfirmation`（E.10）：当 `task.status === "awaiting_confirmation"` 且本进程仍有 waiter 时，为 `{ step, toolName, toolInput }`；否则 `null`（含进程重启后的孤儿挂起）。

| 字段 | 含义 |
|------|------|
| `plannerTrace` | 模型每一步要不要工具、选哪个、耗时、outcome（来自 `planner_steps` 表） |
| `toolCalls` | 工具实际执行记录（来自 `tool_calls` 表） |
| `metrics` | 任务耗时 / token / 估算成本（来自 `task_metrics` 表） |
| `pendingConfirmation` | 当前待人工确认的工具（进程内 Registry，非 DB 列） |

`plannerTrace` 主要字段：`step`、`needsTool`、`toolName`、耗时（`durationMs`）、错误（`errorCode` / `errorMessage`）、结果类型（`outcome`）。

`outcome` 取值：`direct_answer` | `tool_executed` | `tool_failed` | `budget_exceeded` | `duplicate_skipped` | `fallback_answer` | **`human_rejected`**（E.10：人拒绝执行危险工具）| **`routed`**（E.12：Supervisor 分诊；`toolName` 为专家 id `docs`/`files`/`general`，不是真实工具调用）。

这个接口主要给前端调试面板和任务回放详情使用。

`task.status` 取值：`pending` | `running` | **`awaiting_confirmation`**（E.10：危险工具等人批准）| `succeeded` | `failed` | **`cancelled`**（E.8：用户取消或超时中止，不是工具业务失败）。

## Confirm Task（E.10）

```http
POST /tasks/:taskId/confirm
```

请求：

```json
{
  "decision": "approve"
}
```

`decision`：`approve` | `reject`。仅当 `status=awaiting_confirmation` 且本进程有 waiter 时 `accepted: true`。

返回：

```json
{
  "taskId": "...",
  "accepted": true,
  "decision": "approve",
  "status": "awaiting_confirmation"
}
```

| 字段 | 含义 |
|------|------|
| `accepted` | 是否成功唤醒挂起的 Promise |
| `decision` | 回显；未接受时为 `null` |
| `status` | 发请求时读到的状态；批准后任务会回到 `running` 再结束 |

说明：

- 触发工具：当前仅 `write_file`（`requiresConfirmation: true`）。
- `approve` → 真正 `execute` → 正常 `tool_start` / `tool_end`。
- `reject` → 不写盘；`tool_calls` 记 `skipped` + `HUMAN_REJECTED`；任务仍可 `succeeded`（模型解释拒绝）。
- 进程重启后孤儿：`confirm` 返回 400；可用 `cancel` 把 DB 标 `cancelled`。
- 手测：`pnpm run smoke:confirm` / `pnpm run smoke:confirm -- --decision=reject`（须先 `dev:server`）。

## Cancel Task（E.8）

```http
POST /tasks/:taskId/cancel
```

对 **running** 或 **awaiting_confirmation** 任务发出 `AbortSignal`；Planner 协作退出，最终 `tasks.status=cancelled`、`errorCode=CANCELLED`。孤儿 `awaiting_confirmation`（无进程内 controller）会直接落库 `cancelled`。

返回：

```json
{
  "taskId": "...",
  "cancelled": true,
  "status": "running"
}
```

| 字段 | 含义 |
|------|------|
| `cancelled` | `true` = 已 abort 或已把孤儿 awaiting 标 cancelled；`false` = 任务已结束或不在本进程 |
| `status` | 发请求时读到的状态；最终以再 `GET /tasks/:id` 为准 |

说明：

- 当前 LLM 调用已传 `signal`（E.8.5）：cancel/超时可中途掐断混元 HTTP；Abort 映射为 `CANCELLED`。
- 客户端断开 `POST /agent/stream` 也会 abort（等价取消）。
- 整任务超时见 env `AGENT_TASK_TIMEOUT_MS`（未设则不启用）；错误码 `TIMEOUT_ERROR`，status 仍为 `cancelled`。

### curl 示例（推荐用 wait，不要用 time）

**不用开前端。** `taskId` 在 SSE **第一帧** `thinking` 的 JSON 里（服务端开流后立刻推）。

```bash
# 终端 A：长等待；一出现 thinking 就抄 data 里的 taskId
curl -N -X POST http://localhost:3000/agent/stream \
  -H 'content-type: application/json' \
  -d '{"input":"请务必调用 wait 工具等待 15 秒，结束后只回复完成"}'
```

你会先看到类似：

```text
event: thinking
data: {"type":"thinking","taskId":"xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx","step":1}
```

把 `taskId` 复制到终端 B（不要写字面量 `<taskId>`）：

```bash
curl -s -X POST http://localhost:3000/tasks/粘贴真实UUID/cancel | jq .
curl -s http://localhost:3000/tasks/粘贴真实UUID | jq '{status: .task.status, errorCode: .task.errorCode}'
```

更省事：终端 2 跑 `pnpm run smoke:cancel`（脚本自己从 SSE 读 taskId，不必手抄）。

## Stream Agent（SSE）

```http
POST /agent/stream
```

请求 body 与 `POST /agent/run` 相同（`RunAgentRequestSchema`）。

响应为 **`text/event-stream`**。每个 SSE 帧：

```text
event: thinking
data: {"type":"thinking","taskId":"...","step":1}
```

### 事件类型（`AgentStreamEvent`）

| type | 含义 |
|------|------|
| `thinking` | 开始一轮 `llm.plan` 或 `answerWithTool` |
| `planner_decision` | Planner 在 `plan()` 后的决策：`needsTool`、`toolName`、`toolInput` |
| `tool_start` | 即将执行工具 |
| `tool_end` | 工具结束（`status`: succeeded / failed；`toolOutput` 为完整输出） |
| `token` | 回答片段（混元 `stream: true` 真流式 delta；未 stream 时由服务端切片 fallback） |
| `done` | 任务成功结束，含 `sessionId`、`taskId`、`result` |
| `error` | 任务失败或取消/超时，含 `code`（如 `CANCELLED` / `TIMEOUT_ERROR`）、`message` |

命名见 `docs/current-status.md` 【H 节】：SSE 事件 **不是** OpenTelemetry `traceId`；落库决策链看 `plannerTrace`。

### curl 示例

```bash
curl -N -X POST http://localhost:3000/agent/stream \
  -H 'content-type: application/json' \
  -d '{"input":"请调用 time 工具，用一句话告诉我当前时间"}'
```

## Local Test

启动后端：

```bash
pnpm run dev:server
```

创建会话并运行一次 Agent：

```bash
curl -s -X POST http://localhost:3000/agent/run \
  -H 'content-type: application/json' \
  -d '{"input":"请记住：我喜欢东京。只回复收到。"}'
```

拿返回的 `sessionId` 和 `taskId` 继续测试：

```bash
curl -s http://localhost:3000/sessions
curl -s http://localhost:3000/sessions/{sessionId}
curl -s http://localhost:3000/sessions/{sessionId}/messages
curl -s http://localhost:3000/tasks/{taskId}
curl -s -X PATCH http://localhost:3000/sessions/{sessionId}/archive
```
