# 多端能力矩阵与单核心清单

> 状态：已实现现状参考（2026-12-14 调查立档）；现行实现见各引用文件。
> 未实现：矩阵中「静态死端」各条的收敛、孪生实现的单核心化（登记于路线图与执行台）。
> 原则正文在根 `AGENTS.md`「多端一致性」节；本文是它的事实附表。

## 1. 三端能力矩阵

静态 = `VITE_STATIC_MODE=true`（GitHub Pages，无后端）；API = 本地/服务器 FastAPI；CLI = 本地命令行。
模式门在 `frontend/src/api/mode.ts`，统一客户端逐方法委托 `frontend/src/api/client.ts` 与
`frontend/src/api/staticClient.ts`，静态数据由 `scripts/release/export_static.py` 预导出。

下表是 `static-capability-manifest.json` 的渲染结果；修改能力状态、证据或测试时先改清单，再运行
`uv run python scripts/dev/check_capability_matrix.py --update` 生成表格；校验由 `scripts/dev/verify_contracts.py` 执行。

<!-- capability-matrix:start -->
| 流程 | 静态 | API | CLI | 依赖与静态阻塞点 |
|---|---|---|---|---|
| 世界创建（高度图导入/模板/恢复备份） | 可（IndexedDB 快照） | 可 | 可 | 三端共用模板、预设和参数定义。两端网页都支持搜索世界、继续查看最近的地图和新建世界。概览中的恒星系卡片可打开当前分支的天文学页签。静态站可在世界管理和新建世界页面导入数据包。已有世界的高程可在本机弹窗中导入。 |
| 已有世界的模板对照与试算副本 | 可检查，浏览器自建世界可创建副本 | 可 | 可 | 用户选择参照模板。检查只读，试算只写新副本。已发布世界与地球参照世界只供对照。 |
| 引擎全量 build（天文/地质/气候/生态/文明） | 可（浏览器自建的模板与高度图世界运行完整五层管线，≤20 万格，地质不导出 truth；已发布世界只读） | 可 | 可 | 浏览器经 Pyodide 运行同一 Python 管线，气候计算调用共享的 TypeScript 核心。构建前按实际输出检查栅格尺寸。 |
| 气候实验台 | 可（发布世界与浏览器自建的模板和高度图世界 ≤20 万格；已构建世界读取构建网格与解析输入，未构建的高度图世界可由原始高程生成试算网格） | 可 | 可 | 快速气候使用 TypeScript 核心和 Pyodide 网格。浏览器构建清单与 API 共用 resolve_trial_source。只有 API 支持保存分支和采纳。单开实验台时，导航外可用宽度达到 640 像素即与地图并排。 |
| 球体 3D + 天空星历 | 可（Pyodide worker 算天空；发布世界与已构建浏览器世界读取导出或构建产物，未构建浏览器世界显示构建引导） | 可 | 部分 | 静态导出与浏览器构建使用同一 Python 生成器生成天球目录、背景、星空文化与星系邻域。未构建的浏览器世界显示统一提示。静态与 API 页面均使用交互档星系渲染，和视频档共享旋臂几何与着色器。恒星系视图与探索器共享类地行星的地表配色和可选双层云图。纯净模式可保留时间面板。天球视图根据恒星在天球上的方向确定天体亮面。载入时按观测纬度绘制赤纬圈。静态站首次载入恒星系时先显示天体位置，再补齐升落时间。静态天球和探索器从 sky_solver.zip 加载同一份 Python 星历源码。 |
| 2D 地图/图层/区域裁切 | 可 | 可 | 可 | 静态站读取预导出的 MessagePack 网格和 PNG 栅格。平面图和球面图分批装配网格，按需生成并缓存图层纹理。两个视图的平滑专题图与卫星图共用高程采样和海陆判定。浏览器按球面距离对气温、降水等连续变量加权，再按图例着色。卫星图只在陆地上平滑群系反射色和可见冰盖。两个视图都可在板块图层显示运动箭头，静态站从 plates.json 读取旋转数据。桌面地图默认显示图标栏，导航的展开偏好与管理页分开保存。 |
| 文明迁徙情景与首达路线 | 可。发布世界和浏览器构建的世界均使用已有球面网格。 | 可。浏览器读取同一套网格字段并在本地计算。 | 无独立命令。 | 实验台的文明层在平面和球面之间共享起源地、环境阻力与分期渡海设置。缺失的环境项跳过并提示。情景仅在内存中保留，不写入世界。 |
| 聚落叠层与检查（G4 一期 A，2D/3D 球面与区域地图） | 可（发布世界读预导出 `settlements.json`，浏览器自建世界读本地构建产物中的 `settlements.json`） | 可 | 可（`build --only civilization` 生成） | 当前水源仅网格岸线邻接与湿润气候代理；区域地图含临时选区与已保存区域视图；真实地表水距离与站点细化待服务器统一水文产物 |
| 地形细化 | 可（浏览器 ONNX + WebGPU，逐轴 span 45–184 km、选区 ≤550 km，支持矩形；浏览器自建世界从构建网格与逐月气候组装条件场） | 可（服务器 torch，矩形需选输出档） | 可 | 服务器任务端点静态抛 notAvailable，浏览器路径替代；浏览器构建条件场与 Python `td_world_source` 由 parity 测试钉住一致 |
| 地形细化诊断 | 静态开发预览（`dev:static` / `static-local` 模式）默认开启开发者模式后可用；生产静态站隐藏 | 开启开发者模式后可用 | 无 | 两端使用同一浏览器推理和固定样例，无需世界数据 |
| 无缝探索器（[技术参考](../map/seamless-explorer.md)） | 浏览器需要 WebGL2，能读取本地保存的固定瓦片。 | 浏览器还能按固定瓦片读取服务器仓库。 | 命令行不提供交互视图。 | 两端共用地表合成器。世界可附带预烘焙的双层云图，缺少图集时仍可无云浏览。两端支持聚落标记、飞往目标和测量地表距离。纯净模式可保留时间面板，钟楼显示城市中心的当地太阳时。没有聚落数据时仍可选择地表点。没有细化覆盖时，探索器使用原始高程，原始高程缺失时使用交换图。 |
| 原生高程格 | 静态开发预览从导出目录读取已采纳高程。客户端可单独读取已发布的候选组。 | 开发者模式按世界、分支和天体读取已采纳高程。候选预览需要指定联合根版本。 | 静态导出核对原始高程指纹、尺寸和行星半径，另行导出有效的候选组。 | 区域图和探索器共用覆盖清单与边缘过渡。区域图探针读取原值，探索器做插值。候选缺块、损坏或版本不符时整组不可用，正式查询仍使用联合验收的地形与水文。 |
| 水文/河流图层 | 可读取已发布窗口，并在浏览器中查询站点。 | 可 | 可 | 命令行用 `region hydrology-refine` 按全球瓦片边界核验内陆矩形及过渡带，或在同一沿海或湖岸矩形内逐档细化。新建 720 米层默认使用谷网侵蚀，可用 `--terrain-720m spline` 选择保均值样条。固定父版或预览时沿用已有地面。内陆新建细档默认使用样条，可用 `--terrain-90m td` 和 `--terrain-30m td` 分档添加模型细节。模型只支持单个非极区纬带且不能跨日界线。纯陆地选区和过渡带可沿用外围湖海的根层水位。内陆区和沿海区可跨日界线，已发布的跨线窗口可在两端查询。湖岸只支持单个溢口在区外的溢流湖。`region hydrology-join` 合并同一父版的已验内陆核心，或拼成完整矩形的同湖同档湖岸区，湖岸各块须使用相同的 720 米生成器。未通过的候选只保留地形。静态端只读已发布窗口，支持整组内陆版本和显式双块版本，用 Pyodide 执行与 API 相同的站点查询。窗口及外围必须由同档地形和水文完整覆盖，仅在显式允许时整窗降档。站点查询默认拒绝降档快照。距离以像元边缘为准，不代表实测河岸。区域地图尚未接入快照图层。 |
| 文明地图 | 只读 | 全功能 | 全功能 | 写操作静态抛错 |
| AI 叙述 | 不可（入口隐藏） | 可 | 可 | 服务器 LLM 调用 |
| Minecraft 存档导出 | 不可（无前端入口，使用命令行 `region minecraft`） | 不可（无 API 端点，使用命令行 `region minecraft`） | 可（`region minecraft`） | Python 实现；共享 voxelRecipe.json 与 voxel_numpy.py；静态站与 API 显式降级为命令行导出 |
| 画布/区域包（含包 QA） | 无前端 UI | 包 QA 只读 | 可 | Python 实现，前端无对应页面 |
| 参数实验台 | 不可 | 可 | 部分 | 无静态委托；静态浏览器世界由世界参数面板提供有限编辑 |
| 城市街区计划与网页 2D/3D 视图（G4 二期） | 发布世界读取预导出的 `cities.json` 与 `cities/<key>.json`。平面图和立体视图使用 WebGL 2，按矢量绘制道路、河湖和桥面。立体视图与探索器共用墙角位置、屋顶形状和门窗纹理。近处可见入口雨棚和窗内视差。浏览器自建世界的城市页提示尚未生成计划。 | 通过 `GET /worlds/{world}/cities` 和 `/cities/{key}` 读取已有计划。接口和静态导出均排除标记为本地预览的计划。 | 用 `city build --local-preview` 生成本地预览并检查建筑轮廓是否侵入道路，再用 `city render` 出图。 | 本地预览需要 30 米细化瓦片。正式规划需要经过联合验收的 30 米地形和河网，目前无法生成。探索器按当前地形放置建筑，展示村庄、田埂与作物行，并按水面高程和用地过滤植被。城市地面入口允许起飞和切换环绕模式。相机移动时，城市图层与查看平面图的入口会跟随当前位置切换。 |
<!-- capability-matrix:end -->

静态导出已覆盖：世界/分支/恒星/行星/气候/生态/文明领土/聚落/星系邻域/文档/地图栅格与网格/气候包/
td-source/起始模板/气候求解器 zip。未覆盖：build 任务、参数实验台、快照归档、区域包、
服务器细化仓库的工作瓦片与任务、本地分支、叙述。卫星观看图由浏览器合成器从已导出的 truth 与网格类别
就地出图，三端同路径，不需要服务端彩色图。

## 2. 静态死端清单（收敛债）

1. 已发布世界的引擎 build 与服务器任务网格（`staticClient` 的 build 任务端点抛 notAvailable；浏览器自建世界经概览页在浏览器内运行五层管线）。
2. 创建/删除世界、校验、分支创建删除（静态抛错；浏览器高度图/模板创建与备份恢复除外）。
3. 气候 trial 存分支与采纳（仅 API）。
4. 叙述入口隐藏、流式报错。
5. 既有世界的高程替换只在本机开放。静态站支持通过高度图新建浏览器世界。
6. 区域包 QA 页与包高程/条件/河流探针（无静态镜像）。
7. 服务器细化任务与仓库窗口端点（静态返回 null；浏览器细化已替代任务路径）。
8. 水文图层与河流叠置（浏览器管线不算河）。
9. 参数实验台（无静态委托；静态世界参数面板仅提供网格、自转与反照率等有限编辑）。
10. 行星详情拒绝、世界快照下载 URL 为 null。
11. 文明地图编辑锁定。
12. 实验性 EPS 预览需 dev 旗标（有意保留）。

## 3. 单核心与孪生实现清单

[观测星历](../astronomy/sky-ephemeris.md)由 Python 计算。本机 API 直接调用计算函数，静态天球与探索器通过 Pyodide 运行同一份源码。TypeScript 负责读取天体目录、调度工作线程、投影和交互。

**已统一**：快速气候求解器只在 TS（`frontend/src/climate-core/`），Python 经
`map/fast_climate.py` + `node_climate.mjs` 子进程消费，浏览器同模块；气候实验台同核；
CVT 网格生成只有一份 Python 实现、浏览器经 Pyodide 运行；色标数据单源 `map/palettes.json`
（前端经 vite alias 消费）。TD 窗口几何与条件装配配方只在 TS（`frontend/src/td-core/`），
Python 经 `map/td_core.py` + `node_td.mjs` 子进程消费 plan/recipe、逐像素切线网格留
parity 钉住的 numpy（`refinement_store.tangent_plane_latlon`），浏览器直接 import；
配方常量单源 `td-core/tdRecipe.json`（lapse、p_cv epsilon、通道标度、padding、cond_snr、
seed 界），画布 `DEFAULT_GENERATION` 与 `region_inputs` 均从中读取；浏览器 latent 归一化
与 decoder low affine 由导出 manifest 单源（`export_td_web_models.py`）。详见
[TD 细化核心](../map/td-refinement-core.md)。体素化规范核心保留在 TS
（`frontend/src/voxel-core/`，配方单源 `voxelRecipe.json`），Minecraft 存档导出与 parity
测试消费 parity 钉住的 numpy 对偶（`map/voxel_numpy.py`），Node 桥只传标量/小 fixture/跨解码；
Minecraft 存档导出为 python 独立实现（命令行 `region minecraft`，静态站与 API 无入口），
屏上体素引擎已退役（探索器为平滑高度场）；voxel-core 现供诊断 fixture 与 Python parity 消费，
探索器天空噪声使用独立的 `viewers/voxel/atmosphereSky.ts`。详见 [体素化契约](../map/voxel-contract.md)。

**孪生实现（常量手抄，漂移债）**：

| 算法 | Python | TS | 风险 |
|---|---|---|---|
| Köppen 分类 | `engine/climate_physics.py` koppen_classify | `viewers/map/koppenDownscale.ts` | 阈值手抄（18/−3/−38/22 °C 等） |
| Hamon PET / UCC 描述子 | `climate_physics.py`、`map/ucc.py` | `climate-core/uccDescriptors.ts` | 公式常量重复 |
| TD blend 数学 | `media/terrain_blend.py`、`refinement_tiers.apply_preserve_detail` | `packs/terrainBlend.ts` | DCT/高斯高通 + 海岸 EDT 渐隐各一份；默认 redraw，blend 统一留 v2 |
| 高程 PNG codec | `map/elevation_codec.py` | `packs/elevationRaster.ts` | 16 位量程与默认值重复 |
| 窗口坐标换算 | `region_export.region_window` 逆 | `packs/packCoords.ts`（自认 frontend twin） | cos(lat) 缩放重复 |
| 色标插值数学 | `map/palettes.py` | `colorScales.ts` | 要求逐字节同色，数学逐语言重写 |

**单端独有（静态缺能力，非重复）**：水文路由（numba）、地质 DAG、生态/文明分类、
MC 导出与画布链。收敛方向见根 AGENTS.md 原则 2/3：要么移植单核心（WASM/TS），
要么预导出产物补静态路径，不允许第三份轻量实现。
