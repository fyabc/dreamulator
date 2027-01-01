# scripts/ 目录说明

按域分组；脚本数量随功能演进，以目录实际内容为准。一律在仓库根目录以 `uv run python scripts/<组>/<脚本>.py` 运行。
新增脚本放入对应组；跨组通用工具放 `dev/`。本说明只到目录级——单个脚本的用途看其
模块 docstring，气候诊断的方法论见 `docs/design/proposals/climate/climate-layer-improvement.md` §6
与 `docs/usage/climate-validation-workflow.md`。

## climate/gcm/ — ExoPlaSim offline oracle

GCM 验证工具（`[gcm]` 可选 extra + Fortran 工具链，单位约定见
`src/dreamulator/gcm/mapping.py` docstring）。完整运行步骤见
[`docs/usage/exoplasim-gcm.md`](../docs/usage/exoplasim-gcm.md)。

- `run_exoplasim.py` — 世界→GCM 参数映射 → 运行 → 诊断 → overview.png；`--restart` 暖启动，`--nc` 可只诊断已有 run
- `gcm_runs_appendix.py` — 一组运行 → 带配置表、实际轨道、结果摘要与复现命令的 Markdown 附录
- `compare_resolution.py` 比较已有 GCM 运行，读取模式实际采用的扩散参数，按共同物理时间窗口统计温度与辐射，并输出纬度预算和晴空辐射分解。
- `compare_eps_shallow_ablation.py` 核对两组实卡报告的源码、适配器和逐日窗口，统计只改变浅对流、干调整、辐射温湿取样或垂直动量混合中的一项所造成的差异。
- `prepare_gpcp_eps_reference.py` 将 NOAA PSL 的 GPCP 月降水观测汇总到 T21 高斯纬带，并记录源文件校验和。
- `compare_eps_gpcp.py` 将原版和浏览器的首个完整地球轨道分别与同一份 GPCP 年均降水对照，保留时钟和输入摘要。
- `make_eps_seasonal_manifest.py` 核对原版与浏览器共用的海陆和地形，并用原版运行诊断确定季节时钟、云辐射设置以及陆面积雪和海冰的有效反照率。
- `verify_eps_stock_pair.py` 核对组合候选的冷启动请求与原版季节归档是否使用同一组有效物理输入，并输出校验回执。用 `uv run python -m scripts.climate.gcm.verify_eps_stock_pair` 调用。
- `compare_eps_stock_seasons.py` 从已配对的原版日归档与浏览器检查点比较通量和十层环流；未完整覆盖的季节只报告时长。
- `score_eps_stock_seasons.py` 将已配对季节报告与事先冻结的原版精度门槛比较，并核对 Worker 构建和统计窗。
- `bootstrap.sh` — 任意 Ubuntu 容器/WSL 环境引导（含 pyfft/meson 坑的修复）
- `make_landmap.py` — 世界网格 → ExoPlaSim `.sra` 海陆掩膜与地表位势
- `gcm_to_mesh.py` — GCM 结果投影到世界网格：`--out` 输出对比用网格，供 `dreamulator map layers --mesh` 与 EBM 对比；`--emit-fields` 输出固定气候分支（`climate_source: gcm`）的字段文件

## climate/ — 气候验证与诊断

围绕 earth/climate-dev 验证环与气候攻关的诊断脚本群。

- `validate_climate.py` 读取已保存的模型结果，对照 ERA5、GPCP 和 Beck 参考，并检查陆地比例。
- `station_diagnostics.py`、`diagnose_monsoon_regional.py` — 26 基准站 / 8 季风区逐月对照
  （**读构建产物，秒级**；先 `dreamulator build --only climate` 再跑）。
- `diagnose_*.py` 读取保存的气候，检查柯本分类、纬向剖面、月度气温和风、海峡水深等。物理输入变化后，请先用正式气候构建命令更新产物。
- `climate_diff.py` — 两次构建的差异对比（全局摘要 + 纬度带平均 + Top-N 变化细胞）。
- `convert_koppen_map.py` — Beck Köppen GeoTIFF → 网格观测参考。
- `detect_ocean_bottlenecks.py` — 海盆连通瓶颈探测（洋流求解上下文）。
- `diagnose_ocean_gateways.py` — 海平面敏感海峡诊断：分隔型（唯一出口，全网格灌水的门槛深度与被断开的水体面积）
  与捷径型（局部窗口灌水后比较开、关两种状态的海上路径，给出绕行倍数），附门槛处宽度随海平面的变化；
  `--plot` 出地图（读网格，约 4 min）。
- `generate_climate_obs.py` — committed 逐格 obs 生成器：NCEP T/SLP/风 + GPCP P → `climate_obs.json`
  （年平、mesh-bound；重建后用本脚本重生成，替代旧无生成器的 ad-hoc 版）。
- `diagnose_climate_bias.py` — 逐格 T/P/风/Köppen 偏差审计（对 `climate_obs.json` + `koppen_obs.json`，
  全局/纬向带/区域/极端格 + Köppen agreement，秒级）。
- `diagnose_monsoon_dp_shape.py` — 季风 ΔP vs NCEP SLP 框对标（A 陆地-only/D 陆−海对比双口径 + g(W)/
  aridity-keep/`_dt_subsidence` 证伪，Stage C；读产物，秒级）。
- `diagnose_desert_wetness.py` 对照保存的海表温度距平与 GPCP 降水。定常波诊断选项需要此前独立归档的中间字段。
- `diagnose_lapse_moisture.py` — 递减率干湿维度可行性实验（读产物手算定点，不动引擎）。
- `build_bridge_branches.py` — Earth↔Demo 单参数桥接实验分支生成（fork astronomy
  覆写自转、倾角、光谱、通量或年长；分支已 gitignore）。
- `ucc_obs_descriptors.py` — UCC L2 数据集构建（earth root 观测月度序列 → 描述量 +
  Beck Köppen 参照列 + provenance，msgpack 写入内部工作目录）。
- `ucc_classify_experiments.py` — UCC 分类候选比较实验（分组候选/消融/扰动，profile
  v0/v1 冻结依据）。
- `ucc_examples_earth.py` — Earth worked examples 数据表生成（~33 命名地点 + 未覆盖类的
  类中心点补位 → `docs/ucc/examples/earth-data.md`；读 L2 数据集 + root mesh 高程，秒级）。
- `ucc_examples_demo.py` — Demo 迁移语义夹具生成（全局分布 + 预期核对 + 坐标锚点 +
  极值点 → `docs/ucc/examples/demo-data.md`；解析 mesh，~1 min）。
- `regen_climate_yearly.py` — 引擎世界 climate_yearly.msgpack 免重建重导出（从盘上
  climate_monthly 反量化 + 共享 writer；描述量/分类语义变更后的刷新通道）。

## earth/ — 真实地球数据导入与验证参考

earth 基础世界是**导入世界**（不走 build 管线）；这组把真实观测采样到 CVT 网格。
发布时 `release/publish_world_data.py` 按依赖序自动调用四个 importer。

- `import_earth_elevation.py` → `import_earth_tectonics.py` → `import_earth_watermask.py` →
  `import_earth_climate.py` — 高程（ETOPO1）/ 板块与地壳（PB2002+CRUST1.0）/
  水掩膜（GSHHG）/ 气候（NCEP+GPCP+Beck+SODA 洋流）。
- `download_validation_data.py` — 预下载 ETOPO1、Beck Köppen、SODA 洋流月度气候态（`--skip-soda` 可跳）。
- `generate_validation_reference.py`、`generate_spatial_reference.py`、`generate_monthly_reference.py`、
  `generate_lgm_reference.py` — 纬向 / 逐格 / 月度 / LGM 验证参考数据生成
  （`generate_spatial_reference.py` 输出前端 `spatialReference.ts`，供 ΔT/ΔP 逐格偏差图层）。
- `export_earth_yearly.py` — earth root 的 UCC 年度文件导出器：从**观测**月度序列直写
  `climate_yearly.msgpack`（描述量 + 当前 profile 分类，`data_source: "observation"`；
  root 永不 build 的 obs 侧对应物，已注册进 publish_world_data 导入链）。

## solar/ — 太阳系参照天体

Mars / Moon / Venus / Titan 真实数据参照天体（UCC-01 4d）——**并入 earth root
（现实世界数据锚）作为额外 planet_ids**，不单开世界（用户裁决 2026-09-21；ID 沿用
stellar.yaml 约定：`planet_mars` / `satellite_moon` / `planet_venus` /
`satellite_titan`）。共享导入机制在 `src/dreamulator/import_solar_common.py`
（register_solar_planet / DEM→CVT mesh 地标校验 / climate_monthly 含 **bin_days
时间契约** / UCC yearly 支持 demand_model=None→MI）。**mesh cell 数按各天体数据源
精度定**：Moon 100k（GCP 0.5°）> Mars 10k（MCD ~5.7°）= Venus 10k（VCD ~1.9°）>
Titan 3k（TAM T21 5.6°）。数据为 GCM 气候态（L4 压力测试层，非观测真值；Moon
Diviner 为观测级地表温度例外），provenance 随导出文件走。原始数据缓存
`<workdir>/solar/`（Mars/Venus/Titan 缺失自动重下；Moon GCP 2.8GB 见脚本 docstring）。

- `fetch_lmd_slices.py` — LMD Web 接口免注册抓取器（MCD/VCD 通用：POST 配方 +
  txt 链接解析 + `--max-time` 护栏；**VCD 的 averaging=loct 挂起**，用
  `--averaging off` 固定地方时切片）。
- `import_mars.py` — MOLA 4ppd 地形（PDS IMG，地标校验）+ MCD v6.1 气候态
  （12 个 Ls 箱中心日均 ASCII 切片；P≡0 声明——现今无液态降水，霜层作注脚；
  bin = 火星月 57.25 地球日）。
- `import_moon.py` — LRO LDEM_4 地形（NASA SVS GeoTIFF，km→m）+ Diviner GCP
  18 带聚合（tbol 作 SPT 代理；**地方时分箱** 12×2h；观测级例外声明
  `temperature_kind: surface`；P≡0 真空、demand_model=None→MI）。
- `import_venus.py` — USGS Magellan 全球地形（极区 NODATA 列填充；Maxwell 9.9 km
  地标校验）+ VCD v2.3 固定 LT 切片；**热侧外推缺口活体演示**（Hamon 保留，
  provenance 响亮警告；知识文档 §8）。
- `import_titan.py` — TAM 耦合水文 run（Zenodo CC-BY 单一一致源：tsurf/precip/
  qsurf/dtd）；bin = 896 地球日（土星年 1/12）；P = mm 液态 CH₄；甲烷海
  qsurf>0.05m → water_class ocean；demand_model=None→MI（非水溶剂）。
- `ucc_examples_solar.py` — UCC worked examples 文档生成（`--planet mars|moon|
  venus|titan`：全局分布 + 世界要点注记 + 命名地貌地点 + 极值点 →
  `docs/ucc/examples/<body>.md`）。

## astro/ — 天文 N 体与恒星诊断

- `diagnose_stellar_physics.py` — 恒星物理公式（质光关系、演化时标）诊断。

## geology/ — 地质与古地理

- `paleo_rewind.py` — 地质时间轴 M1 诊断：读已构建的地图（只读），由洋中脊与欧拉极合成现状海底
  年龄，再把板块倒推到若干时刻（默认先换成大陆块刚性的重建用板块模型），输出各时刻的地壳、
  年龄、高程以及空缺与重叠面积；
  `--observed-age` 用观测年龄网格（Seton 等 2020）检验合成年龄，用于 earth 地图；`--history`
  改为逐步倒推（阶段欧拉极、补洋壳、造山带回退、裂谷合拢与板块合并）。设计见
  `docs/design/proposals/geology/geological-timeline.md`。
- `plate_topology.py` — 板块拓扑层诊断：从引擎板块提取球面边界图（三联点与带类型的边界段），每个
  时刻栅格化并报告拓扑规则；`--walk` 跑逐步倒推（地壳质点、体积账本、作者缝合带，保留作对照），
  `--plot` 画出各时刻的边界类型与三联点。设计见 `docs/design/proposals/geology/geological-timeline.md`
  （板块拓扑层在附录 A）。
- `paleo_earth_compare.py` 使用 `--write-points` 在输出目录生成 `points.npz`，其中经纬度以度为单位，epochs_myr 表示距今年代，单位为百万年。独立重建工具需原样返回 longitude_deg、latitude_deg、epochs_myr 和点序，另附有符号整数 plate_id（未归属取 -1）和浮点数组 positions_xyz（年代数 × 点数 × 3）。单位球坐标的正 Y 指北，正 X 和正 Z 分别指向赤道上的零度经线与东经 90 度。用相同地图与抽样参数传入 `--reference positions.npz` 和 `--solve-dir` 即可比较。

## release/ — 发布与静态导出

- [check_save_compatibility.py](release/check_save_compatibility.py) 在独立目录和全新浏览器环境里复验历次发布留存的真实存档。样本要求和命令见[存档回归检查](../docs/design/pipelines/frontend/world-project-reader.md#存档回归检查)。

- `publish_world_data.py` — 发版一条命令：构建全部世界（earth 走 importer）+ 打包 +
  上传 GitHub Release（固定 tag `worlds-data`）。`deploy-pages.yml` 消费该产物。
  独立副本可通过 [`--earth-reference` 复用已核验的观测地图](../docs/usage/map-workflow.md#用已核验的观测地图演练发布)，公开气候分支仍需重建。
- `export_static.py` — 静态站数据导出（`frontend` 的 `npm run export` / `build:static` 调它；
  `deploy-pages.yml` 直接运行）。**移动此文件须同步 CI 的 path trigger 与 package.json。**
- `export_td_web_models.py` 使用 Terrain Diffusion 的 Python 环境导出浏览器细化模型及校验清单。

## media/ — 视频素材与外部渲染链

Blender/Gaea/DaVinci 等外部工具链的胶水脚本组（资产约定见
`docs/design/proposals/media/blender-render-pipeline.md`：工程与渲染输出入
主仓库 `exports/`，不入 git；`.blend` 一律由脚本从数据包重建）。

- `starfield.py` 把 HYG 星表（`ra_deg`/`dec_deg`/`vmag`/`ci`）转成渲染用的单位方向、像素半径、发射强度与色板；纯 numpy，不依赖 Blender。使用 `uv run python scripts/media/starfield.py --catalog <hyg.csv> --fov-deg 35`。
- `region_input_qa.py` 校验区域包的细化输入，并导出原图、TD 高程、水体和月径流对照图。
  使用 `uv run python scripts/media/region_input_qa.py <pack> --output exports/region-inputs/qa`。
- `ice_reference_small_batch_review.py` 读取独立基岩与两种订温参考的小批覆冰对照，导出原生分块、同位置 46 km 细节图和逐画布冰体积统计。使用 `uv run python scripts/media/ice_reference_small_batch_review.py --inputs <实验目录> --output exports/ice-reference-small-batch/<批次>`；实验输入需要包含冻结基岩、响应数组和来源报告。
- `ice_connected_domain_review.py` 读取完整既有冰体的共享域结果，导出同位置三阶段冰面与跨块剖面，并附冰量账本。输入目录须提供来源报告、独立基岩、各阶段冰厚和浮点地表。
- `ice_margin_applicability_review.py` 读取冻结小冰体的冰缘处理对照，导出不同带宽的同位置冰面、移除冰量和第一圈冰厚，并用合成厚冰缘检查带宽变化的代价。
- `td_source_guided_generate.py` 在独立 TD 环境中检查原图编码，并生成部分加噪编辑和逐步低频约束的局部对照。
  `td_source_guided_qa.py` 读取保存的数组，比较原图、等频谱噪声、现行混合、重绘和候选，分别报告结构、盆地与独立 DSM 误差。
  生成脚本的模型路径与窗口要求见模块说明；输出写入 `exports/`，候选不改变正式构建模式。

数据侧的正式 CLI 在 in-package（`dreamulator region pack`），不在本组。

- `blender/region_still.py` — bpy 场景构建 + Cycles 渲染（消费
  `dreamulator region pack` 的数据包；`blender -b -P … -- --datadir <pack>
  [--render …]`；OptiX>CUDA>CPU 自动降级，seed 固定）。
- `diagnose_river_directions.py` 只读导出的河线，以线段长度加权统计八方向对齐，按批处理大文件；
  `--plane-control` 用旋转解析斜坡检查现有 D8 与河线导出，`--plot` 生成验收图。
- `render_canvas_seam_products.py` 将两张画布的活动地表、冰厚、湖泊与河段画到同一个地理窗口，
  用于目视核查接缝。使用 `uv run python scripts/media/render_canvas_seam_products.py <left> <right>
  --lat <纬度> --lon <经度> --output exports/canvas-seams/window.png`。

## dev/ — 开发工具

- `check_doc_refs.py` — 文档↔代码引用审计：接受目录或文件，默认严格扫描
  `docs/design/pipelines/`；`--docs` 可扫描 usage 或全量文档目录，非严格范围加
  `--allow-missing-symbols` 输出咨询清单（外部工具符号在 `_EXTERNAL_SYMBOLS` 登记）。
- `check_docs.py` 运行统一文档检查入口：管线与 usage 的严格引用、提案/根文档/知识库/包/技能的
  咨询引用、代码与界面中的文档路径、Markdown 链接、变更内容卫生检查、历史措辞与废弃界面文案检查。
  使用 `--base <ref>` 指定比较基线；废弃文案黑名单在 `deprecated_copy.json`。
- `check_capability_matrix.py` — 校验静态能力清单 JSON 与能力矩阵 Markdown 表一致、来源与测试路径存在、
  静态客户端方法已定义并委托；`--update` 从清单重新生成表格。
- `contract_checks.py` — 供验证入口与测试复用的 i18n key 一致性、字面量翻译键、参数注册表双语词条与
  静态客户端委托检查。
- `check_change_impact.py` — 对 API/静态导出三件套、参数注册表、locale 与删除 UI 文件输出伴随改动提醒；
  默认告警退出 0，`--strict` 时存在提醒返回 1。
- `verify_contracts.py` — 一次运行文档检查、能力矩阵、i18n、参数注册表和静态客户端委托；`--base <ref>`
  指定文档变更基线。
- `check_code_doc_paths.py` — 代码、测试、脚本、前端 help JSON、包文档与 skills 中的 `docs/...md`
  路径与锚点检查。
- `check_markdown_links.py` — 根 README、`docs/**`、`scripts/README.md` 与包文档的相对链接和锚点。
- `profile_build.py` — 构建性能剖析（产出 `build_profile.json`，见 `docs/design/profiling.md`）。
- `prepare_civmap_data.py` — 文明地图底图数据下载与预处理。
- `generate_planet_heightmap.py` — 外部高度图生成（世界创作辅助，配合地图导入工作流）。
- `accept_elevation_import.py` — 高程导入结果的验收检查。
- `sync_agent_skills.py` — 把 `.agents/skills/` 同步到 `.claude/skills/` 并校验一致性。
- `check_canvas_seams.py` 按 `seam_pairs.json` 取样两侧画布的高程、冰厚、海陆、湖泊、河段与流量。
  缺少必需测量时退出码为 2；测量完整但有实际分歧或阈值超限时为 1；其余为 0。
  未提供数值阈值时，退出码 0 只表示取样完成。

文档与契约检查由 pre-push 钩子在推送 `main` 时强制执行（用 `bash .githooks/setup.sh` 安装到
`.git/hooks/pre-push`），CI 的 `docs.yml` 在 PR 上运行 `verify_contracts.py` 与伴随改动检查。

## 约定

- **仓库根推导**：脚本内一律 `Path(__file__).resolve().parents[2]`（或向上探测 `pyproject.toml`）；
  新增脚本下移层级时记得同步。
- **组内兄弟导入**：climate/ 内诊断脚本经 `sys.path.insert(0, 本目录)` 复用
  `station_diagnostics` 的站点表——跨组复用请改走 `dreamulator` 包。
- 地球高程、板块、海岸线和柯本分类缓存位于 `work/earth/`，气象与洋流观测位于 `work/climatology/`。设置 `DREAMULATOR_WORK_DIR` 可统一指定缓存根目录。
  （NCEP/GPCP/SODA，gitignored）。

`dev/accept_elevation_import.py` 提供 API 导入与地质、气候构建的可复现验收，并可只读地球高程完成量化损失对照；产物统一写入 `exports/`。
