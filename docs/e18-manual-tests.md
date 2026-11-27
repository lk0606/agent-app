# E.18 请求级 `traceId` 手测用例（每条独立可执行）

> 本文是 E.18 `traceId` 链路的**手测执行手册**。每条用例都是一个**完整、独立的命令块**：自带变量、自带请求、自带结果提取和摘要输出，**不需要先运行任何“准备块”，也不依赖之前终端里的变量**。
> 进度与验收状态以 [`docs/current-status.md`](current-status.md) §E.18 为准；接口侧约定见 [`docs/http-api.md`](http-api.md#请求追踪头-x-trace-id-e18)。
> 手测只覆盖外部可观察行为；日志字段拼装、`logger.child` 绑定等内部实现由 `apps/api/src/shared/logger.ts` 读码 + `pnpm run test` 保证。

## 0. 执行前确认

### 0.1 服务在跑（终端 A，保持运行）

本次用例统一用 **3099 端口**，避免和已在跑的 3000 抢端口；日志 `tee` 到固定文件供用例 04/05 读取。

```bash
cd /Users/lk/Documents/git/study/agent-app
PORT=3099 pnpm run dev:server 2>&1 | tee /tmp/e18-server-3099.log
```

> `pnpm` 会给子进程每行加 `[server] ` 前缀，用例 04/05 的解析块已做前缀剥离；直接 `npx tsx src/server.ts` 起服务则没有前缀，两种都能解析。
> 跑完恢复：终端 A 按 `Ctrl+C`，再 `rm /tmp/e18-server-3099.log`。

依赖：PostgreSQL 已起（`docker compose -f apps/api/infra/postgres/compose.yaml up -d`）、`apps/api/.env` 有有效 `HUNYUAN_API_KEY`。**E.18 没有新增表或字段，不必重新迁移。**

健康检查（任意终端，返回 JSON 即正常）：

```bash
curl -sS http://localhost:3099/health; echo
```

### 0.2 每个块里的两个变量

所有请求块都以这一行开头，按需修改：

```bash
BASE='http://localhost:3099'; TOKEN=''
```

- `BASE`：换端口就改这里。
- `TOKEN`：未启用鉴权（`API_AUTH_TOKEN` 为空）时留空，请求头被忽略；启用了就必须填，否则全部 401。

### 0.3 判读依据

| 位置 | 看什么 |
|------|--------|
| 响应头 | `x-trace-id: <36 字符 UUID>` 或客户端传入的原值 |
| 终端 A 日志 | 每条 JSON 顶层的 `traceId` 字段；与 `taskId` 同级，不嵌在 `meta` 里 |
| 解析块输出 | `matched=` 条数、`messages=` 消息列表、`hasRequired=` 必需消息是否齐全 |

日志形态（终端 A）：

```json
{
  "level": "info",
  "scope": "agent",
  "message": "Task started",
  "meta": { "input": "...", "timeoutMs": null },
  "taskId": "…",
  "traceId": "e18-task-trace",
  "time": "…"
}
```

### 0.4 用例总览

| 用例 | 验证点 | 需要 LLM 额度 | 依赖终端 A 日志文件 |
|------|--------|----------------|----------------------|
| 01 | 服务端自动生成并回写 `x-trace-id` | 否 | 否 |
| 02 | 客户端传入值被原样复用 | 否 | 否 |
| 03 | 空值 / 超长值不被信任，回退生成 | 否 | 否 |
| 04 | 400 错误路径日志与响应头同 id | 否 | 是 |
| 05 | 真实任务：任务层日志全带同一 id | 是（约 1 次 answer 调用） | 是 |

---

## 1. 用例（终端 B 逐条执行）

### 用例 01：服务端自动生成 traceId 并回写响应头

```bash
BASE='http://localhost:3099'; TOKEN=''; OUT=/tmp/e18-case01.json
curl -s -o /dev/null -D "$OUT" "$BASE/health" -H "Authorization: Bearer $TOKEN"
TRACE=$(grep -i '^x-trace-id:' "$OUT" | tr -d '\r' | awk '{print $2}')
echo "status=$(head -1 "$OUT" | tr -d '\r')"
echo "traceId=$TRACE"
echo "uuidLike=$(node -e 'console.log(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(process.argv[1]))' "$TRACE")"
```

- **✅ 判据**：`status` 含 `200`（完整形态 `HTTP/1.1 200 OK`）；`uuidLike=true`；`traceId` 为 36 字符 UUID。
- **❌ 判据**：`traceId=` 为空 → `server.ts` 的 `res.setHeader` 没执行（是否被放在 `try` 之外/路由之后）；`uuidLike=false` → 头被代理改写或取到了 `x-trace-id` 之外的内容。
- **无效判定**：`.env` 配了 `API_AUTH_TOKEN` 而 `TOKEN` 留空时请求 401——此时响应头仍应存在；若 401 且无头，先解决鉴权配置再判定，不算通过。

### 用例 02：客户端传入的 traceId 被原样复用

```bash
BASE='http://localhost:3099'; TOKEN=''; OUT=/tmp/e18-case02.json
curl -s -o /dev/null -D "$OUT" "$BASE/health" -H "Authorization: Bearer $TOKEN" -H 'x-trace-id: e18-client-trace'
echo "got=$(grep -i '^x-trace-id:' "$OUT" | tr -d '\r' | awk '{print $2}')"
```

- **✅ 判据**：`got=e18-client-trace`，与请求头完全一致。
- **❌ 判据**：`got` 是 UUID → 复用分支没走到，检查 `resolveTraceId` 里 `req.headers["x-trace-id"]` 的小写取值与长度判断。
- **无效判定**：经过代理/网关时，`x-trace-id` 可能被改写或剥离；必须直连 `localhost` 才算有效验证。

### 用例 03：空串与超长值不信任，回退生成新 UUID

```bash
BASE='http://localhost:3099'; TOKEN=''
LONG=$(node -e 'process.stdout.write("t".repeat(200))')
EMPTY_GOT=$(curl -s -o /dev/null -D - "$BASE/health" -H "Authorization: Bearer $TOKEN" -H 'x-trace-id;' | grep -i '^x-trace-id:' | tr -d '\r' | awk '{print $2}')
LONG_GOT=$(curl -s -o /dev/null -D - "$BASE/health" -H "Authorization: Bearer $TOKEN" -H "x-trace-id: $LONG" | grep -i '^x-trace-id:' | tr -d '\r' | awk '{print $2}')
echo "emptyLen=${#EMPTY_GOT} longLen=${#LONG_GOT}"
```

- **✅ 判据**：`emptyLen=36 longLen=36`（两种非法输入都换成新 UUID）。
- **❌ 判据**：`emptyLen=0` → 空值被原样回写（应回退生成）；`longLen=200` → 超长没被拦截，客户端可借此污染日志。
- **无效判定**：`-H 'x-trace-id;'` 是「发送空值头」的写法，若 curl 版本不支持会直接不发该头——此时 `emptyLen=36` 结果仍正确，但**没有验证到空串分支**，属无效验证。

### 用例 04：错误路径日志与响应头同一 id（400 分支）

```bash
BASE='http://localhost:3099'; TOKEN=''; TRACE='e18-err-trace'
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/agent/run" \
  -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
  -H "x-trace-id: $TRACE" --data 'not-json')
sleep 1
echo "httpCode=$CODE"
node -e '
const fs = require("fs");
const LOG = "/tmp/e18-server-3099.log", TRACE = process.argv[1];
// pnpm 会给子进程每行加 "[server] " 前缀，先剥掉再按对象切分
const raw = fs.readFileSync(LOG, "utf8").replace(/^\[[^\]]+\]\s?/gm, "");
const entries = raw.split(/\n(?=\{\n)/)
  .map((s) => s.trim()).filter((s) => s.startsWith("{")).flatMap((s) => { try { return [JSON.parse(s)]; } catch { return []; } });
const hit = entries.filter((e) => e.traceId === TRACE);
console.log("matched=" + hit.length);
console.log("messages=" + JSON.stringify(hit.map((e) => e.message)));
' "$TRACE"
```

- **✅ 判据**：`httpCode=400`、`matched=1`、`messages=["HTTP request failed"]`。
- **❌ 判据**：`httpCode=200` → 非法 body 没被拦；`matched=0` 且 `messages=[]` → 先 `grep -c e18-err-trace /tmp/e18-server-3099.log`：有命中说明解析块前缀剥离失效，无命中说明兜底 catch 还在用根 logger。
- **无效判定**：`matched` 里混入其它用例记录 → 之前跑过同名 TRACE，先换 TRACE 值或清空日志再跑。

### 用例 05：真实任务，任务层日志全带同一 id

```bash
BASE='http://localhost:3099'; TOKEN=''; TRACE='e18-task-trace'; OUT=/tmp/e18-case05.json
curl -s -X POST "$BASE/agent/run" \
  -H 'content-type: application/json' -H "Authorization: Bearer $TOKEN" \
  -H "x-trace-id: $TRACE" \
  --data '{"input":"请调用 echo 工具，原样返回 ok"}' -o "$OUT"
sleep 1
node -e 'const r=require("/tmp/e18-case05.json");console.log("summary="+(r.result&&r.result.summary))'
node -e '
const fs = require("fs");
const LOG = "/tmp/e18-server-3099.log", TRACE = process.argv[1];
// pnpm 会给子进程每行加 "[server] " 前缀，先剥掉再按对象切分
const raw = fs.readFileSync(LOG, "utf8").replace(/^\[[^\]]+\]\s?/gm, "");
const entries = raw.split(/\n(?=\{\n)/)
  .map((s) => s.trim()).filter((s) => s.startsWith("{")).flatMap((s) => { try { return [JSON.parse(s)]; } catch { return []; } });
const hit = entries.filter((e) => e.traceId === TRACE);
const need = ["Task started", "Task finished", "Task metrics saved"];
console.log("matched=" + hit.length);
console.log("hasRequired=" + need.every((m) => hit.some((e) => e.message === m)));
console.log("messages=" + JSON.stringify(hit.map((e) => e.message)));
' "$TRACE"
```

- **✅ 判据**：`matched>=3`、`hasRequired=true`。模型确实调了工具时还会出现 `Planner step decided`、`Tool execution started`、`Tool execution finished`，通常合计 6 条。
- **❌ 判据**：`matched=0` → `server.ts` 没把 traceId 传进 `runner.run`，或 `task-runner.ts` 的 child 绑定被漏掉；`hasRequired=false` → 部分日志走了别的 logger（常见于失败/取消路径）。
- **无效判定**：`summary` 为空或任务 status=failed 时，工具相关日志缺失属正常，但 `hasRequired` 仍必须为 true；若连 `Task started` 都没有，说明任务没真正开跑，该次不算验证。

---

## 2. 通用判错速查

| 现象 | 原因 | 处理 |
|------|------|------|
| 所有请求 401 | 填了 `API_AUTH_TOKEN` 但 `TOKEN` 为空 | 两个块里都填同一个 token |
| 连不上 3099 | 服务没起或端口被占 | 看终端 A 是否报 `EADDRINUSE`；换 `PORT=3098` 并同步改 `BASE` |
| `matched=0` 但 `grep` 有命中 | 日志前缀被解析块漏剥 | 确认日志确实来自 `pnpm run dev:server`；必要时改用 `npx tsx src/server.ts` 起服务 |
| `x-trace-id` 每次都是新 UUID | 客户端头没发出去 | `curl -v` 确认请求头；检查是否被中间代理删除 |
| 任务日志有 `taskId` 无 `traceId` | 走了脚本路径（`evals:run` / `task:replay`） | 属预期：脚本直连 `TaskRunner` 没有 HTTP 请求上下文 |

## 3. 手测覆盖不到的边界

- `Prompt injection guard` 等由 `HunyuanLlmClient` 打的日志使用构造时注入的进程级根 logger，**不带 traceId**——手测里 grep 不到属正常，不是链路断了。
- 多实例部署时同一次客户端重试会带同一个 `x-trace-id` 但落到不同进程，日志需按 id 聚合（本仓库单进程，暂不涉及）。
- `traceId` 不落库，`GET /tasks/:id` 与 `task:replay` 都查不到它；想核对某次历史任务只能翻终端日志或接入日志平台。
- 未来接 OpenTelemetry 时的 `spanId` / span 树不在本次范围。

## 4. 验收记录

**2026-11-05 实测，5 条全过：**

| 用例 | 实测输出 |
|------|----------|
| 01 | `status=HTTP/1.1 200 OK`、`uuidLike=true`、traceId 为 36 字符 UUID |
| 02 | `got=e18-client-trace` |
| 03 | `emptyLen=36 longLen=36` |
| 04 | `httpCode=400`、`matched=1`、`messages=["HTTP request failed"]` |
| 05 | `summary=ok`、`matched=6`、`hasRequired=true`，`messages=["Task started","Planner step decided","Tool execution started","Tool execution finished","Task finished","Task metrics saved"]` |
