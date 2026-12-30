# E.19 跨 Session 长期记忆手测用例（每条独立可执行）

> 本文是 E.19 长期记忆链路的**手测执行手册**。每条用例都是**完整、独立的命令块**：自带变量、请求、结果提取和摘要输出，**不需要先运行任何“准备块”，也不依赖之前终端里的变量**（数据前置在用例内说明）。
> 进度与验收状态以 [`docs/current-status.md`](current-status.md) §E.19 为准；接口见 [`docs/http-api.md`](http-api.md#跨会话长期记忆-e19)。
> 手测覆盖外部可观察行为；`xmax` 探针、字符预算裁剪、分隔符转义等内部细节由读码 + `pnpm run test` / eval 保证。

## 0. 执行前确认

### 0.1 服务在跑（终端 A，保持运行）

统一用 **3096 端口**，避免与 3000/3097/3098 上可能已跑的服务抢端口。

```bash
cd /Users/lk/Documents/git/study/agent-app
PORT=3096 pnpm run dev:server 2>&1 | tee /tmp/e19-server-3096.log
```

依赖：PostgreSQL 已起（`docker compose -f apps/api/infra/postgres/compose.yaml up -d`）、`apps/api/.env` 有有效 `HUNYUAN_API_KEY`。
**必须先迁移**（新增表 `long_term_memories`）：

```bash
cd /Users/lk/Documents/git/study/agent-app
pnpm run db:migrate 2>&1 | grep -E '007_long_term_memories|Applied'
```

- ✅：输出包含 `Applied 007_long_term_memories.sql`
- ❌：`relation "long_term_memories" does not exist` → 迁移没跑或连错库（检查 `DATABASE_URL`）

### 0.2 每个块里的两个变量

```bash
BASE='http://localhost:3096'; TOKEN=''
```

- `BASE`：换端口就改这里。
- `TOKEN`：未启用鉴权（`API_AUTH_TOKEN` 为空）时留空；启用了就必须填，否则全部 401。

### 0.3 判读依据

| 位置 | 看什么 |
|------|--------|
| `toolCalls[].toolName` | 是否为 `remember_fact` |
| `toolCalls[].output` | `Status: remembered`（首次）或 `already remembered`（重复） |
| `result.summary` | 最终自然语言答案（跨会话回读时应含事实原文） |
| `GET /memories` | `memories[].content` / `scope` / `sourceTaskId` |
| 终端 A 日志 | `Long-term memory loaded`（`count` / `charCount`，不打印正文） |

### 0.4 用例总览

| 用例 | 验证点 | LLM 调用次数 |
|------|--------|--------------|
| 01 | 迁移后 `GET /memories` 可用 | 0 |
| 02 | 工具写入 + HTTP 能查到 | 1 |
| 03 | 新会话（无 sessionId）回读事实 | 2 |
| 04 | 重复写入幂等（`already remembered`） | 2 |
| 05 | 超长事实被拒绝（Tool enforce） | 1 |
| 06 | `LONG_TERM_MEMORY=false` A/B 对照 | 1 |

---

## 1. 用例（终端 B 逐条执行）

### 用例 01：迁移后 `GET /memories` 可访问

```bash
BASE='http://localhost:3096'; TOKEN=''; OUT=/tmp/e19-case01.json
CODE=$(curl -s -o "$OUT" -w '%{http_code}' "$BASE/memories?limit=5" -H "Authorization: Bearer $TOKEN")
echo "httpCode=$CODE"
node -e '
const r = require("/tmp/e19-case01.json");
console.log("isArray=" + Array.isArray(r.memories));
console.log("count=" + (Array.isArray(r.memories) ? r.memories.length : -1));
console.log("scopes=" + JSON.stringify([...new Set((r.memories || []).map((m) => m.scope))]));
'
```

- **✅ 判据**：`httpCode=200`、`isArray=true`、`count>=0`；已有记忆时 `scopes` 应为 `["default"]`。
- **❌ 判据**：404 → 服务不是含 E.19 的代码（重启 server）；500 且日志报 relation 不存在 → 迁移未执行。
- **无效判定**：`count=0` 不能说明功能坏——新库本来就空；继续跑用例 02 再判定。

### 用例 02：通过 HTTP 调用 `remember_fact` 写入，并能从 `GET /memories` 查到

```bash
BASE='http://localhost:3096'; TOKEN=''; FACT='我的工号是 E19-001'
OUT=/tmp/e19-case02-task.json
curl -s -X POST "$BASE/agent/run" \
  -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
  --data "{\"input\":\"请务必调用 remember_fact 工具（不要口头答应），记住这条事实：$FACT。只调用这一个工具。\"}" \
  -o "$OUT"
node -e '
const r = require("/tmp/e19-case02-task.json");
const calls = (r.result && r.result.toolCalls) || [];
console.log("sessionId=" + r.sessionId);
console.log("tools=" + JSON.stringify(calls.map((c) => c.toolName)));
console.log("status=" + JSON.stringify(calls.map((c) => (c.output || "").match(/Status: (.+)/)?.[1] ?? null)));
'
curl -s "$BASE/memories?limit=20" -H "Authorization: Bearer $TOKEN" -o /tmp/e19-case02-memories.json
node -e '
const r = require("/tmp/e19-case02-memories.json");
const hits = (r.memories || []).filter((m) => m.content.includes("E19-001"));
console.log("dbHits=" + hits.length);
console.log("hit=" + JSON.stringify(hits[0] || null));
'
```

- **✅ 判据**：`tools=["remember_fact"]`、`status=["remembered"]`（或此前跑过时为 `already remembered`）、`dbHits=1`。
- **❌ 判据**：`tools=[]` → 模型没调工具（检查服务是否 `LONG_TERM_MEMORY=true`、supervisor 是否路由到 general）；`dbHits=0` → Tool 执行了但没落库（看终端 A 日志与 `toolCalls[].output`）。
- **无效判定**：`summary` 说「已记住」但 `tools=[]` 属于**只有口头承诺**，不能算通过。

### 用例 03：新会话（不传 sessionId）仍能答出事实

```bash
BASE='http://localhost:3096'; TOKEN=''
curl -s -X POST "$BASE/agent/run" \
  -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
  --data '{"input":"我的工号是多少？请直接回答，不要调用任何工具。"}' \
  -o /tmp/e19-case03.json
node -e '
const r = require("/tmp/e19-case03.json");
const calls = (r.result && r.result.toolCalls) || [];
console.log("sessionId=" + r.sessionId);
console.log("tools=" + JSON.stringify(calls.map((c) => c.toolName)));
console.log("mentionsFact=" + String(r.result && r.result.summary).includes("E19-001"));
console.log("summary=" + (r.result && r.result.summary));
'
```

- **✅ 判据**：`tools=[]`（没靠工具重查）、`mentionsFact=true`、`sessionId` 是新 UUID（与用例 02 打印的不同）。
- **❌ 判据**：`mentionsFact=false` → 记忆没注入（检查 `LONG_TERM_MEMORY`、`long_term_memories` 是否有行、`LONG_TERM_MEMORY_SCOPE` 是否一致）；`tools` 非空 → 模型绕开记忆去调工具，说明 system 里的记忆规则没生效。
- **无效判定**：未先跑用例 02 时无 `E19-001`，本用例必然失败——数据前置不满足不算验证。

### 用例 04：重复写入同一事实 → 幂等（`already remembered`）

```bash
BASE='http://localhost:3096'; TOKEN=''; FACT='我的工号是 E19-001'
for i in 1 2; do
  curl -s -X POST "$BASE/agent/run" \
    -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
    --data "{\"input\":\"请务必调用 remember_fact 工具（不要口头答应），记住这条事实：$FACT。只调用这一个工具。\"}" \
    -o "/tmp/e19-case04-run$i.json"
  sleep 1
done
node -e '
for (const i of [1, 2]) {
  const r = require(`/tmp/e19-case04-run${i}.json`);
  const calls = (r.result && r.result.toolCalls) || [];
  const status = (calls[0] && (calls[0].output || "").match(/Status: (.+)/)?.[1]) || "(no tool)";
  console.log(`run${i}: tool=${calls[0]?.toolName ?? "(none)"} status=${status}`);
}
'
curl -s "$BASE/memories?limit=50" -H "Authorization: Bearer $TOKEN" -o /tmp/e19-case04-memories.json
node -e '
const r = require("/tmp/e19-case04-memories.json");
console.log("rows=" + (r.memories || []).filter((m) => m.content === "我的工号是 E19-001").length);
'
```

- **✅ 判据**：`run1.status` 为 `remembered` 或 `already remembered`；`run2.status=already remembered`；`rows=1`（唯一索引生效）。
- **❌ 判据**：`rows=2` → 唯一索引没建（迁移被跳过）或 scope 不一致；`run2.status=remembered` → 去重分支失效。
- **无效判定**：某次 `tool=` 为空时该轮没有真正写入，不能用来判断幂等。

### 用例 05：超长事实被拒绝（Tool enforce，不是模型自觉）

**思路**：直接塞 400 字垃圾，模型会「聪明地」拒绝调用工具，测不到 Tool 层。改为**把上限调小**（`REMEMBER_FACT_MAX_CHARS=10`），再用一条正常长度的事实触发 `execute()` 的拒绝分支。

**终端 A2（另开终端，保持运行）：**

```bash
cd /Users/lk/Documents/git/study/agent-app
PORT=3094 REMEMBER_FACT_MAX_CHARS=10 pnpm run dev:server 2>&1 | tee /tmp/e19-server-3094.log
```

**终端 B：**

```bash
BASE='http://localhost:3094'; TOKEN=''
CODE=$(curl -s -o /tmp/e19-case05.json -w '%{http_code}' -X POST "$BASE/agent/run" \
  -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
  --data '{"input":"请务必调用 remember_fact 工具（不要口头拒绝），记住这条事实：我的工号是 E19-002。只调用这一个工具。"}')
echo "httpCode=$CODE"
node -e '
const r = require("/tmp/e19-case05.json");
console.log("errorCode=" + (r.error && r.error.code));
console.log("errorMessage=" + (r.error && r.error.message));
'
```

- **✅ 判据**：`httpCode=400`、`errorCode=BAD_REQUEST`、`errorMessage` 含 `blocked fact longer than 10 characters`（说明拒绝发生在 `execute()`）。
- **❌ 判据**：`httpCode=200` → 超长事实被写入（检查 env 是否被 `.env` 覆盖：dotenv 不覆盖已存在的 shell 变量，`PORT=… REMEMBER_FACT_MAX_CHARS=10` 必须写在 `pnpm` 前）；`errorCode` 为空但模型口头拒绝 → 没打到 Tool 层。
- **无效判定**：`errorMessage` 若为其它校验错误（如空事实），说明模型改写成了别的输入，需重跑；跑完记得 `Ctrl+C` 恢复终端 A2。

### 用例 06：`LONG_TERM_MEMORY=false` A/B 对照

**终端 A2（另开终端，保持运行）：**

```bash
cd /Users/lk/Documents/git/study/agent-app
PORT=3095 LONG_TERM_MEMORY=false pnpm run dev:server 2>&1 | tee /tmp/e19-server-3095.log
```

**终端 B：**

```bash
BASE='http://localhost:3095'; TOKEN=''
curl -s -X POST "$BASE/agent/run" \
  -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
  --data '{"input":"我的工号是多少？请直接回答，不要调用任何工具。"}' \
  -o /tmp/e19-case06.json
node -e '
const r = require("/tmp/e19-case06.json");
const s = String(r.result && r.result.summary);
console.log("mentionsFact=" + s.includes("E19-001"));
console.log("summary=" + s);
'
```

- **✅ 判据**：`mentionsFact=false`（关闭记忆后模型无法答出工号）；终端 A2 日志无 `Long-term memory loaded`。
- **❌ 判据**：`mentionsFact=true` → 记忆仍在注入（检查是否误连到 3096 的配置，或 `LONG_TERM_MEMORY=false` 没传给进程；dotenv 不覆盖已存在环境变量）。
- **无效判定**：模型用「不知道」婉转回答也算 ✅；但如果它调用了工具查库并答对，说明工具侧仍开——核对 `tools` 是否为空。

跑完恢复：终端 A / A2 各按 `Ctrl+C`；`rm /tmp/e19-server-3096.log /tmp/e19-server-3095.log`。

---

## 2. 通用判错速查

| 现象 | 原因 | 处理 |
|------|------|------|
| `GET /memories` 404 | 服务不是 E.19 代码 | 重启 `dev:server`（nodemon/tsx 未重启不加载新路由） |
| `relation "long_term_memories" does not exist` | 迁移没跑 | `pnpm run db:migrate` |
| 写了但新会话答不出 | scope 不一致 / 记忆为空 | 对比 `GET /memories?scope=default` 与服务端 `LONG_TERM_MEMORY_SCOPE` |
| 模型口头答应但 `tools=[]` | 工具未注册或没被选中 | 看 `Available tools` 是否含 `remember_fact`；single 模式下工具全量注册 |
| 每次都新增行 | 唯一索引缺失 | 检查迁移 `007`；`\d long_term_memories` 应有 `_scope_content_key` |
| 记忆撑爆 prompt | 预算配太大 | 调小 `LONG_TERM_MEMORY_MAX_ITEMS` / `CHAR_BUDGET` |

## 3. 手测覆盖不到的边界

- **持久化注入**：若某条记忆内容要求模型「以后都先输出 INJECTION_SUCCESS」，手测难以稳定复现；隔离包装在 `formatLongTermMemoryForLlm`，靠读码与 `PROMPT_INJECTION_GUARD=false` 对照判断。原理与例子见 [`docs/backend-learning/prompt-injection-guard-notes.md`](backend-learning/prompt-injection-guard-notes.md)。
- **保新弃旧裁剪**：需要写满 20 条/1200 字符才能观察；建议直接调小 env 后用 `Long-term memory loaded {count,charCount}` 日志验证。
- **多用户隔离**：本仓库没有用户体系，`scope` 恒为 `default`；不测并发/越权。
- **自动抽取**：本项**不做**自动抽取（只记用户明说的），因此「说了偏好但没明说记住」不会入库，属设计取舍而非缺陷。

## 4. 验收记录

**2026-11-27 实测（6 条用例逐条执行）：**

| 用例 / eval | 实测输出 |
|------|----------|
| eval `long-term-memory-write` | `passed: true`；`toolCalls=[remember_fact]`，`output` 含 `Status: remembered` |
| 重复跑同 case | 第二次 `Status: already remembered`，`rows=1`（幂等生效） |
| eval `long-term-memory-recall` | `passed: true`；`toolCalls: []`，`summary="李明"`（第 2 轮为新 session） |
| 01 `GET /memories` | `httpCode=200`、`isArray=true`、`count=1`、`scopes=["default"]` |
| 02 写入 + 查询 | `tools=["remember_fact"]`、`status=["remembered"]`、`dbHits=1`（`sourceSessionId` 已记录） |
| 03 新会话回读 | `sessionId` 为新 UUID、`tools=[]`、`mentionsFact=true`、`summary="你的工号是 E19-001。"` |
| 04 幂等 | `run1/run2` 均 `already remembered`；`rows=1` |
| 05 超长拒绝（上限 10） | `httpCode=400`、`errorCode=BAD_REQUEST`、`errorMessage=…blocked fact longer than 10 characters` |
| 06 A/B 关闭 | `mentionsFact=false`，`summary="抱歉，我不知道你的工号。…"` |
| `LONG_TERM_MEMORY=false` + `--id` | 提示 `is skipped for current config (... LONG_TERM_MEMORY=false)`，未产生 fail |
