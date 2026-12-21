# 项目技能（Skill）

本页速查 dreamulator 的项目技能。技能按 Agent Skills 开放格式写在 `.agents/skills/<技能名>/SKILL.md`，
Codex 直接读取这里；Claude Code 读取由 `scripts/dev/sync_agent_skills.py` 生成的 `.claude/skills/` 副本。
Claude Code 以 `/技能名 参数` 触发，Codex 以 `$技能名 参数` 触发或在任务描述匹配时自动选用；下文示例使用 Claude Code 的写法。
技能文件本身是完整指令（角色、工作流与维度清单），本页只给触发方式、典型用法、依赖与产出。修改技能时编辑 `.agents/skills/`，再运行同步脚本。

## 技能列表

| 技能 | 用途 | 触发示例 |
|---|---|---|
| `/grill-world` | 拷问世界设定（设定 vs 引擎派生事实 vs 理论），跨层找矛盾并产出决策记录 | `/grill-world demo civilizations` |
| `/read-map` | 视觉 + 数据双路交叉校验读取地图图层，抽取海陆/气候/生态/文明结构 | `/read-map demo` |
| `/narrate` | 生成世界口语化描述 | `/narrate earth --branch pangea` |
| `/audit-doc` | 审计文档↔代码一致性（引用、命令、API、配置、界面与三端能力），按管线、提案或全量范围产出清单并记入 `docs/design/audit/` | `/audit-doc geological-pipeline` 或 `/audit-doc 全量` |
| `/diagnose-climate` | 诊断气候引擎结果异常（Köppen 群系偏多/偏少、区域降水/温度异常），区分 Earth vs 架空世界，第一性定位根因 | `/diagnose-climate earth/climate-dev` |

---

## /grill-world — 世界设定拷问

**守护轴（harness）的交互式入口**（设计见 [harness.md](../design/proposals/methodology/harness.md) §9、§14）。

- **触发**：`/grill-world <world> [layer] [质疑]`
- **依赖**（守护轴内核，均已落地）：
  - 取证入口 `guard/critique.py::gather_facts(world_dir, branch)` —— 一次拿全
    `{fact_context, queries, dimensions}`（answerer 只许从这里取证，防幻觉）
  - 事实上下文 `guard/facts.py::build_fact_context`（实体目录 + 各层 derived summary）
  - 天空几何 `engine/sky_geometry.py`（视直径/天空位置/凌掩/Hill 球/视亮度/潮汐）
  - 空间查询 `map/query.py::cell_facts`（koppen/驯化潜力/离岸距离）
  - 查询注册表 `query_registry.list_queries()`（8 个原语 JSON Schema = function-calling tools）
- **工作流**：①捕获 → ②取证 → ③拷问（逐维）→ ④判定（矛盾清单）→ ⑤处置 → ⑥发布 → ⑦入库
- **产出**：矛盾清单 + 决策记录 `data/worlds/<world>/design-notes/00NN-<slug>.md`
  （ADR：`status` / `checked_against` / 结论），由 `guard check` 后续自动过期检测。

> griller/answerer 的**子代理互审**（Workflow 多代理）需用户显式授权才启用；
> 当前 `/grill-world` 是单代理逐维循环，事实库已就绪。

## /read-map — 地图结构双路抽取

**视觉路**（形状/拓扑/位置）+ **数据路**（面积/占比/连通性）交叉校验。单一来源原则：
数值以 `cvt_mesh.msgpack.gz` 为准，视觉只用于定性。

- **触发**：`/read-map <world> [--planet <id>]`
- **依赖**：带视觉能力的模型（纯文本模型读图返回 `[Unsupported Image]`，需先 `/model` 切换）
- **流程**：投影换算（等距圆柱）→ 视觉路（定性）→ 数据路（定量）→ 交叉校验落笔
- **产出**：实测值写入设定文档（只写当前设定）；视觉与数据冲突 → 以数据为准；
  数据与设定冲突 → 决策记录（不静默改设定）

## /narrate — 世界口语化描述

调用 `dreamulator narrate` 后端（Claude API），生成世界描述。

- **触发**：`/narrate <world> [--branch <b>] [--model <m>]`
- **依赖**：`uv sync --extra narrate`（首次）+ Anthropic API key
- **产出**：口语化世界描述（直接展示，不加额外解释）

## /audit-doc — 文档↔代码一致性审计

文档是否忠实反映当前代码的审计入口，分管线、提案与全量对外文档三档范围。管线技术参考与
用法指南的 file:line 引用和反引号符号严格校验；提案、根目录总览、知识库、世界构建、UCC、
包文档与技能说明的文件与行号严格、未实现或外部符号只作咨询。除引用外还核对命令与选项、
API 端点与字段、配置键与默认值、界面路由与按钮、静态/API/CLI 能力、教程步骤与锚点；
静态能力矩阵需要逐行核对。代码与界面中的 `docs/...md` 路径、Markdown 链接与锚点由同一组
检查器覆盖。

- **触发**：`/audit-doc <文档名或层级>`，或全量审计 `/audit-doc 全量`
- **依赖**：统一入口 `check_docs.py`（串联 `check_doc_refs.py`、`check_code_doc_paths.py`、
  `check_markdown_links.py` 与变更卫生；pre-push 只 gate main，CI 在 PR 上运行同一组）
- **产出**：`docs/design/audit/waveN-<slug>.md` 快照（发现表含编号、范围、类型、位置、当前
  事实与证据、fixed/planned/OPEN 处置与验证命令）；修复后重跑检查器确认归零，并把新波次登记
  到 `docs/design/audit-plan.md`。发版前与重大 UI/API 变更后执行一次全量审计。

## /diagnose-climate — 气候引擎诊断

气候引擎输出异常的七步诊断流（问题定义 → 复现定位 → 第一性根因 → 交叉验证 →
竞品/论文参照 → 修复 → 记录），区分 Earth（纯引擎问题）与架空世界（引擎 + 超参分解）。

- **触发**：`/diagnose-climate <world>[/<branch>]`
- **依赖**：`scripts/climate/diagnose_*.py` 诊断脚本群 + `validate_climate.py` +
  `map/query.py::cell_facts`
- **产出**：根因诊断 + 修复方案；修复须过演示世界回归（同物理原则）
