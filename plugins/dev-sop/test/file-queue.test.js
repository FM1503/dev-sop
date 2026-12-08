'use strict';
// file-queue.test.js — v1.14.0 同文件写入排队 + 写前必读单测（规格 docs/specs/concurrent-tasks.md 第 6 节修订）
// 覆盖：写前必读校验（mtime 不一致 deny / 一致放行 / 无记录放行 / 新文件放行）、
// 同文件锁（无争用获取 / 争用等待超时 deny / >30s 陈旧抢占）、
// PostToolUse file-queue.js（Read 记录 mtime、Edit/Write 释放锁）、gate main() Edit 分支接线 e2e。
// 锁目录用 DEV_SOP_LOCK_DIR 隔离，不污染真实 ~/.zcode。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const gate = require('../hooks/gate.js');
const GATE_JS = path.join(__dirname, '..', 'hooks', 'gate.js');
const FQ_JS = path.join(__dirname, '..', 'hooks', 'file-queue.js');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'dev-sop-fq-'));
}

function w(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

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

// 环境隔离（findProjectRoot 受 ZCODE_PROJECT_DIR 覆盖、锁目录走 DEV_SOP_LOCK_DIR）
function withEnv(root, dir, fn) {
  const prevLock = process.env.DEV_SOP_LOCK_DIR;
  const prevProj = process.env.ZCODE_PROJECT_DIR;
  process.env.DEV_SOP_LOCK_DIR = dir;
  process.env.ZCODE_PROJECT_DIR = root;
  try {
    return fn();
  } finally {
    if (prevLock === undefined) delete process.env.DEV_SOP_LOCK_DIR;
    else process.env.DEV_SOP_LOCK_DIR = prevLock;
    if (prevProj === undefined) delete process.env.ZCODE_PROJECT_DIR;
    else process.env.ZCODE_PROJECT_DIR = prevProj;
  }
}

// ---- fqLockPathFor / fqStatePathFor ----

test('fqLockPathFor：同文件确定、异文件异键、显式 lockDir 生效；fqStatePathFor 项目键控', () => {
  const dir = tmpDir();
  const p1 = gate.fqLockPathFor('C:/a/B.js', dir);
  const p2 = gate.fqLockPathFor('c:\\a\\b.js', dir);
  assert.strictEqual(p1, p2);
  assert.notStrictEqual(gate.fqLockPathFor('C:/a/C.js', dir), p1);
  assert.ok(path.basename(p1).startsWith(gate.FQ_LOCK_PREFIX));
  const s1 = gate.fqStatePathFor('C:/Proj/X', dir);
  assert.ok(path.basename(s1).startsWith('dev-sop-fqstate-'));
  assert.strictEqual(path.dirname(s1), dir);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- acquireFileLock：无争用 / 争用超时 / 陈旧抢占 ----

test('acquireFileLock：无争用获取并落盘；争用等待超时 false（排队 deny 路径）；超龄陈旧锁自动抢占', () => {
  const dir = tmpDir();
  const p = path.join(dir, 'a.lock');
  // 无争用
  assert.strictEqual(gate.acquireFileLock(p, 200), true);
  assert.ok(fs.existsSync(p));
  gate.fqReleaseLock(p);
  // 争用（新鲜锁）→ 等待 200ms 超时 false
  fs.writeFileSync(p, JSON.stringify({ pid: -1, since: Date.now() }), 'utf8');
  assert.strictEqual(gate.acquireFileLock(p, 200), false, '新鲜锁争用应等待超时');
  // 陈旧锁（>30s）→ 抢占成功
  const old = new Date(Date.now() - (gate.FQ_STALE_MS + 5000));
  fs.utimesSync(p, old, old);
  assert.strictEqual(gate.acquireFileLock(p, 200), true, '陈旧锁应被抢占');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- acquireWriteSlot：写前必读校验 + 排队 ----

test('acquireWriteSlot：mtime 与注册表不一致 → deny（写前必读，stderr 双通道）；一致/无记录/新文件 → 放行', () => {
  const root = tmpDir();
  const dir = tmpDir();
  const file = w(root, 'src/app.js', 'let x = 1;\n');
  withEnv(root, dir, () => {
    // 注册表记录一个过期 mtime → deny
    const statePath = gate.fqStatePathFor(root);
    const absNorm = path.resolve(file).replace(/\\/g, '/').toLowerCase();
    gate.writeFqState(statePath, { version: 1, files: {} });
    gate.fqRecordMtime(statePath, file, false);
    const state = gate.readFqState(statePath);
    state.files[absNorm] = { mtimeMs: fs.statSync(file).mtimeMs - 5000 };
    gate.writeFqState(statePath, state);
    let rc = -1;
    let cap = captureStreams(() => {
      rc = gate.acquireWriteSlot('Write', file);
    });
    assert.strictEqual(rc, 2, '内容被更新过应 deny');
    const j = JSON.parse(cap.out.trim());
    assert.strictEqual(j.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('写前必读'), '理由须点明写前必读');
    assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('Read'), '出路须含重读指引');
    assert.ok(cap.err.includes('写前必读'), 'stderr 须同文（双通道）');
    gate.fqReleaseLock(gate.fqLockPathFor(file)); // 清掉上一步之前可能的残留
    // 注册表 mtime 与当前一致 → 放行
    gate.fqRecordMtime(statePath, file, false);
    rc = gate.acquireWriteSlot('Write', file);
    assert.strictEqual(rc, 0, 'mtime 一致应放行');
    gate.fqReleaseLock(gate.fqLockPathFor(file));
    // 无记录（从未观察）→ 放行（兼容既有流程，不强制首读）
    gate.writeFqState(statePath, { version: 1, files: {} });
    rc = gate.acquireWriteSlot('Write', file);
    assert.strictEqual(rc, 0, '无记录应放行');
    gate.fqReleaseLock(gate.fqLockPathFor(file));
    // 新文件（不存在）→ 放行
    rc = gate.acquireWriteSlot('Write', path.join(root, 'src', 'new.js'));
    assert.strictEqual(rc, 0, '新文件应放行');
  });
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('acquireWriteSlot：同文件锁被占（新鲜）→ 等待超时 deny（排队教学理由）', () => {
  const root = tmpDir();
  const dir = tmpDir();
  const file = w(root, 'src/busy.js', 'x\n');
  withEnv(root, dir, () => {
    const lockPath = gate.fqLockPathFor(file);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: -1, since: Date.now() }), 'utf8');
    let rc = -1;
    const cap = captureStreams(() => {
      rc = gate.acquireWriteSlot('Edit', file, 200); // waitMs 覆写为 200ms 加速测试
    });
    assert.strictEqual(rc, 2, '锁争用应 deny');
    const j = JSON.parse(cap.out.trim());
    assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('排队'), '理由须点明排队');
    assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('重试'), '出路须含重试');
  });
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- file-queue.js（PostToolUse）：mtime 记录 + 锁释放 ----

function runFqHook(toolName, file, root, dir) {
  return spawnSync(process.execPath, [FQ_JS], {
    input: JSON.stringify({ tool_name: toolName, tool_input: { file_path: file } }),
    env: Object.assign({}, process.env, { ZCODE_PROJECT_DIR: root, DEV_SOP_LOCK_DIR: dir }),
    timeout: 20000,
    encoding: 'utf8',
  });
}

test('file-queue.js：Read 后注册表记录当前 mtime；Edit 后释放锁并更新注册表', () => {
  const root = tmpDir();
  const dir = tmpDir();
  const file = w(root, 'src/q.js', 'let q = 1;\n');
  // Read → 记录 mtime
  let r = runFqHook('Read', file, root, dir);
  assert.strictEqual(r.status, 0, 'PostToolUse 应 exit 0: ' + r.stderr);
  const state = gate.readFqState(gate.fqStatePathFor(root, dir));
  const absNorm = path.resolve(file).replace(/\\/g, '/').toLowerCase();
  assert.strictEqual(state.files[absNorm].mtimeMs, fs.statSync(file).mtimeMs, 'Read 后应记录当前 mtime');
  // 预置文件锁 → Edit → 释放
  const lockPath = gate.fqLockPathFor(file, dir);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, JSON.stringify({ pid: -1, since: Date.now() }), 'utf8');
  r = runFqHook('Edit', file, root, dir);
  assert.strictEqual(r.status, 0);
  assert.ok(!fs.existsSync(lockPath), 'Edit 后文件锁应被释放');
  // 文件被删除 → 条目清除
  fs.unlinkSync(file);
  r = runFqHook('Read', file, root, dir);
  const state2 = gate.readFqState(gate.fqStatePathFor(root, dir));
  assert.ok(!state2.files[absNorm], '文件删除后注册表条目应清除');
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- gate main() Edit 分支接线 e2e（放行后获取文件锁）----

test('e2e：Edit 放行（approved 变更单）后自动持有文件锁；PostToolUse 释放，二次 Edit 不排队', () => {
  const root = tmpDir();
  const dir = tmpDir();
  w(root, 'docs/changes/unlock.md', '---\nslug: unlock\nstatus: approved\ntier: S\nchanged-files: src/u.js\n---\n# u\n');
  const file = w(root, 'src/u.js', 'module.exports = 1;\n');
  const payload = (f) =>
    JSON.stringify({ tool_name: 'Edit', session_id: 's1', tool_input: { file_path: f, old_string: '1;', new_string: '2;' } });
  // 第一次 Edit：放行并持有锁
  let r = spawnSync(process.execPath, [GATE_JS], {
    input: payload(file),
    env: Object.assign({}, process.env, { ZCODE_PROJECT_DIR: root, DEV_SOP_LOCK_DIR: dir }),
    timeout: 20000,
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 0, '门禁放行后的 Edit 应 exit 0: ' + r.stdout + r.stderr);
  assert.strictEqual((r.stdout || '').trim(), '', '放行不产生 deny JSON');
  assert.ok(fs.existsSync(gate.fqLockPathFor(file, dir)), '放行后应持有文件锁');
  // 锁未释放期间的第二次 Edit → 排队 deny（写前必读先不触发：注册表尚无该文件记录）
  r = spawnSync(process.execPath, [GATE_JS], {
    input: payload(file),
    env: Object.assign({}, process.env, { ZCODE_PROJECT_DIR: root, DEV_SOP_LOCK_DIR: dir }),
    timeout: 20000,
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 2, '锁被占时应 deny（排队）');
  const j = JSON.parse(r.stdout.trim());
  assert.ok(j.hookSpecificOutput.permissionDecisionReason.includes('排队'));
  // PostToolUse 释放后再 Edit → 放行
  const post = runFqHook('Edit', file, root, dir);
  assert.strictEqual(post.status, 0);
  assert.ok(!fs.existsSync(gate.fqLockPathFor(file, dir)), 'PostToolUse 后锁应释放');
  r = spawnSync(process.execPath, [GATE_JS], {
    input: payload(file),
    env: Object.assign({}, process.env, { ZCODE_PROJECT_DIR: root, DEV_SOP_LOCK_DIR: dir }),
    timeout: 20000,
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 0, '锁释放后应放行: ' + r.stdout);
  gate.fqReleaseLock(gate.fqLockPathFor(file, dir));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});
