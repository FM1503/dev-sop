'use strict';
// worker-task-guard.test.js — v1.15.0 code-worker 任务性质门禁（变更单 docs/changes/worker-task-guard.md）
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const gate = require('../hooks/gate.js');
const { CONTEXT_TEXT, REMINDER_TEXT } = require('../hooks/inject.js');
const GATE_JS = path.join(__dirname, '..', 'hooks', 'gate.js');
const PLUGIN_DIR = path.join(__dirname, '..');

function payload(type, prompt) {
  return { tool_name: 'Agent', tool_input: { subagent_type: type, prompt } };
}

function runGate(type, prompt) {
  return spawnSync(process.execPath, [GATE_JS], {
    input: JSON.stringify(payload(type, prompt)),
    cwd: PLUGIN_DIR,
    env: Object.assign({}, process.env, { ZCODE_PROJECT_DIR: PLUGIN_DIR }),
    timeout: 20000,
    encoding: 'utf8',
  });
}

test('hasWorkerAnalysisIntent：分析/设计/决策/开放式措辞 → true', () => {
  const hits = [
    '分析一下这个 bug 的原因，写入 docs/changes/x.md',
    '排查页面错乱并设计方案',
    '请自行决定用哪种实现方案',
    '重做灯光舞台',
    '如果颜色仍不对就调整 CSS',
    '帮我看看哪里出了问题',
    '评估一下两种方案并实现',
    '根据情况调整页面样式',
    '有问题就改一下',
    '按 docs/changes/x.md 定位页面错乱原因并修复',
    '按 docs/changes/x.md 重新设计首页样式',
    '请帮我重新设计首页样式',
  ];
  for (const p of hits) assert.strictEqual(gate.hasWorkerAnalysisIntent(p), true, p);
});

test('hasWorkerAnalysisIntent：精确执行书/逐字转录/围栏代码/表格数据行 → false', () => {
  const misses = [
    '按 docs/tasks/x.md 与执行书 docs/tasks/x-exec.md 逐条应用并验证',
    '将以下全文逐字写入 docs/specs/x.md：\n```markdown\n# 方案设计\n请分析一下原因\n```',
    '| 1 | src/a.js | 1 | a | 1 | 请分析一下原因 |\n按变更单 docs/changes/x.md 执行',
    '按 docs/changes/x.md 变更单修改 src/app.js，运行验证命令',
    '按 docs/tasks/x-exec.md 执行，若验证失败则检查日志并停报',
    '按 docs/changes/x.md 变更单修改 src/app.js；说明：本变更涉及页面方案设计与排查结论',
    '按 docs/changes/x.md 的设计方案修改 src/app.js',
    '按 docs/tasks/x-exec.md 执行，不得自行决定或发挥',
    '# 设计方案',
  ];
  for (const p of misses) assert.strictEqual(gate.hasWorkerAnalysisIntent(p), false, p);
});

test('isUiLoopDelegation：ui-report + 量化脚本 + 采集/error=0 → true；缺一 → false', () => {
  const full = '用 hooks/ui-collect.js 与 hooks/ui-analyzer.mjs 采集，采集→分析→修复→复测直至 error=0，--out docs/specs/d.ui-report.json';
  assert.strictEqual(gate.isUiLoopDelegation(full), true);
  assert.strictEqual(gate.isUiLoopDelegation('用 hooks/ui-collect.js 分析，报告 docs/specs/d.ui-report.json'), false);
  assert.strictEqual(gate.isUiLoopDelegation('ui-analyzer.mjs 采集 复测 error=0'), false);
  assert.strictEqual(
    gate.isUiLoopDelegation('按 docs/changes/x.md 分析一下页面错乱的原因并设计方案，改后用 hooks/ui-collect.js 采集并输出 docs/changes/x.ui-report.json，复测至 error=0'),
    false
  );
});

test('isWorkerTaskDelegation：worker/general/空 → true；专用只读/审查代理 → false', () => {
  for (const t of ['dev-sop:code-worker', 'code-worker', '', 'general-purpose'])
    assert.strictEqual(gate.isWorkerTaskDelegation(payload(t, 'x')), true, t);
  for (const t of ['dev-sop:reviewer', 'dev-sop:prospector', 'dev-sop:researcher', 'visual-judge'])
    assert.strictEqual(gate.isWorkerTaskDelegation(payload(t, 'x')), false, t);
});

test('inject 文案：CONTEXT_TEXT 前置委派红线；REMINDER_TEXT 含红线标记', () => {
  for (const m of ['委派红线 · v1.15.0', '分析/决策不得外包', 'code-worker 只接收文本级执行书/变更单', '代码文件委派不得使用 exec-plan: exempt', '白名单除外'])
    assert.ok(CONTEXT_TEXT.includes(m), 'CONTEXT_TEXT 缺少：' + m);
  assert.ok(REMINDER_TEXT.includes('委派红线：分析/决策不外包 code-worker、代码类禁用 exec-plan: exempt'));
});

test('e2e：分析类委派（含 docs 引用）→ deny，文案指向主会话亲自分析', () => {
  const r = runGate('dev-sop:code-worker', '分析一下页面错乱的原因，写到 docs/changes/x.md');
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('分析/决策类委派'));
});

test('e2e：代码文件委派 + exec-plan: exempt → deny（exempt 仅纯文档转录）', () => {
  const r = runGate('dev-sop:code-worker', '依据 docs/specs/x.md，修改 src/app.js。\nexec-plan: exempt');
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('代码文件委派不得使用 exec-plan: exempt'));
});

test('e2e：纯文档逐字转录 + exempt（无分析措辞）→ 放行', () => {
  const r = runGate('dev-sop:code-worker', '把以下全文逐字写入 docs/specs/x.md：\n> 定稿。\nexec-plan: exempt');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.trim(), '');
});

test('e2e：UI 量化验收闭环白名单（含采集/分析/修复循环）→ 放行', () => {
  const p = '按 docs/specs/x.md 执行量化闭环：node tools/ui-collect.js 采集 → ui-analyzer.mjs 分析 → 修复 → 复测，直至 error=0，--out docs/specs/x.ui-report.json';
  const r = runGate('dev-sop:code-worker', p);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.trim(), '');
});

test('e2e：回归——带执行书/变更单的正常编码委派 → 放行', () => {
  for (const p of [
    '按 docs/tasks/todo.md 与执行书 docs/tasks/todo-exec.md 修改 src/app.js',
    '按 docs/changes/fix-typo.md 变更单修改 src/app.js',
  ]) {
    const r = runGate('dev-sop:code-worker', p);
    assert.strictEqual(r.status, 0, p);
  }
});

test('e2e：reviewer 专用代理不受 worker 分析门禁影响', () => {
  const r = runGate('dev-sop:reviewer', '审查 docs/changes/demo.md 分析一下改动，报告 docs/changes/demo.review-report.json');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.trim(), '');
});

test('e2e：UI 闭环白名单夹带分析/设计措辞 → deny', () => {
  const p = '按 docs/changes/x.md 分析一下页面错乱的原因并设计方案，改用 hooks/ui-collect.js 采集 → ui-analyzer.mjs 分析 → 修复 → 复测，直至 error=0，--out docs/specs/x.ui-report.json';
  const r = runGate('dev-sop:code-worker', p);
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
});

test('e2e：逐字转录含技术词（引用块）+ exempt → 放行', () => {
  const p = '把以下全文逐字写入 docs/specs/x.md：\n> 方案设计：排查登录问题并给出实现建议。\nexec-plan: exempt';
  const r = runGate('dev-sop:code-worker', p);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.trim(), '');
});

test('e2e：无扩展名的改页面委派 + exempt → deny', () => {
  const r = runGate('dev-sop:code-worker', '按 docs/specs/x.md 修改登录页面布局。\nexec-plan: exempt');
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('代码文件委派不得使用 exec-plan: exempt'));
});

test('e2e：UI 闭环序列间隔内夹带分析/设计 → deny', () => {
  const p = '按 docs/changes/x.md 用 hooks/ui-collect.js 采集后请分析一下原因并设计技术选型方案，修复，复测直至 error=0，--out docs/specs/x.ui-report.json';
  const r = runGate('dev-sop:code-worker', p);
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
});

test('e2e：逐字写入同句夹带分析/设计指令 → deny', () => {
  const p = '把以下全文逐字写入 docs/specs/x.md，并请先分析一下页面错乱的原因并设计方案。\nexec-plan: exempt';
  const r = runGate('dev-sop:code-worker', p);
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
});

test('e2e：逐字 + 改页面（无扩展名）+ exempt → deny', () => {
  const r = runGate('dev-sop:code-worker', '按 docs/specs/x.md 逐字修改登录页面布局。\nexec-plan: exempt');
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
});

test('e2e：逐字转录冒号后夹带分析/设计指令 → deny', () => {
  const p = '把以下全文逐字写入 docs/specs/x.md：\n请先分析一下页面错乱的原因并设计方案。\nexec-plan: exempt';
  const r = runGate('dev-sop:code-worker', p);
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
});

test('e2e：逐字转录带否定修改语/设计标题 → 放行', () => {
  for (const p of [
    '把以下全文逐字写入 docs/specs/x.md，不要修改任何内容：\n> 定稿。\nexec-plan: exempt',
    '把以下《设计方案》全文逐字写入 docs/specs/x.md：\n> 内容。\nexec-plan: exempt',
  ]) {
    const r = runGate('dev-sop:code-worker', p);
    assert.strictEqual(r.status, 0, p);
    assert.strictEqual(r.stdout.trim(), '');
  }
});

test('e2e：UI 闭环步骤写 分析页面问题 → 放行', () => {
  const p = '按 docs/specs/x.md 执行闭环：用 hooks/ui-collect.js 采集 → ui-analyzer.mjs 分析页面问题 → 修复 → 复测，直至 error=0，--out docs/specs/x.ui-report.json';
  const r = runGate('dev-sop:code-worker', p);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.trim(), '');
});

test('e2e：UI 闭环步骤写 分析页面错乱原因/存在的问题 → 放行', () => {
  for (const step of ['分析页面错乱原因', '分析页面存在的问题']) {
    const p = '按 docs/specs/x.md 执行闭环：hooks/ui-collect.js 采集 → ui-analyzer.mjs ' + step + ' → 修复 → 复测，直至 error=0，--out docs/specs/x.ui-report.json';
    const r = runGate('dev-sop:code-worker', p);
    assert.strictEqual(r.status, 0, step);
    assert.strictEqual(r.stdout.trim(), '');
  }
});

test('e2e：UI 闭环外夹带分析原因指令 → deny', () => {
  const p = '按 docs/specs/x.md 分析原因。用 hooks/ui-collect.js 采集 → ui-analyzer.mjs 分析 → 修复 → 复测，直至 error=0，--out docs/specs/x.ui-report.json';
  const r = runGate('dev-sop:code-worker', p);
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
});

test('e2e：逐字转录夹带按设计方案改页面指令 → deny', () => {
  const p = '把以下全文逐字写入 docs/specs/x.md，按这个设计方案改首页。\nexec-plan: exempt';
  const r = runGate('dev-sop:code-worker', p);
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
});

test('e2e：逐字转录带 Markdown 设计方案标题 → 放行', () => {
  const p = '把以下全文逐字写入 docs/specs/x.md：\n# 设计方案\nexec-plan: exempt';
  const r = runGate('dev-sop:code-worker', p);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout.trim(), '');
});
