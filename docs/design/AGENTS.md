# 架构设计文档

本目录存放面向开发者的架构与设计文档。操作类指南见 [`../usage/`](../usage)。

## 目录结构

```
design/
├── architecture.md, data-model.md, roadmap.md, competitor-analysis.md,
│   audit-plan.md, profiling.md, performance-optimizations.md,
│   web-gcm-and-frontend.md, frontend-3d-viewer.md
├── pipelines/     # 已实现管线的技术参考，按学科分组
├── proposals/     # 活跃设计、候选与已否证方向，按学科分组
├── archive/       # 已终止或已被技术参考取代的设计
└── audit/         # 历史审计快照
```

- **根目录**只放跨子系统的总览与规划；单学科细节进入 `pipelines/` 或 `proposals/`。
- **`pipelines/`** 与当前代码对齐：`astronomy/`、`geology/`、`climate/`、`map/`、`ecology/`、`civilization/`、`frontend/`、`methodology/`。世界生成管线总览 `world-generation-pipeline.md` 留在 `pipelines/` 根。
- **`proposals/`** 放已接受未完成、候选与开放问题：同样按学科分组，另有 `media/`、`methodology/`、`content/`。每份必须有状态头；已实现部分只留依据、取舍与指针。
- **`archive/`** 只收终态或完全被取代、且没有独有未实现内容的设计。
- **`audit/`** 保存 `waveN-<slug>.md` 快照；它们记录当时状态，不随实现更新。

## 文档列表

### 根目录

- `architecture.md` — 项目架构：目录结构、模块职责、核心设计概念（层级架构、分支系统、input/derived 分离、可复现性）
- `data-model.md` 世界数据模型区分输入、派生、显示精度、原生档位与分支发布。
- `frontend-3d-viewer.md` — 3D 恒星系可视化器架构（真实比例设计、层级轨道解算、标签去重叠）
- `roadmap.md` — 开发路线图（Phase 状态、优先级、技术债务）
- `competitor-analysis.md` — 竞品分析（护城河定位与参考链接）
- `audit-plan.md` — 审计计划与台账（各波的范围、启动判据与产物索引）
- `web-gcm-and-frontend.md` — 浏览器内 GCM 与前端调研
- `profiling.md` — 性能剖析工作流（build_profile.json、py-spy 火焰图、CI 基准测试、前端 React Profiler、跨版本对比）
- `performance-optimizations.md` — 性能优化记录（基线数据、改动内容、效果对比、待优化清单）

### pipelines/ — 已实现管线技术参考

根目录：

- `world-generation-pipeline.md` — 世界生成管线总览（引擎 DAG、层级映射与数据流）。

`astronomy/`：

- `sky-ephemeris.md` — 天球星历与背景天球：观测者天空查询、自转轴阶梯、升落与快路径、只读端点及已知限制。

`geology/`：

- `geological-pipeline.md` 说明地质构建、地形合成、海平面、湖盆、冰盖和全球高程的导出。
- `grid-tectonics.md` 说明网格板块、地理锚定、构造演化和边界分类。
- `tectonic-landforms.md` 说明球面板块与地体、接触段、地貌合成和来源档案。
- `earth-real-data.md` — 真实地球数据导入（ETOPO1/PB2002/GSHHG/NCEP-GPCP-Beck-SODA 的来源、流程与字段）。

`climate/`：

- `climate-pipeline.md` — 气候层实现架构与参数（EBM、风场、洋流、降水、GCM 球面统计与 TD 消费）。
- `climate-validation.md` — 气候验证设计（数据源清单、指标、多线证据策略）。
- `ourwebeps-code-map.md` 说明独立环流核心的 TypeScript、WebGPU 与验证入口。
- `ourwebeps-precision.md` 说明数值精度、季节验收及已知差异。
- `ourwebeps-validation.md` 汇总干湿基准、组合积分、外部预览复验和分发核对。
- `gcm-weather-pack.md` — GCM 气象图层包（高频瞬时快照、云量分层与云顶、气旋检测与追踪）。
- `orbital-weather-globe.md` — 太空俯瞰星球媒体链（云纹理、气旋模板、大气与 L1 接口）。

`map/`：

- `map-system.md` — 地图子系统（球面网格、高程语义、导入契约、API 与静态一致性）。
- `display-raster.md` — 地表核心：连续通道场与块状高程求值（truth 物化消费）、卫星配色参考公式与浏览器合成器 parity。
- `plate-inference.md` — 全球高程图 → 板块边界概率场与分区；模型、特征与输出契约。
- `region-pack.md` — 区域数据包、局部高度图与 Blender 静帧。
- `region-hydrology.md` 说明逐级验水、联合复算、窗口消费与显式局部预览。
- `terrain-pyramid.md` 说明原生格、覆盖范围、根版、联合版本和只读窗口。
- `terrain-refinement.md` 说明保均值样条、谷网侵蚀和模型细节的逐级采用。
- `terrain-validation.md` 说明全球形态、细化增益、异常和接缝的对照方法。
- `td-refinement-core.md` — TD 细化几何与条件装配单核心：td-core 权属、Node 桥与 parity numpy、矩形各向同性不变量、标定决定与 manifest 单源。
- `seamless-explorer.md` — 无缝探索器（CesiumJS 连续尺度渲染）：自定义高程与影像 provider、探索器瓦片 worker 与细化窗、四域相机与命令飞行、地面内容与真实天空、位置信息栏、跨尺度交接与静态限制。
- `voxel-contract.md` — 体素化契约：共享配方、voxel-core 与 numpy 对偶、VXC1 格式，以及命令行 Minecraft 导出的多端边界。
- `minecraft-export.md` — MC 存档导出：仓库下游消费者、水文/气候群系通道、溯源护照与格式兼容。
- `canvas-chain.md` — 全球画布链（连续地质来源、气候反馈、覆冰、两档高清图与外存水文）。
- `canvas-acceptance.md` — 画布链分项验收清单。

`ecology/`：

- `ecology-pipeline.md` — 生态层（海陆判据、Whittaker 群系、Miami NPP、可驯化标签、土纲与生物地理分区）。

`civilization/`：

- `civilization-pipeline.md` — 文明层（宜居/农业分类与评分、湖滨修正、摇篮候选）。

`frontend/`：

- `browser-playground.md` — 浏览器气候实验台（运行时、规则网格、温度内核、输入限制与验收）。
- `world-project-reader.md` 说明只读工程预览的目录、备份、空间索引和投影边界。
- `static-capability-manifest.json` — 三端能力矩阵的机器可读单一来源，记录界面表面、来源文件、静态证据、测试与静态客户端方法。
- `static-capability-matrix.md` — 三端能力矩阵、静态死端清单与单核心/孪生实现清单（多端一致性原则的事实附表）。

`methodology/`：

- `guard-ledger.md` — 守护轴的三层检查、接受基线、退出码、分支隔离与台账状态。

### proposals/ — 活跃设计与方法论

`astronomy/`：

- `sky-ephemeris.md` — 事件搜索、N 体与地形地平线等未实现路线；已实现部分见管线。

`geology/`：

- `geology-layer-improvement.md` — 板块运动相干化、裂谷半地堑、边界几何与 geography 协调的设计依据；实现见地质管线。
- `geological-timeline.md` — 地质时间轴：大陆块运动与带约束的整段历史求解；G1/G2/快照/共轭拟合已实现。
- `history-contract.md` — 历史契约：地形合成读取的板块历史量与一致性校验。
- `island-catalog.md` — 亚格子岛屿目录：热点链、热管火山省、岛弧与海山；环礁与画布盖印未实施。
- `orogen-topography.md` — 造山带格子平均语义：设计理由、移交项与已否证方向。
- `terrain-morphology-gap.md` 区分大陆、陆缘、岛弧、内陆、深海与山系的形态问题。
- `terrain-grid-independence.md` 定义不依赖模拟网格生成地面的边界和验收。
- `evolution-mode.md` — 演化模式：以 geography 为演化目标反向规划历史，再正向模拟出当前状态。
- `plate-evolution-stability.md` — 76 Myr 板块演化稳定性：面积账本、边界网络、裂解/合并与微板块寿命的改造方案（草案）。

`climate/`：

- `eps-core.md` 说明独立 T21 核心规格与原生对照口径。
- `climate-layer-improvement.md` — 参数化气候引擎的残余、候选与已否证方向；§7 是残余登记处。
- `climate-engine-round.md` — 气候迭代的收口结论与路线判决。
- `climate-gcm-plan.md` — 全动力学 GCM 的远期备选。
- `climate-steady-coupling.md` — DAG 单步稳态耦合的远期提案。
- `column-radiation-field.md` — 柱辐射场的云顶输入限制与候选。
- `seasonal-heat-capacity-closure.md` — 季节热容量闭合的适用边界与候选。
- `surface-wind-from-pressure.md` — 由气压场推地面风：已实现绝对气压场，背景风替换未通过检验。

`map/`：

- `terrain-truth-model.md` 区分全球根高程、区域采用和显式编辑。
- `multiscale-terrain.md` 说明逐级地形、水体约束和多端共用版本的设计。
- `explorer-astronomy-link.md` — 探索器与天文层联动：真实天空、时间流逝、方案 B1/B2 交接与共享时间等未实现设计。
- `explorer-ground-content.md` — 探索器地面自然地形内容：生境规则、风摆、多方位贴图等剩余设计与已否证方向。
- `explorer-tiling.md` — 探索器瓦片化与静态经济性：瓦片级缓存、静态细层托管、TD 瓦片对接与剩余分期。
- `canvas-conditioning-structure.md` — 画布条件场的构造结构需求与采用范围。
- `canvas-glacial-landforms.md` — 画布覆冰与冰川地貌。
- `canvas-erosion-deposition.md` — 画布二次侵蚀、沉积与溢口切穿。
- `water-body-levels.md` — 水体分区水位、湖泊状态与下游消费。
- `gaea-refinement.md` — Gaea 局部精细化（未实现）。

`ecology/`：

- `ecology-layer.md` — P1–P3 的物种、谱系与食物网设计；P0/P1a 见生态管线。

`civilization/`：

- `civilization-layer.md` — 文明层事件溯源与状态机的 Phase 3C 设计。
- `city-generation.md` — 城市生成：摇篮候选到聚落与街区的总提案、约束与验收。
- `city-blocks.md` — 城市街区生成：一期实现边界、后续分期（API/前端/湖泊面/模板/MC）与开放问题。

`frontend/`：

- `frontend-entry.md` — 前端入口、用户旅程、精度拉条与分阶段验收的统一提案。
- `development-workbench.md` — 正式结果与开发结果、构建计划与地图内构建。
- `parameter-ownership.md` — 参数归属、输入投影、参数实验台与数据漂移防护。
- `browser-playground.md` — 完整浏览器计算与资源产品化的候选。
- `ai-cli-commands.md` — AI CLI 命令组设计。

`media/`：

- `blender-render-pipeline.md` — Blender 高清渲染链的定位与未实现路线；区域静帧见区域包。
- `media-video-toolkit.md` — 程序化视频制作工具库的设计。

`methodology/`：

- `vision.md` — 项目长期愿景与设计哲学。
- `harness.md` — 守护轴总纲：校验、审计与设定维护。
- `layer-control-model.md` — 层级控制模型：约束/引擎/校验/覆写与逐层设计。
- `moltke-engine.md` — 独立实体引擎设计概要。
- `competitive-strategy.md` — 竞争定位、分辨率阶梯与展示渲染顺序。

`content/`：

- `language-phylogeny.md` — 语言谱系推演设计。
- `myth-strata.md` — 神话层积与母题变异设计。

### archive/ — 已归档设计

- `browser-local-3d.md` — 浏览器局地 3D 体素视图立项提案（2026-12-20 归档，已被无缝探索器继任）。
- `python-ebm.md` 记录已退役的 Python 气候求解器及保存结果的历史口径。
- `moist-static-energy-convergence.md` — 湿静力能辐合闭合的阶段 0 终止说明（已否证终止，2026-11-30 归档）。

### audit/ — 审计快照

- `wave1-binary-format-review.md` — 前端二进制化前的数据结构与 Worker 边界评审。
- `wave1-doc-number-conflicts.md` — 文档数值声明与代码/配置的一致性扫描。
- `wave1-geological-pipeline-drift.md` — 地质管线文档与实现的漂移清单。
- `wave1-i18n-residual.md` — 组件硬编码中文扫描。
- `wave1-parameter-inventory.md` — 引擎配置字段的自由参数清点。
- `wave1-static-export-sync.md` — 静态导出三件套与 API 端点的差异清单。
- `wave3-architecture.md` — Phase 3B 前的架构审计。
- `wave4-repo-health.md` — 全库体检与文档组织诊断。
- `wave6-gcm-ebm-crosscheck.md` — GCM 与 EBM 交叉核查。
- `wave7-proposal-hygiene.md` — 设计提案公开整洁度。
- `wave8-ridge-canvas-acceptance.md` — 洋脊与画布验收范围。
- `wave9-canvas-seam-readiness.md` — 跨画布接缝的产品与阶段来源。
- `wave10-canvas-seam-products.md` — 接缝输入准备与工具判定。
- `wave11-docs-audit.md` — 文档目录重组、链接与引用检查、提案状态收口。
- `wave12-climate-doc-sync.md` — 气候合版后的入口说明、验证记录和文档守护核对。
- `wave13-full-docs-audit.md` — 全量对外文档语义审计：多端能力、界面文案、命令/API/配置与知识库实现引用。

## 写作原则

- **设计决策原则（硬门槛）**：每个方案/引擎决策都要有「物理第一性」（从物理推导）、「地球真实参考」
  （观测数据）或「业界成熟方案」（论文/源码）三者至少其一的支撑；同物理（所有世界同一套引擎，
  只差输入参数）；第一性 > 启发式（不接受「为让结果像一点」的裸调）。与根 `../../AGENTS.md` 的
  「引擎设计纪律」「竞品参照」同源。
- 本目录文档回答"为什么这样设计 / 如何实现"；`../usage/` 回答"如何使用"
- `pipelines/` 放已实现技术参考，严格与代码对齐；`proposals/` 放活跃设计与方法论；`archive/` 与
  `audit/` 是历史快照。完整判据见下节。
- 引入新设计模式时同步更新 `../worldbuilding/design_patterns.md`；引入新学科知识时同步 `../knowledge/<discipline>/`
- 路线图或架构变更时更新 `roadmap.md` 与 `architecture.md`


## 任务文档分工（收集 → 执行 → 战略 → 设计 → 归档）

任务/计划/设计类文档按时间尺度与生命周期分五层，信息单向流动。**单一事实源**：每个条目的
完整定义只住一处，其余层只持有指针，不复述内容（防双写漂移）。

| 层 | 文件 | 入库 | 记什么 | 不记什么 |
|------|------|:--:|--------|---------|
| 收集箱 | 本机私有收集箱文件（gitignored） | ✗ | 开发中闪现的原始想法，append-only | 不排序不细化；**条目全部落入执行层后即清空（总量优先）** |
| 执行台 | 本机私有执行台文件（gitignored） | ✗ | 本周执行顺序、分支/构建状态快照、教训一行、进行中项指针 | 不复述 roadmap/proposal 条目；已完成项删掉换一行 ✅ 指针 |
| 战略图 | `roadmap.md` | ✓ | Phase 状态机、P0–P3 待办表（每格 ≤2 行 = 一句话摘要 + 指针）、技术债登记表 | 不记每日进度、不堆积已完成项、条目不写成段落 |
| 设计文档 | `proposals/`（活跃设计+方法论）、`pipelines/`（已实现技术参考）、`archive/`（已终止设计） | ✓ | 物理第一性推理 + 文献 + **当前**方案 + 已否证方向各一行 | **不堆积实验记录**（敏感性扫描/正负结果数值）；不记优先级/技术债（roadmap 的事）、不记每日进度（today 的事）；不写「已修正/旧值」叙事 |
| 归档层 | `CHANGELOG.md`、各世界 `design-notes/`、git | ✓ | 已完成工作与最终决策的全部细节 | — |

**分诊规则**（收集箱 → 其他层，开/收工时扫一眼）：当场可做 → 执行台待办；
方向性/功能提案 → roadmap 一行（需展开则写 `proposals/`）；纯知识 → `../knowledge/`；
无价值 → 删。roadmap.md 回答「接下来几个月做什么、为什么是这个顺序」，月更频率；
每日待办只写执行台文件，不进 roadmap。

**proposal 生命周期**（「活的但稳定」的设计文档，非工作日志、非一次性总结）：
立项（物理+方案）→ 迭代执行（**方案变更才动**，实验记录进 git/CHANGELOG）→ 完成后
「已实现」技术参考移到 `pipelines/`，proposal 只留「为什么」+「已否证方向」。
**完成态流向**：普适物理机制 → `../knowledge/`；已实现管线细节 → `pipelines/`；
完成结果一行 → `CHANGELOG` + git commit；proposal 里的方案段 → 删，留「✅ 已实现 → 指针」；
负结果 → proposal 留「已否证」一行（防重试），细节进 git。

**状态头模板**（放在文首，立项日期与更新历史只写在这一块）：

```markdown
> 状态：草案 | 已接受 | 部分实现 | 已实现 | 已否证终止；立项日期：YYYY-MM-DD。
> 现行实现：[管线文档](...)（没有则写「—」）；未实现：§N / 开放问题。
> 更新历史：
> - YYYY-MM-DD：……
```

部分实现的文档必须在状态行指出拥有现行实现的管线段。没有确切日期的长期文档写已知月份或
「长期文档，无单独立项日期」，不编造日期。

**归档判据**（同时满足才放进 `archive/`）：状态是终态（已否证终止）、完全实现或完全被取代；
没有独有未实现项；实现事实已进入 `pipelines/`、`../knowledge/` 或 `../usage/`；入链可以指向
归档位置或后继文档；没有待清理的私有信息与历史叙述。归档文档保留原状态头，加归档日期。

**proposal 是公开文本，入库前过三条判据**：

1. **只写结论**：方案、物理依据、验收指标与已否证方向各一行入库；逐轮试验数字、调参过程、
   带日期的诊断小节不入库，它们住 git、`CHANGELOG.md` 与私有实验目录。
2. **不写私有信息**：不出现私有目录路径与本地数据缓存路径（改写为「复现脚本另存」），
   不出现机器分工与开发机硬件（需要保留的性能数字只写配置，不写是谁的机器）。
3. **有状态头**：文首写明状态与立项日期；历史只留在文首「更新历史」块。

单一世界的定稿裁决属于该世界的 `design-notes/`，不放 `proposals/`。

## 文档↔代码一致性审计

本目录按实现状态分四类：`pipelines/`（已实现技术参考）、`proposals/`（活跃设计）、
`archive/` 与 `audit/`（历史快照）、根目录（总览与规划）。**`pipelines/` 与 `docs/usage/`
的引用必须对齐当前代码**；`proposals/` 的未来字段与设计词汇是合法的前向引用，历史目录默认跳过。

- **动笔前找到现行事实源。** 先读目标目录规则和现有索引。更新已有负责文档时，只补本次改变的事实，其他文档使用链接。新增文件前确认现有文档的职责无法容纳。默认算法、开关、参数、数据格式和实现状态先对照入口与相应测试，提交说明写明核对了哪项事实和哪份文档。
- **统一检查入口**为 `uv run python scripts/dev/check_docs.py`。日常检查用 `HEAD`，合版或审阅指定目标时加 `--base <ref>`。入口对 `docs/design/pipelines/` 与 `docs/usage/` 的代码引用做严格检查，对 `docs/design/proposals/`、`docs/design/` 根目录、根 README、`scripts/README.md`、`docs/knowledge/`、`docs/worldbuilding/`、`docs/ucc/`、全部包文档与 `.agents/skills` 技能说明做咨询扫描，并运行代码及界面中的文档路径检查（含 help 双语路径一致性）与 Markdown 链接及锚点检查。它同时核对新增或改动状态头的提案、新加入公开文档的明确本机路径、新增行中的历史措辞，以及文档与 i18n 文案中的废弃界面文案。现行代码引用优先链接文件与函数名，历史取证同时记录对应提交。`uv run python scripts/dev/verify_contracts.py` 在一次调用中同时运行文档检查、能力清单与矩阵、i18n key、参数注册表与静态客户端委托检查；`check_change_impact.py` 对 API 三件套、参数注册表、locale 与删除 UI 文件给出伴随改动提醒。
- **同步义务与全量审计**：新增或变更对外能力（命令、API、静态导出、界面流程、教程步骤）时，必须同步更新对应管线/用法文档、`docs/design/pipelines/frontend/static-capability-manifest.json` 与其生成的能力矩阵 `static-capability-matrix.md`、测试或 CDP 验证；发版前与重大 UI/API 变更后执行一次全量 `audit-doc`，把发现、处置和验证记入新波次快照并登记在 `audit-plan.md`。能力矩阵与教程文案属于对外事实，不允许只改代码不改文档。
- **推送与 CI**使用同一检查入口。用 `bash .githooks/setup.sh` 安装本地入口，可从普通克隆或关联工作树执行。推送到 `main` 时按远端基线检查新增内容。CI 也检查 agent 规则的导入、大小和技能镜像。
- **审计发现**记入 `audit/waveN-<slug>.md`（映射表 + `文件:行号` 证据），修复后重跑检查器
  确认归零。斜杠技能 `/audit-doc` 封装了这条流程。

## 竞品参照：实现/诊断前先调研

`competitor-analysis.md` 记录了各 DAG 层级的对标专业软件和开源项目。
**在实现或修改某个层级的引擎/算法时，以及诊断/攻关某个气候或物理异常时，
都必须先调研相关竞品的实现方案与文献**：

1. **查阅竞品文档** — 找到对应层级（天文/地质/气候/生态/文明）的专业工具列表
2. **搜索论文** — 用 `WebSearch` 检索该工具的发表论文（arXiv、MNRAS、JGR 等），提取关键公式、参数表和验证方法。诊断根因与提修法同样遵循物理第一性：先文献定位机制，再动代码
3. **阅读开源源码**（如果可用）— 用 `WebFetch` 抓取 GitHub 仓库中的核心算法文件。重点关注：
   输入参数和默认值、数值方法和求解器选择、输出数据结构和可视化方式、单元测试中的验证基准
4. **本地引擎资源**（开源 & 闭源）— 决策方案时对照它们的实现：本机克隆的外部项目、
   本机安装的工具；能跑则跑（对照输出），闭源则读文档/数据文件推断其方案

**各层级参照工具速查**：

| 层级 | 优先参照 | 开源 |
|------|---------|:--:|
| 天文 | MESA（恒星演化）、REBOUND（N 体轨道） | ✅ |
| 地质 | GPlates（板块重建）、Landlab（地表过程）、Fastscape（河流侵蚀）、TauDEM（水文路由）、GRASS（连续流线）、Heightcraft（高程插值） | ✅ |
| 气候 | ExoPlaSim（系外行星 GCM）、climlab（Python 气候工具箱）、World Orogen（同类 EBM 验证工装参照，GPL 勿抄码）、web-exoplasim-qol（交互参照） | ✅ |
| 生态 | Madingley Model（通用生态系统）、Biblaridion Alien Biosphere（方法论） | ✅ |
| 文明 | Seshat Databank（历史验证数据）、HANDY（人口-资源 ODE） | ✅ |

**原则**：不在真空中设计算法、也不在真空中诊断问题。每个引擎决策和每个根因判断都要有
**物理第一性**（从物理推导）、**地球真实参考**（观测数据）或**业界成熟方案**
（论文/源码/竞品引擎实现）三者至少其一的支撑。competitor-analysis.md 更新时，本节的速查表也需同步。
