# 更新日志

## [1.16.0] - 2026-12-19

### 变更

- **写入门禁严格声明匹配**：gateFileWrite 只放行已批准 spec code-files/ui-files 或已批准变更单 changed-files 声明的文件；UI 文件须命中 wireframe: approved spec 的 ui-files
- **委派门禁加固**：变更单/执行书引用真实性校验（存在+approved+changed-files 或内联变更单；-accept.md 不作执行书）；插件侧 subagent_type 白名单
- **Bash 写门禁收紧**：精确 test/tests/__tests__ 目录与根级 package.json/README；cp/mv/install/rm/rmdir/touch、npm/pnpm/yarn、项目内解释器脚本视为写入/opaque
- **Stop 未声明改动拦截**：gate 记录会话写入清单，accept-check 对未声明文件 block
- 其他：DEV_INTENT_RE/hooks.json 触发词扩宽；UI 扩展名补 svelte/astro；frontmatter 读到闭合 ---；test-guard 缺显式 timeout 拒绝；v1.15.0 残余正则边界修复

### 背景

- v1.15.0 审查与深度排查发现的历史 approved spec 全局解锁、假 docs 引用、Bash 绕过、Stop 盲区等 P0/P1 漏洞

### 测试

- 新增 test/gate-hardening.test.js；全量回归见 docs/changes/gate-hardening.test-report.json

## [1.15.0] - 2026-12-19

### 变更

- **委派任务性质红线（agent 委派门禁）**：`hooks/gate.js` 对非 reviewer/prospector/researcher/visual-judge 委派新增两道硬门禁——①命中分析/决策/设计/开放式措辞（分析原因、设计方案、自行决定、若仍异常就调整等，剔除围栏代码块与表格数据行后匹配）→ deny，提示主会话亲自分析；②代码文件委派 + `exec-plan: exempt` → deny（exempt 仅限纯文档逐字转录）；UI 量化验收闭环（`ui-report.json` + 量化脚本 + 采集/error=0 循环）白名单放行
- **三层硬约束**：`agents/code-worker.md` 顶部新增任务类型自检（不符即零工具调用停报）；`hooks/inject.js` CONTEXT_TEXT 前置【委派红线】、REMINDER_TEXT 补关键标记；SKILL 硬规则新增委派红线；stages-detail 第 6.5 / 9 节同步
- 版本号同步：plugin.json / marketplace.json / README 标题

### 背景

- 用户反馈：主会话有概率偷懒把分析任务交给禁用思考只能机械执行的 code-worker，且代码文件委派自报 `exec-plan: exempt` 即可绕过执行书，导致开发出错/返工；worker 只对任务要求的内容负责、完成后仅做任务范围内的初步检查并汇报，主会话不得把复杂或需要决策判断的内容和行为交给 worker
- 测试：新增 `test/worker-task-guard.test.js`（纯函数 + gate e2e + 注入文案），全量回归见 docs/changes/worker-task-guard.test-report.json

## [1.14.0] - 2026-12-08

### 变更

- **同文件并发写入排队（实测反馈修订）**：v1.13.0 的「声明文件相交 → ask 用户仲裁」移除——多任务并发无法避免编辑同一文件，打断用户不可接受。替代机制：`acquireTaskLock` 相交时登记 `overlap` 字段后直接放行（留痕不打断）
- **每文件写锁串行**（`hooks/gate.js` 新增 acquireWriteSlot）：Edit/Write/ApplyPatch 经门禁放行后获取 `dev-sop-fq-<文件哈希>.lock`（O_EXCL 原子创建，占用等待 ≤5s，>30s 陈旧自动抢占），真正同时的写入逐个执行；新增 PostToolUse 钩子 **`hooks/file-queue.js`**（hooks.json 注册于 Read|Edit|Write|ApplyPatch）写完释放锁
- **写前必读校验**：`dev-sop-fqstate-<projHash>.json` 注册表记录每文件「最近被观察（Read/写后）」的 mtime；写入前 mtime 不一致（他方已更新）→ deny「先 Read 最新内容合并改动再写」——排队公平性：人人基于最新内容动手，杜绝覆盖他人改动的静默损坏。无记录/新文件放行（兼容既有单任务流程）
- 文档与注入同步：SKILL 阶段 0.8 / stages-detail 1.6（拆解规则改为"相交可并行，仅语义强依赖才串行"、排队机制细则）/ CONTEXT_TEXT 第 13 条 / REMINDER / 【多任务窗口】状态行（仲裁措辞 → 排队+写前必读）/ spec 增第 6 节修订

### 背景

- 用户实测 v1.13.0：多子智能体编辑同一文件时频繁弹授权确认；反馈"多并发无法避免编辑同文件，写前必读即可避免问题，最好搞一套编辑排队机制"
- 测试：新增 `test/file-queue.test.js`（9 用例：锁串行/陈旧抢占/必读校验/PostToolUse 配对/main 接线 e2e），task-lock A1 用例改 overlap 语义，全量回归见 docs/specs/concurrent-tasks.test-report.json

### 说明

- Bash 写目标不走文件锁（无 PostToolUse 配对），靠必读校验兜底；fqstate 注册表并发读改写为最后写者胜（最坏一次多余的重读，自愈）；重装/更新插件（1.14.0）后钩子才生效

## [1.13.0] - 2026-12-06

### 变更

- **多任务并发执行**（`hooks/gate.js`）：新任务文件锁 `~/.zcode/hooks/dev-sop-tasklock-<projHash>.json`（按项目路径哈希键控——同仓库跨会话/多窗口同样受保护）。编码类 Agent 委派自动登记 slug+声明文件（S/M 变更单取 prompt 内联 changed-files，L 取盘上 spec code-files+ui-files；同 slug 重发幂等）；声明文件相交 → 委派转 `permissionDecision: ask` 用户仲裁（出路三选一写进理由）；已闭环任务（accept 标记 / review-report pass / S 级 lint 干净）惰性自动释放。多任务窗口（≥2 存活 claim）激活三道强制：业务/UI 写入须在声明并集内、Bash opaque 写入痕迹 fail-closed、git commit/stash/reset/checkout/restore/clean 一律拒绝（命令位锚定，含 `git -C` 变体与管道段）；在途 ≤1 时门禁行为与 v1.12.0 逐字节一致（存量测试零回归）
- **引导式门禁**：deny/ask/block 理由**双通道送达**（stdout JSON + stderr——修复拦截理由不达模型、只能自行摸索的问题）；UserPromptSubmit 每轮注入【多任务窗口】状态行（1 任务=单任务措辞、≥2=任务清单+规则速览，`computeTaskWindowHint`）；Stop 聚合教学（一次列出全部未闭环项+下一步，单项文案与 v1.12.0 逐字节一致）；AGENT/DENY/BASH_WRITE 文案按「现状→为什么→出路」补强（含命令级出路）
- **researcher 只读调研代理**（`agents/researcher.md`）：仅 WebSearch/WebFetch/Read，双条件放行（类型名含 researcher + prompt 首行 `RESEARCHER-READONLY`），输出带来源结构化纪要（官方文档vs社区/待验证）；主会话角色收敛为分发+批准关口+聚合汇报（SKILL 阶段 0.8、stages-detail 第 1.6 节，含任务表/并行调度/聚合汇报三模板与排障）
- **运维与状态**：新增 `scripts/task-lock.mjs`（list/prune/release/acquire，acquire 供用户批准交集写入后 overlap 留痕）；flow-status 表新增「锁」列；CONTEXT_TEXT 第 13 条、REMINDER_TEXT 同步（计数十一→十三）

### 背景

- 门禁状态原本项目级全局（任一 approved spec 解锁全部业务文件写入、code-files 不在写入时强制），多任务并发会互相践踏；8.3 的 WIP commit 冻结基线是单任务假设
- 实证：deny() 只写 stdout，ZCode 拦截展示面读 stderr，模型收不到拦截理由（"hook error: No stderr output"），只能翻源码摸索正确行为
- 规格见 docs/specs/concurrent-tasks.md（验收 A1-A8）；测试新增 `test/task-lock.test.js`（11 用例），全量回归见 docs/specs/concurrent-tasks.test-report.json

### 说明

- 已知上限：并行子代理同时过钩子时锁读-改-写存在毫秒级竞态窗口（tmp+rename 原子替换缓解）；用户批准的交集写入需主会话补跑 `task-lock.mjs acquire` 留痕（overlap 字段）；`tools` 无法限制 Bash 具体用法（v1.12.0 已知上限沿用）
- 重装/更新插件（1.13.0）后钩子才生效

## [1.12.0] - 2026-11-25

### 变更

- **reviewer 整改：只审本次 diff**（`agents/reviewer.md` 重写）：取消 v1.10.0 的快审/全审两套模式，M 与 L 统一为 diff 审查——审查对象是委派给出的 diff（新增文件即 diff 的一部分），diff 外代码仅在判断改动行确需时定向读取（≤4 次）；不跑测试、不起服务、不开浏览器；工具调用预算 ≤12；只报写得出触发条件与错误后果的 P0/P1，风格类不报，P2 ≤3 条，核实不了的疑点进 `summary.unverified`（不计入 verdict），diff 外的既有问题进 `summary.outOfScope`。代理定义新增 `thoughtLevel: high` 与 `tools: [Read, Write, Bash]`（此前继承会话 max 档并持有全部工具）
- **reviewer 委派清单硬门禁**（`hooks/gate.js`）：`subagent_type` 含 reviewer 的委派，prompt 剔除围栏代码块（内联 diff 不计）后正文 >1500 字（非空白字符）或列表条目 >10 即拒绝并给出精简指引；新增导出 `isReviewerDelegation` / `assessReviewerPrompt` / `REVIEWER_PROMPT_DENY_REASON`
- **精简委派模板**：reviewer 委派 prompt 固定五项（取 diff 的命令或内联 diff、改动文件清单、变更单或任务书路径、报告输出路径、至多 3 条一行关注点），不得写核对清单、指定命令或要求逐项给实证；SKILL 阶段 4.5、stages-detail 8.1/8.3、注入规则第 6 条同步
- 审查报告 `summary` 改记 `toolCalls` / `coverage` / `unverified` / `outOfScope`（`p0/p1/p2` 保留；`checked`、`mode` 取消）；verdict 规则、review-lint、accept-check 与日志四态（lite-reviewed-by-lint / fast-review / full-review / user-accepted）不变

### 背景

- 2026-11-16 至 11-25 共 118 次已完成的 reviewer 运行：平均 26.5 次工具调用、8.1 分钟、128 万 token，仅 8% 落在 10 次调用以内；13 份报告 54 个问题中 87% 为 P2。委派清单 >3000 字时平均 41 次调用 / 13.7 分钟，<1500 字时 17 次 / 6 分钟
- v1.10.0–v1.10.3 的快审预算写进了源码，但插件安装停留在 1.9.0，从未运行过

### 说明

- 测试：新增 `test/reviewer-delegation.test.js`（14 条），全量回归见变更单 `docs/changes/reviewer-diff-scope.test-report.json`
- 已知上限（backlog）：`tools` 无法限制 Bash 的具体用法，"只许 git diff/grep"仍是规则约束；`compile-change` 变更表单元格会裁掉新内容首行缩进（本次通过从列首行起替换规避）

## [1.11.0] - 2026-11-24

### 新增

- **跨会话上下文账本（context-ledger）**：项目级 `docs/context/` 五卡账本（INDEX/ACTIVE/DECISIONS/CODEMAP/GOTCHAS + archive/）。`inject.js` 首轮注入 INDEX 索引块（≤1536B、独立 `dev-sop-ledger-*.latch` 闩锁、非开发意图也注入）并新增第 12 条纪律；`gate.js` 白名单加入 `docs/context/`（仅 .md/.json）并在代码写入放行点 touch `dev-sop-ctx-touch-<id>`；`accept-check.js` Stop 新增账本软门禁（本会话改过代码但 ACTIVE.md 未更新 → 只拦一次，`dev-sop-ctx-nag-<id>` 闩锁，全程 fail-open）。新增模板 `references/context-ledger.md` 与测试 `test/context-ledger.test.js`（13 用例）。无账本项目行为与 v1.10.3 逐字节一致（e2e 回归锁定）。

## [1.10.3] - 2026-11-23

### 修复

- **accept-check block 文案分流方向**（审查轮2 P1-A）：`composeBlockMessage` 两段式装配——lint 未清零（缺失/过期/违规）时先给 lint 违规计数与"重跑 review-lint --out"，再列仍需满足的 review-report / accept 标记路径；lint 已干净时**只**列路径项，不再出现"先按上面 lint 提示清零"这类误导性 lint 指引。移除按字符串匹配分类的旧 `lintCleanBlock` 逻辑，spec 与变更单循环统一走新装配
- **changelog-init 验证节**（审查轮2 P1-B）：`docs/changes/changelog-init.md` 的两条 grep 断言改为方括号转义写法（`grep -c '^## \[1\.0\.0\]'` / `'^## \[1\.6\.0\]'`），实测 `&&` 链 exit 0；原节保留，末尾加 2026-11-23 更正说明（原"已实跑 exit 0"不成立）

### 变更

- **lint-stale 改用报告内 `generatedAt`**：与条目声明文件 mtime 比较，仅无该字段时回退文件 mtime，消除"代码改动后首次重跑仍报 stale、需第二次才清零"的自参照；因规则判在写盘之前，升格 violation 会使重跑自身 exit 1，故降为 **warning**（重跑一次即清零），报告"新于代码"的可信度交由 accept-check 的结构/来源戳校验
- **docs 目录缺失告警**：`docs/specs` / `docs/changes` 不存在时追加 warning `scan-degraded`（提示核对 cwd 或 `--repo`），不再静默 fail-open；lint-stale 连带扫描的重复告警去重
- **accept-check `findChangeNotes` 过滤 `-accept.md`**：验收标记不再作为 tier 为空的伪变更单进入扫描（与 review-lint 同规则）；顺带删除 `assessSpecReview` 中重复的 `lintStale` 键
- **lint 报告来源戳**：`--out` 写入 `producedBy: "review-lint"`；`checkLintReport` 校验该字段存在且值正确，缺失/错误与旧聚合结构同等判为"格式过期或不可信"需重跑，提高手写伪造成本
- **语义注释漂移修正**：`scripts/review-lint.mjs` 头注释（lint-stale 由 violation 改为 warning、payload 增 producedBy）与 README 组件行同步

### 说明

- 测试：review-lint 39 用例、accept-check 38 用例（新增 lint-stale 三态 / producedBy 校验 / P1-A 文案分流纯函数与 e2e 共 14 条），全量 354/354 通过
- 已知上限（backlog）：lint 报告覆盖写使历史违规不留痕（追溯依赖 Stop 日志与 generatedAt 单点）、报告防伪仅到来源戳级别，本轮不做

### 改进

- 复审效率规则：复用执行书验证清单、现场重跑≤3、summary 记 toolCalls/reusedFromExecBook/reRanCount，目标 ≤20 次调用

## [1.10.2] - 2026-11-23

### 修复

- **M 级 test-report 硬校验回归**：`hooks/accept-check.js` 变更单分支恢复校验 `docs/changes/<slug>.test-report.json`（records≥1 全 pass、summary.failed=0），缺失或不合规 → block（accept 标记不豁免）；S 级仍免。`checkChangeNote` 不再是死代码（导出保留，主链以 `assessChangeReview` 的 `testReportFailure` 承接同一逻辑），block 文案与实现一致
- **lint 报告覆盖语义**：`review-lint --out` 由聚合追加改为**整体覆盖写** `{target, slug, generatedAt, violations, warnings}`（历史违规不再残留，修复后重跑即清零）；`accept-check.checkLintReport` 改读新结构（violations 数组长度判定），旧聚合结构 `{reports, summary}` 判为"报告格式过期，需重跑 lint"并 block；stages-detail 8.0 与 SKILL 对齐"重跑覆盖"
- **lint 规则分域（消除 L 级自锁）**：目标 frontmatter 有 `changed-files`（变更单）→ fileset/linecap/verify/placeholder + 三条项目规则；只有 `code-files`/`ui-files`（spec）→ 仅 exec-missing/test-cmd-empty/lint-stale（spec 文档不再因缺"## 验证"、无 changed-files 被误报）
- **历史 stale 报告清理与重生成**：删除旧 `<slug>.lint-report.json`（逐文件 unlink）并以修正版 lint 对全部 12 个 slug 重新生成
- **accept 标记 date 校验**：date 缺失或非法（非合法 YYYY-MM-DD）时标记仍有效但输出 warning（不 block）
- **projectRules 扫描异常不再静默**：规则抛错降级为 warning `scan-degraded`（含扫描目录与原因），不升级为 violation
- SKILL.md 阶段 4.5 "rev" 笔误修正；执行书补注 1.10.0→1.10.1 版本漂移说明
- 测试：review-lint 33 用例、accept-check 31 用例（新增覆盖写/分域/M test-report 负例/旧结构/date 共 14 条），全量 341/341 通过

## [1.10.1] - 2026-11-23

### 修复

- review-lint：`exec-missing` / `test-cmd-empty` / `lint-stale` 三条规则改为按目标 slug 作用域（查单个变更单时不再被项目内其他条目误伤）；`exec-missing` 证据等价——`<slug>.test-report.json` 视为等价执行证据（存在即无 exec-missing）
- review-lint：新增 `--repo`（显式仓库根，缺省从目标文件目录向上探测 `.git`）与 `--project-scan`（跨 slug 汇总，写独立 `<root>/docs/specs/_project-scan.lint-report.json`）；diff / git status 在仓库根执行

## [1.10.0] - 2026-11-23

### 新增

- **review-lint 升格机器硬门禁**：`--out <path>` 聚合产物 `{reports:[本次结果...], summary:{violations:合计}}`（已存在则追加并重算，stdout 照常只输出本次结果），约定 `<slug>.lint-report.json`；新增三条机器规则——`exec-missing`（review: required 的 spec / tier S·M 变更单既无 `docs/tasks/<slug>-exec.md` 也无 `docs/changes/<slug>.md`）、`test-cmd-empty`（test-report records[].command 为空串或缺失）、`lint-stale`（lint-report mtime 早于条目任一 code-files/ui-files/changed-files 文件 mtime，报告过期需重跑）
- **accept-check 分级审查链**（纯函数 `assessReviewRequirement` + e2e）：lint 为硬前置（报告缺失或 violations>0 → block，accept 标记不可豁免）；**S 级**变更单 lint 干净即结案（lite-reviewed-by-lint，免 AI 审）；**M 级**变更单与 **spec（L）**lint 干净后经 review-report（verdict 为 pass / pass-with-issues，fast-review / full-review）或用户验收标记（user-accepted）任一结案，双缺 block 并说明两条路径
- **用户验收标记 `docs/specs/<slug>-accept.md`**（变更单可放 docs/changes/）：frontmatter `accepted: true` + `slug` + `date` + `quoted`（用户原话摘录，非空），模板新增 `references/spec-templates/accept.md`
- reviewer 审查分级模式：快审（M 默认，材料仅变更单 + lint 输出 + diff、**禁止复跑测试**、工具调用预算 ≤10 并在 summary 记 `toolCalls`、四段报告）/ 全审（L、新功能、安全相关，或主会话显式"全审模式"、lint 报 exec-missing/test-cmd-empty 时升档，维持六维流程）；S 级不再默认 AI 审
- SKILL 阶段 4.5、stages-detail 第 8 节（8.0 机器门禁 / 8.1 分级路由 / 8.2 accept 标记）与 inject 第 6 条同步路由；Stop 放行日志记录四态结案路径
- 测试：review-lint 新增 9 用例（--out 首建/追加、exec-missing 正反、test-cmd-empty 正反、lint-stale 正反、--out 写失败），accept-check 新增 24 用例（纯函数分级链 12 + e2e 8 + 解析/校验 4）

### 兼容性

- 既有四把钥匙逻辑不变，分级审查链在其后追加；`review: exempt` 与未声明 `review` 的 spec 不受影响
- **历史 `review: required` 且已实现的 spec**：缺 `<slug>.lint-report.json` 时会被 Stop 钩子 block（不自动豁免），按阶段 4.5 重跑一次 review-lint --out 即可清除

## [1.9.0] - 2026-11-21

### 新增

- `scripts/wpf-check.mjs` 静态 XAML 审查：重叠/越界/资源引用缺失（error）、低对比度/硬编码尺寸占比等（warning）规则，纯 Node 零依赖，输出与 lvgl-check 同构 JSON
- dotnet test 预算门禁（`hooks/test-guard.js`）：dotnet test/vstest/mstest 测试特征识别；dotnet test 含构建，预算阈值单独放宽至 5 分钟（300000ms）专项，后台/监听仍禁
- mixed-stack 模板（`references/spec-templates/mixed-stack.md`）与 `docs/architecture.md` 项目约定：C# 服务层/WPF 表现层/LVGL 固件层三层清单、跨层数据流表、各层验收清单与五列测试计划表
- 阶段 0.7 跨层缺陷定位 SOP（stages-detail 第 1.4 节）：读 architecture.md→按现象定层（wpf-check/lvgl-check/dotnet test）→按 tier 路由修复→改任一层必跑相邻层验收命令
- `gate.js` UI 判据补 `.xaml`：写 .xaml 需 spec `wireframe: approved`

## [1.8.0] - 2026-11-20

### 新增

- 变更单编译器 `scripts/compile-change.mjs`：表格驱动变更单（行号/锚点/旧行数/新内容 + `<NEWFILE>`/`<NL>`/expect_after/验证字段）→ 一键管道生成并执行确定性补丁；**锚点零转录**（old 不再逐字符抄写，行号+锚点子串断言防漂移）；**自动回滚**（执行前快照 `docs/changes/<slug>.rollback.json`，`--rollback` 一键还原）；执行书 `docs/tasks/<slug>-exec.md` 改为编译产物，编译失败 fallback `patch-mode: edit`
- 机器预检 `scripts/review-lint.mjs`：文件集⊆changed-files / 净变更行数 tier 上限（S:30，M:120，L 不查）/ TODO-FIXME-XXX 占位 / 验证命令断言与 timeout 四类检查，JSON 违规清单 + exit code；reviewer 阶段先跑 lint，机器项清零后仅语义四维
- 断点续作 `scripts/flow-status.mjs`：扫描 specs/changes/reports，输出每个活跃 slug 的阶段/已有产物/缺失产物/下一步一行表
- 动态状态注入（`hooks/inject.js`）：`computePhaseHint` 轻量扫项目 docs，按优先级在首轮全文与一行提醒末尾追加一行【当前状态】（待批准/待实现/缺 test-report/缺 review-report/全部合规，含 slug），无 docs 不加
- prospector 只读勘探代理（`agents/prospector.md` + `hooks/gate.js`）：并行读目标文件仅返回锚点表（文件/行号区间/关键行摘录/建议 old 定位点），不做方案不评价；gate 双条件放行（类型名含 prospector 且 prompt 首行 `PROSPECTOR-READONLY`，防伪装）

## [1.7.1] - 2026-11-20

### 新增

- 大改动批量化指引（PATCHES 批量/多段串联验证/勘探并行；禁止拆分多委派）

## [1.7.0] - 2026-11-20

### 新增

- 补丁直改：确定性补丁脚本（PATCHES 四元组+前置/后置断言，失败 exit 1 打印 ±3 行上下文）替代 LLM Edit，worker 一条 Bash 原样执行执行命令，worker 段 <40s；`patch-mode: edit` 备选（定位行号+定向 Read 禁全文件读入+最短唯一锚点）
- gate 新增 Bash 写模式检测：`echo >`/`sed -i`/`tee`/`patch`/`git apply` 写代码文件同样过门禁，堵 Bash 绕过洞；fail-closed：疑似写入即走门禁链，heredoc/`$(...)` 等无法解析目标按疑似写入一律过完整文件门禁校验、放行仅当门禁通过（与 test-guard 同组双挂不互扰）

## [1.6.0] - 2026-11-17

### 新增

- 委派单轮三步：执行书落盘+机械应用+验证一轮完成（S/M/L 通用）
- S 级快审瘦身：不复跑测试，静态 diff+清单符合度+tier 合规+断言强度抽查
- 冒烟与快审并行；文档类委派 docs/ 路径误拦修复（边界安全正则）

## [1.5.1] - 2026-11-16

### 新增

- 执行书模式：主会话勘探并产出文本级 old→new 执行计划，code-worker 零思考机械执行（三禁止/不匹配即停报）；编码委派硬门禁；验收类委派自动豁免；reviewer 新增执行书符合度维度

## [1.5.0] - 2026-11-16

- 首次引入执行书门禁（1.5.1 完善豁免与加固）

## [1.4.0] - 2026-11-16

### 新增

- 变更分级路由：S 快速通道（单问确认+变更单+快审）/ M 精简四步 / L 全量 SOP；5 连 S 提醒；门禁加固（tier 校验/白名单收紧/正则锚定）

## [1.3.0] - 2026-11-16

### 新增

- 量化验收自动闭环（5 轮/10 分钟预算）；调研∥访谈、审查∥量化闭环；三类 spec 模板（cli/web-ui/lvgl）

## [1.2.0] - 2026-11-16

### 新增

- 注入闩锁（每轮注入省 ~90%）；Reviewer diff 优先；SKILL 分层瘦身（251→77 行）

## [1.1.1] - 2026-11-16 / [1.1.0] - 2026-11-16

### 新增

- 独立 Reviewer 代码审查机制与第五把钥匙（review-report.json）；1.1.1 放宽为 pass-with-issues 经用户确认放行

## [1.0.0] - 2026-11-13

### 首个正式版

- 五把硬钥匙雏形（status/wireframe/ui-report/test-report）、三重门禁钩子、七阶段 SOP、测试预算纪律、量化验收器（Web/LVGL）、内置执行代理、GitHub/Gitee 双平台分发
