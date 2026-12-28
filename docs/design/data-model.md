# 世界数据模型入口

> 状态：当前实现（2026-12-21）。本文是数据模型的索引，说明一个世界的数据放在哪里、
> 谁是权威、哪些是派生，以及改变输入后哪些下游会过期。算法的细节留在各自的管线文档里，
> 本文不重复。
>
> 高精度高程 truth 的实现与剩余项见[高精度地形 truth 与派生数据模型](proposals/map/terrain-truth-model.md)；
> 目录布局、生成世界 truth、网格重采样与主要消费侧已落地。

## 1 世界的四层结构

一个世界由作者输入、引擎派生结果、地图产物和分支组成：

```
data/worlds/<world>/
├── world.yaml                     # 世界身份、种子与全局声明
├── layers/<layer>/
│   ├── input/                     # 作者输入，YAML/JSON/图片
│   └── derived/                   # 引擎结果，JSON/MessagePack
├── maps/<planet>/                 # 地图、网格与气候产物
└── branches/<name>/               # 分支，只保存分叉层及之后的数据
```

- **input 只由作者或作者授权的工具写入。** 引擎只读 input，写 derived。
- **derived 可以重建。** 删除后按 input 与种子重算，结果确定。
- **分支只存差异。** 分叉层之前的数据沿继承链从父世界读取；分支目录里没有的文件不是
  缺失，而是继承。

层级 DAG 为 `physics → chemistry → astronomy → geological → climate → ecology →
civilization`。每一层声明自己的输入与输出，构建系统按拓扑序执行；构建计划与新鲜度
判断见[世界生成管线](pipelines/world-generation-pipeline.md)。

### 1.1 world.yaml、layers/ 与 maps/ 的职责

三者回答不同粒度的问题，不应互相替代：

| 位置 | 负责什么 | 不负责什么 |
|------|----------|------------|
| `world.yaml` | 世界身份、种子、层级清单、行星清单与数据布局版本 | 单个行星的高程 truth、栅格或哈希 |
| `layers/<layer>/` | 该层的作者输入与层内派生结果（摘要、索引、投影记录） | 按行星组织的网格、栅格与 truth |
| `maps/<planet>/` | 按行星组织的空间数据包：网格、高程、气候栅格、区域细化仓库与 truth | 世界级身份与层级配置 |

`planet_ids` 是行星清单的缓存，地质层输入的行星定义在
`layers/geological/input/planets.yaml`；两者不一致时以 `planets.yaml` 为准，清单用于
快速列出构建目标。面向界面的地质行星列表（API 与静态导出共用 `planet_catalog.py`）
还会把 `system_catalog.yaml` 中拥有地图数据的天体并入，例如地球的 `planets.yaml`
只定义 `planet_earth`，而火星、金星、月球与土卫六作为有地图数据的目录天体一并列出。
`world.yaml` 可以记录全局默认策略，但实际分辨率、来源与哈希必须写在
`maps/<planet>/terrain/truth.json`，不能出现两个权威。

`layers/` 的 `input/` 与 `derived/` 是 DAG 和分支系统的稳定接口：分支在某一层分叉，
目录镜像父世界，只保存分叉层及之后的数据。空间产物不放进 `layers/`，避免同一颗行星的
网格出现在两个层级目录里。


## 2 地图目录

地图是地质层的主要派生结果，也是前端与区域链的入口。按产物类型分成子目录，旧世界的
平铺文件仍可读取（canonical 优先，legacy 回退）：

```
maps/<planet>/
├── map.yaml
├── terrain/
│   ├── truth.cube.npy           # 标准生成世界的六面原生地形，每面 2560×2560 像元
│   ├── truth.tif                # 经纬度高程，标准生成世界为 8192×4096 像元
│   ├── truth.json               # 来源、编码、哈希与派生清单
│   └── exchange.png             # 4K 交换高程
├── mesh/                        # 仿真网格
│   └── cvt_mesh.msgpack.gz         # 完整的双精度分列网格档案
├── geology/                     # 地质派生
│   ├── plates.json
│   ├── tectonics.npz            # 连续构造来源存在时，另有同名 JSON 清单
│   ├── orogen_contract.json
│   ├── island_catalog.json
│   └── terrain_sources.npz
├── climate/                     # 气候派生
│   ├── temperature.png
│   ├── precipitation.png
│   ├── koppen.json
│   ├── climate_metadata.json
│   ├── climate_monthly.msgpack
│   ├── climate_monthly.npz
│   └── climate_yearly.msgpack
├── refinement/                  # 区域细化仓库
│   ├── store/                   # 90m / 30m 瓦片仓库
│   ├── conditioning/            # 各档条件场与 truth 条件
│   ├── local-preview/           # 显式请求的局部水文缓存
│   └── terrain-pyramid/root/    # current 指向全球根版
│       └── <根版本>/            # 各根版分别管理候选、联合版本和 windows/ 快照
└── display/                     # 可选的本机高分辨率展示导出（不发布）
```

各文件的内容与权威性如下：

| 文件 | 内容 | 权威性 |
|------|------|--------|
| `map.yaml` | 行星身份、投影、分辨率、海平面、高程刻度与导入溯源 | 元数据 |
| `terrain/truth.cube.npy` | 数组按面、行和列保存高程编码。 | 清单有 `cube` 时，这是全球原生地面。文件缺失时不能改读投影图。 |
| `terrain/truth.tif` | 文件保存等距圆柱投影高程。 | 有六面地面时它由原生地面投影得到，否则它是经纬度根版的高程来源。 |
| `terrain/exchange.png` | 4096×2048 16 位交换高程图 | 由 truth 派生 |
| `mesh/cvt_mesh.msgpack.gz` | 200k 级 CVT 网格，含逐格高程与气候字段 | 由 truth 采样的模拟载体 |
| `geology/plates.json` | 文件以 JSON 数组保存板块分组与欧拉极。没有板块时写入 `[]`。 | 地质层派生。 |
| `climate/climate_monthly.msgpack` | 地图显示逐月气候场。 | 同目录的 `climate_monthly.npz` 保存计算精度的月值，并用校验和绑定显示文件。 |
| `climate/koppen.json`、温度与降水图层 | 气候分类与专题栅格 | 气候层派生 |
| `tectonics.npz` | 连续构造的球面几何、运动与接触段 | 它是地质层的构造档案。 |
| `terrain_sources.npz` | 可选的地表阶段来源 | 它供诊断和画布条件装配使用。 |

地形生成、地球板块导入、高度图构建和接口保存共用[板块读写模块](../../src/dreamulator/map/plate_io.py)。接口和静态导出也返回数组。读取时优先查找行星目录下的 `geology/plates.json`，兼容旧路径 `plates.json` 和旧封装 `{"plates": [...]}`。分支缺少文件时继承上级，显式空数组表示本分支没有板块。读取旧世界不会改写文件。[反推工具](pipelines/map/plate-inference.md)输出的 `plate-candidates.json` 只描述候选分区，不能作为正式板块文件使用。

`refinement/` 下的模型条件场和推理瓦片按档位使用，原生地形与水文金字塔按根版本管理。
`display/` 是可选的本地高分辨率展示导出（如 DEM 与彩色图），不参与发布与静态导出。地图与
球面的卫星观看图由浏览器从 truth 与网格就地合成。

权威顺序是「高程 truth 优先」：4K 交换图、CVT 网格的 `cell.elevation`、卫星合成与区域
条件场都从 truth 派生。旧世界没有 truth 时回退到网格，并标记为 legacy。

导入高程的世界还在地质层 `input/elevation_sources/` 保存原始文件，区域包优先从原图
采样；网格与 4K 图仍是派生结果。导入的语义与重采样规则见[地图系统](pipelines/map/map-system.md)
的「高程语义与导入契约」。

## 3 分辨率阶梯

正式地形与水文使用[原生金字塔](pipelines/map/terrain-pyramid.md)。全球高程 `truth` 与对应的气候生成根版。
`720m`、`90m` 和 `30m` 逐级整分父格，按需覆盖，不要求整颗星球都细化。只有已验联合版本能提供该范围的正式细档水文。
模型预览可以单独显示，但不能与另一版河网拼成正式结果。导出窗口只重采样已有内容，不改变原生精度。

下表的 L0 至 L3 是按用途划分的数据产品，不是原生金字塔的档位。尤其不需要先生成整块大陆画布才能请求局部细档。

| 阶梯 | 典型分辨率 | 来源 | 用途 |
|------|------------|------|------|
| L0 模拟网格 | 5 万–20 万格（约 50 km/格） | 板块、构造与地形合成 | 气候、生态、文明与所有逐格计算 |
| L1 高程 truth 与卫星地表 | 默认每面有 2560×2560 像元，投影图为 8192×4096 像元。 | 高程取自真值，群系取自网格。 | 地图页与球面观看、区域条件场 |
| L2 画布 | 约 90 m/像素 | 整块大陆的 TD 生成、侵蚀与水文 | 区域查看、高清放大与区域包 |
| L3 区域细化 | 约 30 m/像素 | Terrain Diffusion 局部细化 | 单区域高清出图与外部工具交换 |

在生成世界中，网格参与地表计算。高程真值写出后，发布网格的高程从真值回采。导入世界保留原图来源。
画布、独立区域包和浏览器细化成果不能仅凭名义格距成为联合版本，也不直接修改全球真值。

## 4 权威、来源与过期

每条派生数据都应当能回答三个问题：从哪里来、用什么版本、什么时候过期。

- **来源**：输入投影记录每个消费者读取的输入字段与文件指纹；分支继承的输入按解析后的
  有效文件计算。
- **版本**：网格、4K 图、truth、区域包与画布条件场各自带内容哈希或指纹；调色板、
  编码器、重采样器版本变化时，产物同样失效。
- **过期**：构建计划优先比较输入投影，没有投影的旧构建回退到输入文件与派生文件的
  修改时间。地图页顶部的层条带显示哪些层需要重算。

truth 的哈希进入地质层与气候层的输入投影，`derived_from_truth` 记录在气候元数据中；
没有 truth 的旧产物按 legacy 处理。`map.yaml` 的 `data_model.layout_version`
记录布局版本，旧世界按版本读取 legacy 平铺路径。

## 5 分支

分支在某一层分叉，只保存分叉层及之后的数据：

- 在 `astronomy` 层分叉：相同物理与化学定律下的不同恒星系；
- 在 `geological` 层分叉：相同恒星系下的不同海陆与地形；
- 在 `climate` 层分叉：相同地质条件下的不同气候。

地图目录在分支中同样只存差异：与父世界逐字节相同的文件会省略并记入共享清单，静态
客户端读取父世界的同名文件。高精度 truth 按构建边界物化并按分支覆盖链读取：在
`geological` 层或更早层分叉并重建的分支把与分支网格同源的 truth 写入自己的
`maps/<planet>/terrain/`；在 `climate` 或更晚层分叉的分支不重建地质，沿用父分支或根
世界的 truth。地图端点、区域细化计划和静态导出统一按分支覆盖链查找，分支自有 truth
优先；静态导出对与根世界一致的 truth 保持共享去重。

## 6 存储与发布

- `maps/` 与 `layers/*/derived/` 是「input + 代码 + seed」的确定性产物，**不入 git**。
- 世界构建数据通过 `scripts/release/publish_world_data.py` 打包到固定 release，
  GitHub Pages 从 release 下载后做静态导出。
- 静态站发布前端需要的数据，包括世界与分支元数据、构建计划快照、地图网格与栅格（4K 高程、
  高程 truth、月度气候与网格类别及 `td-source` 条件来源）、天体目录、带星系邻域补充的
  背景天球与星空文化、聚落、文明领土与文明地图边界、起始模板与气候求解器包等；完整清单以
  `scripts/release/export_static.py` 与
  [静态能力矩阵](pipelines/frontend/static-capability-matrix.md)为准。卫星观看图由浏览器
  就地合成，画布与区域包留在本地。
- 静态站的浏览器自建世界保存在当前浏览器的 IndexedDB 数据库（`dreamulator-projects`）中，
  包含输入快照、五层构建产物、气候试算与区域细化成果，可随世界数据包（tar）导出与导入。
  OPFS 缓存浏览器合成的地表纹理等可重建观看产物，不进入世界数据包。两者与权威世界目录
  分离，不写入发布数据。
- 静态去重与发布裁剪见[地图系统](pipelines/map/map-system.md)与
  [地表核心](pipelines/map/display-raster.md)。

## 7 传输

API 与静态站共用同一套结果契约：

- API 由 FastAPI 路由提供，权威端点表见 `/docs`；
- 静态站由 `export_static.py` 导出，前端在静态模式下读取同名 JSON 与二进制文件；
- 两边共用 `MapMetadata`、`MapResultMetadata` 与前端类型，任何新增字段都需要同时更新
  导出脚本、静态客户端与统一客户端，规则见 `frontend/AGENTS.md`。

## 8 文档分工与唯一事实源

本文件只负责跨层的**文件布局、权威与派生关系、分辨率阶梯、过期判断、存储与发布**。
其余细节留在各自的单一事实源，互相之间用指针连接，不重复清单：

| 内容 | 单一事实源 |
|------|------------|
| 地图、网格与气候文件的路径、权威与派生 | 本文件 |
| 投影、高程导入契约、网格序列化与地图 API | [地图系统](pipelines/map/map-system.md) |
| 地形各阶段、湖盆、冰盖与导出算法 | [地质管线](pipelines/geology/geological-pipeline.md) |
| 原生坐标、版本、局部覆盖与裁窗 | [原生地形与水文金字塔](pipelines/map/terrain-pyramid.md) |
| 地面生成和排水核验 | [逐级细化](pipelines/map/terrain-refinement.md)与[区域水文](pipelines/map/region-hydrology.md) |
| 引擎 DAG、构建反馈与新鲜度 | [世界生成管线](pipelines/world-generation-pipeline.md) |
| 区域包、区域条件场与 TD 细化的文件格式 | [区域数据包](pipelines/map/region-pack.md) |
| L1 地表核心、truth 物化与卫星合成 | [地表核心](pipelines/map/display-raster.md) |
| 字段级 Pydantic 模型 | `src/dreamulator/map/models.py` |

发生冲突时，文件路径与权威关系以本文件为准；算法与语义以对应管线文档为准。新增地图
产物时，先在本文件登记路径、权威性与生命周期，再在实现文档里写算法。

## 9 相关文档

- [架构总览](architecture.md) — 目录结构、层级、分支与 input/derived 原则
- [世界生成管线](pipelines/world-generation-pipeline.md) — 引擎 DAG、构建反馈与数据流
- [地图系统](pipelines/map/map-system.md) — 网格、高程语义、导入契约与 API
- [地质管线](pipelines/geology/geological-pipeline.md) — 地形各阶段与导出
- [地表核心](pipelines/map/display-raster.md) — 高程 truth 机器、卫星配色公式与浏览器合成
- [区域数据包](pipelines/map/region-pack.md) — 区域条件场、细化与移交
- [高精度地形 truth 提案](proposals/map/terrain-truth-model.md) — 已接受并部分实现；剩余为导入世界细化升格、truth 编辑与兼容清理
