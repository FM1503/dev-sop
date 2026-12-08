#!/usr/bin/env node
'use strict';
// file-queue.js — dev-sop v1.14.0 PostToolUse 钩子（规格 docs/specs/concurrent-tasks.md 第 6 节修订）
// 注册于 Read|Edit|Write|ApplyPatch 之后：
//   Read            → 把该文件当前 mtime 记入 fqstate 注册表（供 gate.acquireWriteSlot 写前必读校验）
//   Edit/Write/补丁 → 更新注册表 mtime + 释放该文件的同文件写锁（dev-sop-fq-*.lock，
//                     由 gate.acquireWriteSlot 在 PreToolUse 获取，本钩子写完释放 = 排队串行）
// 全程 fail-open：任何异常 exit 0 且不输出，绝不因队列簿记阻断工具调用。
// 判定/路径助手全部复用 hooks/gate.js 导出（单一事实来源；gate 不依赖本文件，无环）。

const fs = require('fs');
const path = require('path');
const gate = require('./gate.js');

const EDIT_LIKE = new Set(['Edit', 'Write', 'ApplyPatch', 'NotebookEdit']);

function appendLog(event, tool, target, decision, reason) {
  try {
    const dir = path.join(require('os').homedir(), '.zcode', 'hooks');
    fs.mkdirSync(dir, { recursive: true });
    const line =
      new Date().toISOString() +
      ' | 事件=' + event +
      ' | tool=' + String(tool || '').replace(/[\r\n|]/g, ' ') +
      ' | target=' + String(target || '').replace(/[\r\n|]/g, ' ') +
      ' | decision=' + decision +
      ' | reason=' + String(reason || '').replace(/[\r\n|]/g, ' ') +
      '\n';
    fs.appendFileSync(path.join(dir, 'dev-sop.log'), line, 'utf8');
  } catch (e) {
    // 日志绝不影响钩子
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    const stdin = process.stdin;
    if (stdin.isTTY) {
      resolve('');
      return;
    }
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk) => {
      data += chunk;
    });
    stdin.on('end', () => resolve(data));
    stdin.on('error', () => resolve(data));
    setTimeout(() => resolve(data), 5000);
  });
}

function pickFilePath(payload) {
  const candidates = [];
  if (payload && typeof payload === 'object') {
    if (typeof payload.file_path === 'string') candidates.push(payload.file_path);
    if (typeof payload.path === 'string') candidates.push(payload.path);
    if (typeof payload.filePath === 'string') candidates.push(payload.filePath);
    if (payload.tool_input && typeof payload.tool_input === 'object') {
      const ti = payload.tool_input;
      if (typeof ti.file_path === 'string') candidates.push(ti.file_path);
      if (typeof ti.path === 'string') candidates.push(ti.path);
      if (typeof ti.filePath === 'string') candidates.push(ti.filePath);
    }
  }
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() !== '') return c;
  }
  return null;
}

function getToolName(payload) {
  const name = payload && typeof payload.tool_name === 'string' ? payload.tool_name : '';
  if (!name && payload && payload.tool && typeof payload.tool === 'object') {
    return typeof payload.tool.name === 'string' ? payload.tool.name : '';
  }
  return name;
}

async function main() {
  let payload = {};
  try {
    const raw = await readStdin();
    if (raw && raw.trim()) payload = JSON.parse(raw);
  } catch (e) {
    return 0; // 解析失败 fail-open
  }
  const toolName = getToolName(payload);
  const file = pickFilePath(payload);
  if (!file || file.trim() === '') return 0;

  let absFile;
  let projectRoot;
  try {
    absFile = path.resolve(file);
    projectRoot = gate.findProjectRoot ? gate.findProjectRoot(absFile) : null;
  } catch (e) {
    return 0;
  }
  if (!projectRoot) return 0;

  try {
    const missing = !fs.existsSync(absFile);
    gate.fqRecordMtime(gate.fqStatePathFor(projectRoot), absFile, missing);
    if (EDIT_LIKE.has(toolName)) {
      gate.fqReleaseLock(gate.fqLockPathFor(absFile));
      appendLog('PostToolUse', toolName, file, 'allow', 'file-queue: mtime recorded, lock released');
    } else {
      appendLog('PostToolUse', toolName, file, 'allow', 'file-queue: mtime recorded');
    }
  } catch (e) {
    appendLog('PostToolUse', toolName, file, 'error', 'file-queue: ' + (e && e.message));
  }
  return 0;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code || 0),
    () => process.exit(0)
  );
}

module.exports = { pickFilePath, getToolName, EDIT_LIKE };
