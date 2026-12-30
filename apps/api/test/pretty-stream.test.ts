import assert from "node:assert/strict";
import test from "node:test";

import { SseFrameParser, colorizeJson, prettyStream } from "../src/scripts/pretty-stream.js";
import { formatTaskSummary } from "../src/scripts/task-summary.js";

const TASK = "37bd8a84-cffb-48fb-904a-f196630e1284";

function frame(event: string, payload: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify({ type: event, taskId: TASK, ...payload })}\n\n`;
}

test("SseFrameParser keeps incomplete tail until the next chunk arrives", () => {
  const parser = new SseFrameParser();

  assert.deepEqual(parser.push('event: thinking\ndata: {"step":1}\n\nevent: tool_sta'), [
    { event: "thinking", data: '{"step":1}' },
  ]);
  assert.deepEqual(parser.push('rt\ndata: {"step":2}'), []);
  assert.deepEqual(parser.flush(), [{ event: "tool_start", data: '{"step":2}' }]);
  assert.deepEqual(parser.flush(), []);
});

test("SseFrameParser skips comment padding and joins multi-line data", () => {
  const parser = new SseFrameParser();
  const raw = `: ${" ".repeat(64)}\n\nevent: done\ndata: {"a":1\ndata: "b":2}\n\n`;

  assert.deepEqual(parser.push(raw), [{ event: "done", data: '{"a":1\n"b":2}' }]);
});

test("prettyStream prints a header line plus the complete indented JSON for every event", () => {
  const raw = [
    frame("thinking", { step: 1 }),
    frame("tool_end", {
      step: 1,
      toolName: "http_fetch",
      status: "failed",
      errorCode: "NETWORK_ERROR",
      errorMessage: "failed with status 503",
    }),
    frame("error", { code: "NETWORK_ERROR", message: "failed with status 503" }),
  ].join("");

  assert.deepEqual(prettyStream(raw), [
    "#1 thinking",
    "{",
    '  "type": "thinking",',
    `  "taskId": "${TASK}",`,
    '  "step": 1',
    "}",
    "#1 tool_end  tool=http_fetch  status=failed  errorCode=NETWORK_ERROR",
    "{",
    '  "type": "tool_end",',
    `  "taskId": "${TASK}",`,
    '  "step": 1,',
    '  "toolName": "http_fetch",',
    '  "status": "failed",',
    '  "errorCode": "NETWORK_ERROR",',
    '  "errorMessage": "failed with status 503"',
    "}",
    "error  code=NETWORK_ERROR",
    "{",
    '  "type": "error",',
    `  "taskId": "${TASK}",`,
    '  "code": "NETWORK_ERROR",',
    '  "message": "failed with status 503"',
    "}",
    "-- FAILED  toolCalls=0",
  ]);
});

test("prettyStream keeps long fields intact instead of truncating them", () => {
  const long = "x".repeat(5000);
  const lines = prettyStream(frame("tool_start", { step: 1, toolName: "http_fetch", toolInput: long }));

  assert.equal(lines.includes(`  "toolInput": "${long}"`), true);
});

test("prettyStream folds token events into one answer block by default", () => {
  const raw = [
    frame("token", { delta: "已" }),
    frame("token", { delta: "完成\n好的" }),
    frame("done", { sessionId: "s1", result: { summary: "已完成\n好的", toolCalls: [] } }),
  ].join("");
  const lines = prettyStream(raw);

  assert.equal(lines.some((line) => line.includes('"delta"')), false);
  assert.deepEqual(lines.slice(0, 4), ["done", "{", '  "type": "done",', `  "taskId": "${TASK}",`]);
  assert.deepEqual(lines.slice(-4), [
    "answer  （2 个 token 事件的 delta 拼接）",
    "  已完成",
    "  好的",
    "-- OK  toolCalls=0",
  ]);
});

test("prettyStream prints every token event as JSON with tokens: true", () => {
  const raw = frame("token", { delta: "你" });
  const lines = prettyStream(raw, { tokens: true });

  assert.deepEqual(lines.slice(0, 6), ["  token", "{", '  "type": "token",', `  "taskId": "${TASK}",`, '  "delta": "你"', "}"]);
});

test("prettyStream reports invalid JSON instead of crashing", () => {
  const lines = prettyStream("event: error\ndata: {not json}\n\n");

  assert.deepEqual(lines, ["!! error 的 data 不是合法 JSON", "  {not json}", "-- ENDED  toolCalls=0"]);
});

test("colorizeJson colors keys, strings, numbers and literals without altering characters", () => {
  const pretty = '{\n  "step": 1,\n  "ok": true,\n  "x": null\n}';
  const colored = colorizeJson(pretty);

  assert.equal(colored.replace(/\x1b\[\d+m/g, ""), pretty);
  assert.equal(colored.includes("\x1b[36m\"step\":\x1b[0m"), true);
  assert.equal(colored.includes("\x1b[33m1\x1b[0m"), true);
  assert.equal(colored.includes("\x1b[35mtrue\x1b[0m"), true);
});

test("prettyStream adds ANSI colors only when enabled", () => {
  const raw = frame("tool_end", { step: 1, toolName: "wait", status: "succeeded" });

  assert.equal(prettyStream(raw).some((line) => line.includes("\x1b[")), false);
  assert.equal(prettyStream(raw, { color: true }).some((line) => line.includes("\x1b[32m")), true);
});

test("formatTaskSummary keeps the manual-doc format and colors by status", () => {
  const response = {
    task: { status: "failed", errorCode: "BAD_REQUEST" },
    toolCalls: [{ id: 1 }],
    plannerTrace: [{ outcome: "tool_failed" }],
  };
  const text = "task=failed errorCode=BAD_REQUEST toolCalls=1 outcomes=tool_failed";

  assert.equal(formatTaskSummary(response), text);
  assert.equal(formatTaskSummary(response, true), `\x1b[31m${text}\x1b[0m`);
  assert.equal(formatTaskSummary({ task: { status: "succeeded" }, toolCalls: [], plannerTrace: [] }, true), "\x1b[32mtask=succeeded errorCode=- toolCalls=0 outcomes=\x1b[0m");
  assert.equal(formatTaskSummary({}, true), "\x1b[33mtask=unknown errorCode=- toolCalls=0 outcomes=\x1b[0m");
});
