#!/usr/bin/env node
'use strict';
// task-lock.mjs — dev-sop v1.13.0 任务文件锁运维工具（规格 docs/specs/concurrent-tasks.md 2.7）
//
// CLI:
//   node scripts/task-lock.mjs                 list（默认）：本项目存活 claim 概览（含惰性清理预览）
//   node scripts/task-lock.mjs prune           持久化清理已闭环 claim（写回锁文件）
//   node scripts/task-lock.mjs release <slug>  强制释放单条 claim（任务中止 / 锁排障）
//   node scripts/task-lock.mjs acquire <slug> --kind spec|change [--tier S] --files a.js,b.js
//                                              手动登记 claim（用户批准交集写入后的 overlap 留痕路径）
//
// 项目根取 ZCODE_PROJECT_DIR || cwd；锁目录取 env DEV_SOP_LOCK_DIR || ~/.zcode/hooks。
// 判定逻辑全部复用 hooks/gate.js 导出（单一事实来源）。

import path from 'node:path';
import { createRequire } from 'node:module';

const requireCjs = createRequire(import.meta.url);
const gate = requireCjs('../hooks/gate.js');

function projectRootOf() {
  return process.env.ZCODE_PROJECT_DIR ? path.resolve(process.env.ZCODE_PROJECT_DIR) : process.cwd();
}

function usage() {
  process.stderr.write(
    '用法: node scripts/task-lock.mjs [list|prune|release <slug>|acquire <slug> --kind spec|change [--tier S] --files a.js,b.js]\n'
  );
  process.exitCode = 2;
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || 'list';
  const root = projectRootOf();

  if (cmd === 'list') {
    const { lockPath, claims } = gate.readActiveClaims(root);
    process.stdout.write('锁文件: ' + lockPath + '\n');
    const slugs = Object.keys(claims);
    if (slugs.length === 0) {
      process.stdout.write('在途任务: 无（0 claim）\n');
      return;
    }
    process.stdout.write('在途任务: ' + slugs.length + '\n');
    for (const s of slugs) {
      const c = claims[s];
      process.stdout.write(
        '- ' + s + ' | kind=' + c.kind + ' | tier=' + (c.tier || '-') + ' | since=' + (c.since || '-') +
        ' | files=' + (c.files || []).join(',') +
        ((c.overlap || []).length ? ' | overlap=' + c.overlap.join(',') : '') + '\n'
      );
    }
    return;
  }

  if (cmd === 'prune') {
    const active = gate.readActiveClaims(root);
    const removed = Object.keys(active.lock.claims).filter((s) => !active.claims[s]);
    if (removed.length > 0) {
      gate.writeTaskLock(active.lockPath, { version: 1, claims: active.claims });
    }
    process.stdout.write(removed.length === 0 ? '无可清理 claim\n' : '已清理: ' + removed.join(',') + '\n');
    return;
  }

  if (cmd === 'release') {
    const slug = argv[1];
    if (!slug) return usage();
    const active = gate.readActiveClaims(root);
    if (!(slug in active.lock.claims)) {
      process.stdout.write('claim 不存在: ' + slug + '\n');
      process.exitCode = 1;
      return;
    }
    const next = { version: 1, claims: active.claims }; // 以惰性清理后的存活集为基础
    delete next.claims[slug];
    gate.writeTaskLock(active.lockPath, next);
    process.stdout.write('已释放: ' + slug + '\n');
    return;
  }

  if (cmd === 'acquire') {
    const slug = argv[1];
    if (!slug) return usage();
    const args = argv.slice(2);
    const val = (flag) => {
      const i = args.indexOf(flag);
      return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
    };
    const kind = val('--kind') === 'change' ? 'change' : 'spec';
    const tier = String(val('--tier') || '').toUpperCase();
    const files = String(val('--files') || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (files.length === 0) return usage();
    const active = gate.readActiveClaims(root);
    // overlap 留痕：与既有存活声明文件相交的其他任务（本命令供用户已批准交集写入后手动登记）
    const conflicts = gate.findClaimConflicts(files, active.claims, slug, root);
    const claims = active.claims;
    claims[slug] = {
      kind: kind,
      tier: tier,
      files: files,
      since: new Date().toISOString(),
      session: 'task-lock.mjs',
      overlap: conflicts.map((c) => c.slug),
    };
    gate.writeTaskLock(active.lockPath, { version: 1, claims: claims });
    process.stdout.write(
      '已登记: ' + slug + ' (' + files.length + ' files)' +
      (conflicts.length ? '，overlap 留痕: ' + conflicts.map((c) => c.slug).join(',') : '（无交集）') + '\n'
    );
    return;
  }

  usage();
}

main();
