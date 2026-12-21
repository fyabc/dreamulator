# 第十三波审计：全量对外文档语义与多端一致性

> 审计日期：2026-12-21。分支 `chore/housekeeping-cleanup`，基线为多端一致性修复
> `335b0bf1` 之后的工作区。范围覆盖 `docs/design/pipelines/`（27 份）、
> `docs/design/proposals/`（43 份）、`docs/design/` 根目录文档、`docs/usage/`（16 份）、
> `docs/knowledge/`（94 份）、`docs/worldbuilding/`（7 份）、`docs/ucc/`（21 份）、
> 根 `README.md` 与 `README.zh-CN.md`、`scripts/README.md`、`packages/` 包文档、
> `.agents/skills/` 技能说明，以及前端 `i18n/locales/*/help.json`、`tutorial.json` 与
> 界面文案。`docs/design/archive/` 与 `docs/design/audit/` 作为历史快照只查链接。
>
> 机械基线：`uv run python scripts/dev/check_docs.py` 通过。规划/知识库/根文档/包与技能
> 咨询符号清单全部为计划中、外部工具或文献概念名。Markdown 链接与锚点检查通过（261 份
> 文件），代码与界面中的 `docs/...md` 路径检查通过（1,491 个文件，含 help 双语路径一致）。
> `audit-doc` 技能已升级为三档范围与可验证声明输出契约，并同步 `.claude/skills/`。

## 发现与处置

| 编号 | 范围 | 类型 | 位置（文档与代码证据） | 当前事实与证据 | 处置 |
|---|---|---|---|---|---|
| W13-01 | pipelines/frontend | 能力矩阵 | `static-capability-matrix.md` 流程表与静态死端清单；原矩阵写浏览器仅高度图世界可「仅气候」build | `browser_build.py:46-58` 经 Pyodide 运行天文/地质/气候/生态/文明五层，`worldBuild.worker.ts` 与 `BrowserWorldBuildPanel.tsx` 支持模板与高度图浏览器世界；仅已发布世界不可构建。改写流程表、死端清单（移除模板不能生成地形、30m 陈旧文案，补模板气候试算开放项）与体素复用说明。 | fixed |
| W13-02 | pipelines/map | 实现事实 | `voxel-contract.md` 原称静态站由浏览器从 truth.png 生成 VXC1 并称 `voxel-core` 供探索器天空噪声复用 | 前端已无浏览器 VXC1 生产者或消费者；探索器天空噪声使用 `viewers/voxel/atmosphereSky.ts`，`voxel-core` 仅余诊断 fixture 与 Python parity。已将静态路径改为不提供体素导出，更新单核心清单。 | fixed |
| W13-03 | pipelines/civilization | 实现事实 | `civilization-pipeline.md` 原写 sky 页 API-only 与仅 2D `?settlement` 深链 | 静态站与浏览器世界经 Pyodide 求解星历，目录/背景/文化随导出或项目产物提供；`MapViewerPage.tsx` 与 `GlobeViewerPage.tsx` 均支持聚落深链。已更正。 | fixed |
| W13-04 | pipelines/world-generation, geology | 实现事实 | 原文写地形管线 8 相位且含可选的 climate 相位，行号与导出路径过时 | `terrain_pipeline.py` 仅有 mesh/plates/tectonics/boundaries/terrain/ice/export 七个阶段；`resolve_terrain_stages` 对 `climate` 明确抛错（`terrain_pipeline.py:141-145`），气候为独立 `ClimateEngine`。两文已改为 7 阶段并更新阶段行号、truth 与 hydrology 锚点。 | fixed |
| W13-05 | pipelines/map | 实现事实 | `map-system.md` 原写 WebGPU 不可用回退 WebGL、`WebGPURenderer` 合成、五个面板组与旧 Globe 行号 | 2D 地图使用 `THREE.WebGLRenderer` 与 `WebGLRenderTarget`（`MapViewer.tsx:441`、`useGPUTerrain.ts:389`）；`LAYER_GROUPS` 为卫星影像/地形/气候/生态/文明/开发六组；Globe 光照与过渡行号已按 `GlobeViewer.tsx` 当前代码更新。 | fixed |
| W13-06 | pipelines/map | 参数遗漏 | `seamless-explorer.md` 路由参数列表缺 `climateResult` | `ExplorePage.tsx:36` 读取 `climateResult`；已补入参数列表。 | fixed |
| W13-07 | design 根目录 | 架构/数据模型 | `architecture.md` 引擎列表缺 ecology/civilization、路由列表缺多个模块、脚本路径过时、静态能力仍写仅试算与区域细化 | 对照 `src/dreamulator/api_routes/`、`browser_build.py` 与 `scripts/` 实际布局更新模块、脚本相对路径与静态模式能力描述；`data-model.md` 区分 authored planets 与 `planet_catalog.py` 纳入的有地图天体，补分支 truth 继承链、静态导出清单与浏览器本地存储说明。 | fixed |
| W13-08 | design 提案 | 状态漂移 | `proposals/astronomy/sky-ephemeris.md` 仍把真实地球星表列为非目标/开放问题；`proposals/frontend/browser-playground.md` 仍列扩大网格规模为未实现 | 真实地球 Yale BSC5 星表与 IAU 88 星座已实现（`engine/data/earth_bsc5.json`、`earth_constellations.json`）；试算与浏览器正式构建上限均为 20 万格。已更新状态头、正文与开放问题。 | fixed |
| W13-09 | design 提案 | 语义冲突 | `proposals/frontend/development-workbench.md`、`frontend-entry.md` 仍称浏览器仅构建气候/网格，正式五层构建只属本机；`roadmap.md` 参数实验台未排期与正文矛盾 | 浏览器自建世界已运行完整五层管线（`browser_build.py:46-58`）；参数实验台首批已实现（2026-11-24）。已更新状态、表格、静态入口与路线图条目，并明确区分「浏览器正式五层构建」与「开发工作台按层开发结果来源」。 | fixed |
| W13-10 | design 提案/根文档 | 现状与历史混杂 | `proposals/methodology/competitive-strategy.md` 称参数实验台未实现、试算两万格并以前置基线描述显示链；`proposals/map/terrain-truth-model.md` 保留已退役 16K 彩色图并把分支 truth 当开放问题；`competitor-analysis.md` 称城市生成仍是缺口 | 参数实验台首批已实现、上限 20 万格；L1 观看图由浏览器从 truth 合成，服务端彩色图退役；分支 truth 按覆盖链回退根世界；G4 一期 A 聚落已落地，缺口为二期街区/城市形态。已分别更新为当前事实与历史基线说明。 | fixed |
| W13-11 | design 台账 | 索引遗漏 | `audit-plan.md` 最后更新 2026-11-30，波次索引止于 wave11 | `wave12-climate-doc-sync.md` 已存在；已更新最后更新日期、标题为第四至十三波并补 wave12、wave13 行，同步 `docs/design/AGENTS.md` 快照索引。 | fixed |
| W13-12 | usage / 根 README | 过时能力描述 | `getting-started.md` 称完整世界构建需本机版；`build-progress.md` 称静态浏览器世界需下载备份后用本机版构建；`README.md`、`README.zh-CN.md` 称完整构建需本机版 | 浏览器自建模板与高度图世界可在概览页运行完整五层构建（≤20 万格）；本机版仍负责正式分支、已发布世界重建、命令行、AI 叙述与服务端细化。已改写上述操作说明与首页简介，并更新 `map-workflow.md` 的静态浏览器世界流程。 | fixed |
| W13-13 | 前端帮助/教程 | 陈旧界面文案 | `help.json` 静态世界简介称完整构建在本机版完成；`tutorial.json` 的 `configureBrowser`、`browserBuild`、`browserMap` 沿用「仅气候/本机版完整管线」措辞；`map.json` 的空态描述称需下载备份后用本机版；`common.json` 恒星系未构建提示同样过时 | 与 `BrowserWorldBuildPanel` 与 `browser_build.py` 当前五层构建一致，更新中英文 `help.json`、`tutorial.json`、`map.json`、`common.json` 与 `worlds.json` 的 `savedBrowserHelp`；删除未使用的 `packs.repo.staticReadOnly` 旧文案。 | fixed |
| W13-14 | usage/skills | 工具说明 | `docs/usage/skills.md` 的 `/audit-doc` 仍描述为仅检查引用与符号 | 已同步新技能的三档范围、可验证声明类型、输出契约与统一 `check_docs.py` 入口；`scripts/README.md` 更新检查器范围说明；`AGENTS.md`、`frontend/AGENTS.md`、`docs/design/AGENTS.md` 补能力同步与发版前全量审计义务。 | fixed |
| W13-15 | knowledge/climatology, geology | 已移除模块引用 | `precipitation.md`、`atmospheric_circulation.md`、`energy_balance.md`、`ocean_currents.md`、`ocean_provinces.md`、`inland_water_classification.md` 与 `climatology/AGENTS.md` 仍把停用的 `climate_simulator.py` 当作现行实现入口，AGENTS 仍写 `classify_v1()` | `climate_simulator.py` 已归档（`docs/design/archive/python-ebm.md`），现行快核位于 `frontend/src/climate-core/`、`map/fast_climate.py` 与 `node_climate.mjs`；UCC 当前导出为 `classify_v2()`。已为相关文档加历史出处说明并更新入口指引与 UCC 表格。 | fixed |
| W13-16 | knowledge/astrophysics | 退役工具 | `orbital-stability.md` 与 `satellite_system_stability.md` 把不存在的 `scripts/astro/rebound_nbody.py` 作为可运行入口 | 该脚本已退役并迁出公开仓，长期稳定性认证由 `packages/experiment-server` 承担（`CHANGELOG.md`）。已加历史说明并把运行命令改为现行入口指针，保留方法与判据记录。 | fixed |
| W13-17 | knowledge/worldbuilding | 失效路径与私有残留 | `map_design_guide.md` 的管线链接缺 `geology/` 子目录；`design_patterns.md` 使用旧 `src/dreamulator/viewers/` 路径并引用不存在的 demo 输入；`supercontinent_cycle.md` 引用不存在的 `plate_history.yaml` 与正典叙述；两处知识文档引用缺失文件 `stable_ecosystems.md` / `tidal_effects.md` | 已修正链接与前端路径、移除不存在的演示文件引用与单一世界正典措辞、将缺失链接改为对应世界 design-notes 的通用说明；`solar_system_data_sources.md` 的 worked examples 位置改指 `docs/ucc/examples/`。 | fixed |
| W13-18 | ucc | 版本与生成说明 | `docs/ucc/AGENTS.md` 写 profile v1、称演示世界两个文件都由脚本生成且实现表缺 `classify_v2()`；`examples/earth-data.md` 与 `scripts/climate/ucc_examples_earth.py` 的 header 标 `classify_v1` | 当前导出 profile 为 v2（`specification.md:132`），`demo.md` 为手写夹具、仅 `demo-data.md` 生成；生成脚本已改为输出 `classify_v2`，`earth-data.md` 同步，AGENTS 实现入口更新为 `classify_v2()`（v1/v0 保留可复现）。 | fixed |
| W13-19 | packages/conlang, experiment-server | 命令与现状说明 | conlang 独立 CLI 文档写 `conlang tokenize` 但该命令只注册在 `sca` 子命令下；路线图把已实现的概率音变/词频世代模拟列为计划；项目结构缺模块与文档文件且 xsampa 职责过时；README 与结构文档声称支持环缀 | 独立命令改为 `conlang sca tokenize`（保留 `dreamulator conlang tokenize`）；路线图移至已完成；项目结构按实际目录重写并说明环缀暂按后缀处理；`packages/experiment-server/README.md` 删除已过时的「仅准备私有交接、未提交」段落并写明已跟踪包版本 0.2.1。 | fixed |
| W13-20 | 检查器与技能 | 机械覆盖不足 | 旧 `check_docs.py` 只对 pipelines/proposals 做引用扫描；`audit-doc` 技能缺少全量范围、语义类型和输出契约；根/技能/知识库文档未纳入咨询扫描 | `check_doc_refs.py` 支持单文件扫描并登记外部工具符号；`check_docs.py` 新增 usage 严格扫描与根文档/README/知识库/worldbuilding/ucc/包文档/技能咨询扫描；`audit-doc/SKILL.md` 升级并同步 `.claude/skills/`；`tests/test_doc_hygiene.py` 增加覆盖回归测试。 | fixed |
| W13-21 | 根文档/使用说明 | 规则维护 | 根 `AGENTS.md`、`frontend/AGENTS.md`、`docs/design/AGENTS.md` 缺全量审计与能力矩阵同步规则 | 已写入「对外能力变更同步管线/用法/能力矩阵/测试或 CDP；发版前全量 audit-doc 并登记波次」义务；`scripts/README.md` 同步检查器说明。 | fixed |
| W13-22 | usage / README / skills | 命令、路径与术语漂移 | `getting-started.md` 要求 Node 20+ 与版本 0.39.0、Axial tilt/模板板块数过时；`cli.md` 只列三引擎、保留 `-o` 别名、`map validate` 种子说明错误、配置示例含不存在的 `hotspot_count` 与旧默认值、`map globe` 默认 8192x4096、`region render` 误称默认 survey/自带气候通道；`map-workflow.md` 仍写 8 相位/1/8..8/8/前端生成按钮；`sky-viewer.md` 留有「静态模式不提供」矛盾段落；`frontend-3d-viewer.md` 与 `sky-viewer.md` 使用旧侧栏名称；`climate-validation-workflow.md` 写 7+3 xfail 与提交基线路径；`skills.md`/`grill-world` 写 7 原语与 `gather_facts(world)`；`scripts/README.md` 硬编码脚本计数；`README.md`/`README.zh-CN.md` 写多投影 2D 图、Leaflet 主地图、静态产物 `dist/` 与过时路线图状态；多份文档与 `read-map` 技能指向旧平铺地图文件名；`gaea-video-chain.md` 的 hillshade 常数 0.45 | 对照 `cli.py`/`cli_export.py`/`terrain_pipeline.py`/`layout.py`/`tests/validation`/`skill` 与 README 的实际配置逐项更新：Node 22.18+、版本示例 v1.6.1、模板 `num_plates: 80`/`tectonic_mode: quick`/`axial_tilt_deg: 23.44`；五引擎 DAG、移除 `-o`、准确基准种子与配置默认值、`map globe` 4096x2048、satellite 渲染默认与 gaea-out 回退、七地质阶段与 truth 阶段、静态天球说明、当前导航名、测试/基线路径、8 个查询原语与 `world_dir` 参数、去掉脚本计数硬编码、主 2D 地图为 Three.js+SVG（Leaflet 仅文明/区域地图）、静态产物 `dist-static/`、当前路线图状态、规范子目录路径 `terrain/`、`mesh/`、`climate/` 与 hillshade 0.60；`模型网格`/`图层来源` 术语与 help/i18n 对齐。 | fixed |
| W13-23 | 本地/技能文档 | 术语与契约 | `docs/usage/map-workflow.md` 与 `docs/usage/skills.md` 仍出现「地形来源 / 模式网格」与 `gather_facts(world, branch)`；`scripts/README.md` 与包文档索引需与更新后的检查器/目录一致 | 已将地图文档与中文 help 统一为 `模型网格`/`图层来源`，`gather_facts` 参数改为 `world_dir`，`read-map`/`grill-world` 技能路径与查询原语数同步并镜像 `.claude/skills/`。 | fixed |

## 需要作者裁决或后续安排的项

| 编号 | 位置 | 开放问题 | 现状 |
|---|---|---|---|
| OPEN-1 | `docs/design/proposals/frontend/static-capability-matrix.md` 与 `browser-playground.md` | 模板浏览器世界的气候试算/EPS 目前仍走高度图专用输入，未读取已构建网格；范围应限定为高度图世界还是扩展试算入口到已构建模板网格？ | 已解决：已构建的模板与高度图浏览器世界统一读取 `resolve_trial_source` 生成的 `maps/<planet>/climate_trial.json` 与构建地质网格，试算和 EPS 与 API 共用解析输入；未构建的高度图世界保留原始高程生成路径。 |
| OPEN-2 | `docs/design/proposals/civilization/city-generation.md` 与代码 | 计划记录称 G4 一期 B 本机部分已补齐，但当前分支聚落分配代码只实现一期 A（`settlement_allocation.py` 注明 phase 1A）；需确认二期街区/1B 实测水源的边界与任务状态是否在别处实现。 | 已收口：一期 B 本机部分仅指区域地图叠层、最低显示等级、实测水源距离展示、深链、职能筛选与稀疏标签；生成代码仍只实现一期 A（网格岸线邻接与雨养代理、格心站点、空 `hydrology` 输入），服务器统一水文接入、站点细化与二期街区未实现；公开提案与管线文档按一期 A 对齐，待统一水文产物接入。 |
| OPEN-3 | `docs/design/proposals/frontend/development-workbench.md` | 「浏览器全层构建」一词同时可指浏览器自建世界的正式五层构建（已实现）与开发工作台按层开发结果来源切换（待实现）；本轮已拆分表述，后续计划需保持区分。 | 已收口：浏览器自建世界的正式五层构建与开发工作台的浏览器按层开发结果来源是两条独立路径；提案与路线图统一使用“浏览器按层开发结果来源”表述，后续计划沿用区分。 |
| OPEN-4 | `docs/design/pipelines/geology/geological-pipeline.md` 与 `terrain_pipeline.py` | 旧地形 `climate` 阶段选择现在明确抛错；是否需要兼容别名或保持永久拒绝？文档已按七阶段更新。 | 已收口：永久拒绝且不设兼容别名；地形阶段由 `TERRAIN_STAGES` 单源定义，`GeologicalEngine`、文档、测试与数据流统一按七阶段和独立气候层维护。 |
| OPEN-5 | `docs/design/proposals/map/terrain-truth-model.md`、`data-model.md` | 从地质层重建的分支是否最终允许物化自有 truth；当前实现统一按分支覆盖链回退根世界。 | 已收口：策略为允许地质重建分支物化自有 truth。`geological` 层或更早层分叉并重建的分支在地质构建时把与分支网格同源的 truth 写入自己的 `maps/<planet>/terrain/`；`climate` 或更晚层分叉的分支不重建地质，沿用父分支或根世界 truth。地图端点、区域细化计划与静态导出统一按分支覆盖链查找，分支自有 truth 优先；静态导出对与根世界一致的 truth 保持共享去重。 |
| OPEN-6 | `docs/design/proposals/map/explorer-ground-content.md`、`profiling.md`、`performance-optimizations.md` | 探索器城市/聚落接入的排期；性能基线（2026-09/10）早于 truth、浏览器五层构建与探索器近期改动，是否需要重测刷新？ | 已收口：探索器聚落标记作为未来独立设计项记入 `explorer-ground-content.md`、`city-generation.md` 与 `seamless-explorer.md`，当前不接入；性能基线于 2026-12-22 重测（不计 truth 物化，truth 按退场路径处理，8K 图由浏览器统一算法在地质层直接生成）：演示世界 200k 全量强制构建 202–212 s、地质层重建约 142 s，earth root 冷加载 globe first-frame 3.3–3.5 s / 57.3 MB / 约 720 MB 堆，2D 地图就绪 3.3–3.4 s / 55.9 MB / 约 720 MB 堆，并同步 `profiling.md` 与 `performance-optimizations.md`。 |
| OPEN-7 | `docs/knowledge/climatology/energy_balance.md` | 残留 `Nacrea/nacrea` 旧世界名（历史案例）是否统一改为演示世界或移入 archive；本轮只修实现入口与归档说明，未改历史数值案例。 | 已收口：公式与数值案例属于现行知识，保留在知识库并统一使用演示世界口径；W13-17 已替换四处旧世界名，本轮把遗留的演示世界恒星参数更新为当前 K6、4365 K 与 `spectral_ice_albedo` 值 0.605，`CHANGELOG.md` 中的旧名作为历史记录保留。 |
| OPEN-8 | `packages/conlang/README.md` 与形态学文档 | 环缀（circumfix）当前实现按后缀处理；本轮文档已如实收窄，是否实现独立环缀解析待作者决定。 | 已收口：实现独立环缀支持。`AffixRule` 增加可选 `circumfix_end` 并校验环缀结束部分，`FSTEngine` 支持环缀首尾附着、解析与词干变化还原，`affix.py` 增加 `circumfix_rule()` 工厂；README 与项目结构文档同步为支持环缀，补充环缀形态学测试。 |
| OPEN-9 | `packages/conlang/docs/cli.md` | `dreamulator conlang evolve earth vha_klik` 示例依赖用户自备语言文件，bundled worlds 无 `.sca`/lexicon 夹具；需补夹具或注明前置条件。 | 已收口：内置世界不附语言夹具，文档注明前置条件。`packages/conlang/docs/cli.md` 改为通用占位示例，说明 `evolve` 读取用户自备的 `sca_rules.sca` 与 `lexicon.yaml`，并给出运行仓库内瓦克里克语示例的 `conlang sca run` 命令与复制到世界目录的用法；`docs/usage/cli.md` 补前置条件与文档链接。 |
| OPEN-10 | `frontend/src/i18n/locales/*/map.json` | `browser30mUnavailable` 文案仅在 30m 模型未发布时条件显示；当前 30m 摘要已发布且 `browser30mPublished` 为真。是否需要删除该未触发分支，还是保留为未来撤回保护的提示？ | 已收口：保留条件分支作为模型撤回保护。`published30m.sha256` 为空或无效时，浏览器与静态站的 30m 档位禁用并显示 `browser30mUnavailable` 提示；文案改为“未提供/does not provide”，`terrainModelSource.ts` 注释与 `map-workflow.md` 的降级说明同步。 |
| OPEN-11 | `docs/usage/terrain-chain.md` | gap 清单第 3 条称跨窗口对齐仍待 canvas window 路径落地，但 `canvas window` 已实现；需确认是否仍指某个子场景未覆盖。 | 已收口：`canvas window` 已落地，同一画布内相邻窗口共享同一份地形、河网和湖泊，不再存在独立重绘接缝；差距清单第 3 条收紧为跨画布接缝与跨窗接续，明确局部 `region build` 独立窗口仍需从同一母窗口裁出、中央大陆联合前沿与 S5 跨画布总览待完成，并说明服务器地形算法更新后需重新规划并整批重建画布；局部窗口段同步指向画布链与差距清单第 3 条。 |

## 复验与统计

- 机械检查：`uv run python scripts/dev/check_docs.py` 通过（管线/usage 严格引用 0 失效；
  提案/根文档/知识库/包/技能咨询清单仅计划、外部或文献符号；1,491 个文件的 docs 路径、
  261 份 Markdown 的链接/锚点与变更卫生检查全部通过）。
- 目标测试：`tests/test_doc_hygiene.py`、`tests/test_agent_instructions.py` 通过；前端
  `tsc --noEmit` 与 `npm run lint` 通过。
- 覆盖：`docs/` 239 份 Markdown 加根 README、`scripts/README.md`、包文档、技能与前端
  help/tutorial 文案全部纳入本轮范围；`archive/`、`audit/`（除链接）与自动生成的
  `docs/ucc/examples/*-data.md` 不按当前实现改写（`earth-data.md` 仅修正错误的 profile
  标签）。
