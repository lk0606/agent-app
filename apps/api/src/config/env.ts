/**
 * 从 .env 加载运行配置；缺 HUNYUAN_API_KEY / DATABASE_URL 时启动即失败。
 * 读 apps/api/.env.example 了解各变量含义。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface AppConfig {
  appName: string;
  nodeEnv: string;
  hunyuanApiKey: string;
  hunyuanModel: string;
  hunyuanBaseUrl: string;
  databaseUrl: string;
  /**
   * Planner 主循环最多迭代几次（每次迭代一次 `llm.plan`）。
   * 例：5 = 最多规划 5 次；触顶仍无 finalAnswer → `fallback_answer`。
   * 注意：这是「规划轮次」上限，不是 tool 次数（见 agentToolCallBudget），也不是 plannerTrace 行数
   *（E.15 reflection 步会另占 step 号，但不额外消耗一轮 maxSteps，除非反思后 continue 再 plan）。
   */
  agentMaxSteps: number;
  /**
   * 单次任务最多成功执行几个工具（status=succeeded 计数）。
   * 例：2 = 允许 echo 后再 time；触顶再想调工具 → `budget_exceeded`。
   */
  agentToolCallBudget: number;
  sessionHistoryMessageLimit: number;
  sessionHistoryCharBudget: number;
  httpFetchTimeoutMs: number;
  httpFetchMaxChars: number;
  /** E.16：首次 LLM 请求之外的额外重试次数 */
  llmMaxRetries: number;
  llmRetryBaseDelayMs: number;
  llmRetryMaxDelayMs: number;
  /** E.16：仅用于声明为幂等且抛 NETWORK_ERROR 的工具 */
  toolMaxRetries: number;
  toolRetryBaseDelayMs: number;
  toolRetryMaxDelayMs: number;
  httpFetchMaxResponseBytes: number;
  httpFetchAllowedContentTypes: string[];
  httpFetchAllowHosts: string[];
  httpFetchDenyHosts: string[];
  readFileRootDir: string;
  readFileMaxBytes: number;
  readFileAllowedExtensions: string[];
  readFileDeniedBasenames: string[];
  /** 与 read_file 共用 READ_FILE_ROOT_DIR；限制单次 listing 条数防输出过长 */
  listDirMaxEntries: number;
  /** search_docs 单次返回片段数；索引根目录同 READ_FILE_ROOT_DIR */
  searchDocsMaxResults: number;
  /** search_docs 切块最大字符数 */
  searchDocsChunkChars: number;
  /** search_docs 检索模式：keyword | vector | hybrid */
  searchDocsMode: "keyword" | "vector" | "hybrid";
  /** E.7-B embedding 模型；与 chat 共用 TokenHub baseURL */
  hunyuanEmbeddingModel: string;
  /** E.8：wait 工具最长等待秒数（手测取消用） */
  waitToolMaxSeconds: number;
  /**
   * E.8：单次任务默认超时（ms）。null = 不启用；
   * POST cancel / SSE 断开仍可取消。eval 可用单 case 的 taskTimeoutMs 覆盖。
   */
  agentTaskTimeoutMs: number | null;
  /**
   * E.9：估算成本单价（USD / 百万 token）。仅学习对照，非 TokenHub 真实账单。
   * 未配置时用占位默认值，保证 metrics.estimatedCostUsd 始终可算。
   */
  llmPricePromptPer1MUsd: number;
  llmPriceCompletionPer1MUsd: number;
  /**
 * E.10：危险工具跳过人工挂起、立刻 approve。
   * HTTP server 默认 false；evals:run 脚本会强制 true，避免挂死。
   */
  confirmationAutoApprove: boolean;
  /**
   * E.12：编排模式。
   * - supervisor：先路由专家再跑 Planner（工具子集）
   * - single：直接 Planner + 全量工具（与 E.11 前行为一致，便于对比/救急）
   */
  agentOrchestration: "supervisor" | "single";
  /**
   * E.14：外部工具输出进 LLM prompt 前是否加隔离包装。
   * 默认 true；设 false 可裸拼对照验证（同模型同 fixture 应更容易中招）。
   */
  promptInjectionGuard: boolean;
  /**
   * E.14 学习期观测：打印「工具原文 → 隔离包装后」的前后形态（含 BEGIN/END 头尾）。
   * 默认 false；只影响日志，不改 prompt 内容。日志较长，别在压测/长文档时开。
   */
  promptInjectionGuardDebug: boolean;
  /**
   * E.15：定稿前是否跑 Reflection 自检。
   * 默认 true；false 时行为回到纯 ReAct（plan→tool→answer 即结束）。
   */
  agentReflection: boolean;
  /**
   * E.15：Reflection 拒绝草稿后最多再规划几次。
   * 例：1 = 允许「错工具 → 反思 → 改对工具」一轮；用尽后强制交当前草稿。
   */
  agentReflectionMaxRetries: number;
  port: number;
  /**
   * E.13：HTTP 接口鉴权 token；null = 未设置，鉴权关闭（仅限本地学习环境，server.ts 启动时会 warn 提醒）。
   * 与 HUNYUAN_API_KEY 无关——这是保护本服务对外接口，不是调上游 LLM 的凭证。
   */
  apiAuthToken: string | null;
  /** E.13：限流窗口（ms）与窗口内最大请求数，按客户端 IP 计数；健康检查 /health 不计入 */
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
  /**
   * E.19：跨会话长期记忆开关。true 时注册 remember_fact 工具，并把已记住的事实注入 prompt。
   * false 用于对照「没有长期记忆时，新会话记不住上一个会话说过的事」。
   */
  longTermMemory: boolean;
  /**
   * E.19：记忆作用域。本学习项目无多用户体系，默认 "default"（全库共享一套记忆）；
   * 未来按用户隔离时，把 scope 换成 userId 即可，表结构不用改。
   */
  longTermMemoryScope: string;
  /** E.19：每次注入 prompt 的最大条数（新的优先），防记忆无限增长撑爆上下文 */
  longTermMemoryMaxItems: number;
  /** E.19：注入片段的字符预算（按条累加，超出的旧记忆丢弃） */
  longTermMemoryCharBudget: number;
  /** E.19：单条 remember_fact 内容上限（字符），超长拒绝，避免把整段对话塞进记忆表 */
  rememberFactMaxChars: number;
}

export function loadConfig(): AppConfig {
  const hunyuanApiKey = process.env.HUNYUAN_API_KEY;

  if (!hunyuanApiKey) {
    throw new Error("Missing HUNYUAN_API_KEY. Please set it in your environment or .env file.");
  }

  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Error("Missing DATABASE_URL. Please set it in your environment or .env file.");
  }

  const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

  return {
    appName: process.env.APP_NAME ?? "agent-app",
    nodeEnv: process.env.NODE_ENV ?? "development",
    hunyuanApiKey,
    // 学习期按能力排序倒序试用免费额度；MiniMax M2.5 支持 Function Calling，兼容处理见 HunyuanLlmClient。
    hunyuanModel: process.env.HUNYUAN_MODEL ?? "minimax-m2.5",
    hunyuanBaseUrl: process.env.HUNYUAN_BASE_URL ?? "https://tokenhub.tencentmaas.com/v1",
    databaseUrl,
    // Planner 最多 llm.plan 几轮；E.15「错工具→反思→再 plan」至少要 2，默认 5 留余量
    agentMaxSteps: readNumber("AGENT_MAX_STEPS", 5),
    // 成功工具次数上限（≠ maxSteps）；与 eval 的 maxToolCalls 对照看
    agentToolCallBudget: readNumber("AGENT_TOOL_CALL_BUDGET", 2),
    sessionHistoryMessageLimit: readNumber("SESSION_HISTORY_MESSAGE_LIMIT", 8),
    sessionHistoryCharBudget: readNumber("SESSION_HISTORY_CHAR_BUDGET", 4000),
    httpFetchTimeoutMs: readNumber("HTTP_FETCH_TIMEOUT_MS", 8000),
    httpFetchMaxChars: readNumber("HTTP_FETCH_MAX_CHARS", 4000),
    // E.16：maxRetries 是首次调用之外的额外次数，0 可完全关闭。
    llmMaxRetries: readNonNegativeInteger("LLM_MAX_RETRIES", 2),
    llmRetryBaseDelayMs: readNumber("LLM_RETRY_BASE_DELAY_MS", 250),
    llmRetryMaxDelayMs: readNumber("LLM_RETRY_MAX_DELAY_MS", 4000),
    toolMaxRetries: readNonNegativeInteger("TOOL_MAX_RETRIES", 2),
    toolRetryBaseDelayMs: readNumber("TOOL_RETRY_BASE_DELAY_MS", 100),
    toolRetryMaxDelayMs: readNumber("TOOL_RETRY_MAX_DELAY_MS", 2000),
    httpFetchMaxResponseBytes: readNumber("HTTP_FETCH_MAX_RESPONSE_BYTES", 12000),
    httpFetchAllowedContentTypes: readList(
      "HTTP_FETCH_ALLOWED_CONTENT_TYPES",
      "text/html,text/plain,application/json,application/xhtml+xml",
    ),
    httpFetchAllowHosts: readList("HTTP_FETCH_ALLOW_HOSTS", ""),
    httpFetchDenyHosts: readList("HTTP_FETCH_DENY_HOSTS", "localhost,127.0.0.1,0.0.0.0"),
    readFileRootDir: process.env.READ_FILE_ROOT_DIR ?? path.join(apiRoot, "evals/fixtures"),
    readFileMaxBytes: readNumber("READ_FILE_MAX_BYTES", 8192),
    readFileAllowedExtensions: readList("READ_FILE_ALLOWED_EXTENSIONS", ".txt,.md,.json,.yaml,.yml"),
    readFileDeniedBasenames: readList("READ_FILE_DENIED_BASENAMES", ".env,.env.local,credentials.json"),
    // list_dir 与 read_file 共用沙箱根目录，仅限制单次返回条目数
    listDirMaxEntries: readNumber("LIST_DIR_MAX_ENTRIES", 50),
    searchDocsMaxResults: readNumber("SEARCH_DOCS_MAX_RESULTS", 3),
    searchDocsChunkChars: readNumber("SEARCH_DOCS_CHUNK_CHARS", 500),
    searchDocsMode: readSearchDocsMode(process.env.SEARCH_DOCS_MODE),
    hunyuanEmbeddingModel: process.env.HUNYUAN_EMBEDDING_MODEL ?? "kinfra-text-embedding-0.6b",
    waitToolMaxSeconds: readNumber("WAIT_TOOL_MAX_SECONDS", 30),
    // 未设置或 0 = 不启用整任务超时（取消 API / 客户端断开仍有效）
    agentTaskTimeoutMs: readOptionalPositiveNumber("AGENT_TASK_TIMEOUT_MS"),
    // E.9：占位单价；改 env 即可对照「贵在 prompt 还是 completion」
    llmPricePromptPer1MUsd: readNonNegativeNumber("LLM_PRICE_PROMPT_PER_1M_USD", 0.5),
    llmPriceCompletionPer1MUsd: readNonNegativeNumber("LLM_PRICE_COMPLETION_PER_1M_USD", 1.5),
    // E.10：仅显式开启时自动批准；dev:server 手测确认须保持 false
    confirmationAutoApprove: readBoolean("CONFIRMATION_AUTO_APPROVE", false),
    // E.12：默认走 Supervisor；设 single 可对比单 Agent / 救急绕过路由
    agentOrchestration: readAgentOrchestration(process.env.AGENT_ORCHESTRATION),
    // E.14：默认开启隔离包装；false 时工具输出裸拼进 prompt，便于 A/B 中招对照
    promptInjectionGuard: readBoolean("PROMPT_INJECTION_GUARD", true),
    // 学习期才开：日志里能看到包装前后两段文本，确认「什么时候转、转成什么」
    promptInjectionGuardDebug: readBoolean("PROMPT_INJECTION_GUARD_DEBUG", false),
    // E.15：默认开启定稿前自检；false 可对比纯 ReAct
    agentReflection: readBoolean("AGENT_REFLECTION", true),
    // E.15：拒绝草稿后最多再 plan 几次；1 足够覆盖「错工具 → 改对工具」
    agentReflectionMaxRetries: readNumber("AGENT_REFLECTION_MAX_RETRIES", 1),
    port: readNumber("PORT", 3000),
    // E.13：未设置 = 空字符串/undefined 都视为「关闭鉴权」，与 agentTaskTimeoutMs 的「未配置=关闭」同一约定
    apiAuthToken: process.env.API_AUTH_TOKEN?.trim() ? process.env.API_AUTH_TOKEN.trim() : null,
    rateLimitWindowMs: readNumber("RATE_LIMIT_WINDOW_MS", 60_000),
    rateLimitMaxRequests: readNumber("RATE_LIMIT_MAX_REQUESTS", 60),
    // E.19：默认开启；false 时既不注册 remember_fact，也不注入记忆（A/B 对照）
    longTermMemory: readBoolean("LONG_TERM_MEMORY", true),
    // 未配置 → "default"；trim 后为空也回退，避免空 scope 让记忆查不到
    longTermMemoryScope: process.env.LONG_TERM_MEMORY_SCOPE?.trim() || "default",
    // 20 条 × 约 60 字符 ≈ 1200 字符预算，默认值互相匹配；改一个记得看另一个
    longTermMemoryMaxItems: readNumber("LONG_TERM_MEMORY_MAX_ITEMS", 20),
    longTermMemoryCharBudget: readNumber("LONG_TERM_MEMORY_CHAR_BUDGET", 1200),
    // 单条事实上限；超过说明模型把长段落当事实，应拒绝而非截断（截断会造出半个事实）
    rememberFactMaxChars: readNumber("REMEMBER_FACT_MAX_CHARS", 300),
  };
}

function readNumber(name: string, fallback: number): number {
  const value = process.env[name];

  if (!value) {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }

  return parsed;
}

/** 允许 0；重试次数必须是整数，负数 / 小数 / NaN 回退默认。 */
function readNonNegativeInteger(name: string, fallback: number): number {
  const value = process.env[name];

  if (!value) {
    return fallback;
  }

  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** 允许 0（免费模型学习场景）；负数 / NaN 回退默认 */
function readNonNegativeNumber(name: string, fallback: number): number {
  const value = process.env[name];

  if (!value) {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }

  return parsed;
}

/** 未设置 / 空 / 0 / 非法 → null（表示关闭该可选能力） */
function readOptionalPositiveNumber(name: string): number | null {
  const value = process.env[name];

  if (!value) {
    return null;
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }

  return parsed;
}

function readList(name: string, fallback: string): string[] {
  const value = process.env[name] ?? fallback;

  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function readSearchDocsMode(value: string | undefined): AppConfig["searchDocsMode"] {
  if (value === "vector" || value === "hybrid" || value === "keyword") {
    return value;
  }

  return "keyword";
}

/** 非法 / 空 → supervisor（E.12 默认）；仅显式 single 关闭多 Agent */
function readAgentOrchestration(value: string | undefined): AppConfig["agentOrchestration"] {
  if (value === "single" || value === "supervisor") {
    return value;
  }

  return "supervisor";
}

function readBoolean(name: string, fallback: boolean): boolean {
  const value = process.env[name];

  // 未设 / 空串 → 默认；CONFIRMATION_AUTO_APPROVE 手测须保持 false（空）
  if (value === undefined || value.trim() === "") {
    return fallback;
  }

  const normalized = value.trim().toLowerCase();

  // 接受 1/true/yes 与 0/false/no；其它脏值回退默认，避免拼写错误静默变 true
  if (normalized === "1" || normalized === "true" || normalized === "yes") {
    return true;
  }

  if (normalized === "0" || normalized === "false" || normalized === "no") {
    return false;
  }

  return fallback;
}
