# 架构设计文档

本目录存放面向开发者的架构与设计文档。操作类指南见 [`../usage/`](../usage/)。

## 目录结构

- **根目录** — 总览、路线图、竞品分析、审计计划
- [`pipelines/`](pipelines/) — **已实现管线技术参考**（`scripts/dev/check_doc_refs.py` 的审计对象）
- [`proposals/`](proposals/) — **设计提案 + 方法论**（未来子系统、未实现）
- [`audit/`](audit/) — 审计结果。[wave10](audit/wave10-canvas-seam-products.md)核查接缝输入准备与工具判定；[wave9](audit/wave9-canvas-seam-readiness.md)核查跨画布接缝的产品与阶段来源；[wave8](audit/wave8-ridge-canvas-acceptance.md)核查洋脊现状和画布验收范围；[wave7](audit/wave7-proposal-hygiene.md)检查设计提案的公开整洁度。

## 文档列表

### 根目录

- `architecture.md` — 项目架构：目录结构、模块职责、核心设计概念（层级架构、分支系统、input/derived 分离、可复现性）
- `data-model.md` — 世界数据模型入口：四层目录、`world.yaml`/`layers/`/`maps/` 三种职责、地图产物、L0–L3 分辨率阶梯、权威与派生、过期判断、分支与发布；当前仍以网格为高程权威，高精度 truth 方案指向提案
- `frontend-3d-viewer.md` — 3D 恒星系可视化器架构（真实比例设计、层级轨道解算、标签去重叠）
- `roadmap.md` — 开发路线图（Phase 状态、优先级、技术债务）
- `competitor-analysis.md` — 竞品分析（护城河定位与参考链接；第十节登记 Code Planet 的地表到星球可视化调研与《戴森球计划》开发记录）
- `audit-plan.md` — 三波审计计划（按变化速率分波，各有启动判据与审计产物）
- `web-gcm-and-frontend.md` — 浏览器内 GCM 与前端调研（web-exoplasim：把 ExoPlaSim 重写为 TypeScript 加 WGSL 而非仅编译 Fortran；GPU 路径在集成显卡上每步 10.3 ms，同为 20 分钟步长下比本机 16 核（20.1 ms）快约 2 倍，按各自默认步长的物理时间吞吐量几乎相同；§2.1 为本机强扩展曲线（16 rank 为工作点、单核与并行效率不逊于原生基准、认证跑可缩到 20 个模式年）；§4 记作者实跑与正典的逐项对比：全局量对得上，陆地偏干已判为动态植被所致，洋面云量差一成与植被和轨道均无关而待追，另发现它的 Köppen 按模式月长累加降水，短年世界上干旱区虚高到陆地的三分之二；可借鉴的是工程纪律三条、迭代过程可见、参数面板即文档、以及共享内存 Worker 推翻了「浏览器只能串行」的前提；GPL-2.0 不抄码）
- `profiling.md` — 性能剖析工作流（build_profile.json、py-spy 火焰图、CI 基准测试、前端 React Profiler、跨版本对比）
- `performance-optimizations.md` — 性能优化记录（基线数据、改动内容、效果对比、待优化清单）

### pipelines/ — 已实现管线技术参考

- `guard-ledger.md` 说明守护轴的三层检查、接受基线、命令退出码、分支隔离及台账状态管理。

- `browser-playground.md` — 浏览器气候实验台，说明运行时、规则网格、温度内核、输入限制与验收。
- `world-generation-pipeline.md` — 世界生成管线总览（阶段 1–12 目录 + 层级映射 + Gaea 指针）
- `geological-pipeline.md` — 地质层生成管线技术参考（CVT 网格、板块构造、地形合成、封闭盆地湖泊、极地冰盖、导出）
- `map-system.md` — 地图子系统，包含球面网格、地形、气候和公共结果元数据，并说明 API 与静态站的真实文件一致性验证。
- `display-raster.md` — L1 展示栅格：16K 彩色图、16 位 DEM 与瓦片金字塔的生成管线、缓存指纹、`map display` 命令、静态发布裁剪，以及查看器按设备档位消费与 4K 回退。
- `climate-pipeline.md` — 气候层实现架构与参数，包含 GCM 球面统计、有限面积长期降水、高频状态与 TD 气候消费。
- `ecology-pipeline.md` — 生态层 pipeline（海陆判据、Whittaker 群系含湖泊哨兵、Miami NPP、可驯化标签、土纲、生物地理分区）
- `civilization-pipeline.md` — 文明层 pipeline（宜居/农业分类与评分、湖滨淡水修正、摇篮候选发现）
- `climate-validation.md` — 气候验证设计（数据源清单、指标、多线证据策略）
- `earth-real-data.md` — 真实地球数据导入（ETOPO1/PB2002/GSHHG/NCEP-GPCP-Beck-SODA 的来源、流程与字段）
- `canvas-chain.md` — 全球画布链，包含连续地质来源、接受统计准备、气候反馈、覆冰更新与冰缘塑性锥度、两档高清图及外存水文接口。
- `canvas-acceptance.md` 维护画布链的分项验收清单，分别登记来源、确定性、跨区连续性、多尺度、水量、水文、地球参照、作者效果和资源证据。
- `orbital-weather-globe.md` — 太空俯瞰星球媒体链：L2 云纹理、L3 气旋模板、L5 单次散射大气、L1 接口与后续
- `gcm-weather-pack.md` — GCM 气象图层包（L1）：高频瞬时快照、ISCCP 云量分层与云顶、测高公式高度、TempestExtremes 式气旋检测与追踪、包结构与读取
- `sky-ephemeris.md` — 天球星历与背景天球：观测者天空查询的模块分工、自转轴阶梯、升落与快路径、命令行与三个只读端点、背景天球派生及已知限制
- `region-pack.md` — 区域数据包、独立局部高度图与 Blender 静帧，说明方位等距窗口、C1 取样、可移交的条件场与月径流、原图混合与水文模式、阶段缓存和渲染方式。

### proposals/ — 设计提案 + 方法论

- `vision.md` — 项目长期愿景与设计哲学（Fantasy Harness、粗粒化、硬度光谱）
- `harness.md` — 守护轴总纲：校验/审计/设定维护（与生成轴正交；守护引擎 + 守护世界两对象）
- `layer-control-model.md` — 层级控制模型：四层架构（约束/引擎/校验/覆写）+ 七层逐层设计
- `ecology-layer.md` — 生态层设计（Whittaker 群系 / NPP / 可驯化标签）
- `civilization-layer.md` — 文明层半格式化管理设计（Phase 3C 详细提案）
- `language-phylogeny.md` — 语言谱系推演设计
- `myth-strata.md` — 神话层积与母题变异设计
- `ai-cli-commands.md` — AI CLI 命令组设计（ai narrate/imagine/assist 等）
- `moltke-engine.md` — Moltke Engine 独立实体引擎设计概要（ECS + 差分数据流）
- `gaea-refinement.md` — Gaea 局部精细化（全局管线之后的区域后处理；提案，未实现）
- `blender-render-pipeline.md` — Blender 高清渲染链的定位与设计选择（脚本重建工程、纯数据直出、细化层独立成包、每场一个文件）；区域数据包与静帧已实现，技术参考在 `pipelines/region-pack.md`，提案登记相机动画与整球渲染等路线
- `sky-ephemeris.md` — 天球星历查询：引擎查询、命令行、消费方接线、前端天球视图与背景天球已实现（技术参考在 `pipelines/sky-ephemeris.md`），提案保留设计选择、未实现的事件搜索与 N 体及开放问题；2026-11-01 立项
- `monthly-climate-display.md` — 月度展示的兼容指针，交互设计由 `frontend-entry.md` 维护，已实现接口与查看器由 `pipelines/map-system.md` 维护。
- `frontend-entry.md` — 前端入口与用户旅程的统一提案，覆盖用户分层、竞品优势、导入与计算、月度阅读、高清窗口、连续空间浏览、三档计算和分阶段验收；2026-11-04 立项。
- `terrain-truth-model.md` — 高精度地形 truth 与派生数据模型：把最高可用分辨率的高程声明为权威，4K 图、CVT 网格、展示栅格与区域条件场都作为派生；比较「地质结束后物化」与「完全高精度优先」两条路线，登记迁移步骤与开放问题；草案，未实现。
- `competitive-strategy.md` — 竞争定位与展示渲染：同类一键生成产品的判定、物理因果链/版本验证/层级数据三类优势与已否证方向、L0–L3 分辨率阶梯，以及「先把物理渲染好看、再做无缝放大」的阶段顺序；2026-11-29 立项并接受。
- `development-workbench.md` — 开发工作台：正式结果与开发结果的定义、指纹与过期、分层能力（终极目标所有层含地质在浏览器构建）、开发链、地图内构建与两层顶栏分工；2026-11-24 立项，第一、二阶段已实现。
- `parameter-ownership.md` — 参数归属、输入投影与数据漂移防护：归属组、消费者与存储位置三分，参数登记表、按层输入投影、参数实验台与唯一写入/重复扫描机制；2026-11-24 立项；数据去重、参数登记表、按层输入投影与参数实验台首批已实现，网格/水覆盖与按层开发台未实现。
- `nonspecialist-entry.md` — 前端入口提案的兼容指针，高程契约由 `pipelines/map-system.md` 维护。
- `browser-playground.md` — 完整浏览器计算与资源产品化的候选，原型架构由 `pipelines/browser-playground.md` 维护，入口体验由 `frontend-entry.md` 维护。
- `geology-layer-improvement.md` — 地质层改进方案（§1–§8 已实现，技术参考见 geological-pipeline.md；未实现 proposal：裂谷海宽度分段、板块从 geography 派生）
- `evolution-mode.md` — 演化模式提案（新建世界：geography.yaml 作为演化目标，逆向规划超大陆后正向运动学模拟出现状，时间轴为副产品；未实现，2026-10 立案）
- `geological-timeline.md` — 地质时间轴提案（大陆块为主体，整段历史作为带约束的求解问题：陆壳守恒为硬约束，速度、重组稀疏、净旋转为先验，合并与切开由焊接关系表示；板块与边界由大陆块运动推出；时刻分支接气候与生态；2026-10 立案，10-18 重构）
- `orogen-topography.md` — 造山带地形与地形极值的格子平均语义（技术债 43，并入 37）：✅ 已实现（2026-10-21），只保留设计理由、未完成与移交项、已否证方向与作者裁决；物理与标定在 `knowledge/geology/orogen_topography.md`，实现在 `pipelines/geological-pipeline.md`
- `island-catalog.md` — 亚格子岛屿目录（技术债 44）：热点链、热管火山省（按潮汐加热采样）、岛弧与海山已实现（技术参考在地质管线第 3 步），提案保留物理依据、参数类别、已否证方向与引擎裁决，环礁与画布盖印未实施；2026-10-21 立项
- `history-contract.md` — 历史契约（roadmap P2）：地形合成从板块历史读取的量（洋底年龄、陆缘类型与年龄、汇聚边界段的碰撞年龄与积分汇聚量、缝合带）的定义、来源（作者 `plate_history.yaml`、地质时间轴、演化模式、缺省值）与一致性校验；造山带部分先于技术债 43 落地；2026-10 立案
- `canvas-conditioning-structure.md` — 画布条件场的总体需求与设计依据：构造结构场与细节幅度标定已采用，三张画布的连续山带来源已进入生产，岸坡、地貌曲线、中尺度生成与地表过程按来源状态表分别保留为局部接受、诊断或候选。
- `terrain-morphology-gap.md` — 山系形态与地球的差距（2026-11-06 调研立项）：海岸线与总起伏已与地球相当，缺的是窄长的山带（演示世界最大长宽比约 3.5，地球安第斯 15）、高原内部结构（一半高原格钉在平均高程上限上）、老造山带的宽度规则与分段，以及 25–150 km 的顺走向山脊；汇聚边界本身的弯曲与地球相当。按尺度分工：约 150 km 以上的平均场归地质引擎，25–150 km 的组织与纹理归画布，排入下一次全层重建
- `canvas-glacial-landforms.md` — 画布的覆冰与冰川地貌：现今冰面、气候物质平衡、热流驱动的约化碳响应与全球冰量历史、基底热状态，以及后续基岩侵蚀与地球验证方案。
- `canvas-erosion-deposition.md` — 画布的二次侵蚀与沉积（部分实现：第三轮产品化完成，技术参考在 `pipelines/canvas-chain.md` §2.9；2026-11-08 立项，承接路线图 P2 湖密度治理）：TD 之后、水文之前分两轮实现，第一轮在约 720 m 网格上做外流河下切与阈值坡度谷坡（基准面只取海，内流由终端湖水量平衡决定，时长取造山剖面回放推出的「处在现今高度上的有效时间」，长波长平均锚定在 200k 网格上不回写），第二轮加入泥沙守恒、湖盆充填与溢口切穿，单向锚定并用「粗网格加 90 m 分块局部轮」两级求解亚格子凹坑；第一、二轮原型完成，K 与 λ 在埃塞俄比亚高原标定，青藏东南与安第斯东坡留出检验，青藏内部与阿尔蒂普拉诺作反例
- `water-body-levels.md` 统一维护水体分区水位、湖泊状态与下游消费方案，状态为草案，暂不实施，立项日期为 2026-11-10。内陆水体 refine 的待实现内容与排水、湖级联的取舍已并入该提案。
- `surface-wind-from-pressure.md` — 由气压场推地面风：绝对气压场已实现，技术参考由气候管线维护；背景风替换未通过前置检验，保留物理依据、分阶段验收和已否证方向，柱长波与云顶结构仍是上游缺口。
- `column-radiation-field.md` — 柱辐射场的物理依据、输入限制与验收：热带柱长波需要云顶或分层云量，总云量与降水代理均未通过检验；快速模式复用 GCM 云顶结构仍是未决候选，提案未实现。2026-11-03 立项。
- `moist-static-energy-convergence.md` — 湿静力能辐合闭合的终止说明：局地闭合在阶段 0 未通过再分析规定输入检验，未进入实现；保留主张、否证依据与数据限制，湿槽维持三轮停止点，Lindzen–Nigam 模型仅作补充候选。2026-11-02 立项并终止。
- `seasonal-heat-capacity-closure.md` — 季节热容量闭合的结构问题与验收边界：现行公式由气候管线维护，提案保留地球振幅与相位约束、短年不确定性和三条候选；海冰按陆地热容量处理已否证，产品维持现行闭合。
- `climate-engine-round.md` — 气候迭代的收口结论，记录已完成工作、路线判决和专项提案指针；技术参考由气候管线维护，首份评分卡保存在气候验证指南的文首历史块。
- `climate-layer-improvement.md` — 参数化气候引擎的改进方案：按温度、气压、风场、洋流、降水与分类六节记录设计依据、残余、候选与已否证方向，现行实现指向气候管线；§7 是残余与已知局限的单一登记处，含 GCM 交叉核查残余与单圈体制
- `climate-gcm-plan.md` — 气候层 GCM 方案（远期备选，全动力学替代诊断式 DAG，关注涌现 vs 高效的平衡 + GPU 加速杠杆）
- `climate-steady-coupling.md` — 气候层稳态耦合中间态（远期提案：DAG 某一步 T↔P 耦合解定点，介于单向 DAG 与瞬态 GCM 之间，先关 T↔P 干旱度反馈）
- ~~`unified-climate-taxonomy.md`~~ — **已迁出（2026-09-24 UCC 文档收拢）**：跨世界统一气候分类 UCC 现居 `docs/ucc/`（规格书 `specification.md` + 设计锚点 `design-anchors.md` + 例证 `examples/` + 评审研究 `research/`）

## 写作原则

- **设计决策原则（硬门槛）**：每个方案/引擎决策都要有「物理第一性」（从物理推导）、「地球真实参考」
  （观测数据）或「业界成熟方案」（论文/源码）三者至少其一的支撑；同物理（所有世界同一套引擎，
  只差输入参数）；第一性 > 启发式（不接受「为让结果像一点」的裸调）。与根 `../../AGENTS.md` 的
  「引擎设计纪律」「竞品参照」同源。
- 本目录文档回答"为什么这样设计 / 如何实现"；`../usage/` 回答"如何使用"
- **已实现子系统**的文档放 `pipelines/`，**未实现 / 方法论**放 `proposals/`——这也是
  `scripts/dev/check_doc_refs.py` 只审计 `pipelines/` 的分类依据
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
| 设计文档 | `proposals/`（未实现设计+方法论）、`pipelines/`（已实现技术参考） | ✓ | 物理第一性推理 + 文献 + **当前**方案 + 已否证方向各一行 | **不堆积实验记录**（敏感性扫描/正负结果数值）；不记优先级/技术债（roadmap 的事）、不记每日进度（today 的事）；不写「已修正/旧值」叙事 |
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

**proposal 是公开文本，入库前过三条判据**：

1. **只写结论**：方案、物理依据、验收指标与已否证方向各一行入库；逐轮试验数字、调参过程、
   带日期的诊断小节不入库，它们住 git、`CHANGELOG.md` 与私有实验目录。
2. **不写私有信息**：不出现私有目录路径与本地数据缓存路径（改写为「复现脚本另存」），
   不出现机器分工与开发机硬件（需要保留的性能数字只写配置，不写是谁的机器）。
3. **有状态头**：文首写明状态（草案 / 已接受 / 部分实现 / 已实现 / 已否证终止）与立项日期；
   历史只留在文首「更新历史」块。

单一世界的定稿裁决属于该世界的 `design-notes/`，不放 `proposals/`。

## 文档↔代码一致性审计

本目录按实现状态分三类：`pipelines/`（已实现管线技术参考）、`proposals/`
（设计提案/方法论）、根目录（总览/路线图/竞品/审计）。**只有 `pipelines/` 的引用必须对齐
当前代码**；`proposals/` 的未来字段/设计词汇是合法的前向引用，`archive/`+`audit/` 是历史快照。

- **工具**：`scripts/dev/check_doc_refs.py` 扫 `pipelines/` 的 file:line 引用 + 反引号
  snake_case 符号，报出改名/删除/失效。**pre-push 钩子已挂为硬门槛（只 gate main）**。
- **审计发现**记入 `audit/waveN-<slug>.md`（映射表 + `文件:行号` 证据），
  修复后重跑 `check_doc_refs.py` 确认归零。
- **改引擎字段/函数时**：同步更新 `pipelines/` 里引用它的文档 + 重跑 `check_doc_refs.py`；
  否则 push main 会被钩子拦下。斜杠技能 `/audit-doc` 封装了这条审计流程。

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
