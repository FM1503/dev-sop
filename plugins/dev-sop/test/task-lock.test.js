'use strict';
// task-lock.test.js — v1.13.0 任务文件锁与多任务窗口单测（规格 docs/specs/concurrent-tasks.md 2.2-2.4）
// 覆盖验收 A1-A4/A6：冲突 ask、窗口 scope / git 禁令、惰性清理、deny/ask 双通道、
// 单任务零回归。锁目录用 DEV_SOP_LOCK_DIR / 显式 lockDir 参数隔离，不污染真实 ~/.zcode。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const gate = require('../hooks/gate.js');
const GATE_JS = path.join(__dirname, '..', 'hooks', 'gate.js');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'dev-sop-tl-'));
}

function w(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function seedLock(root, lockDir, claims) {
  const p = gate.taskLockPathFor(root, lockDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ version: 1, claims: claims }, null, 2), 'utf8');
  return p;
}

// 捕获 stdout/stderr（deny()/askArbitrate() 双通道输出的进程内验证）
function captureStreams(fn) {
  const out = [];
  const err = [];
  const so = process.stdout.write;
  const se = process.stderr.write;
  process.stdout.write = (c) => {
    out.push(String(c));
    return true;
  };
  process.stderr.write = (c) => {
    err.push(String(c));
    return true;
  };
  try {
    fn();
  } finally {
    process.stdout.write = so;
    process.stderr.write = se;
  }
  return { out: out.join(''), err: err.join('') };
}

// ---- taskLockPathFor：项目级键控（规格 2.2）----

test('taskLockPathFor：同根确定、路径大小写/分隔符归一同键、异根异键、显式 lockDir 生效', () => {
  const dir = tmpDir();
  const p1 = gate.taskLockPathFor('C:/Proj/A', dir);
  const p2 = gate.taskLockPathFor('c:\\proj\\a', dir);
  assert.strictEqual(p1, p2, '同项目不同写法应同键（跨会话/多窗口保护的基础）');
  assert.notStrictEqual(gate.taskLockPathFor('C:/Proj/B', dir), p1);
  assert.ok(path.basename(p1).startsWith(gate.TASK_LOCK_PREFIX));
  assert.strictEqual(path.dirname(p1), dir, '显式 lockDir 应被使用（测试隔离）');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- readTaskLock / writeTaskLock ----

test('readTaskLock：缺失/损坏/结构不符按空锁；writeTaskLock 写入可读回', () => {
  const dir = tmpDir();
  const p = path.join(dir, 'x.json');
  assert.strictEqual(Object.keys(gate.readTaskLock(p).claims).length, 0);
  fs.writeFileSync(p, '{oops', 'utf8');
  assert.strictEqual(Object.keys(gate.readTaskLock(p).claims).length, 0);
  fs.writeFileSync(p, JSON.stringify({ nope: 1 }), 'utf8');
  assert.strictEqual(Object.keys(gate.readTaskLock(p).claims).length, 0);
  gate.writeTaskLock(p, {
    version: 1,
    claims: { a: { kind: 'spec', tier: '', files: ['x.js'], since: 't', session: '', overlap: [] } },
  });
  assert.strictEqual(Object.keys(gate.readTaskLock(p).claims).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- taskClaimClosed：三种闭环态 + 未闭环（验收 A4）----

test('taskClaimClosed：accept 标记 / review-report pass / tier S lint 干净 → 闭环；无证据 → 未闭环', () => {
  // ① accept 标记有效
  let root = tmpDir();
  w(root, 'docs/specs/fa-accept.md', '---\naccepted: true\nslug: fa\ndate: 2026-12-06\nquoted: "验收通过"\n---\n');
  assert.strictEqual(gate.taskClaimClosed(root, { slug: 'fa', kind: 'spec', tier: '' }), true);
  fs.rmSync(root, { recursive: true, force: true });

  // ② review-report verdict=pass（spec 目录）
  root = tmpDir();
  w(root, 'docs/specs/fb.review-report.json', JSON.stringify({ verdict: 'pass' }));
  assert.strictEqual(gate.taskClaimClosed(root, { slug: 'fb', kind: 'spec', tier: '' }), true);
  fs.rmSync(root, { recursive: true, force: true });

  // ③ tier S + 变更单 lint 干净
  root = tmpDir();
  w(
    root,
    'docs/changes/fc.lint-report.json',
    JSON.stringify({ producedBy: 'review-lint', target: 'x.md', slug: 'fc', generatedAt: new Date().toISOString(), violations: [], warnings: [] })
  );
  assert.strictEqual(gate.taskClaimClosed(root, { slug: 'fc', kind: 'change', tier: 'S' }), true);
  fs.rmSync(root, { recursive: true, force: true });

  // ④ 无任何闭环证据 → 未闭环（锁保留，安全侧）
  root = tmpDir();
  assert.strictEqual(gate.taskClaimClosed(root, { slug: 'fd', kind: 'spec', tier: 'M' }), false);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---- readActiveClaims：惰性清理 ----

test('readActiveClaims：已闭环 claim 被剔除（惰性清理），未闭环保留', () => {
  const root = tmpDir();
  const dir = tmpDir();
  w(root, 'docs/specs/closed.review-report.json', JSON.stringify({ verdict: 'pass' }));
  seedLock(root, dir, {
    closed: { kind: 'spec', tier: '', files: ['a.js'], since: 't', session: '', overlap: [] },
    open: { kind: 'spec', tier: '', files: ['b.js'], since: 't', session: '', overlap: [] },
  });
  const { claims } = gate.readActiveClaims(root, dir);
  assert.deepStrictEqual(Object.keys(claims), ['open']);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- parseDelegationTask ----

test('parseDelegationTask：变更单内联 changed-files 优先 / 回退盘上；spec 盘上 code-files+ui-files；exec 路径推 slug；none 过滤；无 docs 路径 → null', () => {
  const root = tmpDir();
  // change：prompt 内联
  let t = gate.parseDelegationTask('按 docs/changes/t1.md 变更单执行\n---\nchanged-files: src/a.js, src/b.js\n---\n', root);
  assert.strictEqual(t.slug, 't1');
  assert.strictEqual(t.kind, 'change');
  assert.deepStrictEqual(t.files, ['src/a.js', 'src/b.js']);
  // change：回退盘上 frontmatter（含 tier）
  w(root, 'docs/changes/t2.md', '---\nslug: t2\ntier: M\nchanged-files: src/c.js\n---\n# t2\n');
  t = gate.parseDelegationTask('按 docs/changes/t2.md 变更单执行', root);
  assert.strictEqual(t.kind, 'change');
  assert.strictEqual(t.tier, 'M');
  assert.deepStrictEqual(t.files, ['src/c.js']);
  // spec：盘上 code-files + ui-files，none 项过滤
  w(root, 'docs/specs/t3.md', '---\nslug: t3\nstatus: approved\ncode-files: src/x.js, none\nui-files: ui/y.html\n---\n# t3\n');
  t = gate.parseDelegationTask('按 docs/specs/t3.md 与 docs/tasks/t3-exec.md 执行', root);
  assert.strictEqual(t.slug, 't3');
  assert.strictEqual(t.kind, 'spec');
  assert.deepStrictEqual(t.files, ['src/x.js', 'ui/y.html']);
  // 无 docs 路径 → null
  assert.strictEqual(gate.parseDelegationTask('直接修改 src/app.js', root), null);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---- acquireTaskLock：acquire / 冲突 ask / fail-closed（验收 A1）----

test('acquireTaskLock：空锁 allow+落盘；同 slug 幂等；v1.14.0 声明文件相交 → allow 且 overlap 留痕（不打断用户，同文件写入由排队兜底）；空清单+他任务 deny、单独 allow skip（A1）', () => {
  const root = tmpDir();
  const dir = tmpDir();
  // 空锁 → allow + claim 落盘
  let r = gate.acquireTaskLock(root, dir, { slug: 'a', kind: 'change', tier: 'S', files: ['src/a1.js', 'src/a2.js'] }, 's1');
  assert.strictEqual(r.action, 'allow');
  assert.ok(gate.readTaskLock(gate.taskLockPathFor(root, dir)).claims.a, 'claim 应已持久化');
  // 同 slug 重发 → 幂等覆盖（不算冲突）
  r = gate.acquireTaskLock(root, dir, { slug: 'a', kind: 'change', tier: 'S', files: ['src/a1.js'] }, 's1');
  assert.strictEqual(r.action, 'allow');
  // v1.14.0：声明文件相交 → 不再 ask，overlap 留痕登记后放行
  r = gate.acquireTaskLock(root, dir, { slug: 'b', kind: 'change', tier: 'S', files: ['src/a1.js', 'src/b1.js'] }, 's1');
  assert.strictEqual(r.action, 'allow', '相交应放行（v1.14.0）');
  assert.ok(r.reason.includes('overlap=a'), 'allow reason 须含 overlap 留痕');
  assert.strictEqual(r.conflicts[0].slug, 'a');
  assert.deepStrictEqual(r.conflicts[0].files, ['src/a1.js']);
  // claim 落盘且 overlap 字段正确
  const lockNow = gate.readTaskLock(gate.taskLockPathFor(root, dir));
  assert.deepStrictEqual(lockNow.claims.b.overlap, ['a']);
  // 不相交 → allow（无 overlap 字样）
  r = gate.acquireTaskLock(root, dir, { slug: 'c', kind: 'spec', tier: '', files: ['src/c1.js'] }, 's1');
  assert.strictEqual(r.action, 'allow');
  assert.ok(!r.reason.includes('overlap'));
  // 空清单 + 他任务在途 → deny（fail-closed：无法证明不相交）
  r = gate.acquireTaskLock(root, dir, { slug: 'd', kind: 'change', tier: 'S', files: [] }, 's1');
  assert.strictEqual(r.action, 'deny');
  assert.ok(r.reason.includes('fail-closed'));
  // 空清单 + 无他任务 → allow skip（旧流程兼容，单任务行为不变）
  const root2 = tmpDir();
  r = gate.acquireTaskLock(root2, dir, { slug: 'e', kind: 'change', tier: 'S', files: [] }, 's1');
  assert.strictEqual(r.action, 'allow');
  assert.ok(r.reason.includes('skip'));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(root2, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- isFileClaimed：归一化比对 ----

test('isFileClaimed：相对/绝对/反斜杠/大小写均按项目根归一比对', () => {
  const root = path.resolve(tmpDir());
  const claims = { a: { kind: 'spec', tier: '', files: ['src/App.js', 'ui/w.html'], since: '', session: '', overlap: [] } };
  assert.strictEqual(gate.isFileClaimed(path.join(root, 'src', 'app.js'), root, claims), true);
  assert.strictEqual(gate.isFileClaimed(path.join(root, 'ui', 'W.HTML'), root, claims), true);
  assert.strictEqual(gate.isFileClaimed(path.join(root, 'src', 'other.js'), root, claims), false);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---- gitWindowViolation：git 窗口禁令（验收 A2）----

test('gitWindowViolation：六写型子命令命中（含 -C/--git-dir 变体与管道段）；只读 git 与句中提及不命中', () => {
  for (const c of [
    'git commit -m x',
    'git stash',
    'git reset --hard HEAD~1',
    'git checkout main',
    'git restore src/a.js',
    'git clean -fd',
    'git -C D:/p/q stash',
    'git --git-dir=x/.git commit',
    'git add . && git commit -m wip',
    '(git reset --hard)',
  ]) {
    assert.strictEqual(gate.gitWindowViolation(c), true, '应命中: ' + c);
  }
  for (const c of [
    'git status',
    'git diff -- src/a.js',
    'git log --oneline -5',
    'git add src/a.js',
    'git show HEAD',
    'echo "git commit"',
    'node scripts/task-lock.mjs list',
    'git -C D:/p diff',
  ]) {
    assert.strictEqual(gate.gitWindowViolation(c), false, '不应命中: ' + c);
  }
});

// ---- gateFileWrite：并发窗口写范围（验收 A2/A3；env 隔离锁目录）----

test('gateFileWrite：无锁与 ≤1 claim 行为同 v1.12.0（放行）；≥2 claim 时范围外 deny（stdout JSON + stderr 双通道）、范围内放行', () => {
  const root = tmpDir();
  const dir = tmpDir();
  // approved S 变更单解锁（沿用 v1.12.0 放行链）
  w(root, 'docs/changes/unlock.md', '---\nslug: unlock\nstatus: approved\ntier: S\nchanged-files: src/u.js, src/free.js, src/a.js, src/b.js\n---\n# u\n');
  w(root, 'src/u.js', 'x\n');
  const prev = process.env.DEV_SOP_LOCK_DIR;
  const prevProj = process.env.ZCODE_PROJECT_DIR;
  process.env.DEV_SOP_LOCK_DIR = dir;
  process.env.ZCODE_PROJECT_DIR = root; // 隔离 findProjectRoot 的 env 覆盖（生产语义正确，测试须显式指回）
  try {
    // 无锁：业务文件写入放行（v1.12.0 行为不变）
    let rc = gate.gateFileWrite('Write', path.join(root, 'src', 'free.js'));
    assert.strictEqual(rc, 0, '无锁时应放行');
    // 1 claim：单任务模式，范围外写不拦（行为不变）
    seedLock(root, dir, { solo: { kind: 'change', tier: 'S', files: ['src/solo.js'], since: 't', session: '', overlap: [] } });
    rc = gate.gateFileWrite('Write', path.join(root, 'src', 'free.js'));
    assert.strictEqual(rc, 0, '单任务时范围外写不拦（行为不变）');
    // 2 claim：窗口生效，范围外 deny
    seedLock(root, dir, {
      a: { kind: 'change', tier: 'S', files: ['src/a.js'], since: 't', session: '', overlap: [] },
      b: { kind: 'change', tier: 'S', files: ['src/b.js'], since: 't', session: '', overlap: [] },
    });
    let cap = captureStreams(() => {
      rc = gate.gateFileWrite('Write', path.join(root, 'src', 'outside.js'));
    });
    assert.strictEqual(rc, 2, '窗口内范围外写应 deny');
    const j = JSON.parse(cap.out.trim());
    assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('多任务窗口写范围拦截'));
    assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('出路'), 'deny 理由须含出路（拦截即教学）');
    assert.ok(cap.err.includes('多任务窗口写范围拦截'), 'stderr 须同文送达（双通道）');
    // 范围内（claim a 的声明文件）→ 放行
    rc = gate.gateFileWrite('Write', path.join(root, 'src', 'a.js'));
    assert.strictEqual(rc, 0, '窗口内声明文件写应放行');
  } finally {
    if (prev === undefined) delete process.env.DEV_SOP_LOCK_DIR;
    else process.env.DEV_SOP_LOCK_DIR = prev;
    if (prevProj === undefined) delete process.env.ZCODE_PROJECT_DIR;
    else process.env.ZCODE_PROJECT_DIR = prevProj;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- e2e：ask / deny 双通道（spawn 真实 gate，验收 A1/A6）----

test('e2e：声明文件相交的编码委派 → v1.14.0 直接放行（不打断用户），锁文件 overlap 留痕', () => {
  const root = tmpDir();
  const dir = tmpDir();
  w(root, 'docs/changes/taska.md', '---\nslug: taska\nstatus: approved\ntier: S\nchanged-files: src/shared.js\n---\n# a\n');
  seedLock(root, dir, { taska: { kind: 'change', tier: 'S', files: ['src/shared.js'], since: 't', session: 's0', overlap: [] } });
  const prompt =
    '按 docs/changes/taskb.md 变更单执行\n---\nslug: taskb\nchanged-files: src/shared.js, src/other.js\ntier: S\n---\n修改 src/shared.js 与 src/other.js';
  const r = spawnSync(process.execPath, [GATE_JS], {
    input: JSON.stringify({ tool_name: 'Agent', session_id: 's1', tool_input: { prompt: prompt, subagent_type: 'dev-sop:code-worker' } }),
    env: Object.assign({}, process.env, { ZCODE_PROJECT_DIR: root, DEV_SOP_LOCK_DIR: dir }),
    timeout: 20000,
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 0, '相交委派应放行 exit 0: ' + r.stderr);
  assert.strictEqual((r.stdout || '').trim(), '', '放行不产生 deny/ask JSON');
  const lock = gate.readTaskLock(gate.taskLockPathFor(root, dir));
  assert.ok(lock.claims.taskb, 'taskb claim 应已登记');
  assert.deepStrictEqual(lock.claims.taskb.overlap, ['taska'], 'overlap 须留痕指向 taska');
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('e2e：无 docs 引用的编码委派 → deny 且 stderr 同文含出路文案（引导式门禁）', () => {
  const root = tmpDir();
  const r = spawnSync(process.execPath, [GATE_JS], {
    input: JSON.stringify({ tool_name: 'Agent', tool_input: { prompt: '直接修改 src/app.js 增加功能' } }),
    env: Object.assign({}, process.env, { ZCODE_PROJECT_DIR: root }),
    timeout: 20000,
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 2);
  const j = JSON.parse(r.stdout.trim());
  assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('委派任务前请先走 /spec 流程'));
  assert.ok((r.stderr || '').includes('委派任务前请先走'), 'stderr 须同文送达 deny 理由（双通道）');
  fs.rmSync(root, { recursive: true, force: true });
});
