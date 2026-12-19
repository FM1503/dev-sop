'use strict';
// gate-hardening.test.js — v1.16.0 门禁加固测试
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const gate = require('../hooks/gate.js');
const { DEV_INTENT_RE } = require('../hooks/inject.js');
const GATE_JS = path.join(__dirname, '..', 'hooks', 'gate.js');
const ACCEPT_JS = path.join(__dirname, '..', 'hooks', 'accept-check.js');
const TG_JS = path.join(__dirname, '..', 'hooks', 'test-guard.js');

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function write(root, rel, content) {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content, 'utf8');
  return f;
}
function mkEnv(root, lockDir, home) {
  return Object.assign({}, process.env, {
    ZCODE_PROJECT_DIR: root,
    DEV_SOP_LOCK_DIR: lockDir,
    HOME: home || root,
    USERPROFILE: home || root,
  });
}
function runGate(root, payload, lockDir, home) {
  return spawnSync(process.execPath, [GATE_JS], {
    input: JSON.stringify(payload),
    cwd: root,
    env: mkEnv(root, lockDir, home),
    timeout: 20000,
    encoding: 'utf8',
  });
}
function runAccept(root, lockDir, home, sid) {
  return spawnSync(process.execPath, [ACCEPT_JS], {
    input: JSON.stringify({ session_id: sid }),
    cwd: root,
    env: mkEnv(root, lockDir, home),
    timeout: 20000,
    encoding: 'utf8',
  });
}

test('isWhitelisted v1.16.0：test 精确目录段 + 根级 package.json/README', () => {
  const root = tmp('gh-');
  assert.strictEqual(gate.isWhitelisted(path.join(root, 'latest', 'a.js'), root, 'latest/a.js'), false);
  assert.strictEqual(gate.isWhitelisted(path.join(root, 'contest', 'a.js'), root, 'contest/a.js'), false);
  assert.strictEqual(gate.isWhitelisted(path.join(root, 'test', 'a.js'), root, 'test/a.js'), true);
  assert.strictEqual(gate.isWhitelisted(path.join(root, 'package.json'), root, 'package.json'), true);
  assert.strictEqual(gate.isWhitelisted(path.join(root, 'sub', 'package.json'), root, 'sub/package.json'), false);
  assert.strictEqual(gate.isUiFilePath('src/App.svelte'), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('写入门禁严格匹配声明文件：spec code-files / wireframe ui-files / 变更单 changed-files', () => {
  const root = tmp('gh-');
  const lock = tmp('gh-lock-');
  write(root, 'docs/specs/s.md', '---\nslug: s\nstatus: approved\ncode-files: src/a.js\nui-files: ui/x.html\nwireframe: approved\n---\n# s\n');
  write(root, 'docs/changes/c.md', '---\nslug: c\nstatus: approved\ntier: S\nchanged-files: src/b.js\n---\n# c\n');
  const wp = (f) => ({ tool_name: 'Write', tool_input: { file_path: f } });
  assert.strictEqual(runGate(root, wp(path.join(root, 'src/a.js')), lock).status, 0);
  assert.strictEqual(runGate(root, wp(path.join(root, 'src/b.js')), lock).status, 0);
  assert.strictEqual(runGate(root, wp(path.join(root, 'ui/x.html')), lock).status, 0);
  const no = runGate(root, wp(path.join(root, 'src/c.js')), lock);
  assert.strictEqual(no.status, 2);
  assert.ok(JSON.parse(no.stdout.trim()).hookSpecificOutput.permissionDecisionReason.includes('未列入任何已批准规格'));
  const uiNo = runGate(root, wp(path.join(root, 'ui/y.html')), lock);
  assert.strictEqual(uiNo.status, 2);
  assert.ok(JSON.parse(uiNo.stdout.trim()).hookSpecificOutput.permissionDecisionReason.includes('wireframe: approved'));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(lock, { recursive: true, force: true });
});

test('插件侧 subagent_type 白名单与委派引用校验', () => {
  const root = tmp('gh-');
  const lock = tmp('gh-lock-');
  write(root, 'docs/changes/real.md', '---\nslug: real\nstatus: approved\ntier: S\nchanged-files: src/a.js\n---\n# real\n');
  write(root, 'docs/changes/real-accept.md', '---\naccepted: true\nslug: real\ndate: 2026-12-19\nquoted: "ok"\n---\n');
  const ag = (t, prompt) => ({ tool_name: 'Agent', tool_input: { subagent_type: t, prompt } });
  const badType = runGate(root, ag('general-purpose', '按 docs/changes/real.md 修改 src/a.js'), lock);
  assert.strictEqual(badType.status, 2);
  assert.ok(JSON.parse(badType.stdout.trim()).hookSpecificOutput.permissionDecisionReason.includes('只允许内置专用子代理'));
  const fake = runGate(root, ag('dev-sop:code-worker', '按 docs/changes/fake.md 修改 src/a.js'), lock);
  assert.strictEqual(fake.status, 2);
  assert.ok(JSON.parse(fake.stdout.trim()).hookSpecificOutput.permissionDecisionReason.includes('委派引用的变更单/执行书无效'));
  const acceptOnly = runGate(root, ag('dev-sop:code-worker', '按 docs/changes/real-accept.md 修改 src/a.js'), lock);
  assert.strictEqual(acceptOnly.status, 2);
  assert.strictEqual(runGate(root, ag('dev-sop:code-worker', '按 docs/changes/real.md 修改 src/a.js'), lock).status, 0);
  assert.strictEqual(
    runGate(root, ag('dev-sop:code-worker', '按 docs/changes/new.md 变更单执行\ntier: S\nchanged-files: src/a.js\n修改 src/a.js'), lock).status,
    0
  );
  assert.strictEqual(
    runGate(root, ag('dev-sop:code-worker', '按 docs/changes/new.md 变更单执行\ntier: S\n修改 src/a.js'), lock).status,
    2
  );
  assert.strictEqual(
    runGate(root, ag('dev-sop:code-worker', '按 docs/changes/new.md 变更单执行\nchanged-files: src/a.js\n修改 src/a.js'), lock).status,
    2
  );
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(lock, { recursive: true, force: true });
});

test('Bash 解析与 e2e：cp/rm/npm/项目脚本执行', () => {
  assert.deepStrictEqual(gate.parseBashWriteTargets('cp src/a.js src/b.js'), [path.resolve('src/b.js')]);
  assert.deepStrictEqual(gate.parseBashWriteTargets('cp -t dest src/a.js'), [path.resolve('dest', 'a.js')]);
  assert.deepStrictEqual(gate.parseBashWriteTargets('cp src/a.js test/'), [path.resolve('test', 'a.js')]);
  assert.deepStrictEqual(gate.parseBashWriteTargets('cd sub && rm -f a.js'), [path.resolve('sub', 'a.js')]);
  assert.ok(gate.parseBashWriteTargets('npm run build').includes(gate.BASH_WRITE_OPAQUE));
  assert.ok(gate.parseBashWriteTargets('python -m evil').includes(gate.BASH_WRITE_OPAQUE));
  assert.ok(gate.parseBashWriteTargets('node --test tests/../tools/patch.js').includes(gate.BASH_WRITE_OPAQUE));
  assert.ok(gate.parseBashWriteTargets('node --test *').includes(gate.BASH_WRITE_OPAQUE));
  assert.ok(gate.parseBashWriteTargets('node hooks/gate.js --version').includes(gate.BASH_WRITE_OPAQUE));
  assert.deepStrictEqual(gate.parseBashWriteTargets('node --version'), []);
  const root = tmp('gh-');
  const lock = tmp('gh-lock-');
  write(root, 'tools/patch.js', 'console.log(1)\n');
  const r = runGate(root, { tool_name: 'Bash', tool_input: { command: 'node tools/patch.js' } }, lock);
  assert.strictEqual(r.status, 2);
  const r2 = runGate(root, { tool_name: 'Bash', tool_input: { command: 'node --test tools/patch.js' } }, lock);
  assert.strictEqual(r2.status, 2);
  const r3 = runGate(root, { tool_name: 'Bash', tool_input: { command: 'node --test tools/../tools/patch.js' } }, lock);
  assert.strictEqual(r3.status, 2);
  const r4 = runGate(root, { tool_name: 'Bash', tool_input: { command: 'node tools/patch.js --version' } }, lock);
  assert.strictEqual(r4.status, 2);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(lock, { recursive: true, force: true });
});

test('Stop 拦截会话写入清单中的未声明改动', () => {
  const root = tmp('gh-');
  const lock = tmp('gh-lock-');
  const home = tmp('gh-home-');
  const undeclared = write(root, 'src/c.js', 'x\n');
  const logDir = path.join(home, '.zcode', 'hooks');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'dev-sop-writes-sid1.json'), JSON.stringify([undeclared]), 'utf8');
  const r = runAccept(root, lock, home, 'sid1');
  const j = JSON.parse((r.stdout || '{}').trim());
  assert.strictEqual(j.decision, 'block');
  assert.ok(String(j.reason).includes('未声明文件'));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(lock, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('test-guard：测试命令未传显式 timeout → deny', () => {
  const dir = tmp('gh-tg-');
  const r = spawnSync(process.execPath, [TG_JS], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'node --test test/' } }),
    cwd: dir,
    env: Object.assign({}, process.env, { ZCODE_PROJECT_DIR: dir }),
    timeout: 20000,
    encoding: 'utf8',
  });
  assert.strictEqual(r.status, 2);
  assert.ok(JSON.parse(r.stdout.trim()).hookSpecificOutput.permissionDecisionReason.includes('未传 timeout'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('inject 触发词扩宽与 v1.15.0 残余正则边界', () => {
  for (const s of ['帮我修复这个 bug', '重构一下登录模块', '排查一下页面错乱']) {
    assert.ok(DEV_INTENT_RE.test(s), s);
  }
  assert.strictEqual(gate.hasWorkerAnalysisIntent('按 docs/changes/x.md 为登录页设计方案并修改 index.html'), true);
  const uiLoop = '按 docs/specs/x.md 执行闭环：hooks/ui-collect.js 采集 → ui-analyzer.mjs 分析为什么页面错乱 → 修复 → 复测，直至 error=0，--out docs/specs/x.ui-report.json';
  assert.strictEqual(gate.isUiLoopDelegation(uiLoop), true);
  const root = tmp('gh-');
  const lock = tmp('gh-lock-');
  write(root, 'docs/specs/x.md', '---\nslug: x\nstatus: approved\nui-files: x\n---\n');
  const ok = runGate(root, { tool_name: 'Agent', tool_input: { subagent_type: 'dev-sop:code-worker', prompt: uiLoop } }, lock);
  assert.strictEqual(ok.status, 0, ok.stdout);
  const bad = runGate(root, { tool_name: 'Agent', tool_input: {
    subagent_type: 'dev-sop:code-worker',
    prompt: '按 docs/changes/x.md 分析原因。用 hooks/ui-collect.js 采集 → ui-analyzer.mjs 分析 → 修复 → 复测，直至 error=0，--out docs/specs/x.ui-report.json',
  } }, lock);
  assert.strictEqual(bad.status, 2);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(lock, { recursive: true, force: true });
});