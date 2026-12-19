---
name: dev-sop
description: Spec-driven development gate for ANY new feature or project build request, to be followed BEFORE writing any code or editing any business-logic file. Use whenever the user asks to build, create, implement, add, or develop a new feature, app, tool, script, or service — this skill drives the full spec-driven workflow: requirements clarification interview (AskUserQuestion), web research with sources, an approved spec document under docs/specs/, and TDD implementation with adversarial self-review. This is the mandatory planning gate enforced by the dev-sop PreToolUse hook; it also resolves blocking hooks caused by "no approved spec" and is the right entry point for spec-driven development, requirements clarification, and planning-gate requests.
---

# dev-sop：规格驱动的开发门禁

新功能 / 新项目开发的强制顺序门禁：需求澄清 → 联网调研 → 规格审批 → 任务书 → 执行书 → TDD 实现 → 量化验收 → 独立审查。本文只保留流程骨架与硬规则，**全部实施细则在 `references/stages-detail.md`**（下称"细则"，按节引用）；UI 设计规范见 `references/design-rules.md`，测试纪律见 `references/testing-rules.md`（均位于 dev-sop 插件安装目录）。

## 核心原则

**不做完前置阶段，绝不开始写业务代码。** 门禁由钩子强制：无 approved spec（或 v1.4.0 approved 变更单）时 `hooks/gate.js` 拦截业务文件写入，并拦截未引用 spec/任务书/变更单路径的 Agent 委派；v1.5.0 起编码类委派还须引用执行书 `docs/tasks/<slug>-exec.md`（或变更单路径）或标 `exec-plan: exempt`（仅限非编码任务或用户明确豁免）。

五把硬钥匙（任一步没完成，对应文件写不了、任务结束不了）：

| 钥匙 | 位置 | 解锁 |
| --- | --- | --- |
| `status: approved` | spec frontmatter | 业务代码文件的写入（Write/Edit/ApplyPatch） |
| `wireframe: approved` | spec frontmatter | UI 文件（.html/.css/.vue/.jsx/.tsx 及 LVGL .c 等）的写入 |
| `<slug>.ui-report.json` | docs/specs/ | UI 任务的交付（Stop 钩子校验全部 error=0） |
| `<slug>.test-report.json` | docs/specs/ | 代码任务的交付（Stop 钩子校验 records 全 pass、failed=0） |
| `<slug>.lint-report.json` | docs/specs/ | v1.10.0 机器门禁硬前置（`node scripts/review-lint.mjs <变更单/spec> --out <路径>`，violations=0 才进入审查链；accept 标记不可豁免） |
| `<slug>.review-report.json` | docs/specs/ | M 级变更单 / spec（L）的交付路径之一（Stop 钩子校验 verdict 为 pass 或 pass-with-issues；S 级 lint 干净即结案） |
| `<slug>-accept.md` | docs/specs/ | v1.10.0 用户验收标记结案路径（frontmatter accepted: true / slug / date / quoted 用户原话；M 与 L 适用） |
| `docs/context/` 账本 | 项目根 | v1.11.0 跨会话上下文：新会话首轮注入账本索引（≤1.5KB）、主会话可直写卡片、任务节点落盘、Stop 软门禁拦一次；无该目录的项目行为同 v1.10.3 |
| 任务文件锁 `~/.zcode/hooks/dev-sop-tasklock-*.json` | 用户主目录（按项目路径哈希键控） | v1.13.0 多任务并发：编码委派自动登记声明文件（v1.14.0 起相交仅 overlap 留痕、不打断用户，同文件写入由文件锁排队+写前必读兜底）；≥2 在途时窗口写范围与 git 写型子命令限制（见阶段 0.8） |

## 七阶段流程

### 阶段 0：触发判断与分级路由（v1.4.0）

收到开发需求先分级路由：**S 快速通道**（≤2 文件、净变更<30 行、无新建文件、无接口/依赖/配置变更、不涉 UI/LVGL——单问批准+变更单 `docs/changes/<slug>.md` 免任务书快审）／**M 精简四步**（单项目内功能调整，变更单加长版+单条 test-report）／**L 全量流程**（新功能/新项目/任何 UI 或 LVGL 界面变更/跨模块）；判据不含 UI 文件，涉 UI 一律 ≥M 线框或 L。路由表与 0S/0M 流程：stages-detail.md 第 1 节。用户明确要求"直接改"或仅小修小改（改文案 / typo / 常量）可跳过，项目根 `.dev-sop-skip` 临时解锁门禁；判定不清时优先按本流程处理。**断点续作**：随时 `node scripts/flow-status.mjs` 查各 slug 的阶段/已有产物/缺失产物/下一步（inject 状态判定与 accept-check 门禁谓词保持一致，有跨一致性测试锁定）。缺陷修复类需求先走阶段 0.7 缺陷定位（见 stages-detail）。

### 阶段 0.5：账本读取与交接（v1.11.0）

项目根存在 `docs/context/` 时（首轮注入的【上下文账本】索引即其信号），按索引以最小集 Read 卡片，**禁止一次全读五卡**：ACTIVE.md 命中本任务 → 直接接管其中状态，不重复勘探已记录内容；改造类任务补读 CODEMAP，调试先查 GOTCHAS。任务节点落盘（spec 批准 / 实现完成 / 审查通过 / 踩坑 / 关键决策 / 定稿）由主会话直接写对应卡片（gate 白名单），定稿清账：ACTIVE 清节 → 结论压入 DECISIONS → INDEX 同步。账本缺失且项目有 docs/ → 首次任务批准时按 `references/context-ledger.md` 建账本并回填本任务（历史任务不批量迁移）。细则：stages-detail.md 第 1.5 节。

### 阶段 0.8：多任务并发分发（v1.13.0）

一条消息含多个需求，或会话中已有在途任务时来新需求：主会话先拆**任务表**（每任务一行：slug / tier / 声明文件 / 依赖），独立任务**并行推进**（各自走 S/M/L 通道、阶段可错开；同一条消息可并行委派多个 researcher 调研 / prospector 勘探 / 编码 / 审查）。编码委派登记**任务文件锁**（v1.14.0 起声明文件可相交，仅 overlap 留痕、不打断用户）；**同文件并发写入由钩子自动排队**：文件锁串行（真正同时的写入逐个执行，写完即释放）+ 写前必读校验（文件在他方更新后，写入者必须先 Read 最新内容再动手，杜绝覆盖他人改动的静默损坏；被拦时按理由重读重试即可）。多任务窗口（≥2 编码任务在途，每轮注入【多任务窗口】状态行）内：禁 git commit/stash/reset/checkout/restore/clean；每任务审查 diff 用 `git diff -- <该任务声明文件>`；提交在窗口收窄（在途 ≤1）后按任务 pathspec 串行。主会话只做分发、批准关口（AskUserQuestion 可跨任务合批 ≤4 问）与聚合汇报；调研/勘探/拟稿落盘/编码/审查全部委派。会话结束前所有已分发任务闭环（Stop 一次列出全部未闭环项）。细则：stages-detail.md 第 1.6 节。

### 阶段 1：需求澄清访谈（调研与访谈并行）

用 AskUserQuestion 分至少 2 批（每批≤4问）覆盖六大维度（场景 / 功能清单 / 界面外观与交互 / 非功能 / 边界 / 验收标准），**不许臆测任何未确认的需求**；第一批答复后同轮先发 WebSearch 再发第二批（调研与访谈并行）；访谈后整理结构化需求列表交用户最终确认。关键约束：外观与功能未被描述清楚前不得进入阶段 2。细则：stages-detail.md 第 2 节。

### 阶段 2：联网调研

用 WebSearch/WebFetch 查证成熟案例与交互惯例、技术选型当前最佳实践、官方文档；所有关键结论必须附来源链接，区分文档结论与社区观点，不确定信息标注待验证。细则：stages-detail.md 第 3 节。

### 阶段 3：产出规格文档（用 spec-templates 骨架）

写 `docs/specs/<slug>.md`（frontmatter 必须第 1 行起：status/slug/date/review；批准前必填 `code-files`（纯 UI 任务用 `ui-files`，二者至少其一），纯文档任务写 `code-files: none`）：先按任务类型复制 `references/spec-templates/` 对应模板（cli-tool / web-ui / lvgl）再填充，禁止现编结构；正文五要素：需求规格 / 调研结论与来源 / 技术方案 / 测试计划(TDD) / 验收 checklist；用户批准后 `status: draft` → `status: approved` 解锁代码门禁。细则：stages-detail.md 第 4 节；呈现与批准方式见第 10 节。

### 阶段 3.2：UI 规格（任务涉及界面时必做）

先读 `references/design-rules.md`；spec 补 UI 数据表（屏幕规格/布局策略/组件清单表）+ ASCII 线框图，frontmatter 声明 `ui-files`；线框必须用独立 AskUserQuestion（preview 展示至少 2 个方案）获用户批准后加 `wireframe: approved`，才能解锁 UI 文件门禁（与 status 独立）。细则：stages-detail.md 第 5 节。

### 阶段 3.5：任务书（spec 批准后、委派 code-worker 前必做）

产出 `docs/tasks/<slug>.md`：目标文件清单、期望行为、验收标准、测试要求、**五列验收测试计划表**（验收标准/测试层级/命令/预期输出/预计耗时，表外测试禁止执行）、参考；委派 prompt 必须显式写明任务书与 spec 的相对路径，且不含技术决策类问题。细则：stages-detail.md 第 6 节；表格模板见第 11 节。

### 阶段 3.6：执行书（v1.5.0，委派编码前必做）

主会话勘探后只填**变更表**（change-lite 表格驱动：行号/锚点/旧行数/新内容 + `<NEWFILE>`/`<NL>`/expect_after/验证字段），执行书不再手写——委派 code-worker 单轮：落盘变更单 → `node scripts/compile-change.mjs <变更单> | python -` → 验证命令（执行书=编译产物 `docs/tasks/<slug>-exec.md`，锚点零转录+自动回滚；编译失败 fallback `patch-mode: edit`）；勘探可先委派 prospector 并行取锚点表，主会话基于表填变更表并裁决；编码类委派缺变更单/执行书引用会被 gate 拦截；非编码任务或用户明确豁免时标 `exec-plan: exempt`。细则：stages-detail.md 第 6.5 节。

### 阶段 4：TDD 实现 + 自审（量化验收自动闭环，≤5轮/10min）

先写测试（test 路径在白名单内）确认因功能缺失而失败，再实现到全绿；完成后对抗性自审（逻辑 bug / 性能 / 安全 / 规格符合度），发现问题先修再报；交付前按测试计划表逐条执行并产出 `docs/specs/<slug>.test-report.json`（records 全 pass、failed=0）；UI/LVGL 量化验收按单次委派合同**自动闭环**（≤5轮/10min 硬限、--out 落盘、主会话只复核 JSON，合同见第 5 节）。细则：stages-detail.md 第 7 节。

### 阶段 4.5：分级审查（lint 机器门禁 + 按风险分级审 + 用户验收标记，v1.10.0）

实现完成第一步**先跑机器门禁**：主会话执行 `node scripts/review-lint.mjs <变更单或 spec> --out docs/specs/<slug>.lint-report.json`（变更单任务输出到 `docs/changes/<slug>.lint-report.json`），机器项必须清零（violations=0）。规则按目标分域（v1.10.2）：**变更单**（frontmatter 有 changed-files）跑 fileset/linecap/placeholder/verify + exec-missing/test-cmd-empty/lint-stale；**spec**（只有 code-files/ui-files）只跑 exec-missing/test-cmd-empty/lint-stale。`--out` 为**整体覆盖写**（`{producedBy,slug,generatedAt,violations,warnings}`，每次只反映本次运行；v1.10.3 起含来源戳 `producedBy:"review-lint"`，accept-check 校验，缺失/错误判为"格式过期或不可信"需重跑；旧聚合结构报告同样被判定为需重跑；`lint-stale` 为 warning——报告 `generatedAt` 早于代码改动时提示重跑，重跑一次即清零）。**lint 为硬前置，任何级别、任何签字都不能豁免**——未清零先修机器项，不进 AI 审。Stop 钩子的 block 文案与真实状态一致（v1.10.3）：lint 未清零先报 lint 违规数与重跑命令，lint 已干净则只列 review-report / accept 标记路径。清零后按级别路由：

- **S 级变更单**：lint 干净即结案（reason=lite-reviewed-by-lint，免 AI 审、免 review-report）；主会话可显式要求 reviewer 审查，仅作信息补充。
- **M 级变更单**：委派 reviewer **diff 审查**；或用户在 AskUserQuestion 中确认验收后写 accept 标记结案。reviewer verdict ∈ {pass, pass-with-issues} 即放行（reason=fast-review），pass-with-issues 仍须向用户呈报后定稿。**M 级另须 `docs/changes/<slug>.test-report.json`**（records≥1 全 pass、summary.failed=0；S 级免，accept 标记不豁免）。
- **L 级 spec（新功能/新项目/UI/跨模块/安全相关）**：同一 diff 审查模式（与量化验收闭环同消息并发）；或用户验收后写 accept 标记结案（reason=user-accepted，即上文 full-review / user-accepted 两条路径）。
- **diff 审查与精简委派（v1.12.0，M/L 相同，取代快审/全审两套模式）**：reviewer 只审本次 diff，不跑测试、不起服务、不开浏览器，工具调用预算 ≤12，只报写得出触发条件与错误后果的 P0/P1（风格类不报，P2 ≤3 条）。委派 prompt 只给五项——取 diff 的命令或内联 diff、改动文件清单（新增/修改）、变更单或任务书路径、报告输出路径、至多 3 条一行关注点；正文 ≤1500 字、条目 ≤10（内联 diff 的代码块不计），超限由 gate 拒绝。不得写核对清单、指定命令或要求逐项给实证。

**用户验收标记（accept）规范**：用户在 AskUserQuestion 中明确"验收通过/定稿"后，主会话委派一次秒级写标记（docs 白名单），生成 `docs/specs/<slug>-accept.md`（变更单任务可放 `docs/changes/<slug>-accept.md`，同 slug 任一即可），frontmatter 必须 `accepted: true` + `slug:` + `date:` + `quoted:`（**摘录用户原话**，如"确认定稿 v1.9.0"），正文可空。模板见 `references/spec-templates/accept.md`。标记与 review-report 并存以先满足者为准，不互斥；**accept 不豁免 lint 机器项**。日志记录结案路径四态之一：full-review / fast-review / lite-reviewed-by-lint / user-accepted。细则：stages-detail.md 第 8 节。

## 决策层 / 执行层分离

主会话是决策层（v1.13.0 起 = 分发器 + 批准关口 + 汇报者），只做需求分析、任务拆解（多需求按阶段 0.8 并行分发）、指令下达与结果验收，调研可委派只读 `dev-sop:researcher`；**一切文件编辑**（代码、文档、配置）通过 Agent 工具委派 code-worker 执行，指令必须写明目标文件、期望行为、验收标准，不让其自行技术决策；code-worker 阻塞汇报时主会话须先亲自分析原因再下明确指令，不得只说"继续重试"。白名单路径（`docs/specs/`、`docs/context/` 账本、test 路径、`*.test.*`、`package.json` 等）与委派门禁/文件门禁分工：细则见 stages-detail.md 第 9 节。

## 执行代理

内置 `dev-sop:code-worker`（`agents/code-worker.md`）：禁用思考、只执行不决策、默认继承会话模型；如需专属模型，复制到 `~/.zcode/agents/code-worker.md` 并在 frontmatter 加 `model: <providerId/modelId>` 行，用户级同名定义优先。另内置 `dev-sop:prospector`（`agents/prospector.md`）：只读勘探代理，仅 Read/Grep/Glob 类操作、只返回锚点表（文件/行号区间/关键行摘录/建议 old 定位点），不做方案不评价；委派需双条件（类型名含 prospector 且 prompt 首行 `PROSPECTOR-READONLY`）方可过 gate 放行。v1.13.0 起另内置 `dev-sop:researcher`（`agents/researcher.md`）：只读联网调研代理（仅 WebSearch/WebFetch/Read），按主题清单返回带来源的结构化纪要，不做方案不写文件；委派双条件为类型名含 researcher 且 prompt 首行 `RESEARCHER-READONLY`。详见 stages-detail.md 第 1.6 / 6.5 / 9 节。

## 硬规则

- **呈现与批准**：规格与线框在请求批准前必须把全文完整呈现在回复中（可分节展示并附路径）；批准必须用 AskUserQuestion 选项完成（批准/需修改/放弃），禁止手动输入确认；线框选项必须用 preview 展示 ASCII 图。细则见第 10 节。
- **测试纪律**：单命令≤2 分钟（显式设 ≤120000ms timeout）、整场≤10 分钟、fail-fast 不重跑已绿、迭代只跑受影响测试、禁止后台/监听模式；任务书测试计划表之外的测试禁止执行（`hooks/test-guard.js` 强制）。细则见第 7 节与 `references/testing-rules.md`。
- **独立审查（分级）**：`review: required` 任务先过 lint 机器门禁（`<slug>.lint-report.json` violations=0），再按级别——S 级 lint 干净结案（lite-reviewed-by-lint），M 级与 L 级统一 diff 审查或 accept 标记；verdict 为 pass 或 pass-with-issues（后者经用户确认）方可交付。accept 标记不豁免机器项。细则见第 8 节。
- **多任务窗口（v1.13.0/v1.14.0）**：≥2 编码任务在途时禁 git commit/stash/reset/checkout/restore/clean（防破坏其他任务未提交工作区）；每任务审查 diff 与定稿提交均按该任务声明文件 pathspec；锁查询/释放 `node scripts/task-lock.mjs list / release <slug>`；同文件并发写入自动排队（文件锁串行 + 写前必读校验，被拦按理由重读重试）；拒绝理由钩子双通道送达（stdout JSON + stderr），Stop 聚合列出全部未闭环项。细则见第 1.6 节。
- **委派红线（v1.15.0）**：分析/决策不得外包——主会话亲自完成分析、排查、定位、方案设计、技术选型与裁决；只读勘探/联网调研/独立审查分别委派 `dev-sop:prospector`/`dev-sop:researcher`/`dev-sop:reviewer`；禁止把分析/排查/设计方案/自行判断/开放式修复交给禁用思考的 code-worker；code-worker 只接收执行书/变更单（精确 old→new 或补丁脚本）或纯文档逐字转录，代码文件委派不得使用 `exec-plan: exempt`（gate 硬拒），UI 量化验收自动闭环（ui-report.json + 量化脚本 + 直至 error=0）白名单除外；委派被拒按理由修正，不得换说法绕过；worker 只对任务要求的内容负责，完成后仅做任务范围内的初步检查并汇报；主会话不得把复杂或需要决策判断的内容和行为交给 code-worker。
- **冲突处理**：门禁拦截与流程要求冲突（如死锁）时，如实报告冲突详情并等待指示，禁止把"跳过流程"作为推荐选项；`.dev-sop-skip` 仅在用户明确要求时创建。

## 被门禁拦截时

- 收到"没有已批准的规格文档"→ 回到阶段 1 推进；用户明确要求跳过时提示创建 `.dev-sop-skip`（完成后删除恢复门禁）。
- 收到"委派任务前请先走 /spec 流程"→ prompt 补引 `docs/specs/*.md`、`docs/tasks/*.md` 或 `docs/changes/*.md` 路径后重新委派。
- 排查门禁误拦/未触发：看执行日志 `~/.zcode/hooks/dev-sop.log`（UserPromptSubmit 注入 v1.2.0 起 decision=inject-full/inject-reminder/inject/pass）。细则：stages-detail.md 第 12 节。
