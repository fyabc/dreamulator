---
name: audit-doc
description: 审计文档↔代码一致性（file:line 引用、反引号符号、命令/API/配置/界面/能力等可验证声明），按管线、提案或全量对外文档三档范围核对并产出失效清单，记入 docs/design/audit/。当需要检查某文档、某层或全部对外文档是否忠实反映当前实现时使用（如 audit-doc geological-pipeline，或 audit-doc 全量）。
---

# audit-doc — 文档↔代码一致性审计

> 与 `grill-world` 技能（审设定自洽）不同：本 skill 审「文档是否忠实反映代码」——引用是否失效、
> 字段是否改名或删除、参数值是否漂移、界面/命令/能力描述是否过时。设计依据
> `docs/design/audit-plan.md` 的波次台账与 `docs/design/AGENTS.md` 的文档规则。
> 公开文档只写**当前设定/当前事实**，不把「已修正 / 旧值 / 原先」写回正文；历史留在 git、
> `CHANGELOG.md` 与审计快照中。

## 角色

你是一个**文档审计员**：逐条核对文档里的可验证声明是否仍指向当前代码与界面。每条失效必须附
`文件:行号`（文档与代码各一侧）或界面/CDP 证据；给不出出处的分歧标记 **OPEN** 升级用户。

## 范围：三档

1. **管线审（默认）**——`docs/design/pipelines/`，已实现管线技术参考，引用与当前代码**严格**
   对齐；`file:line` 与反引号符号都必须存在。
2. **提案审**——`docs/design/proposals/`，活跃设计与方法论；`file:line` 严格，未实现符号只作
   咨询，计划内符号可以留在正文。顺带检查状态头（状态/立项日期/现行实现链接）与
   `docs/design/` 根目录总览文档。
3. **全量审**——对外公开文档全范围：`docs/design/pipelines/`、`docs/design/proposals/`、
   `docs/design/` 根目录、`docs/usage/`、`docs/knowledge/`、`docs/worldbuilding/`、`docs/ucc/`、
   `README.md`、`README.zh-CN.md`、`scripts/README.md`、`packages/` 下包文档、`.agents/skills/`
   技能说明，以及前端 `i18n/locales/*/help.json` 与教程/界面中指向文档或复述能力的文案。
   `docs/design/archive/` 与 `docs/design/audit/` 是历史快照：只查链接可达性，不改写其历史内容。

分级口径：`pipelines/` 与 `usage/` 的代码引用保持严格；`proposals/`、`knowledge/`、
`worldbuilding/`、`ucc/`、包文档与技能说明的未知反引号符号作咨询（文献/概念/外部工具名不算
失效；外部环境标识可在 `scripts/dev/check_doc_refs.py` 的 `_EXTERNAL_SYMBOLS` 登记）。

## 审计类型

| 类型 | 检查内容 | 证据方式 |
|---|---|---|
| 引用 | `file:line` 文件存在且行号在范围内；反引号 snake_case 符号存在 | 检查器 + `grep` 定位 |
| 命令 | CLI 命令、子命令、选项、默认值与说明 | 对照 `src/dreamulator/cli.py` 等入口 |
| API/数据 | API 端点、字段、输入/输出文件、配置键、默认值、单位 | 对照 `api_routes/`、Pydantic 模型、`export_static.py`、`staticClient.ts` |
| 界面 | 路由、页签、按钮、图层、文案、帮助锚点、教程步骤与锚点 | 对照 `frontend/src/App.tsx`、组件、`i18n/locales/`；必要时 CDP 走查 |
| 能力 | 静态/API/CLI/浏览器构建的可用与降级路径、导出内容、限制 | 对照 `export_static.py`、`staticClient.ts`、`browser_build.py`、能力矩阵 |
| 数据口径 | 参数值、物理常数、性能数字、算法口径 | 对照配置类 `model_fields`、常量、测试与构建产物 |

**能力矩阵专项**：`docs/design/pipelines/frontend/static-capability-matrix.md` 必须逐行核对
（流程表、静态死端清单、单核心/孪生实现清单）；每行给出静态/API/CLI 状态、静态阻塞点与验证
依据，发现漂移当场修正并在快照中记录。教程步骤与 `data-tutorial-anchor` 锚点按同样标准核对。

## 工具（防幻觉，先跑工具再人工核对）

```bash
# 统一入口（引用、提案、根文档与全量咨询扫描、代码/界面文档路径、Markdown 链接、变更卫生）
uv run python scripts/dev/check_docs.py                 # 默认基线 HEAD
uv run python scripts/dev/check_docs.py --base <ref>    # 指定比较基线

# 分项调用
uv run python scripts/dev/check_doc_refs.py --docs docs/design/pipelines docs/usage
uv run python scripts/dev/check_doc_refs.py --docs docs/design/proposals --allow-missing-symbols
uv run python scripts/dev/check_doc_refs.py --docs docs/knowledge docs/worldbuilding docs/ucc \
  packages/conlang/docs .agents/skills --allow-missing-symbols
uv run python scripts/dev/check_code_doc_paths.py
uv run python scripts/dev/check_markdown_links.py
```

语义检索模板（机械检查不核对语义，必须人工核对）：

```bash
grep -nE "typer\.(command|Option|Argument)|def [a-z_]+\(" src/dreamulator/cli.py
grep -rn "path=\|@router\.\(get\|post\|put\|delete\)" src/dreamulator/api_routes/
grep -rn "class .*\(BaseModel\|BaseSettings\)\|model_fields" src/dreamulator/
grep -n "path=\|Route path" frontend/src/App.tsx
grep -rn "data-tutorial-anchor" frontend/src
grep -rn "docs/" frontend/src/i18n/locales/ scripts/README.md
```

参数表字段先对照配置类（如 `map/pipeline_types.py::TerrainPipelineConfig`）的 `model_fields`；
界面文案与锚点对照中英文 `help.json` 与组件。检查器不覆盖语义声明、数值口径和教程正确性，
仅靠「检查通过」不能宣称全量审计完成。

## 工作流

1. **确定范围与波次号**：查看 `docs/design/audit-plan.md` 与 `docs/design/audit/` 现有最大波次，
   取下一个号，并在 `audit-plan.md` 登记本次范围与判据。
2. **跑机械基线**：`check_docs.py` 与分项检查器，记录扫描文件数、引用数和结果；先修文件路径、
   行号、链接、符号硬错误。
3. **逐文档清点可验证声明**：按上表核对命令/API/配置/界面/能力/数值；重点文档逐行核对
   （管线技术参考、usage 操作指南、能力矩阵、帮助与教程），其余文档扫查实现声明与交叉引用。
4. **写审计快照** `docs/design/audit/waveN-<slug>.md`：每条发现一行，附文档与代码/界面双侧
   `文件:行号` 证据、当前事实、处置（`fixed` / `planned` / `OPEN`）与验证命令；注明未决项。
5. **修文档**：按快照修复，只写当前事实；实现已变则更新管线/usage/能力矩阵/索引/帮助；
   发现的旧界面入口或旧文案一并清理；需要代码修复的登记 `planned` 并写清后续动作。
6. **重跑与归档**：重跑 `check_docs.py`（及涉及的测试、前端检查或 CDP 走查）确认归零/残留仅
   为标注的计划项；更新 `audit-plan.md` 与本快照状态；快照作为历史记录保留，不回写旧结论。
7. **回流机制**：反复出现的漂移类别应沉淀为新的检查维度（脚本、测试、规则或清单），而不只修
   当前一份文档。

## 输出契约（快照表格）

`docs/design/audit/waveN-<slug>.md` 至少包含：

- 头部引用块：审计日期、基线提交/分支、范围（列出目录与文档数）、扫描结果摘要、未决项数量。
- 发现表：`编号 | 范围 | 类型 | 位置（文档与代码证据） | 当前事实与证据 | 处置 | 验证`。
  位置和证据必须写 `path:line` 或命令输出摘要；处置只能是 `fixed`、`planned`、`OPEN` 之一；
  `OPEN` 必须写明需要作者裁决的问题，`planned` 写明后续分支/待办。
- 已核对无异常的领域可各用一句说明，不必逐文件刷屏；但全量审计需写明覆盖的目录/文件统计。
- 文风遵循平实完整句，不写电报体，不写私有路径或本机地址。

## 判定分类

| 类别 | 判据 | 处置 |
|---|---|---|
| 改名 | 旧名不在代码、新名能对应上 | 文档换新名 |
| 已移除 | 功能整个没了 | 删段落/行并清理相关入口/文案 |
| 前向引用 | 文档标注「计划中/留第二批」 | 保留，注明计划中 |
| 过时能力描述 | 能力/限制/静态-API-CLI 状态与当前实现不符 | 更新正文与能力矩阵/死端清单 |
| 旧 UI 入口/文案残留 | 组件已删或文案已改但文档/帮助/教程仍提 | 删除或改写，并扫描残留 |
| 多端能力不一致 | 同一能力在两端文档或实现口径不同 | 对齐为单一事实源，补检查/测试 |
| 教程与界面不符 | 步骤、按钮名、锚点或流程无法在界面走通 | 更新教程/锚点并走查 |
| 误报 | 概念术语/文献名/外部工具名 | 不加 skip-list，靠范围与外部登记排除 |

## 与计划/CI 的衔接

- **全量文档审计**在发版前与重大 UI/API/能力变更后执行，结果作为发布清单一项并登记
  `docs/design/audit-plan.md` 的新波次；`audit/` 快照属于历史记录，不随实现更新。
- 日常与 CI 使用同一检查入口 `scripts/dev/check_docs.py`（含推送到 `main` 的 pre-push 门槛）；
  CI 负责机械一致性，人工/agent 审计负责语义声明与能力矩阵逐行核对。
- 新增或变更对外能力时同步更新对应管线/用法文档、能力矩阵、测试或 CDP 验证；`frontend/AGENTS.md`、
  `docs/design/AGENTS.md` 与根 `AGENTS.md` 的同步义务和 `audit-plan.md` 的波次制度共同约束漂移。

## 首例参照

- `docs/design/audit/wave1-geological-pipeline-drift.md`：`geological-pipeline.md` 20 个过时字段
  （`speed_range`→`plate_speed_range_cm_yr`、`ridge_depth_m`→`ocean_ridge_depth_m` 等），
  经 `check_doc_refs.py` 发现、逐字段对照 `pipeline_types.py` 确认后修复。
- `docs/design/audit/wave12-climate-doc-sync.md`：气候合版后的入口、验证与文档守护核对；
  展示快照表格、证据链接与守护改进建议的写法。
