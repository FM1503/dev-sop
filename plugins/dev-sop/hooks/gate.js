#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DENY_REASON =
  '当前项目没有已批准的规格文档（docs/specs/ 下缺少 status: approved 的 spec），' +
  '请先运行 /spec 完成需求澄清访谈→联网调研→方案审批，' +
  '或在项目根创建 .dev-sop-skip 文件临时跳过门禁。' +
  '小改动出路：S 级快速通道（≤2 文件且净变更<30 行）经单问批准写变更单 docs/changes/<slug>.md 即解锁。';

const AGENT_DENY_REASON =
  '委派任务前请先走 /spec 流程：产出规格文档（docs/specs/）与任务书（docs/tasks/）并在委派 prompt 中引用其路径。' +
  '出路：①L 级走 /spec 全量流程后引用 docs/specs/<slug>.md；②S/M 级经单问批准产出变更单后引用 docs/changes/<slug>.md；' +
  '③只读勘探/调研改委派 dev-sop:prospector / dev-sop:researcher（prompt 首行标记，无需 docs 引用）。' +
  '注意：实际写入代码文件仍受 Write/Edit 层门禁约束（需 status: approved；UI 文件另需 wireframe: approved）。';

// v1.5.0 执行书硬门禁：编码类委派缺执行书引用时的拒绝原因（规格 2.3 原文；
// v1.5.1 审查修复 P1-1/P1-2：补验收类委派自动豁免说明句）
const EXEC_PLAN_DENY_REASON =
  '编码委派必须附执行书（docs/tasks/<slug>-exec.md，含精确 old→new 与验证步骤）' +
  '或声明 exec-plan: exempt（仅限非编码任务或用户明确豁免）；勘探由主会话亲自完成（Read/Grep）。' +
  '验收类委派（输出 review/ui/test-report）自动豁免。纯文档/调研类委派可加独立成行的 exec-plan: exempt。';

const UI_DENY_REASON =
  'UI 文件的编写需要规格文档中线框图已获用户批准（spec frontmatter 需含 wireframe: approved）。' +
  '请先在 spec 中产出 UI 数据表与 ASCII 线框图，经用户批准后添加标记，或创建 .dev-sop-skip。';

// 修复轮2（fail-closed）：Bash 写入痕迹（含 opaque）过门禁链被拒时的拒绝原因
const BASH_WRITE_DENY_REASON =
  '检测到疑似文件写入的命令，已按文件门禁校验；' +
  '合法写入需已批准的变更单/spec，或调整命令避免歧义。' +
  '涉及 UI 文件的写入需 wireframe: approved（见 Write/Edit 门禁）。' +
  '出路：拆开命令让写入目标显式可见，或先确认已有 approved 变更单/spec（docs/changes/、docs/specs/）。';

const AGENT_TOOLS = new Set(['Agent', 'Task']);

function appendLog(event, tool, target, decision, reason) {
  try {
    const dir = path.join(os.homedir(), '.zcode', 'hooks');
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
    // Logging must never affect the gate.
  }
}

function findProjectRoot(targetFile) {
  if (process.env.ZCODE_PROJECT_DIR) {
    return path.resolve(process.env.ZCODE_PROJECT_DIR);
  }
  // Walk up from the target file: prefer the nearest ancestor that looks like a
  // project root, and fall back to the working directory.
  const cwd = path.resolve(process.cwd());
  let dir = path.dirname(path.resolve(targetFile));
  while (true) {
    if (dir === cwd) return cwd;
    if (
      existsSyncSafe(path.join(dir, '.git')) ||
      existsSyncSafe(path.join(dir, 'package.json')) ||
      existsSyncSafe(path.join(dir, 'docs', 'specs')) ||
      existsSyncSafe(path.join(dir, 'docs', 'changes')) || // v1.4.0：变更单项目根锚点
      existsSyncSafe(path.join(dir, '.dev-sop-skip')) ||
      existsSyncSafe(path.join(dir, '.spec-gate-skip')) // 旧名回退兼容
    ) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return cwd;
}

function existsSyncSafe(p) {
  try {
    return fs.existsSync(p);
  } catch (e) {
    return false;
  }
}

// 新名 .dev-sop-skip 优先，回退兼容旧名 .spec-gate-skip
function hasSkipMarker(projectRoot) {
  return (
    existsSyncSafe(path.join(projectRoot, '.dev-sop-skip')) ||
    existsSyncSafe(path.join(projectRoot, '.spec-gate-skip'))
  );
}

// ---- v1.11.0 账本软门禁触点（规格 docs/specs/context-ledger.md 2.4）----
// main() 解析 payload 后写 CURRENT_SESSION_ID；代码写入放行点 touch
// ~/.zcode/hooks/dev-sop-ctx-touch-<id>，accept-check Stop 与 ACTIVE.md mtime 比对。
// 无 session 字段 → 不记录（门禁自然退化为不触发）。任何异常 fail-open。
let CURRENT_SESSION_ID = null;
const CTX_TOUCH_PREFIX = 'dev-sop-ctx-touch-';
const CTX_MAX_AGE_MS = 48 * 60 * 60 * 1000;

function ctxTouchFileFor(sessionId) {
  return path.join(
    os.homedir(),
    '.zcode',
    'hooks',
    CTX_TOUCH_PREFIX + String(sessionId).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 128)
  );
}

function touchCtxCodeWrite(targetFile) {
  if (!CURRENT_SESSION_ID) return;
  // 审查修复轮 P2-1：文档类目标（.md/.json）不算代码写入，与 Bash 链豁免对齐
  if (typeof targetFile === 'string' && /\.(?:md|json)$/i.test(targetFile)) return;
  try {
    const dir = path.join(os.homedir(), '.zcode', 'hooks');
    fs.mkdirSync(dir, { recursive: true });
    const re = new RegExp('^' + CTX_TOUCH_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '.+$');
    for (const name of fs.readdirSync(dir)) {
      if (!re.test(name)) continue;
      const full = path.join(dir, name);
      try {
        if (Date.now() - fs.statSync(full).mtimeMs > CTX_MAX_AGE_MS) fs.unlinkSync(full);
      } catch (e) {
        // already gone
      }
    }
    fs.writeFileSync(ctxTouchFileFor(CURRENT_SESSION_ID), new Date().toISOString() + '\n', 'utf8');
  } catch (e) {
    // touch 失败不影响放行判定
  }
}

function isWhitelisted(absFile, projectRoot, originalPath) {
  const normalized = originalPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  const base = path.basename(normalized);

  // docs/specs/ 与 docs/changes/（变更单）at any level：仅 .md/.json 文档文件放行
  // （审查修复 P2-1：其他扩展名如 .html 不再白名单放行，继续走后续门禁判定）
  const docsExt = path.extname(base).toLowerCase();
  if (docsExt === '.md' || docsExt === '.json') {
    for (let i = 0; i < segments.length - 1; i++) {
      if (
        segments[i] === 'docs' &&
        (segments[i + 1] === 'specs' || segments[i + 1] === 'changes' || segments[i + 1] === 'context')
      )
        return true;
    }
  }

  // v1.16.0：仅精确测试目录段（test/tests/__tests__），避免 latest/contest 等子串误放
  for (const seg of segments.slice(0, -1)) {
    const lower = seg.toLowerCase();
    if (lower === '__tests__' || lower === 'test' || lower === 'tests') return true;
  }

  if (/\.(test|spec)\.[^./\\]+$/i.test(base)) return true;
  const relForRoot = String(projectRoot ? path.relative(projectRoot, absFile) : normalized).split(String.fromCharCode(92)).join('/');
  if (base === 'package.json' || base === '.gitignore' || base === 'README.md') return !relForRoot.includes('/');

  return false;
}

// 通用目录扫描：dir 下任一 .md 的 frontmatter（10 行容错）命中 markerRe（或满足
// predicate 函数）→ 返回该文件绝对路径，否则返回 null。供 docs/specs 与
// docs/changes（变更单）共用。
function scanFrontmatterDir(dirPath, markerReOrPredicate) {
  const matchFrontmatter = typeof markerReOrPredicate === 'function'
    ? markerReOrPredicate
    : (fm) => markerReOrPredicate.test(fm);
  if (!existsSyncSafe(dirPath)) return null;
  let entries;
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return null;
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (e) {
    process.stderr.write('[dev-sop] cannot read ' + dirPath + ': ' + e.message + '\n');
    return null;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (path.extname(entry.name).toLowerCase() !== '.md') continue;
    let content;
    try {
      content = fs.readFileSync(path.join(dirPath, entry.name), 'utf8');
    } catch (e) {
      continue;
    }
    const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
    const limit = Math.min(lines.length, 200);
    let start = -1;
    for (let i = 0; i < limit; i++) {
      if (/^---\s*$/.test(lines[i])) {
        start = i;
        break;
      }
    }
    if (start === -1) continue;
    let end = -1;
    for (let i = start + 1; i < limit; i++) {
      if (/^---\s*$/.test(lines[i])) {
        end = i;
        break;
      }
    }
    if (end === -1) continue;
    const frontmatter = lines.slice(start + 1, end).join('\n');
    if (matchFrontmatter(frontmatter)) return path.join(dirPath, entry.name);
  }
  return null;
}

function scanSpecFrontmatter(projectRoot, markerRe) {
  return scanFrontmatterDir(path.join(projectRoot, 'docs', 'specs'), markerRe) !== null;
}

// 行首锚定（审查修复 P2-2）：与 accept-check.js 侧 frontmatterField 解析宽松度一致，
// 防 "review-status: approved"、"status: approved-pending" 等子串误识别。
function hasApprovedSpec(projectRoot) {
  return scanSpecFrontmatter(projectRoot, /^status\s*:\s*["']?approved["']?\s*$/mi);
}

// 行首锚定（增量快审遗留 P2）：与上方 status / tier 一致的 mi 锚定风格，
// 防 "xwireframe: approved"、"wireframe: approved-pending" 等子串/取值边界误识别。
function hasWireframeApprovedSpec(projectRoot) {
  return scanSpecFrontmatter(projectRoot, /^wireframe\s*:\s*["']?approved["']?\s*$/mi);
}

// frontmatter 逗号分隔文件列表（去成对引号与空白，过滤空串），与 accept-check.js
// parseFileList 同语义
function splitFileListValue(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

// 变更单解锁（v1.4.0 分级路由，审查修复 P1/P2-2 收紧）：docs/changes/*.md 任一
// frontmatter（10 行容错）须同时满足 status: approved、tier∈{S,M}（大小写不敏感，
// 均行首锚定）且 changed-files 字段存在、值非空 → 返回该变更单路径，否则 null；
// tier: L / 缺 tier / 缺 changed-files 的变更单不解锁（引导走 docs/specs 全量流程）。
function findApprovedChangeNote(projectRoot) {
  return scanFrontmatterDir(path.join(projectRoot, 'docs', 'changes'), (fm) => {
    if (!/^status\s*:\s*["']?approved["']?\s*$/mi.test(fm)) return false;
    if (!/^tier\s*:\s*["']?[sm]["']?\s*$/mi.test(fm)) return false;
    const filesRaw = fm.match(/^changed-files\s*:\s*(.+)$/mi);
    if (!filesRaw) return false;
    return splitFileListValue(filesRaw[1]).length > 0;
  });
}

// ---- v1.16.0 写入门禁加固：声明文件严格匹配 / 会话写入记录 / 引用校验 ----
const SCOPE_DENY_REASON =
  '目标文件未列入任何已批准规格的 code-files/ui-files 或已批准变更单的 changed-files（写入门禁按声明文件严格匹配）。' +
  '出路：①把目标文件路径补入对应 spec frontmatter code-files/ui-files 或变更单 changed-files 后重试；' +
  '②UI 文件还需对应 spec 含 wireframe: approved；③用户明确要求跳过流程时创建项目根 .dev-sop-skip。';
const UI_SCOPE_DENY_REASON =
  'UI 文件写入要求目标文件出现在某份 wireframe: approved 规格文档的 ui-files 声明中（status: approved 且 wireframe: approved）。' +
  '请先在对应 spec 声明该 ui-file 并获批准，或创建 .dev-sop-skip。';
const REF_INVALID_DENY_REASON =
  '委派引用的变更单/执行书无效：变更单须存在且 frontmatter status: approved、tier: S/M、changed-files 非空' +
  '（或 prompt 内联完整变更单含 tier/changed-files 行），执行书须存在或 prompt 内联补丁脚本/变更表；' +
  '-accept.md 不能当作执行书/变更单引用。';
const SUBAGENT_DENY_REASON =
  '插件只允许内置专用子代理：code-worker / dev-sop:code-worker / reviewer / dev-sop:reviewer / ' +
  'prospector / dev-sop:prospector / researcher / dev-sop:researcher / visual-judge；其他类型一律拒绝（分析/决策由主会话完成）。';
const WRITES_PREFIX = 'dev-sop-writes-';
const BS_CHAR = String.fromCharCode(92);
const BS_RE = new RegExp(BS_CHAR + BS_CHAR, 'g');

function extractFrontmatterText(content) {
  const lines = String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const limit = Math.min(lines.length, 200);
  let start = -1;
  for (let i = 0; i < limit; i++) {
    if (/^---\s*$/.test(lines[i])) { start = i; break; }
  }
  if (start === -1) return null;
  for (let i = start + 1; i < limit; i++) {
    if (/^---\s*$/.test(lines[i])) return lines.slice(start + 1, i).join('\n');
  }
  return null;
}

function normalizeDeclaredPath(p) {
  return String(p == null ? '' : p).replace(BS_RE, '/').replace(/^\.\//, '').trim().toLowerCase();
}

function listContainsDeclaredFile(list, absFile, projectRoot) {
  const rel = normalizeDeclaredPath(path.relative(path.resolve(projectRoot), path.resolve(absFile)));
  return (list || []).some((entry) => {
    const pat = normalizeDeclaredPath(entry);
    if (!pat) return false;
    return pat === rel || (pat.endsWith('/') && rel.startsWith(pat));
  });
}

function findApprovedSpecForFile(projectRoot, absFile, uiOnly) {
  const specsDir = path.join(projectRoot, 'docs', 'specs');
  if (!existsSyncSafe(specsDir)) return null;
  let entries;
  try { entries = fs.readdirSync(specsDir, { withFileTypes: true }); } catch (e) { return null; }
  for (const entry of entries) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.md') continue;
    const full = path.join(specsDir, entry.name);
    let content;
    try { content = fs.readFileSync(full, 'utf8'); } catch (e) { continue; }
    const fm = extractFrontmatterText(content);
    if (!fm) continue;
    if (!/^status\s*:\s*["']?approved["']?\s*$/mi.test(fm)) continue;
    if (uiOnly && !/^wireframe\s*:\s*["']?approved["']?\s*$/mi.test(fm)) continue;
    const raw = fm.match(uiOnly ? /^ui-files\s*:\s*(.+)$/mi : /^code-files\s*:\s*(.+)$/mi);
    const files = splitFileListValue(raw ? raw[1] : '');
    if (files.length > 0 && listContainsDeclaredFile(files, absFile, projectRoot)) return full;
  }
  return null;
}

function findApprovedChangeNoteForFile(projectRoot, absFile) {
  const changesDir = path.join(projectRoot, 'docs', 'changes');
  if (!existsSyncSafe(changesDir)) return null;
  let entries;
  try { entries = fs.readdirSync(changesDir, { withFileTypes: true }); } catch (e) { return null; }
  for (const entry of entries) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.md') continue;
    if (/-accept\.md$/i.test(entry.name)) continue;
    const full = path.join(changesDir, entry.name);
    let content;
    try { content = fs.readFileSync(full, 'utf8'); } catch (e) { continue; }
    const fm = extractFrontmatterText(content);
    if (!fm) continue;
    if (!/^status\s*:\s*["']?approved["']?\s*$/mi.test(fm)) continue;
    if (!/^tier\s*:\s*["']?[sm]["']?\s*$/mi.test(fm)) continue;
    const filesRaw = fm.match(/^changed-files\s*:\s*(.+)$/mi);
    const files = splitFileListValue(filesRaw ? filesRaw[1] : '');
    if (files.length > 0 && listContainsDeclaredFile(files, absFile, projectRoot)) return full;
  }
  return null;
}

function isFileDeclaredInApprovedDocs(projectRoot, absFile) {
  return Boolean(
    findApprovedSpecForFile(projectRoot, absFile, false) ||
    findApprovedSpecForFile(projectRoot, absFile, true) ||
    findApprovedChangeNoteForFile(projectRoot, absFile)
  );
}

function writesFileFor(sessionId) {
  const safe = String(sessionId || '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 128) || 'unknown';
  return path.join(os.homedir(), '.zcode', 'hooks', WRITES_PREFIX + safe + '.json');
}

function recordSessionWrite(absFile) {
  if (!CURRENT_SESSION_ID) return;
  try {
    const dir = path.join(os.homedir(), '.zcode', 'hooks');
    fs.mkdirSync(dir, { recursive: true });
    const file = writesFileFor(CURRENT_SESSION_ID);
    let list = [];
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(raw)) list = raw.slice();
    } catch (e) {
      // first write
    }
    const norm = path.resolve(absFile);
    if (list.indexOf(norm) === -1) list.push(norm);
    if (list.length > 200) list = list.slice(list.length - 200);
    fs.writeFileSync(file, JSON.stringify(list), 'utf8');
  } catch (e) {
    // 写入记录失败不影响放行
  }
}

function promptChangeNoteRefs(prompt) {
  const re = new RegExp(
    'docs[/' + BS_CHAR + BS_CHAR + ']changes[/' + BS_CHAR + BS_CHAR + '][^' + BS_CHAR + 's]+?' + BS_CHAR + '.md(?!' + BS_CHAR + 'w)',
    'gi'
  );
  const out = [];
  let m;
  while ((m = re.exec(String(prompt || ''))) !== null) {
    if (!/-accept\.md$/i.test(m[0])) out.push(m[0]);
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return out;
}

function validateExecPlanReferences(promptText, projectRoot) {
  const text = String(promptText || '');
  const hasDocsDir =
    existsSyncSafe(path.join(projectRoot, 'docs', 'changes')) ||
    existsSyncSafe(path.join(projectRoot, 'docs', 'specs'));
  if (!hasDocsDir) return true;
  const changeRefs = promptChangeNoteRefs(text);
  if (changeRefs.length > 0) {
    const inlineTier = /(?:^|\n)\s*tier\s*:\s*["']?[sm]["']?\s*$/im.test(text);
    const inlineFiles = /(?:^|\n)\s*changed-files\s*:\s*\S.+$/im.test(text);
    const inlineChange = inlineTier && inlineFiles;
    let anyValid = false;
    for (const ref of changeRefs) {
      const idx = ref.toLowerCase().indexOf('docs/');
      const rel = idx >= 0 ? ref.slice(idx) : ref;
      const abs = path.resolve(projectRoot, rel);
      if (existsSyncSafe(abs)) {
        try {
          const fm = extractFrontmatterText(fs.readFileSync(abs, 'utf8'));
          if (
            fm &&
            /^status\s*:\s*["']?approved["']?\s*$/mi.test(fm) &&
            /^tier\s*:\s*["']?[sm]["']?\s*$/mi.test(fm) &&
            /^changed-files\s*:\s*\S+/mi.test(fm)
          ) anyValid = true;
        } catch (e) {
          // unreadable
        }
      }
      if (inlineChange) anyValid = true;
    }
    if (!anyValid) return false;
  }
  const execRef = text.match(EXEC_PLAN_DOC_RE);
  if (execRef && !existsSyncSafe(path.resolve(projectRoot, execRef[0]))) {
    if (!/##\s*(?:变更表|补丁脚本)/.test(text)) return false;
  }
  return true;
}

const UI_FILE_EXT_RE = /\.(html?|css|scss|sass|less|vue|jsx|tsx|xaml|svelte|astro)$/i;

function isUiFilePath(p) {
  const normalized = String(p).replace(/\\/g, '/');
  if (UI_FILE_EXT_RE.test(normalized)) return true;
  if (/\.js$/i.test(normalized) && /(^|\/)ui\//i.test(normalized)) return true;
  return false;
}

function readStdin() {
  return new Promise((resolve, reject) => {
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
    stdin.on('error', reject);
    setTimeout(() => resolve(data), 5000);
  });
}

function pickFilePath(input) {
  const candidates = [];
  if (input && typeof input === 'object') {
    if (typeof input.file_path === 'string') candidates.push(input.file_path);
    if (typeof input.path === 'string') candidates.push(input.path);
    if (typeof input.filePath === 'string') candidates.push(input.filePath);
    if (input.tool_input && typeof input.tool_input === 'object') {
      const ti = input.tool_input;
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

function getAgentPrompt(payload) {
  const inputs = [];
  if (payload && typeof payload.tool_input === 'object' && payload.tool_input) {
    inputs.push(payload.tool_input);
  }
  if (payload && payload.tool && typeof payload.tool === 'object' && payload.tool.input) {
    inputs.push(payload.tool.input);
  }
  for (const input of inputs) {
    if (typeof input.prompt === 'string') return input.prompt;
  }
  for (const input of inputs) {
    if (typeof input.description === 'string') return input.description;
  }
  return '';
}

function referencesDocsPath(prompt) {
  if (typeof prompt !== 'string' || prompt === '') return false;
  const re = /docs[\/\\](specs|tasks|changes)[\/\\][\w\-\/\\\u4e00-\u9fa5]+\.md/g;
  return re.test(prompt);
}

// v1.5.0 执行书硬门禁纯函数（规格 docs/specs/exec-plan.md 2.3）：
//   isCodingDelegation：prompt 提及代码扩展名文件或 lvgl+.c（.c 已在扩展名表内，
//     "lvgl 相关 .c" 天然覆盖），大小写不敏感。纯文档（.md）与报告类 .json 不算
//     编码。
//   hasExecPlanReference：prompt 引用执行书 docs/tasks/<...>-exec.md、变更单
//     docs/changes/<...>.md（S 级执行书并入其改动清单表），或显式标记
//     exec-plan: exempt（v1.5.1 第二轮修复 P2-1 根治：行首锚定整行精确匹配
//     /^exec-plan:\s*exempt$/m，标记须独立成行，deny 原文引用/句中讨论不再
//     误触发）。正则无 g 标志（stateless，可重复调用）。
//   isAcceptanceDelegation（v1.5.1 审查修复 P1-1/P1-2）：prompt 引用验收报告
//     输出路径 docs/(specs|changes)/<...>.(review|ui|test)-report.json → 判定为
//     验收类委派（reviewer 审查、UI 量化闭环、test-report 产出），豁免执行书
//     要求——置于编码判定之前。slug 字符类含 \u4e00-\u9fa5（中文 slug 报告
//     路径，v1.5.1 第二轮修复 P2-2）。
const CODE_FILE_EXT_RE =
  /\.(?:mjs|cjs|tsx|jsx|cpp|cxx|cc|hpp|hxx|scss|sass|html?|css|less|styl|svelte|vue|yaml|yml|toml|ini|conf|xml|sql|lua|dart|swift|scala|kts|kt|php|java|bash|zsh|fish|ps1|bat|cmd|py|rb|go|rs|cs|ts|js|c|h)(?!\w)/i;

const EXEC_PLAN_DOC_RE =
  /docs[\/\\]tasks[\/\\][\w\-\/\\\u4e00-\u9fa5]+-exec\.md(?!\w)/i;
const CHANGE_NOTE_DOC_RE =
  /docs[\/\\]changes[\/\\][\w\-\/\\\u4e00-\u9fa5]+\.md(?!\w)/i;
// v1.5.1 第二轮修复 P2-1（根治）：行首锚定整行精确匹配（多行模式）——标记必须
// 独立成行，deny 原文引用（该串嵌在句中）与句中讨论性文本不再误触发。
const EXEC_PLAN_EXEMPT_RE = /^exec-plan:\s*exempt$/m;
const ACCEPTANCE_REPORT_RE =
  /docs[\/\\](?:specs|changes)[\/\\][\w\-\/\\\u4e00-\u9fa5]+\.(?:review|ui|test)-report\.json(?!\w)/i;

function isCodingDelegation(prompt) {
  if (typeof prompt !== 'string' || prompt === '') return false;
  // v1.6.0：先剔除 docs/ 前缀路径子串（docs/ 下文件均为文档/报告，不属编码目标），
  // 减少纯文档委派因提及 docs 内 .js 报告名或清单被误判为编码类；正则兼容中文标点边界。
  prompt = prompt.replace(/(^|[\s，,；;。:：()（）\[【"'])docs[\/\\][^\s，,；;。:：()（）\[】\]"']*/g, '$1');
  return CODE_FILE_EXT_RE.test(prompt);
}

function hasExecPlanReference(prompt) {
  if (typeof prompt !== 'string' || prompt === '') return false;
  if (EXEC_PLAN_EXEMPT_RE.test(prompt)) return true;
  if (EXEC_PLAN_DOC_RE.test(prompt)) return true;
  return promptChangeNoteRefs(prompt).length > 0;
}

// 验收类委派：引用验收报告输出路径（review/ui/test-report.json）→ 自动豁免执行书
function isAcceptanceDelegation(prompt) {
  if (typeof prompt !== 'string' || prompt === '') return false;
  return ACCEPTANCE_REPORT_RE.test(prompt);
}

// ---- v1.8.0 prospector 只读勘探放行（规格 2.E，双条件防伪装）----
// getSubagentType：从 tool_input.subagent_type（或 tool.input.subagent_type）取委派代理类型名。
// isProspectorDelegation：双条件同时满足才判定——①类型名含 'prospector'；②prompt 首行
//（trim 后）精确等于 'PROSPECTOR-READONLY'。只满足其一（仅类型名伪装/仅标记无类型）均不放行，
// 回退常规委派判定链。只读勘探代理无写入风险，放行后由 gate 记日志 reason=prospector-readonly。
function getSubagentType(payload) {
  const inputs = [];
  if (payload && typeof payload.tool_input === 'object' && payload.tool_input) {
    inputs.push(payload.tool_input);
  }
  if (payload && payload.tool && typeof payload.tool === 'object' && payload.tool.input) {
    inputs.push(payload.tool.input);
  }
  for (const input of inputs) {
    if (typeof input.subagent_type === 'string' && input.subagent_type !== '') return input.subagent_type;
  }
  return '';
}

function isProspectorDelegation(payload) {
  const sub = getSubagentType(payload);
  if (!sub.includes('prospector')) return false;
  const firstLine = String(getAgentPrompt(payload) || '')
    .trim()
    .split(/\r?\n/, 1)[0]
    .trim();
  return firstLine === 'PROSPECTOR-READONLY';
}

// ---- v1.13.0 researcher 只读调研放行（规格 docs/specs/concurrent-tasks.md 2.5，双条件仿 prospector）----
const RESEARCHER_MARKER = 'RESEARCHER-READONLY';

function isResearcherDelegation(payload) {
  const sub = getSubagentType(payload);
  if (!sub.includes('researcher')) return false;
  const firstLine = String(getAgentPrompt(payload) || '')
    .trim()
    .split(/\r?\n/, 1)[0]
    .trim();
  return firstLine === RESEARCHER_MARKER;
}

// ---- v1.15.0 code-worker 任务性质门禁（变更单 docs/changes/worker-task-guard.md）----
// 主会话可能把需要判断的分析类任务交给禁用思考的 code-worker，或给代码文件委派自报 exec-plan: exempt 绕过执行书。
// isWorkerTaskDelegation 命中非专用代理；hasWorkerAnalysisIntent 剔除围栏代码块与表格数据行后匹配
// 分析/设计/决策/开放式措辞；isUiLoopDelegation 白名单识别 UI 量化验收闭环；代码文件 + exempt 一律拒绝。
const WORKER_ANALYSIS_RE =
  /(分析一下|分析.{0,6}(原因|问题|为什么)|(?:(?:请|帮我|你|先|去|再|需要)\s*){1,3}(?:分析|设计|规划|评估|判断|决定|排查|诊断|定位|重做|重新设计|重新规划|技术选型|架构设计|方案设计)|(?:^|[\s，。；;\n])\s*(?:请|帮我|先|去|再|需要)?(?:排查|诊断|重做|重新设计|定位.{0,4}(原因|问题)|设计一下)|找.{0,3}原因|查.{0,3}原因|自行(决定|判断|选择|设计|分析|处理|发挥|迭代|验证|检查|测试|探索|重构|优化)|深入(分析|排查|研究)|全面(检查|审查|评估)|顺手|顺便|一并(重构|优化)|仔细(分析|检查|研究)|酌情|视情况|根据情况|根据需要|自己(决定|判断|选择|看着办)|看着办|想办法|想一下|评估一下|评估.{0,6}(方案|风险)|权衡|评审一下|优化一下|改进一下|给出.{0,4}(方案|思路|建议)|提供.{0,4}(方案|思路|建议)|帮我(分析|设计|规划|评估|判断|决定|看看|想想|研究|排查|诊断|定位)|你(来|负责)(分析|设计|决定|判断|规划)|(?:请|帮我|你).{0,8}(?:技术选型|架构设计|方案设计|怎么实现|如何实现|怎么改|如何改))/;
const WORKER_OPEN_ENDED_RE =
  /(?:若|如果|如)[^\n]{0,30}(?:仍|依然|还是|异常|失败|不足|不够|有问题|不对齐|错乱)[^\n]{0,20}(?:就|则|再|可)[^\n]{0,10}(?:改|调|修|调整|微调|优化|重试)|(?:异常|失败|有问题|不对|不对齐|不足|不够)[^\n]{0,8}(?:就|则)[^\n]{0,6}(?:改|调|修|调整|微调|处理|优化)/;
const WORKER_MUTATION_HINT_RE = /(修改|实现|编写|新增|修复|改成|调整|替换|删除|重构|重做|优化|开发|设计|改一下)/;
const WORKER_DIRECTIVE2_RE = /(?:为|给)[^\n，。；;]{0,12}(?:设计|规划|做)[^\n，。；;]{0,6}(?:方案|选型|架构)/;
const WORKER_NEGATION_RE =
  /(?:不得|禁止|严禁|不要|不可|不许|勿)[^\n，。；;]{0,12}(?:自行|自己|擅自)[^\n，。；;]{0,12}/g;
const UI_LOOP_REPORT_RE = /\.ui-report\.json(?!\w)/i;
const UI_LOOP_TOOL_RE = /(?:ui-collect\.js|ui-analyzer\.mjs|lvgl-check\.mjs|wpf-check\.mjs)/i;
const UI_LOOP_SEQUENCE_RE =
  /采集\s*(?:→|->|=>)\s*(?:[\w./-]+\.(?:js|mjs)\s*)?分析[^\n→]{0,16}(?:→|->|=>)\s*(?:[\w./-]+\.(?:js|mjs)\s*)?修复\s*(?:→|->|=>)\s*(?:[\w./-]+\.(?:js|mjs)\s*)?复测\s*[，,]?\s*(?:直至|直到|至)\s*(?:全部\s*)?(?:error|errors|错误)[^\n]{0,8}[=＝]\s*0/i;
const WORKER_ANALYSIS_DENY_REASON =
  '检测到分析/决策类委派：code-worker 是禁用思考的机械执行层，只接收文本级执行书/变更单（精确 old→new 或补丁脚本）或纯文档逐字转录。' +
  '分析、排查、定位、设计方案、技术选型、自行判断与开放式修复必须由主会话亲自完成（只读勘探可委派 dev-sop:prospector，联网调研 dev-sop:researcher，独立审查 dev-sop:reviewer）。' +
  '请主会话先分析并产出执行书/变更单（docs/tasks/<slug>-exec.md 或 docs/changes/<slug>.md）后再委派；被拒后不得换说法绕过。';
const EXEMPT_CODING_DENY_REASON =
  '代码文件委派不得使用 exec-plan: exempt：exempt 仅限非编码的纯文档逐字转录（且不得含分析/设计/决策要求）。' +
  'code-worker 修改代码必须按文本级执行书/变更单（精确 old→new 或补丁脚本）机械执行；请主会话亲自勘探并产出执行书/变更单后引用其路径再委派。' +
  '用户明确要求跳过流程时使用项目根 .dev-sop-skip。';

function isWorkerTaskDelegation(payload) {
  const sub = getSubagentType(payload);
  return !(
    sub.includes('reviewer') ||
    sub.includes('prospector') ||
    sub.includes('researcher') ||
    sub.includes('visual-judge')
  );
}

function stripTranscriptionData(prompt) {
  return stripReviewerFencedBlocks(prompt || '')
    .split(/\r?\n/)
    .filter((l) => !/^\s*>/.test(l) && !EXEC_PLAN_EXEMPT_RE.test(l))
    .join('\n');
}

function hasWorkerAnalysisIntent(prompt) {
  if (typeof prompt !== 'string' || prompt === '') return false;
  const body = stripReviewerFencedBlocks(prompt)
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith('|'))
    .join('\n')
    .replace(WORKER_NEGATION_RE, '');
  return WORKER_ANALYSIS_RE.test(body) || WORKER_OPEN_ENDED_RE.test(body) || WORKER_DIRECTIVE2_RE.test(body);
}

function isVerbatimDocDelegation(prompt) {
  if (typeof prompt !== 'string' || prompt === '') return false;
  const instr = stripTranscriptionData(prompt);
  const mutationText = instr
    .split(/\r?\n/)
    .filter((l) => !/^\s*#{1,6}\s/.test(l))
    .join('\n');
  const noNoise = mutationText
    .replace(
      /(?:不要|不得|禁止|严禁|勿|无需|不用)[^\n，。；;]{0,10}(?:修改|改动|调整|删除|实现|优化|设计|替换|重构)[^\n，。；;]{0,10}/g,
      ''
    )
    .replace(/(?:以下|如下|这份|此)?\s*《?设计方案》?\s*(?:全文|文档|内容)?(?=\s*(?:逐字|原样|照抄))/g, '');
  return (
    EXEC_PLAN_EXEMPT_RE.test(prompt) &&
    !isCodingDelegation(prompt) &&
    /(逐字|原样|照抄)/.test(instr) &&
    !WORKER_MUTATION_HINT_RE.test(noNoise) &&
    !/你[^\n]{0,4}(?:设计|决定|判断|规划)|帮我(?:设计|分析|规划)|自行(?:设计|决定|判断)/.test(instr)
  );
}

function isUiLoopDelegation(prompt) {
  if (typeof prompt !== 'string' || prompt === '') return false;
  return (
    UI_LOOP_REPORT_RE.test(prompt) &&
    UI_LOOP_TOOL_RE.test(prompt) &&
    UI_LOOP_SEQUENCE_RE.test(prompt)
  );
}

function stripUiLoopSteps(prompt) {
  const text = String(prompt || '');
  const m = UI_LOOP_SEQUENCE_RE.exec(text);
  const out = m ? text.slice(0, m.index) + '\n' + text.slice(m.index + m[0].length) : text;
  return out.replace(/自行迭代/g, '');
}

// ---- v1.13.0 任务文件锁与多任务窗口（规格 docs/specs/concurrent-tasks.md 2.2-2.4）----
// 项目级键控：projHash = sha1(项目根绝对路径小写归一) 前 12 位，同仓库跨会话/多窗口
// 同样受保护。锁文件 <lockDir>/dev-sop-tasklock-<projHash>.json；lockDir 优先取
// env DEV_SOP_LOCK_DIR（测试隔离），默认 ~/.zcode/hooks。写入用 tmp+rename 原子替换。
// 闭环谓词复用 accept-check 导出（惰性 require，避免加载期循环依赖）。
const crypto = require('crypto');

const TASK_LOCK_PREFIX = 'dev-sop-tasklock-';
const GIT_WINDOW_SUBCOMMANDS = new Set(['commit', 'stash', 'reset', 'checkout', 'restore', 'clean']);
const GIT_GLOBAL_FLAGS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--exec-path', '--namespace']);

function lockDirFor() {
  return process.env.DEV_SOP_LOCK_DIR || path.join(os.homedir(), '.zcode', 'hooks');
}

function taskLockPathFor(projectRoot, lockDir) {
  const norm = String(path.resolve(projectRoot)).replace(/\\/g, '/').toLowerCase();
  const hash = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
  return path.join(lockDir || lockDirFor(), TASK_LOCK_PREFIX + hash + '.json');
}

// 读锁：缺失/损坏/结构不符一律按空锁处理（读侧 fail-open，判定语义由各调用点决定）
function readTaskLock(lockPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (raw && typeof raw === 'object' && raw.claims && typeof raw.claims === 'object') {
      return { version: 1, claims: raw.claims };
    }
  } catch (e) {
    // 缺失/损坏按空锁
  }
  return { version: 1, claims: {} };
}

function writeTaskLock(lockPath, lock) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tmp = lockPath + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(lock, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, lockPath);
}

// 任务闭环谓词（规格 2.2）：accept 标记有效 / 对应目录 review-report 通过 / tier S 且
// lint 干净 → 已闭环（锁可释放）。任何异常按未闭环处理（保留锁，安全侧）。
function taskClaimClosed(projectRoot, claim) {
  try {
    const ac = require('./accept-check.js'); // 惰性 require：accept-check 加载期不依赖 gate
    const slug = claim && claim.slug;
    if (!slug) return false;
    if (ac.findAcceptMarker(projectRoot, slug).ok) return true;
    const dir = claim.kind === 'change' ? 'changes' : 'specs';
    if (ac.checkReviewReport(path.join(projectRoot, 'docs', dir, slug + '.review-report.json')) === null) return true;
    if (
      String(claim.tier || '').toUpperCase() === 'S' &&
      ac.checkLintReport(path.join(projectRoot, 'docs', 'changes', slug + '.lint-report.json')).clean
    ) {
      return true;
    }
  } catch (e) {
    // fail-closed 方向：判未闭环
  }
  return false;
}

// 读取并惰性清理（内存态供判定；持久化清理仅 acquireTaskLock 与 task-lock.mjs prune）
function readActiveClaims(projectRoot, lockDir) {
  const lockPath = taskLockPathFor(projectRoot, lockDir);
  const lock = readTaskLock(lockPath);
  const claims = {};
  for (const slug of Object.keys(lock.claims)) {
    const claim = Object.assign({ slug: slug }, lock.claims[slug]);
    if (!taskClaimClosed(projectRoot, claim)) claims[slug] = claim;
  }
  return { lockPath: lockPath, lock: lock, claims: claims };
}

function activeClaimCount(claims) {
  return Object.keys(claims || {}).length;
}

// 归一化：项目根相对 + 正斜杠 + 小写（规格 2.3 比对口径；绝对路径先相对化）
function normalizeClaimPath(p, projectRoot) {
  let s = String(p == null ? '' : p).replace(/\\/g, '/');
  if (projectRoot && s) {
    const rootNorm = String(path.resolve(projectRoot)).replace(/\\/g, '/');
    if (s.toLowerCase().startsWith(rootNorm.toLowerCase() + '/')) {
      s = s.slice(rootNorm.length + 1);
    }
  }
  return s.toLowerCase();
}

// 并发窗口判定：absFile 是否落在任一存活 claim 的声明文件清单内
function isFileClaimed(absFile, projectRoot, claims) {
  const rel = normalizeClaimPath(path.relative(path.resolve(projectRoot), absFile), null);
  for (const slug of Object.keys(claims || {})) {
    for (const f of (claims[slug].files || [])) {
      if (normalizeClaimPath(f, projectRoot) === rel) return true;
    }
  }
  return false;
}

// 编码委派解析：slug/kind/tier/files（规格 2.2 parseDelegationTask）
const CHANGE_PATH_RE = /docs[\/\\]changes[\/\\]([\w\-\/\u4e00-\u9fa5]+)\.md(?!\w)/i;
const SPEC_PATH_RE = /docs[\/\\]specs[\/\\]([\w\-\/\u4e00-\u9fa5]+)\.md(?!\w)/i;
const TASKEXEC_PATH_RE = /docs[\/\\]tasks[\/\\]([\w\-\/\u4e00-\u9fa5]+)-exec\.md(?!\w)/i;

function fmFieldLine(text, key) {
  const m = new RegExp('^' + key + '\\s*:\\s*(.+)$', 'mi').exec(String(text || ''));
  return m ? m[1] : null;
}

function filesFromListValue(raw) {
  return splitFileListValue(raw).filter((f) => f.toLowerCase() !== 'none');
}

function parseDelegationTask(prompt, projectRoot) {
  const text = String(prompt || '');
  let slug = null;
  let kind = '';
  let m = CHANGE_PATH_RE.exec(text);
  if (m) {
    slug = m[1];
    kind = 'change';
  }
  if (!slug) {
    m = SPEC_PATH_RE.exec(text);
    if (m) {
      slug = m[1];
      kind = 'spec';
    }
  }
  if (!slug) {
    m = TASKEXEC_PATH_RE.exec(text);
    if (m) {
      slug = m[1];
      kind = existsSyncSafe(path.join(projectRoot, 'docs', 'changes', slug + '.md')) ? 'change' : 'spec';
    }
  }
  if (!slug) return null;
  let diskChange = '';
  let diskSpec = '';
  try {
    diskChange = fs.readFileSync(path.join(projectRoot, 'docs', 'changes', slug + '.md'), 'utf8');
  } catch (e) {
    diskChange = '';
  }
  try {
    diskSpec = fs.readFileSync(path.join(projectRoot, 'docs', 'specs', slug + '.md'), 'utf8');
  } catch (e) {
    diskSpec = '';
  }
  const tier = String(fmFieldLine(diskChange, 'tier') || fmFieldLine(text, 'tier') || '').trim().toUpperCase();
  let files = [];
  if (kind === 'change') {
    // 变更单随 prompt 逐字附上（单轮三步），内联优先；回退盘上 frontmatter
    files = filesFromListValue(fmFieldLine(text, 'changed-files') || fmFieldLine(diskChange, 'changed-files'));
  } else {
    // L 级 spec 批准后必在盘上，盘上优先；回退 prompt 内联
    files = filesFromListValue(fmFieldLine(diskSpec, 'code-files') || fmFieldLine(text, 'code-files'))
      .concat(filesFromListValue(fmFieldLine(diskSpec, 'ui-files') || fmFieldLine(text, 'ui-files')));
  }
  return { slug: slug, kind: kind, tier: tier, files: files };
}

// 冲突检测：新声明文件与任一其他存活 claim 的交集（slug 相同视为重发，不算冲突）
function findClaimConflicts(files, claims, ownSlug, projectRoot) {
  const mine = (files || []).map((f) => normalizeClaimPath(f, projectRoot));
  const conflicts = [];
  for (const slug of Object.keys(claims || {})) {
    if (slug === ownSlug) continue;
    const hit = (claims[slug].files || []).filter((f) => mine.indexOf(normalizeClaimPath(f, projectRoot)) !== -1);
    if (hit.length > 0) conflicts.push({ slug: slug, files: hit });
  }
  return conflicts;
}

// acquire：读锁→惰性清理→冲突（ask）/无法证明不相交（deny，仅当有他任务在途）→写 claim。
// 返回 { action: 'allow'|'ask'|'deny', reason, conflicts?, claims }；写失败且有他任务在途
// → deny（fail-closed），单独在途 → allow（单任务行为与 v1.12.0 一致）。
function acquireTaskLock(projectRoot, lockDir, task, sessionId) {
  const active = readActiveClaims(projectRoot, lockDir);
  const others = activeClaimCount(active.claims);
  const files = (task && task.files) || [];
  const slug = (task && task.slug) || '<unknown>';
  if (files.length === 0) {
    if (others === 0) {
      return { action: 'allow', reason: 'tasklock skip: no parseable declared files', claims: active.claims };
    }
    return {
      action: 'deny',
      reason:
        '无法解析本次编码委派的目标文件清单（变更单 changed-files / spec code-files 均缺失），' +
        '而当前有 ' + others + ' 个在途任务持锁——无法证明与它们不冲突（fail-closed）。' +
        '出路：①在变更单或 spec frontmatter 声明 changed-files / code-files 后重发本委派；' +
        '②或等在途任务闭环后重发（查询：node scripts/task-lock.mjs list）。',
      claims: active.claims,
    };
  }
  const conflicts = findClaimConflicts(files, active.claims, slug, projectRoot);
  // v1.14.0：声明文件相交不再 ask 用户仲裁（实测打断频繁）——overlap 留痕登记后放行，
  // 同文件并发写入由文件锁排队 + 写前必读校验兜底（acquireWriteSlot / hooks/file-queue.js）。
  const overlap = conflicts.map((c) => c.slug);
  const lock = active.lock;
  lock.claims[slug] = {
    kind: (task && task.kind) || 'spec',
    tier: (task && task.tier) || '',
    files: files,
    since: new Date().toISOString(),
    session: sessionId || '',
    overlap: overlap,
  };
  try {
    writeTaskLock(active.lockPath, lock);
  } catch (e) {
    if (others > 0) {
      return {
        action: 'deny',
        reason:
          '任务文件锁写入失败（' + (e && e.message) + '），且有 ' + others + ' 个在途任务——无法安全登记本任务。' +
          '出路：重试本委派；仍失败时用 node scripts/task-lock.mjs list 排查锁目录权限。',
        claims: active.claims,
      };
    }
    return { action: 'allow', reason: 'tasklock write failed (single-task, fail-open): ' + (e && e.message), claims: active.claims };
  }
  return {
    action: 'allow',
    reason:
      'tasklock acquired: ' + slug + ' (' + files.length + ' files' +
      (overlap.length > 0 ? ', overlap=' + overlap.join(',') : '') + ')',
    conflicts: conflicts,
    claims: lock.claims,
  };
}

// git 窗口禁令（规格 2.4）：段首命令位锚定识别 git 写型子命令（容忍 -C/-c/--git-dir 等
// 带值全局旗标与无值旗标）；句中提及（如 echo "git commit"）不命中。
function gitWindowViolation(command) {
  const split = splitCommands(String(command || ''));
  for (const rawSeg of split.parts) {
    const tokens = tokenizeBashSegment(rawSeg.trim());
    if (tokens.length === 0) continue;
    const head = tokens[0].text.replace(/^\(+/, '').toLowerCase();
    if (head !== 'git') continue;
    let i = 1;
    while (i < tokens.length) {
      const t = tokens[i].text;
      if (GIT_GLOBAL_FLAGS_WITH_VALUE.has(t)) {
        i += 2;
        continue;
      }
      if (t === '--no-pager' || t === '-q' || t === '--quiet' || t === '--literal-pathspecs') {
        i += 1;
        continue;
      }
      if (t.startsWith('-')) {
        i += 1;
        continue;
      }
      if (GIT_WINDOW_SUBCOMMANDS.has(t.toLowerCase())) return true;
      break; // 子命令位已确定且非写型 → 本段安全，继续看下一段（如 git add . && git commit）
    }
  }
  return false;
}

const GIT_WINDOW_DENY_REASON =
  '多任务窗口 git 禁令：当前有 ≥2 个编码任务在途，git commit/stash/reset/checkout/restore/clean ' +
  '会波及其他任务未提交的工作区（提交混入他任务文件、stash/checkout 直接破坏现场）。' +
  '出路：①查看类照常（git status/diff/log）；②本任务审查用 git diff -- <该任务声明文件>；' +
  '③定稿提交等窗口收窄（在途 ≤1，node scripts/task-lock.mjs list）后按任务 pathspec 串行执行。';

const OPAQUE_WINDOW_DENY_REASON =
  '多任务窗口写范围拦截：当前有 ≥2 个编码任务在途，本条 Bash 命令含无法解析目标的写入痕迹' +
  '（heredoc / 解释器执行 / $(...) 等），无法证明写入落在任务声明文件内。' +
  '出路：①把命令拆开、让每个写入目标显式可见（如分开的 node script.js --out <路径>）；' +
  '②或等窗口收窄（在途 ≤1）后执行；node scripts/task-lock.mjs list 可查在途任务。';

function taskScopeDenyReason(rawFile, count) {
  return (
    '多任务窗口写范围拦截：当前 ' + count + ' 个编码任务在途（任务文件锁），文件 ' + rawFile +
    ' 不在任何任务的声明文件清单内——并发期间范围外写入可能与其他任务冲突。' +
    '出路：①该写入属于本任务时，把文件补进对应变更单 changed-files（或 spec code-files/ui-files）后重试；' +
    '②属于其他任务时由该任务执行；③窗口收窄（在途 ≤1，node scripts/task-lock.mjs list）后无此限制。'
  );
}

// ---- v1.14.0 同文件写入排队 + 写前必读（规格 docs/specs/concurrent-tasks.md 第 6 节修订）----
// 实测反馈：多任务并发无法避免编辑同一文件，冲突不应打断用户（v1.13.0 的 ask 已移除）。
// 替代机制（Edit/Write/ApplyPatch 经门禁放行后、真正写盘前）：
//   ① 写前必读校验：fqstate 注册表记录每文件「最近被观察（Read/写后）」的 mtime，
//      写入时若文件 mtime 与注册表不一致（他方已更新）→ deny「先 Read 最新内容再写」；
//   ② 同文件锁排队：dev-sop-fq-<fnhash>.lock 原子创建，占用时等待 ≤FQ_WAIT_MS，
//      >FQ_STALE_MS 视为陈旧自动抢占；锁由 PostToolUse（hooks/file-queue.js）写完释放。
// 二者合起来 = 排队串行 + 每个写入者基于最新内容动手，杜绝同时写入写坏文件与静默覆盖。
const FQ_LOCK_PREFIX = 'dev-sop-fq-';
const FQ_STATE_PREFIX = 'dev-sop-fqstate-';
const FQ_WAIT_MS = 5000;
const FQ_STALE_MS = 30000;

function fqLockPathFor(absFile, lockDir) {
  const norm = String(path.resolve(absFile)).replace(/\\/g, '/').toLowerCase();
  const hash = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 24);
  return path.join(lockDir || lockDirFor(), FQ_LOCK_PREFIX + hash + '.lock');
}

function fqStatePathFor(projectRoot, lockDir) {
  const norm = String(path.resolve(projectRoot)).replace(/\\/g, '/').toLowerCase();
  const hash = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
  return path.join(lockDir || lockDirFor(), FQ_STATE_PREFIX + hash + '.json');
}

function readFqState(statePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (raw && typeof raw === 'object' && raw.files && typeof raw.files === 'object') {
      return { version: 1, files: raw.files };
    }
  } catch (e) {
    // 缺失/损坏按空表
  }
  return { version: 1, files: {} };
}

function writeFqState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = statePath + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
  fs.renameSync(tmp, statePath);
}

// 记录「刚被观察」的 mtime（Read 后 / 写入后由 file-queue.js 调用）；fileMissing 时删除条目
function fqRecordMtime(statePath, absFile, fileMissing) {
  const absNorm = String(path.resolve(absFile)).replace(/\\/g, '/').toLowerCase();
  const state = readFqState(statePath);
  if (fileMissing) delete state.files[absNorm];
  else {
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(absFile).mtimeMs;
    } catch (e) {
      return; // stat 失败不记录（fail-open）
    }
    state.files[absNorm] = { mtimeMs: mtimeMs };
  }
  try {
    writeFqState(statePath, state);
  } catch (e) {
    // 注册表写失败不影响放行（fail-open）
  }
}

function fqReleaseLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch (e) {
    // 已不存在：无需处理
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 获取每文件写锁：O_EXCL 原子创建；占用时等待 waitMs（50ms 轮询），超龄 FQ_STALE_MS 抢占；
// 非 EEXIST 异常 fail-open（锁是增强，不因锁故障阻断）。
function acquireFileLock(lockPath, waitMs) {
  const deadline = Date.now() + (typeof waitMs === 'number' ? waitMs : FQ_WAIT_MS);
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, since: Date.now() }) + '\n', 'utf8');
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return true; // 锁目录异常等：fail-open
    }
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > FQ_STALE_MS) {
        try {
          fs.unlinkSync(lockPath);
        } catch (e2) {
          // 已被他人抢占清理：继续尝试
        }
        continue;
      }
    } catch (e) {
      continue; // 锁刚好消失：立即重试
    }
    if (Date.now() >= deadline) return false;
    sleepSync(50);
  }
}

function FQ_STALE_REASON(rawFile) {
  return (
    '写前必读校验：文件 ' + rawFile + ' 在最近一次被读取/写入后已发生变化（可能被其他并发任务修改过），' +
    '直接写入会覆盖他人改动。出路：先 Read 该文件最新内容，把你的改动合并进去后再重试本写入' +
    '（并发任务共用此规则，人人基于最新内容动手即不会写坏）。'
  );
}

function FQ_BUSY_REASON(rawFile) {
  return (
    '同文件写入排队：文件 ' + rawFile + ' 正被其他任务写入（文件锁占用，等待 ' + Math.round(FQ_WAIT_MS / 1000) +
    ' 秒未释放）。出路：稍等片刻重试本写入（对方写完锁自动释放；写入通常仅数百毫秒）；' +
    '重试前先 Read 最新内容再动手。'
  );
}

// Edit/Write/ApplyPatch 门禁放行后的最后一道：写前必读校验 + 同文件锁排队。
// 返回 0 放行（锁已持有，由 PostToolUse file-queue.js 释放）；非 0 deny（教学式理由）。
function acquireWriteSlot(toolName, rawFile, waitMs) {
  let absFile;
  let projectRoot;
  try {
    absFile = path.resolve(rawFile);
    projectRoot = findProjectRoot(absFile);
  } catch (e) {
    return 0; // 路径异常 fail-open
  }
  let st = null;
  try {
    st = fs.statSync(absFile);
  } catch (e) {
    st = null;
  }
  if (!st) return 0; // 新文件：无并发旧内容，无需排队/必读
  const absNorm = String(absFile).replace(/\\/g, '/').toLowerCase();
  const state = readFqState(fqStatePathFor(projectRoot));
  const rec = state.files ? state.files[absNorm] : null;
  if (rec && typeof rec.mtimeMs === 'number' && rec.mtimeMs !== st.mtimeMs) {
    appendLog('PreToolUse', toolName, rawFile, 'deny', 'file-queue: stale content (mtime mismatch)');
    return deny(FQ_STALE_REASON(rawFile));
  }
  const lockPath = fqLockPathFor(absFile);
  if (!acquireFileLock(lockPath, waitMs)) {
    appendLog('PreToolUse', toolName, rawFile, 'deny', 'file-queue: lock busy after wait');
    return deny(FQ_BUSY_REASON(rawFile));
  }
  return 0;
}

// ---- v1.12.0 reviewer 委派清单硬门禁（变更单 docs/changes/reviewer-diff-scope.md）----
// 实测 118 次 reviewer 运行：委派清单 >3000 字时平均 41 次工具调用 / 13.7 分钟，
// <1500 字时 17 次 / 6 分钟——主会话的步骤化核对清单会把 reviewer 引向到处乱查。
// isReviewerDelegation：subagent_type 含 'reviewer'（dev-sop:reviewer / reviewer 均命中）。
// assessReviewerPrompt：按行剔除围栏代码块（围栏起止行允许 0-3 个前导空格；闭合行须与
// 开围栏同缩进、同字符且长度不短于开围栏，行内只允许空白；+ / - 开头及缩进不匹配的
// diff 行永不当作围栏；未闭合围栏不丢弃——其后内容回填计入正文 fail-closed，防绕过）后，
// 正文按"非空白字符数"计 ≤ REVIEWER_PROMPT_MAX_CHARS、列表条目（行首为 数字. / 数字) /
// - / * / + 后接空白）计 ≤ REVIEWER_PROMPT_MAX_ITEMS → ok；任一超限 → 不放行。
const REVIEWER_PROMPT_MAX_CHARS = 1500;
const REVIEWER_PROMPT_MAX_ITEMS = 10;
const REVIEWER_PROMPT_DENY_REASON =
  'reviewer 委派清单超限（正文 ≤1500 字、条目 ≤10；围栏代码块里的内联 diff 不计）。' +
  '委派只给五项：取 diff 的命令或内联 diff、改动文件清单（新增/修改）、变更单或任务书路径、' +
  '报告输出路径、至多 3 条一行关注点。不要写核对清单、指定要跑的命令或要求逐项给实证——' +
  '背景写进变更单，reviewer 会按需自己读。';

function isReviewerDelegation(payload) {
  return getSubagentType(payload).includes('reviewer');
}

function stripReviewerFencedBlocks(prompt) {
  const lines = String(prompt || '').split(/\r?\n/);
  const kept = [];
  let fence = null;
  let fenceLines = [];
  for (const line of lines) {
    if (fence) {
      const close = /^( {0,3})(`{3,}|~{3,})\s*$/.exec(line);
      if (
        close &&
        close[1].length === fence.indent &&
        close[2][0] === fence.ch &&
        close[2].length >= fence.len
      ) {
        fence = null;
        fenceLines = [];
      } else {
        fenceLines.push(line);
      }
      continue;
    }
    const open = /^( {0,3})(`{3,}|~{3,})/.exec(line);
    if (
      open &&
      !(open[2][0] === '`' && line.slice(open[1].length + open[2].length).includes('`'))
    ) {
      fence = { indent: open[1].length, ch: open[2][0], len: open[2].length };
      fenceLines = [];
      continue;
    }
    kept.push(line);
  }
  if (fence) kept.push(...fenceLines);
  return kept.join('\n');
}

function assessReviewerPrompt(prompt) {
  const body = stripReviewerFencedBlocks(prompt);
  const chars = body.replace(/\s+/g, '').length;
  const numbered = (body.match(/^\s*\d+[.)]\s+\S/gm) || []).length;
  const dashed = (body.match(/^\s*[-*+]\s+\S/gm) || []).length;
  return {
    ok: chars <= REVIEWER_PROMPT_MAX_CHARS && numbered + dashed <= REVIEWER_PROMPT_MAX_ITEMS,
    chars: chars,
    items: numbered + dashed,
    maxChars: REVIEWER_PROMPT_MAX_CHARS,
    maxItems: REVIEWER_PROMPT_MAX_ITEMS,
  };
}

// ---- v1.7.0 Bash 写模式检测（补丁直改配套，堵 echo>src/a.js / sed -i / tee / git apply 绕过洞）----
// parseBashWriteTargets：解析命令中的显式文件写入模式，返回目标路径数组（去重保序）。
// 目标无法确定（$(...) 替换、heredoc 喂程序、patch 读 stdin 等）时返回 'opaque' 标记项；
// 修复轮2（fail-closed）：main() 的 Bash 分支对非空目标集（含 opaque、含任何未能确证
// 为安全的写入痕迹）执行完整门禁链，放行仅当门禁通过，日志记 bash-write-gated
//（取代 bash-write-opaque 放行语义，opaque 标记保留供日志细节）。
const BASH_WRITE_OPAQUE = 'opaque';

// 引号感知分词（修复轮2：统一 splitCommands 同款扫描器）：' " ` 包裹的 token 记
// quoted（内容去引号）；反斜杠转义保形——双引号/反引号内 \" \` 与引号外 \X（含 \'）
// 均保留两字符原文（Windows 路径兼容，切分层不解释内容）。
function tokenizeBashSegment(seg) {
  const tokens = [];
  let cur = '';
  let quoted = false;
  let quote = null;
  let started = false;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (quote) {
      if (c === '\\' && quote !== "'" && i + 1 < seg.length) {
        cur += c + seg[i + 1]; // "/` 内反斜杠转义保形
        i++;
        continue;
      }
      if (c === quote) {
        quote = null;
      } else {
        cur += c;
      }
      continue;
    }
    if (c === '\\' && i + 1 < seg.length) {
      cur += c + seg[i + 1]; // 引号外反斜杠转义保形（\; \| \> 不构成特殊字符）
      i++;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      quoted = true;
      started = true;
      continue;
    }
    if (c === ' ' || c === '\t') {
      if (started) tokens.push({ text: cur, quoted: quoted });
      cur = '';
      quoted = false;
      started = false;
      continue;
    }
    cur += c;
    started = true;
  }
  if (started) tokens.push({ text: cur, quoted: quoted });
  return tokens;
}

function pushUnique(arr, value) {
  if (arr.indexOf(value) === -1) arr.push(value);
}

// 修复轮 P2：Windows NUL 空设备（nul / ./nul，大小写归一）豁免同 /dev/null（> NUL / >> NUL）
function normalizeDevNull(p) {
  const norm = String(p).replace(/\\/g, '/').toLowerCase();
  return norm === '/dev/null' || norm === 'nul' || norm === './nul' ? '/dev/null' : p;
}

// 目标 token 分类：kind='target'（确定路径）/ 'opaque'（目标无法确定）/ 'ignore'（>&1 等 fd 复制）；
// 引号目标扫描与 splitCommands 同款（修复轮2：双引号/反引号内反斜杠转义保形）
function readPathTokenAt(seg, pos) {
  let i = pos;
  while (i < seg.length && (seg[i] === ' ' || seg[i] === '\t')) i++;
  if (i >= seg.length) return { value: '', kind: 'opaque' };
  if (seg[i] === "'" || seg[i] === '"') {
    const q = seg[i];
    let j = i + 1;
    while (j < seg.length) {
      if (seg[j] === '\\' && q !== "'" && j + 1 < seg.length) {
        j += 2; // 双引号内反斜杠转义保形（不误认 \" 为闭引号）
        continue;
      }
      if (seg[j] === q) break;
      j += 1;
    }
    if (j >= seg.length) return { value: '', kind: 'opaque' };
    const inner = seg.slice(i + 1, j);
    if (/\$\(|`/.test(inner)) return { value: '', kind: 'opaque' };
    return { value: inner, kind: 'target' };
  }
  let j = i;
  while (j < seg.length && ' \t&|;()<>'.indexOf(seg[j]) === -1) {
    j++;
  }
  const raw = seg.slice(i, j);
  if (raw === '') return { value: '', kind: 'opaque' };
  if (/\$\(|`/.test(raw) || raw[0] === '$') return { value: '', kind: 'opaque' };
  if (/^[&(]/.test(raw)) return { value: '', kind: 'ignore' };
  return { value: raw, kind: 'target' };
}

// 单段重定向扫描（修复轮2：引号态统一 splitCommands 同款扫描器——' " ` 引号 +
// 反斜杠转义，仅引号外字符参与重定向判定）：>> / > / 1> / &> 记写入目标；2> 忽略
// （stderr）；>&N fd 复制（>&2 / 2>&1）忽略，>& 文件名（古式 >&out.log）记 opaque；
// << 记 opaque（heredoc 喂程序，写入目标不可知）；单个 < 的目标仅 patch / git apply 使用。
// 返回引号外最后一个 < 的目标 { value, kind }（无则为 kind='none'）。
function scanSegmentWrites(seg, targets) {
  let input = { value: '', kind: 'none' };
  let quote = null;
  let i = 0;
  while (i < seg.length) {
    const c = seg[i];
    if (quote) {
      if (c === '\\' && quote !== "'" && i + 1 < seg.length) {
        i += 2; // 双引号/反引号内反斜杠转义保形
        continue;
      }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '\\' && i + 1 < seg.length) {
      i += 2; // 引号外反斜杠转义下一字符（\> \| 等不构成重定向/分隔符）
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      i += 1;
      continue;
    }
    if (c === '<') {
      if (seg[i + 1] === '<') {
        pushUnique(targets, BASH_WRITE_OPAQUE);
        i += 2;
        continue;
      }
      input = readPathTokenAt(seg, i + 1);
      i += 1;
      continue;
    }
    if (c === '>') {
      let fd = '1';
      if (i > 0) {
        const p = seg[i - 1];
        const boundary = i - 2 < 0 || seg[i - 2] === ' ' || seg[i - 2] === '\t';
        if (p === '2' && boundary) fd = '2';
        else if (p === '&' && boundary) fd = '&';
      }
      if (seg[i + 1] === '&') {
        // 修复轮2：>&N fd 复制（>&2 / 2>&1）忽略；>& 文件名（古式 >& out.log）→ opaque
        const t = readPathTokenAt(seg, i + 2);
        if (!(t.kind === 'target' && /^[0-9]$/.test(t.value))) {
          pushUnique(targets, BASH_WRITE_OPAQUE);
        }
        i += 2;
        continue;
      }
      const append = seg[i + 1] === '>';
      const after = i + (append ? 2 : 1);
      const t = readPathTokenAt(seg, after);
      if (fd === '2') {
        // stderr 重定向忽略（2>err / 2>&1 均不视为代码写入目标）
      } else if (t.kind === 'opaque') {
        pushUnique(targets, BASH_WRITE_OPAQUE);
      } else if (t.kind === 'target') {
        pushUnique(targets, normalizeDevNull(t.value));
      }
      i = after;
      continue;
    }
    i += 1;
  }
  return input;
}

// 单段命令级写入（重定向已由 scanSegmentWrites 处理）：tee / sed -i / patch / git apply
// v1.16.0 增补：cp/mv/install、rm/rmdir/touch、npm/pnpm/yarn 脚本执行
function scanCommandWrites(tokens, input, targets, baseDir) {
  if (tokens.length === 0) return;
  const cmd = tokens[0].text.replace(/^\(+/, '');
  if (cmd === 'tee') {
    for (const t of tokens.slice(1)) {
      if (t.text.startsWith('-')) continue;
      if (/\$\(|`/.test(t.text) || t.text[0] === '$') {
        pushUnique(targets, BASH_WRITE_OPAQUE);
        continue;
      }
      pushUnique(targets, t.text);
    }
    return;
  }
  if (cmd === 'cp' || cmd === 'mv' || cmd === 'install') {
    const raw = tokens.slice(1);
    let dest = null;
    let targetDirFlag = false;
    const ops = [];
    for (let i = 0; i < raw.length; i++) {
      const a = raw[i].text;
      if (a === '-t' || a === '--target-directory') {
        targetDirFlag = true;
        if (raw[i + 1]) { dest = raw[i + 1].text; i++; }
        continue;
      }
      if (a.indexOf('--target-directory=') === 0) {
        targetDirFlag = true;
        dest = a.slice('--target-directory='.length);
        continue;
      }
      if (a.startsWith('-')) continue;
      ops.push(a);
    }
    if (!dest) {
      if (ops.length < 2) {
        pushUnique(targets, BASH_WRITE_OPAQUE);
        return;
      }
      dest = ops.pop();
    }
    if (/\$\(|`/.test(dest) || dest[0] === '$' || ops.some((o) => /\$\(|`/.test(o) || o[0] === '$')) {
      pushUnique(targets, BASH_WRITE_OPAQUE);
      return;
    }
    const destResolved = path.isAbsolute(dest) ? dest : path.resolve(baseDir || process.cwd(), dest);
    let destIsDir = targetDirFlag || /[\\/]$/.test(dest);
    if (!destIsDir) {
      try { destIsDir = existsSyncSafe(destResolved) && fs.statSync(destResolved).isDirectory(); } catch (e) { destIsDir = false; }
    }
    if (destIsDir) {
      for (const o of ops) {
        const base = path.basename(o.replace(/[\\/]+$/, ''));
        pushUnique(targets, path.join(destResolved, base));
      }
      if (ops.length === 0) pushUnique(targets, destResolved);
    } else {
      pushUnique(targets, destResolved);
    }
    return;
  }
  if (cmd === 'rm' || cmd === 'rmdir' || cmd === 'touch') {
    for (const t of tokens.slice(1)) {
      if (t.text.startsWith('-')) continue;
      if (/\$\(|`/.test(t.text) || t.text[0] === '$') pushUnique(targets, BASH_WRITE_OPAQUE);
      else pushUnique(targets, path.isAbsolute(t.text) ? t.text : path.resolve(baseDir || process.cwd(), t.text));
    }
    return;
  }
  if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') {
    if (tokens.length > 1) pushUnique(targets, BASH_WRITE_OPAQUE);
    return;
  }
  if (cmd === 'sed') {
    scanSedInPlace(tokens.slice(1), targets);
    return;
  }
  if (cmd === 'patch') {
    scanPatchInput(tokens.slice(1), input, targets);
    return;
  }
  if (cmd === 'git' && tokens.length > 1 && tokens[1].text === 'apply') {
    scanPatchInput(tokens.slice(2), input, targets);
  }
}

// sed -i：有 -i / --in-place 才是写；-e/-f/--expression/--file 连带参数跳过；
// 无 -e/-f 时首个非选项操作数是 sed 脚本，其后为文件；有 -e/-f 时非选项操作数均为文件。
function scanSedInPlace(args, targets) {
  let hasInPlace = false;
  let scriptViaOption = false;
  let i = 0;
  while (i < args.length) {
    const a = args[i].text;
    if (a === '--') {
      i++;
      break;
    }
    if (a === '-i' || a === '--in-place' || /^-i./.test(a) || a.indexOf('--in-place=') === 0) {
      hasInPlace = true;
      i++;
      continue;
    }
    if (a === '-e' || a === '--expression' || a === '-f' || a === '--file' || a === '--regexp-file') {
      scriptViaOption = true;
      i += 2; // 选项 + 其参数（脚本）
      continue;
    }
    if (a.startsWith('-') && a !== '-') {
      i++;
      continue;
    }
    break;
  }
  if (!hasInPlace) return;
  const operands = args.slice(i);
  const files = scriptViaOption ? operands : operands.slice(1);
  for (const f of files) {
    if (/\$\(|`/.test(f.text) || f.text[0] === '$') {
      pushUnique(targets, BASH_WRITE_OPAQUE);
      continue;
    }
    pushUnique(targets, f.text);
  }
}

// patch / git apply：<补丁文件>（或 < 重定向喂入）：两者均改写代码文件；
// 读 stdin / heredoc / $(...) 等目标不可知 → opaque
function scanPatchInput(args, input, targets) {
  if (input && input.kind === 'opaque') {
    pushUnique(targets, BASH_WRITE_OPAQUE);
    return;
  }
  if (input && input.kind === 'target') {
    pushUnique(targets, input.value);
    return;
  }
  let i = 0;
  while (i < args.length && args[i].text.startsWith('-') && args[i].text !== '-') {
    const a = args[i].text;
    if (a === '-i' || a === '--input') {
      const nxt = args[i + 1];
      if (nxt) {
        if (/\$\(|`/.test(nxt.text) || nxt.text[0] === '$') pushUnique(targets, BASH_WRITE_OPAQUE);
        else pushUnique(targets, nxt.text);
        return;
      }
    }
    i++;
  }
  const rest = args.slice(i);
  if (rest.length === 0) {
    pushUnique(targets, BASH_WRITE_OPAQUE); // 读 stdin/heredoc：改写目标不可知
    return;
  }
  if (/\$\(|`/.test(rest[0].text) || rest[0].text[0] === '$') {
    pushUnique(targets, BASH_WRITE_OPAQUE);
    return;
  }
  pushUnique(targets, rest[0].text);
}

// 修复轮 P1-1：引号感知命令切分——逐字符扫描，跟踪 '、"、` 引号态与反斜杠转义，
// 仅在引号外切分 &&/||/;/|/换行；未闭合引号时整段视为一条并整体标记 opaque
//（安全侧：目标不可知 → fail-closed 门禁校验，绝不因引号截断漏判写入目标）。
function splitCommands(command) {
  const parts = [];
  let cur = '';
  let quote = null; // 当前引号字符（' " `）或 null
  let i = 0;
  while (i < command.length) {
    const c = command[i];
    if (quote) {
      if (c === '\\' && quote !== "'" && i + 1 < command.length) {
        cur += c + command[i + 1]; // "/` 内反斜杠转义保形（切分层不解释内容）
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      cur += c;
      i += 1;
      continue;
    }
    if (c === '\\' && i + 1 < command.length) {
      cur += c + command[i + 1]; // 引号外反斜杠转义下一字符（\; \| \& 不构成切分点）
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      cur += c;
      i += 1;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||' || c === ';' || c === '|' || c === '\n' || c === '\r') {
      if (cur.trim() !== '') parts.push(cur);
      cur = '';
      i += two === '&&' || two === '||' ? 2 : 1;
      continue;
    }
    cur += c;
    i += 1;
  }
  if (cur.trim() !== '') parts.push(cur);
  if (quote !== null) return { parts: [command], opaque: true }; // 未闭合引号：整段一条
  return { parts: parts, opaque: false };
}

// 终修：解释器执行旗标检测（命令位锚定）——解释器名须为段首词（splitCommands 已按
// &&/||/;/|/换行切分，段首即命令位，&&/;/| 之后同此），杜绝 grep -n "node -e"
// docs/readme.md、echo 句中提及 "node -e" 等非命令位字面误报。旗标按解释器类型匹配：
//   bash/sh/zsh/dash：-[a-z]*c（短旗标组合，命中 -c / -cx / -xc / -lfc）；
//   cmd：/c；powershell/pwsh：-Command | --command | -c；python/python3：-c；node：-e。
function interpreterExecFlag(tokens) {
  if (tokens.length === 0) return false;
  const name = tokens[0].text.replace(/^\(+/, '').toLowerCase(); // 子壳 ( bash … )
  const flags = tokens.slice(1);
  if (name === 'bash' || name === 'sh' || name === 'zsh' || name === 'dash') {
    return flags.some((t) => /^-[a-z]*c/.test(t.text));
  }
  if (name === 'cmd') {
    return flags.some((t) => /^\/c$/i.test(t.text));
  }
  if (name === 'powershell' || name === 'pwsh') {
    return flags.some((t) => /^(?:-command|--command|-c)$/i.test(t.text));
  }
  if (name === 'python' || name === 'python3') {
    return flags.some((t) => /^-c$/.test(t.text));
  }
  if (name === 'node') {
    return flags.some((t) => /^-e$/.test(t.text));
  }
  return false;
}

// v1.7.0 纯函数：识别 Bash 命令中的显式文件写入模式，返回目标路径数组（去重保序）。
// 覆盖：重定向 > / >>（2> 忽略、/dev/null 归一保留）、tee（含 -a）、sed -i、
// patch <f / git apply f；多命令（&&、||、;、|、换行分隔）逐一解析；引号路径兼容、
// 反斜杠按字面字符（Windows 兼容）；无法确定目标的写入（$(...)、heredoc 等）返回 'opaque'。
// 修复轮 P1-1：多命令切分改引号感知（splitCommands，未闭合引号→整段 opaque）；
// 终修：解释器执行改命令位锚定（interpreterExecFlag，解释器名须为段首词）——
// bash/sh/zsh/dash 短旗标组合 -[a-z]*c、cmd /c、powershell/pwsh -Command|--command|-c、
// python -c、node -e → opaque（内层不二次解析，fail-closed 下仅影响日志细节）。
function interpreterWritesFiles(tokens, baseDir) {
  if (tokens.length === 0) return false;
  if (interpreterExecFlag(tokens)) return true;
  const name = tokens[0].text.replace(/^\(+/, '').toLowerCase();
  const isInterp =
    ['node', 'nodejs', 'python', 'python3', 'bash', 'sh', 'zsh', 'dash', 'powershell', 'pwsh'].indexOf(name) !== -1;
  if (!isInterp) return false;
  const args = tokens.slice(1).map((t) => t.text);
  const operands = args.filter((a) => a && !a.startsWith('-'));
  if (name === 'node') {
    if (operands.length === 0 && args.some((a) => a === '--version' || a === '-v' || a === '--help')) return false;
    if (args.indexOf('--check') !== -1) {
      if (operands.length === 0) return false;
      const first = operands[0];
      const resolvedCheck = path.isAbsolute(first) ? first : path.resolve(baseDir || process.cwd(), first);
      return !existsSyncSafe(resolvedCheck);
    }
    if (args.indexOf('--test') !== -1) {
      const testOps = args.filter((a) => a !== '--test' && a && !a.startsWith('-'));
      if (testOps.length === 0) return false;
      const cwd = baseDir || process.cwd();
      for (const op of testOps) {
        if (op.indexOf('*') !== -1 || op.indexOf('?') !== -1) return true;
        const resolved = path.isAbsolute(op) ? op : path.resolve(cwd, op);
        let rel = path.relative(cwd, resolved);
        if (rel === '' || rel.startsWith('..')) return true;
        rel = rel.replace(/\\/g, '/');
        let isDir = false;
        try { isDir = existsSyncSafe(resolved) && fs.statSync(resolved).isDirectory(); } catch (e) { isDir = false; }
        const testLike =
          isDir ||
          /(?:^|\/)tests?(?:\/|$)/.test(rel) ||
          /\.(?:test|spec)\.[^./\\]+$/i.test(rel);
        if (!testLike) return true;
      }
      return false;
    }
  }
  if (name === 'python' || name === 'python3') {
    if (operands.length === 0 && args.some((a) => a === '--version' || a === '-V' || a === '--help')) return false;
    if (args.indexOf('-m') !== -1) return true;
  }
  if (args.indexOf('-') !== -1) return true;
  const script = operands[0];
  if (!script) return false;
  const resolved = path.isAbsolute(script) ? script : path.resolve(baseDir || process.cwd(), script);
  return existsSyncSafe(resolved);
}

function parseBashWriteTargets(command) {
  const targets = [];
  if (typeof command !== 'string' || command === '') return targets;
  const split = splitCommands(command);
  if (split.opaque) {
    pushUnique(targets, BASH_WRITE_OPAQUE);
    return targets;
  }
  let baseDir = process.cwd();
  for (const rawSeg of split.parts) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    const tokens = tokenizeBashSegment(seg);
    if (tokens.length > 0 && tokens[0].text === 'cd') {
      if (tokens[1]) baseDir = path.resolve(baseDir, tokens[1].text);
      continue;
    }
    if (interpreterWritesFiles(tokens, baseDir)) {
      pushUnique(targets, BASH_WRITE_OPAQUE);
    }
    const input = scanSegmentWrites(seg, targets);
    scanCommandWrites(tokens, input, targets, baseDir);
  }
  return targets;
}

function getBashCommand(payload) {
  const inputs = [];
  if (payload && typeof payload.tool_input === 'object' && payload.tool_input) {
    inputs.push(payload.tool_input);
  }
  if (payload && typeof payload.tool === 'object' && payload.tool && payload.tool.input) {
    inputs.push(payload.tool.input);
  }
  for (const input of inputs) {
    if (typeof input.command === 'string' && input.command.trim() !== '') return input.command;
  }
  return null;
}

// v1.13.0 引导式门禁：拒绝/仲裁理由双通道送达——stdout JSON（协议正道）+ stderr 同文
//（ZCode 拦截展示面读 stderr；v1.12.0 及以前仅写 stdout，理由不达模型，只能自行摸索）。
function deny(reason) {
  const out = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
  process.stdout.write(JSON.stringify(out) + '\n');
  process.stderr.write('[dev-sop] ' + reason + '\n');
  return 2;
}

// v1.14.0：ask 仲裁已随「同文件相交放行 + 写入排队」方案移除（保留 deny 双通道送达）。

async function main() {
  let raw = '';
  try {
    raw = await readStdin();
  } catch (e) {
    process.stderr.write('[dev-sop] failed to read stdin: ' + (e && e.message) + '\n');
    appendLog('PreToolUse', '', '', 'error', 'failed to read stdin: ' + (e && e.message));
    return 0;
  }

  let payload;
  try {
    payload = raw && raw.trim() ? JSON.parse(raw) : {};
  } catch (e) {
    process.stderr.write('[dev-sop] failed to parse stdin JSON: ' + (e && e.message) + '\n');
    appendLog('PreToolUse', '', '', 'error', 'failed to parse stdin JSON: ' + (e && e.message));
    return 0;
  }

  const toolName = getToolName(payload);
  // v1.11.0：记录会话 id 供代码写入放行点 touch（session_id/sessionId 兼容；缺省 null）
  CURRENT_SESSION_ID =
    payload && typeof payload.session_id === 'string' && payload.session_id.trim() !== ''
      ? payload.session_id.trim()
      : payload && typeof payload.sessionId === 'string' && payload.sessionId.trim() !== ''
        ? payload.sessionId.trim()
        : null;

  // ---- Agent / Task delegation ----
  if (AGENT_TOOLS.has(toolName)) {
    let projectRoot;
    try {
      projectRoot = findProjectRoot(path.join(process.cwd(), '__dev_sop_probe__'));
    } catch (e) {
      process.stderr.write('[dev-sop] failed to resolve project root: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, '(agent)', 'error', 'project root: ' + (e && e.message));
      return 0;
    }

    if (hasSkipMarker(projectRoot)) {
      appendLog('PreToolUse', toolName, '(agent)', 'allow', 'skip file present');
      return 0;
    }

    // ---- v1.16.0 插件侧 subagent_type 白名单（分析/决策不得转包）----
    try {
      const subType = getSubagentType(payload);
      const baseType = subType.split(':').pop();
      const allowed = ['code-worker', 'reviewer', 'prospector', 'researcher', 'visual-judge'];
      if (subType !== '' && allowed.indexOf(baseType) === -1) {
        appendLog('PreToolUse', toolName, '(agent)', 'deny', 'subagent_type not allowed: ' + subType.slice(0, 40));
        return deny(SUBAGENT_DENY_REASON);
      }
    } catch (e) {
      process.stderr.write('[dev-sop] failed to scan subagent_type: ' + (e && e.message) + '\n');
    }

    // ---- v1.8.0 prospector 只读勘探放行（规格 2.E，双条件，置于一切委派门禁之前）----
    // 只读勘探代理不写文件、无写入风险：subagent_type 含 'prospector' 且 prompt 首行
    //（trim）精确等于 'PROSPECTOR-READONLY' → 直接放行并记日志 reason=prospector-readonly。
    // 仅类型名（伪装为 prospector 但无标记）或仅标记（普通 worker 首行写标记）均不放行，
    // 继续走常规 docs/执行书判定链（双条件防伪装）。
    try {
      if (isProspectorDelegation(payload)) {
        appendLog('PreToolUse', toolName, '(agent)', 'allow', 'prospector-readonly');
        return 0;
      }
    } catch (e) {
      // P2-7：fail-closed——prospector 判定解析异常时视为"非 prospector"，
      // 不在此放行（旧实现 return 0 为 fail-open），继续走下方常规委派判定链。
      process.stderr.write('[dev-sop] failed to scan agent subagent_type: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, '(agent)', 'error', 'scan subagent_type: ' + (e && e.message) + ' (fail-closed)');
    }

    // ---- v1.13.0 researcher 只读调研放行（双条件，同 prospector 形态，置于 docs 引用判定之前）----
    try {
      if (isResearcherDelegation(payload)) {
        appendLog('PreToolUse', toolName, '(agent)', 'allow', 'researcher-readonly');
        return 0;
      }
    } catch (e) {
      // fail-closed：判定异常视为非 researcher，继续走常规判定链
      process.stderr.write('[dev-sop] failed to scan researcher delegation: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, '(agent)', 'error', 'scan researcher: ' + (e && e.message) + ' (fail-closed)');
    }

    let promptText = '';
    try {
      promptText = getAgentPrompt(payload);
    } catch (e) {
      process.stderr.write('[dev-sop] failed to scan agent prompt: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, '(agent)', 'error', 'scan prompt: ' + (e && e.message));
      return 0;
    }

    // ---- v1.12.0 reviewer 委派清单硬门禁（置于一切放行路径之前）----
    try {
      if (isReviewerDelegation(payload)) {
        const reviewerLimit = assessReviewerPrompt(promptText);
        if (!reviewerLimit.ok) {
          appendLog(
            'PreToolUse',
            toolName,
            '(agent)',
            'deny',
            'reviewer-prompt-over-limit chars=' + reviewerLimit.chars + ' items=' + reviewerLimit.items
          );
          return deny(REVIEWER_PROMPT_DENY_REASON);
        }
        appendLog('PreToolUse', toolName, '(agent)', 'allow', 'reviewer-prompt-within-limit');
      }
    } catch (e) {
      // 解析异常时不在此拒绝，继续走下方常规委派判定链
      process.stderr.write('[dev-sop] failed to scan reviewer prompt: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, '(agent)', 'error', 'scan reviewer prompt: ' + (e && e.message));
    }

    let allow = false;
    try {
      allow = referencesDocsPath(promptText);
    } catch (e) {
      process.stderr.write('[dev-sop] failed to scan agent prompt: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, '(agent)', 'error', 'scan prompt: ' + (e && e.message));
      return 0;
    }

    if (!allow) {
      appendLog('PreToolUse', toolName, '(agent)', 'deny', 'no docs/specs|tasks|changes path referenced');
      return deny(AGENT_DENY_REASON);
    }

// ---- v1.16.0 变更单/执行书引用真实性校验（防伪造 docs 路径）----
    try {
      if (!validateExecPlanReferences(promptText, projectRoot)) {
        appendLog('PreToolUse', toolName, '(agent)', 'deny', 'invalid exec-plan/change-note reference');
        return deny(REF_INVALID_DENY_REASON);
      }
    } catch (e) {
      process.stderr.write('[dev-sop] failed to validate exec-plan refs: ' + (e && e.message) + '\n');
    }

    // ---- v1.15.0 委派任务性质红线（分析/决策不得转包 code-worker；exempt 仅纯文档转录）----
    try {
      if (isWorkerTaskDelegation(payload)) {
        const uiLoop = isUiLoopDelegation(promptText);
        const pureDoc = isVerbatimDocDelegation(promptText);
        const scanBody = uiLoop
          ? stripUiLoopSteps(promptText)
          : pureDoc
            ? stripTranscriptionData(promptText)
            : promptText;
        if (hasWorkerAnalysisIntent(scanBody)) {
          appendLog('PreToolUse', toolName, '(agent)', 'deny', 'worker-analysis-intent');
          return deny(WORKER_ANALYSIS_DENY_REASON);
        }
        if (
          EXEC_PLAN_EXEMPT_RE.test(promptText) &&
          !pureDoc &&
          (isCodingDelegation(promptText) || WORKER_MUTATION_HINT_RE.test(promptText))
        ) {
          appendLog('PreToolUse', toolName, '(agent)', 'deny', 'coding-delegation-with-exempt');
          return deny(EXEMPT_CODING_DENY_REASON);
        }
      }
    } catch (e) {
      process.stderr.write('[dev-sop] failed to scan worker task intent: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, '(agent)', 'error', 'scan worker task intent: ' + (e && e.message));
    }

    // ---- v1.5.0 执行书硬门禁（docs 引用前提下）----
    // 放行条件链：引用执行书（docs/tasks/<slug>-exec.md）/ 变更单（docs/changes/*.md）
    // / 显式豁免标记 exec-plan: exempt → 放行；验收类委派（引用 review/ui/test-report
    // 输出路径，v1.5.1）→ 自动豁免放行（置于编码判定之前）；否则编码类 → deny
    // （编码委派必须附执行书）；非编码类 → 维持现状放行。
    let execPlanOk = false;
    try {
      execPlanOk = hasExecPlanReference(promptText);
    } catch (e) {
      process.stderr.write('[dev-sop] failed to scan agent prompt: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, '(agent)', 'error', 'scan prompt: ' + (e && e.message));
      return 0;
    }
    if (execPlanOk) {
      // ---- v1.13.0 任务文件锁：编码类委派 acquire（v1.14.0：相交仅 overlap 留痕，不打断用户）----
      let acquireNote = '';
      try {
        if (isCodingDelegation(promptText) && !EXEC_PLAN_EXEMPT_RE.test(promptText)) {
          const task = parseDelegationTask(promptText, projectRoot);
          const acquire = acquireTaskLock(projectRoot, undefined, task, CURRENT_SESSION_ID);
          if (acquire.action === 'deny') {
            appendLog('PreToolUse', toolName, '(agent)', 'deny', 'tasklock fail-closed: ' + acquire.reason.slice(0, 100));
            return deny(acquire.reason);
          }
          acquireNote = '; ' + acquire.reason;
        }
      } catch (e) {
        // 锁链异常 fail-open：不阻断委派，日志记录
        appendLog('PreToolUse', toolName, '(agent)', 'error', 'tasklock acquire: ' + (e && e.message));
      }
      appendLog('PreToolUse', toolName, '(agent)', 'allow', 'exec-plan reference or exempt marker' + acquireNote);
      // 审查修复轮 P1（规格 2.4）：编码类委派 → touch 本会话（软门禁覆盖委派模式）；
      // exec-plan: exempt 与非编码委派不记（fail-open，异常吞）。
      try {
        if (isCodingDelegation(promptText) && !EXEC_PLAN_EXEMPT_RE.test(promptText)) touchCtxCodeWrite();
      } catch (e) {
        // fail-open
      }
      return 0;
    }

    let acceptance = false;
    try {
      acceptance = isAcceptanceDelegation(promptText);
    } catch (e) {
      process.stderr.write('[dev-sop] failed to scan agent prompt: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, '(agent)', 'error', 'scan prompt: ' + (e && e.message));
      return 0;
    }
    if (acceptance) {
      appendLog('PreToolUse', toolName, '(agent)', 'allow', 'acceptance delegation, exec-plan exempt');
      return 0;
    }

    let coding = false;
    try {
      coding = isCodingDelegation(promptText);
    } catch (e) {
      process.stderr.write('[dev-sop] failed to scan agent prompt: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, '(agent)', 'error', 'scan prompt: ' + (e && e.message));
      return 0;
    }
    if (coding) {
      appendLog('PreToolUse', toolName, '(agent)', 'deny', 'coding delegation without exec-plan');
      return deny(EXEC_PLAN_DENY_REASON);
    }

    appendLog('PreToolUse', toolName, '(agent)', 'allow', 'non-coding delegation, docs path referenced');
    return 0;
  }

  // ---- v1.7.0 Bash 写模式检测（修复轮2 fail-closed：写入痕迹一律过门禁链）----
  if (toolName === 'Bash') {
    const command = getBashCommand(payload);
    if (!command) {
      appendLog('PreToolUse', 'Bash', '', 'allow', 'no command');
      return 0;
    }
    let targets = [];
    try {
      targets = parseBashWriteTargets(command);
    } catch (e) {
      process.stderr.write('[dev-sop] failed to parse bash command: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', 'Bash', command.slice(0, 120), 'error', 'parse bash: ' + (e && e.message));
      return 0;
    }
    // ---- v1.13.0 git 窗口禁令（规格 2.4）：≥2 存活编码 claim 时拒绝 git 写型子命令 ----
    try {
      const gitRoot = findProjectRoot(path.join(process.cwd(), '__dev_sop_probe__'));
      const gitWindowClaims = readActiveClaims(gitRoot).claims;
      if (activeClaimCount(gitWindowClaims) >= 2 && gitWindowViolation(command)) {
        appendLog('PreToolUse', 'Bash', command.slice(0, 120), 'deny', 'tasklock window: git write subcommand');
        return deny(GIT_WINDOW_DENY_REASON);
      }
    } catch (e) {
      // 读锁异常 fail-open：不因锁故障阻断非 git 命令
      appendLog('PreToolUse', 'Bash', command.slice(0, 120), 'error', 'tasklock window check: ' + (e && e.message));
    }
    // 修复轮2（fail-closed）：非空目标集（含 opaque、含任何未能确证为安全的写入痕迹）
    // → 完整门禁链（同 Write/Edit：白名单路径豁免→skip→变更单→approved spec→UI 门禁），
    // 放行仅当门禁通过。显式目标走 gateFileWrite，opaque 走命令级 gateBashWriteCommand，
    // 两者并存（heredoc 混合）逐一校验不短路；纯读/测试命令（无写入痕迹）照旧放行。
    const hasOpaque = targets.indexOf(BASH_WRITE_OPAQUE) !== -1;
    for (const target of targets) {
      if (target === BASH_WRITE_OPAQUE) continue; // opaque 由命令级门禁统一处理
      const normalized = String(target).replace(/\\/g, '/');
      if (normalized === '/dev/null') continue; // >/dev/null 豁免
      if (/\.(md|json)$/i.test(normalized)) continue; // .md/.json 文档豁免
      const rc = gateFileWrite(toolName, target);
      if (rc !== 0) return rc; // 任一目标命中 deny 即输出对应 deny JSON
    }
    if (hasOpaque) {
      const rc = gateBashWriteCommand(toolName, command);
      if (rc !== 0) return rc; // opaque 写入痕迹未过门禁 → deny
    }
    appendLog(
      'PreToolUse',
      'Bash',
      command.slice(0, 120),
      'allow',
      targets.length === 0
        ? 'no explicit bash write target'
        : hasOpaque
          ? 'bash-write-gated:opaque'
          : 'bash-write-gated'
    );
    return 0;
  }

  // ---- Edit / Write / ApplyPatch ----
  const rawFile = pickFilePath(payload);
  if (!rawFile) {
    appendLog('PreToolUse', toolName, '', 'allow', 'no target file');
    return 0;
  }
  const editRc = gateFileWrite(toolName, rawFile);
  if (editRc !== 0) return editRc;
  // v1.14.0：门禁放行后的最后一道——写前必读校验 + 同文件锁排队
  //（锁由 PostToolUse hooks/file-queue.js 在写完释放；Bash 写目标不走此道，靠 mtime 必读校验兜底）
  return acquireWriteSlot(toolName, rawFile);
}

// v1.7.0：单文件写入门禁链（Write/Edit 与 Bash 写检测共用，语义与文案完全一致）：
// isWhitelisted → skip 文件 → UI 门禁（wireframe）→ approved spec → approved 变更单 → deny
function gateFileWrite(toolName, rawFile) {
  let absFile;
  let projectRoot;
  try {
    absFile = path.resolve(rawFile);
    projectRoot = findProjectRoot(absFile);
  } catch (e) {
    process.stderr.write('[dev-sop] failed to resolve project root: ' + (e && e.message) + '\n');
    appendLog('PreToolUse', toolName, rawFile, 'error', 'project root: ' + (e && e.message));
    return 0;
  }

  if (isWhitelisted(absFile, projectRoot, rawFile)) {
    appendLog('PreToolUse', toolName, rawFile, 'allow', 'whitelisted path');
    return 0;
  }

  let skip = false;
  try {
    skip = hasSkipMarker(projectRoot);
  } catch (e) {
    skip = false;
  }
  if (skip) {
    appendLog('PreToolUse', toolName, rawFile, 'allow', 'skip file present');
    return 0;
  }

  // ---- v1.13.0 并发窗口写范围（规格 2.3）：存活编码 claim ≥2 时，业务/UI 写入须在声明并集内 ----
  // 读锁异常 fail-open（窗口判定退化，行为与 v1.12.0 一致）。
  let windowClaims = null;
  try {
    windowClaims = readActiveClaims(projectRoot).claims;
  } catch (e) {
    windowClaims = null;
  }
  if (windowClaims && activeClaimCount(windowClaims) >= 2 && !isFileClaimed(absFile, projectRoot, windowClaims)) {
    appendLog('PreToolUse', toolName, rawFile, 'deny', 'tasklock scope: file outside claimed union');
    return deny(taskScopeDenyReason(rawFile, activeClaimCount(windowClaims)));
  }

  // ---- UI hard gate（v1.16.0：须命中 wireframe: approved spec 的 ui-files 声明）----
  if (isUiFilePath(rawFile)) {
    let wireframeSpec = null;
    try {
      wireframeSpec = findApprovedSpecForFile(projectRoot, absFile, true);
    } catch (e) {
      process.stderr.write('[dev-sop] failed to check wireframe spec: ' + (e && e.message) + '\n');
      appendLog('PreToolUse', toolName, rawFile, 'error', 'check wireframe spec: ' + (e && e.message));
      return 0;
    }
    if (wireframeSpec) {
      appendLog('PreToolUse', toolName, rawFile, 'allow', 'ui wireframe approved: ' + path.basename(wireframeSpec));
      recordSessionWrite(absFile);
      touchCtxCodeWrite(rawFile);
      return 0;
    }
    appendLog('PreToolUse', toolName, rawFile, 'deny', 'UI file not declared in wireframe-approved spec ui-files');
    return deny(UI_SCOPE_DENY_REASON);
  }

  let declaredSpec = null;
  try {
    declaredSpec = findApprovedSpecForFile(projectRoot, absFile, false);
  } catch (e) {
    process.stderr.write('[dev-sop] failed to check specs: ' + (e && e.message) + '\n');
    appendLog('PreToolUse', toolName, rawFile, 'error', 'check specs: ' + (e && e.message));
    return 0;
  }
  if (declaredSpec) {
    appendLog('PreToolUse', toolName, rawFile, 'allow', 'approved spec declares file: ' + path.basename(declaredSpec));
    recordSessionWrite(absFile);
    touchCtxCodeWrite(rawFile);
    return 0;
  }

  let declaredNote = null;
  try {
    declaredNote = findApprovedChangeNoteForFile(projectRoot, absFile);
  } catch (e) {
    process.stderr.write('[dev-sop] failed to check change notes: ' + (e && e.message) + '\n');
    appendLog('PreToolUse', toolName, rawFile, 'error', 'check change notes: ' + (e && e.message));
    return 0;
  }
  if (declaredNote) {
    appendLog('PreToolUse', toolName, rawFile, 'allow', 'approved change note declares file: ' + path.basename(declaredNote));
    recordSessionWrite(absFile);
    touchCtxCodeWrite(rawFile);
    return 0;
  }

  const hasAnyApproved = hasApprovedSpec(projectRoot) || Boolean(findApprovedChangeNote(projectRoot));
  if (!hasAnyApproved) {
    appendLog('PreToolUse', toolName, rawFile, 'deny', 'no approved spec');
    return deny(DENY_REASON);
  }
  appendLog('PreToolUse', toolName, rawFile, 'deny', 'file not declared in approved spec/change note');
  return deny(SCOPE_DENY_REASON);
}

// 修复轮2（fail-closed）命令级门禁：opaque 写入痕迹（heredoc / 嵌套解释器 -c/-e /
// $(...) 目标不可知 / >& 文件名等）无法定位具体路径，白名单与 UI 门禁不适用，
// 按 skip → approved 变更单 → approved spec → deny 链校验，放行仅当门禁通过。
function gateBashWriteCommand(toolName, command) {
  let projectRoot;
  try {
    projectRoot = findProjectRoot(path.join(process.cwd(), '__dev_sop_probe__'));
  } catch (e) {
    process.stderr.write('[dev-sop] failed to resolve project root: ' + (e && e.message) + '\n');
    appendLog('PreToolUse', toolName, command.slice(0, 120), 'error', 'project root: ' + (e && e.message));
    return 0;
  }

  if (hasSkipMarker(projectRoot)) {
    appendLog('PreToolUse', toolName, command.slice(0, 120), 'allow', 'skip file present');
    return 0;
  }

  // ---- v1.13.0 并发窗口：opaque 写入无法证明范围 → fail-closed（规格 2.3）----
  let opaqueWindowClaims = null;
  try {
    opaqueWindowClaims = readActiveClaims(projectRoot).claims;
  } catch (e) {
    opaqueWindowClaims = null;
  }
  if (opaqueWindowClaims && activeClaimCount(opaqueWindowClaims) >= 2) {
    appendLog('PreToolUse', toolName, command.slice(0, 120), 'deny', 'tasklock window: opaque write');
    return deny(OPAQUE_WINDOW_DENY_REASON);
  }

  // ---- 变更单解锁（v1.4.0 分级路由）：S/M 快速通道的 approved 变更单同级放行 ----
  let approvedChangeNote = null;
  try {
    approvedChangeNote = findApprovedChangeNote(projectRoot);
  } catch (e) {
    process.stderr.write('[dev-sop] failed to check change notes: ' + (e && e.message) + '\n');
    appendLog('PreToolUse', toolName, command.slice(0, 120), 'error', 'check change notes: ' + (e && e.message));
    return 0;
  }
  if (approvedChangeNote) {
    appendLog('PreToolUse', toolName, command.slice(0, 120), 'allow', 'approved change note found');
    touchCtxCodeWrite();
    return 0;
  }

  let approved = false;
  try {
    approved = hasApprovedSpec(projectRoot);
  } catch (e) {
    process.stderr.write('[dev-sop] failed to check specs: ' + (e && e.message) + '\n');
    appendLog('PreToolUse', toolName, command.slice(0, 120), 'error', 'check specs: ' + (e && e.message));
    return 0;
  }
  if (approved) {
    appendLog('PreToolUse', toolName, command.slice(0, 120), 'allow', 'approved spec found');
    touchCtxCodeWrite();
    return 0;
  }

  appendLog('PreToolUse', toolName, command.slice(0, 120), 'deny', 'bash-write-gated:opaque');
  return deny(BASH_WRITE_DENY_REASON);
}

// 直接运行时执行门禁；被 require（单测）时仅导出纯函数
if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write('[dev-sop] internal error: ' + (err && err.stack ? err.stack : err) + '\n');
      appendLog('PreToolUse', '', '', 'error', 'internal error: ' + (err && err.message ? err.message : err));
      process.exit(0);
    }
  );
}

module.exports = {
  isReviewerDelegation,
  assessReviewerPrompt,
  REVIEWER_PROMPT_DENY_REASON,
  isWorkerTaskDelegation,
  hasWorkerAnalysisIntent,
  isUiLoopDelegation,
  WORKER_ANALYSIS_DENY_REASON,
  EXEMPT_CODING_DENY_REASON,
  SCOPE_DENY_REASON,
  UI_SCOPE_DENY_REASON,
  REF_INVALID_DENY_REASON,
  SUBAGENT_DENY_REASON,
  findApprovedSpecForFile,
  findApprovedChangeNoteForFile,
  isFileDeclaredInApprovedDocs,
  validateExecPlanReferences,
  promptChangeNoteRefs,
  writesFileFor,
  recordSessionWrite,
  CTX_TOUCH_PREFIX,
  ctxTouchFileFor,
  hasApprovedSpec,
  hasWireframeApprovedSpec,
  findApprovedChangeNote,
  referencesDocsPath,
  isWhitelisted,
  isUiFilePath,
  isCodingDelegation,
  hasExecPlanReference,
  isAcceptanceDelegation,
  isProspectorDelegation,
  EXEC_PLAN_DENY_REASON,
  parseBashWriteTargets,
  BASH_WRITE_OPAQUE,
  // ---- v1.13.0 多任务并发 + 引导式门禁（规格 docs/specs/concurrent-tasks.md）----
  isResearcherDelegation,
  RESEARCHER_MARKER,
  TASK_LOCK_PREFIX,
  lockDirFor,
  taskLockPathFor,
  readTaskLock,
  writeTaskLock,
  taskClaimClosed,
  readActiveClaims,
  activeClaimCount,
  normalizeClaimPath,
  isFileClaimed,
  parseDelegationTask,
  findClaimConflicts,
  acquireTaskLock,
  gitWindowViolation,
  GIT_WINDOW_SUBCOMMANDS,
  GIT_WINDOW_DENY_REASON,
  OPAQUE_WINDOW_DENY_REASON,
  taskScopeDenyReason,
  gateFileWrite,
  // ---- v1.14.0 同文件写入排队 + 写前必读（规格第 6 节修订）----
  FQ_LOCK_PREFIX,
  FQ_WAIT_MS,
  FQ_STALE_MS,
  fqLockPathFor,
  fqStatePathFor,
  readFqState,
  writeFqState,
  fqRecordMtime,
  fqReleaseLock,
  acquireFileLock,
  acquireWriteSlot,
  findProjectRoot,
};
