-- E.19：跨 Session 长期记忆。
-- 与 sessions.summary 的区别：summary 是「单个会话内的压缩上下文」，本表是「跨会话复用的用户事实」
--（例：我叫李明 / 常驻城市是台北），由 remember_fact 工具显式写入，检索后注入 Planner prompt。
-- 关联键说明：source_task_id / source_session_id 只用于追溯来源，不建外键——删任务不应连带删除已记住的事实。
create table if not exists long_term_memories (
  id uuid primary key,
  -- scope：记忆作用域。本学习项目没有多用户体系，默认 'default'；未来多用户时按 user 维度隔离
  scope text not null default 'default',
  -- content：一条事实的原文（已做空白归一化）；长度上限在 Tool 层校验
  content text not null,
  -- 来源任务/会话，便于 debug「这条记忆是哪次对话写进来的」
  source_session_id text,
  source_task_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 幂等写入：同 scope 下相同 content 只保留一行（重复 remember 不产生脏数据）
create unique index if not exists long_term_memories_scope_content_key
  on long_term_memories (scope, content);

-- 注入 prompt 时按新→旧取 top-N
create index if not exists long_term_memories_scope_created_at_idx
  on long_term_memories (scope, created_at desc);
