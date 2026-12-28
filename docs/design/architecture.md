# 项目架构

> 项目目录结构、模块职责与核心设计概念。2026-07-29 文档整理时从 `usage/project-structure.md` 迁入
> （内容是架构设计而非使用说明）。操作类指南见 [../usage/](../usage)，设计类文档见本目录其他文件。

---

## 目录结构

```
dreamulator/
├── docs/                        # 项目文档（详见下方"文档导航"）
│   ├── knowledge/               # 学科知识库（真实科学知识：天体物理、地质、气候等）
│   ├── worldbuilding/           # 架空世界创建方法论
│   ├── usage/                   # 用法指南（CLI、工作流、前端操作）
│   └── design/                  # 架构与设计文档（本目录）
├── data/
│   ├── templates/               # 世界模板（minimal, earthlike）
│   └── worlds/                  # 世界实例（含 branches/）
├── schemas/                     # JSON Schema（由 Pydantic 自动生成）
├── src/dreamulator/             # Python 后端
│   ├── models/                  # Pydantic 数据模型（layers、branch、stellar、world 等）
│   ├── engine/                  # 模拟引擎（DAG pipeline）
│   ├── map/                     # 地图子系统（球面 CVT 网格、地形管线与地图数据）
│   ├── civmap/                  # 文明地图子系统（真实地球行政区划 + 架空领土涂色）
│   ├── guard/                   # 守护轴：校验/审计/设定维护（与生成轴 engine 正交）
│   ├── io/                      # 文件读写层（YAML loader、schema 生成）
│   ├── api.py                   # FastAPI 应用（同时 serve 前端静态文件）
│   ├── api_routes/              # API 路由模块（worlds、maps、civmap、narrate、climate_trials、guard、packs、refinement_repo、region_refinement）
│   ├── branch_manager.py        # 分支 CRUD
│   ├── resolver.py              # 层级数据解析器（分支继承链）
│   ├── narrator.py              # AI 叙述后端（Claude API）
│   ├── world_manager.py         # 世界 CRUD
│   ├── cli.py                   # Typer CLI 入口
│   ├── cli_*.py                 # 数据、气候、导出、画布、星空、UCC 与播种等子命令
│   └── utils/                   # 物理常量、单位换算、种子化 RNG
├── scripts/                     # 按域组织的开发/验证/发布脚本（见 scripts/README.md）
├── frontend/                    # TypeScript SPA（Vite + React + Three.js + CesiumJS + Leaflet，含 Pyodide 与 ONNX Runtime Web）
│   └── src/
│       ├── api/                 # API 客户端（API 模式 / 静态模式双客户端）
│       ├── components/          # UI 组件（含 map/ 地图工作区组件）
│       ├── pages/               # 页面（首页、世界详情、地图/球面/探索器/恒星系/天球/区域工作台等）
│       ├── projects/            # 浏览器自建世界存储、构建产物与世界数据归档
│       ├── stores/              # Zustand 状态管理
│       ├── viewers/             # 可视化器（3D 恒星系、3D 球面、2D 地图、探索器、天球、区域细化面板）
│       └── workers/             # 地表合成、瓦片与地形细化 Worker
├── packages/
│   ├── conlang/                 # 独立子包：人造语言工具（自有文档与路线图）
│   └── experiment-server/       # 可选研究包：轨道实验服务器（自有 README 与测试）
├── .github/workflows/           # GitHub Actions（GitHub Pages 自动部署）
├── <私有工作区>/                # 作者私有的计划与实验数据，git 排除，不随仓库分发
└── tests/                       # Python 测试
```

## 各目录职责

### src/dreamulator/

| 模块 | 职责 |
|------|------|
| `models/` | Pydantic 数据模型：世界（`WorldConfig`）、分支元数据、层级定义、恒星系、地图数据模型等 |
| `engine/` | 模拟引擎。每个引擎继承 `BaseEngine`，声明 `layer`、`requires`、`input_files`、`output_files`；`pipeline.py` 拓扑排序后按序执行。已实现：`astronomy`（含纯函数模块 `stellar_physics.py`，输出含 `system_catalog.yaml` 天体统一目录）、`geological`（封装地形管线）、`climate`（含纯函数模块 `climate_physics.py`）、`ecology`（群系、NPP 与可驯化标签）、`civilization`（宜居与农业评分、聚落生成、城际道路、海上航线和政区划分，球面细分与寻路核心由 Node 和浏览器共用）；`physical_inputs.py` 统一解析卫星感知物理参数 + `build_system_catalog()` 天体目录合并（stellar.yaml + planets.yaml，后者为共享字段权威），`satellite_dynamics.py` 纯函数提供卫星系统派生量（希尔几何/互希尔间距/稳定极限/同步轨道半径；k₂/Q、J2 类时标待参数 authored 后接入） |
| `map/` | 地图子系统：CVT 网格生成、板块构造（Cortial 2019 时间演化）、地形合成、边界检测、地理锚定、气候快速核心适配、栅格编解码、外部高度图导入、高程 truth 与地表核心、区域细化仓库、地图 CRUD + 分支继承。算法原理见 [geological-pipeline.md](pipelines/geology/geological-pipeline.md)，系统架构见 [map-system.md](pipelines/map/map-system.md)，地表核心见 [display-raster.md](pipelines/map/display-raster.md) |
| `civmap/` | 文明地图：真实地球国家/省份底图上的架空领土涂色与时间快照 |
| `guard/` | 守护轴：校验、审计与设定维护（与生成轴 `engine/` 正交）。含事实上下文（扩展 `doc_render`）、几何/空间查询、过期检测、拷问编排。设计见 [harness.md](proposals/methodology/harness.md) |
| `io/` | YAML 文件加载（支持分支继承链查找）和 JSON Schema 生成 |
| `api.py` / `api_routes/` | FastAPI 应用与路由（worlds、narrate、maps、civmap、climate_trials、guard、packs、refinement_repo、region_refinement），同时 serve `frontend/dist/`；浏览器世界构建运行器在 `browser_build.py` |
| `resolver.py` | 层级数据解析器，沿分支继承链向上查找每层的实际数据来源（支持 `_inherit` 深度合并） |
| `branch_manager.py` / `world_manager.py` | 分支与世界的 CRUD |
| `narrator.py` | AI 叙述：读取结构化世界数据，经 Claude API 生成口语化描述 |
| `cli.py` / `cli_*.py` | Typer CLI 入口与 climate、data、export、canvas、sky、UCC、explore-seeds 子命令（命令参考见 [../usage/cli.md](../usage/cli.md)） |
| `utils/` | 物理常量、单位换算、种子化随机数生成器 |

### scripts/

脚本按域分组；完整清单与每个分组的说明见 [scripts/README.md](../../scripts/README.md)。

| 目录 | 用途 |
|------|------|
| `astro/` | 恒星物理与天文诊断（如 `diagnose_stellar_physics.py`） |
| `climate/` | 气候验证（`validate_climate.py`，见 [climate-validation.md](pipelines/climate/climate-validation.md)）、诊断脚本与 Köppen 参考转换（`convert_koppen_map.py`） |
| `earth/` | 真实地球高程、构造、水掩膜与气候导入（如 `import_earth_elevation.py`）及验证参考生成 |
| `solar/` | 火星、月球、金星与土卫六参照天体的数据导入 |
| `geology/` | 古地理重演、板块拓扑与地壳输运诊断 |
| `media/` | 视频、Canvas 与 Blender 渲染及 QA 脚本 |
| `release/` | 静态导出（`export_static.py`）、世界数据发布打包（`publish_world_data.py`）与浏览器细化模型导出 |
| `dev/` | 文档与契约检查、构建剖析（`profile_build.py`，见 [profiling.md](profiling.md)）、文明地图底图（`prepare_civmap_data.py`）与高度图原型（`generate_planet_heightmap.py`） |

### frontend/src/

| 目录 | 职责 |
|------|------|
| `api/` | REST API 客户端。`client.ts`（统一入口）、`staticClient.ts`（静态模式只读）、`civmapClient.ts`、`mode.ts`（模式检测） |
| `components/` | 全局 UI 组件 + `map/` 地图工作区组件（图层面板、配色、帮助内容） |
| `pages/` | 页面：首页、世界列表/详情、2D 地图查看器、3D 球面查看器、恒星系与天球查看器、无缝探索器、区域工作台、文明地图编辑器、实验台、帮助与设置 |
| `projects/` | 浏览器自建世界的 IndexedDB 项目库、构建产物、世界数据归档与起始模板 |
| `viewers/` | 可视化器：3D 恒星系（Three.js，详见 [frontend-3d-viewer.md](frontend-3d-viewer.md)）、3D 球面与 2D 等距圆柱地图（`viewers/map/`，WebGL 槽位合成，见 [map-system.md](pipelines/map/map-system.md)）、CesiumJS 无缝探索器（`viewers/explore/`，见 [seamless-explorer.md](pipelines/map/seamless-explorer.md)）、天球（`viewers/sky/`）与区域细化面板（`viewers/packs/`） |
| `climate-core/` / `td-core/` / `compute/` / `eps/` | 浏览器共享计算核心：快速气候、TD 窗口与配方、WebGPU 设备与 EPS 预览 |
| `workers/` | 地表合成、瓦片加载与地形细化 Worker |
| `stores/` | Zustand 全局状态管理 |

## 核心概念

### 层级架构

世界数据按学科层级组织，从最基础到最衍生：

```
physics → chemistry → astronomy → geological → climate → ecology → civilization
```

每个世界使用 `layers/` 目录结构，每个层包含 `input/`（YAML，人写的创意设定）和 `derived/`（JSON，引擎计算的物理结果）。

### 分支系统

分支类似 git branch，在某一特定层分叉，共享该层之上的所有数据：

- 在 `astronomy` 层分叉 → 相同物理/化学定律下的不同恒星系
- 在 `geological` 层分叉 → 相同恒星系/轨道下的不同海陆分布

分支仅存储分叉层及之后的数据，之前的层从父世界继承（`resolver.py` 沿继承链解析，
支持 `_inherit: true` 的增量合并）。

### 输入/衍生分离

- **input/**（YAML）— 人类或 LLM 编写的创意设定
- **derived/**（JSON）— 引擎计算的物理结果

LLM 只修改 input，引擎负责计算 derived——防止 LLM "幻想"物理结果。
这一分离在架构层面强制了因果箭头（详见 [vision.md](proposals/methodology/vision.md) 的设计哲学）。

input 下的 **Markdown 文档**（`*.md` 与 `design-notes/`）同样属于人类创作，但其中
引用物理参数处应写 **Jinja2 占位符**（如 `{{ entities.satellite_demo.solar_day_days | round2 }}`），
在读取时（API）与静态导出时由 `doc_render.py` 从事实上下文（`system_catalog.yaml` +
各层 summary，见 `guard/facts.py`）渲染填充；渲染产物不落盘、不进 git，模板是唯一
被跟踪的来源。详见 [worldbuilding/design_patterns.md](../worldbuilding/design_patterns.md) 模式 10。

### 可复现性

- 所有引擎使用种子化 RNG（`numpy.random.Generator`）
- 计算清单记录每步的输入/输出校验和
- 相同输入 + 种子 = 相同输出

### 守护轴（Harness）

与「生成轴」（`engine/` 推演）正交的「守护轴」（校验 / 审计 / 设定维护）——防止世界设定与
文档随演化静默漂移（silent drift / stale memory）。核心理念：**生成轴决定「能造出什么」，
守护轴决定「造出的东西能不能信任」**。两个守护对象：**引擎代码**（[audit-plan.md](audit-plan.md)
审计波次与台账）与**世界设定**（设定维护工作流：拷问 → 补全 → 归档 → 过期检测）。设计总纲见
[harness.md](proposals/methodology/harness.md)。

- **事实上下文**：扩展 `doc_render.py` 渲染上下文至各层 `derived/*_summary.yaml`，作为
  文档模板、决策记录模板与 agent 事实库的单一来源；
- **过期检测**：三级信号——模板断链（`{{ path }}` 回显）、`ComputationManifest.input_checksum`
  指纹不匹配、渲染 diff 数值漂移；
- **决策记录台账**：`data/worlds/<world>/design-notes/`（ADR 约定）记录每条拷问的问题/结论/证据/构建指纹，
  状态 `proposed → accepted / deprecated / superseded`。

### 引擎输入模式与一致性校验

每个引擎的输入数据遵循**自变量/因变量**分类：

1. **默认自变量集**（必需）：引擎从这组变量出发推导所有因变量。例如天文学引擎默认以恒星质量为自变量，推导出光度、半径、温度。
2. **可选替代自变量集**：部分引擎允许用不同的物理量作为输入起点。例如天文学引擎也接受以光度为自变量（反演质光关系求质量）。
3. **手动覆盖因变量**：用户可以在 input 文件中直接填写因变量的值（覆盖引擎计算结果）。
4. **一致性校验**：同时提供自变量和因变量时，引擎正向计算预期值并与用户值比较——偏差 ≤ 阈值（通常 20%）静默接受，偏差 > 阈值记录 warning（严格模式下抛错）。

**参考实现**：`engine/astronomy.py` 的 `_compute_star_derived()`；`models/stellar.py` 的 `Star` 类通过 `model_validator` 确保 mass/luminosity 至少提供一个。

### 前端双模式

| 模式 | 数据来源 | 写操作 | 适用场景 |
|------|---------|--------|---------|
| **API 模式**（默认） | FastAPI 后端 | 全部可用 | 本地开发、云服务器 |
| **静态模式** | 预导出的静态 JSON + 浏览器本地世界（IndexedDB；OPFS 缓存合成观看产物） | 只写浏览器本地世界：新建世界、完整五层正式构建、气候试算、区域细化与备份；不写服务器 | GitHub Pages 等静态托管 |

> **静态导出同步原则**：新增 API 端点或数据字段时，必须同步更新 `scripts/release/export_static.py`、
> `frontend/src/api/staticClient.ts`、`frontend/src/api/client.ts` 三处，否则静态部署后功能缺失。

全球地图的求解器接入方案把正式与试算来源、求解器能力和图层时间口径分开。试算复用正式 EBM 管线；[独立浏览器 EPS](pipelines/climate/ourwebeps-code-map.md)在本机版和静态版都提供实验性试算，启动或恢复时按需加载，原生 ExoPlaSim 和 WebEPS 用于对照。只有提供瞬时场的求解器才有「当前」模式。浏览器计算的现有能力见[气候实验台](pipelines/frontend/browser-playground.md)。

### 多端形态与能力边界

Dreamulator 的核心是一套 Python 引擎与数据契约。CLI、本地前端、静态站和离线桌面都是它的外壳；
多端的目标是扩大可达性，不是让每端功能对等。

| 端 | 定位 | 计算能力 | 数据位置 |
|------|------|----------|----------|
| CLI | 批量处理、研究复现 | 完整引擎与构建 | 本地文件 |
| 本地前端 | 日常创作与验收 | 完整引擎、长任务、后台构建 | 本地文件 |
| 静态站 | 零安装展示、分享与浏览器创作 | 浏览器正式五层构建（Pyodide 运行同一 Python 管线 + 共享快速气候核心）、能量平衡试算与 WebGPU 地形细化，受浏览器资源限制 | 预导出数据与浏览器本地存储 |
| 离线桌面（可选） | 无 Python、无网络环境分发 | 与本地前端相同 | 本地文件 |

静态站的取舍：

- 优点：零安装，链接即可访问，托管成本低，适合演示、教学和社区分发；浏览器已经能运行完整五层正式管线、能量平衡模型与 WebGPU 地形细化。
- 限制：单站点 1 GB；没有后台长任务与文件系统；浏览器内存、显存和模型下载成本构成硬顶；模型权重需要单独托管并允许跨域读取；Pyodide 能运行的包有限；不能保存密钥；数据迁移依赖导出与导入。
- 静态站是免安装入口。浏览器自建世界可以由正式输入构建五层结果，再打开地图并备份成果。生成世界在浏览器中使用地质交换栅格，完整的高分辨率地质真值由本机档生成。

多端开发原则：

1. **每个引擎只维护一份实现**：CLI 与 API 直接运行 Python 构建管线，浏览器工作线程通过 Pyodide 运行同一个管线。三端共用 TypeScript 快速气候核心，输入、结果和数据格式由共用管线衔接。
2. **单一界面代码库**：Vite/React 通过静态模式标志与构建变量切换能力，不维护两套界面。
3. **显式能力边界**：新增功能按三端能力矩阵标明可计算、预导出、浏览器本地写入或显式降级，界面直接说明当前端能做什么、不能做什么。
4. **桌面端是外壳**：将来若需要完全离线分发，用 Tauri 或 PyInstaller 打包 `dreamulator serve` 与已构建的前端，复用本地服务，不新增界面代码。
5. **导出契约先行**：跨端迁移依赖 JSON schema、msgpack 与数据包版本；静态导出与本地构建保持同一数据口径。

成本判断：多端的边际成本主要在打包与 CI，而不在架构；真正的风险是功能漂移。
只要坚持「核心一份、界面一份、能力显式降级」，多端的收益（可达性、分发、离线）大于成本；
如果要求每个端都完整对等，成本会迅速超过收益，应当放弃。

手机与窄屏（宽度小于 1024 px）作为纯浏览端：页面只挂载当前布局，避免同时创建两个 WebGL 上下文；地图纹理按 2048 px 宽烘焙，跳过全分辨率海岸线与常用覆盖层的预烘焙，观测柯本栅格也缩到 2048 px，以免共享显存和最大纹理尺寸成为黑屏来源。2D 地图支持单指平移与双指缩放。世界构建、地形细化与气候实验台不开放，界面提示改到电脑端操作；手机端的定位是查看地图、图例与单元格信息。

静态站的地图去重与体积预算见[地图系统](pipelines/map/map-system.md)，浏览器试算与细化的能力边界见[浏览器实验台](pipelines/frontend/browser-playground.md)。

### 地图子系统

行星地图采用**球面 CVT 网格 + 派生栅格**的分工：CVT 球面网格承载语义数据
（板块、气候、生态），等距圆柱栅格用于交换、展示与区域链入口。设计文档：

- [geological-pipeline.md](pipelines/geology/geological-pipeline.md) — 七阶段地形生成管线技术参考（算法原理、数学公式、论文解读）
- [data-model.md](data-model.md) — 世界数据模型入口（目录、产物、分辨率阶梯、权威与派生）
- [map-system.md](pipelines/map/map-system.md) — 地图系统架构（CVT 网格、高程语义、2D/3D 渲染、图层与 API）
- [display-raster.md](pipelines/map/display-raster.md) — 地表核心（高程 truth 机器、卫星配色公式与浏览器合成 parity）
- [climate-pipeline.md](pipelines/climate/climate-pipeline.md) — 气候引擎实现架构（模块、执行顺序、各阶段物理）
- [climate-validation.md](pipelines/climate/climate-validation.md) — 真实地球数据验证方法

操作指南见 [../usage/map-workflow.md](../usage/map-workflow.md) 和 [../usage/civmap-guide.md](../usage/civmap-guide.md)。

## 文档导航

| 目录 | 读者 | 内容 |
|------|------|------|
| `docs/design/`（本目录） | 开发者 | 架构、愿景、路线图、子系统设计文档与技术参考 |
| `docs/usage/` | 用户 | CLI 参考、地图工作流、文明地图指南、前端查看器操作 |
| `docs/knowledge/` | LLM / 引擎开发者 | 各学科真实科学参考（公式、参数、学术文献） |
| `docs/worldbuilding/` | 世界创作者 | 架空世界创建方法论与设计模式 |
