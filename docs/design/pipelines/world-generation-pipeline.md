# 世界生成管线总览

> 本文档是完整世界推演的**引擎目录**：每个引擎（层级）一行——依赖、产出、技术参考
> 指针。地图生成段的内部结构（`GeologicalEngine` 内嵌的七阶段地形管线）以嵌套小表表达。
> 各引擎的技术细节在对应文档，此处只给结构、依赖与指针。

---

## 引擎 DAG

完整世界推演按学科层级组织，`dreamulator build` 由 `engine/pipeline.py` 拓扑排序后
逐引擎执行（引擎经 `discover_engines()` 自动发现）：

```
physics → chemistry → astronomy → geological → climate → ecology → civilization
（无引擎）  （无引擎）   AstronomyEngine  GeologicalEngine*  ClimateEngine  EcologyEngine  CivilizationEngine
```

- **physics / chemistry 无引擎**：这两层的 input 为空即标准物理/化学，derived 无内容。
- **geological 是复合引擎**：内部按固定顺序执行地形管线的七个阶段（见下表）。气候由独立的
  `ClimateEngine` 构建，不属于地形阶段；地形管线的阶段选择包含 `climate` 时会明确报错并提示
  改用 `--only climate`。
- **climate 的 geological 依赖走 maps 不走 DAG**（`engine/climate.py`）：气候引擎从
  `maps/{planet}/` 读 geological 的 mesh 产物，而非层级 derived 文件。`terrain_config.yaml`
  中的 `climate:` 段是气候引擎与地质引擎共用的配置输入。

## 引擎目录

### API 构建反馈

管线在检查输入、开始计算、完成计算及使用缓存时报告真实阶段；分支构建补齐上游天文
数据时也报告准备阶段。API 使用这些事件提供后台构建与状态查询，显示当前引擎、已耗时、
失败原因和最终结果。它沿用同一管线的执行与缓存规则，不把引擎数量换算成完成时间百分比。
接口、状态含义及服务重启后的处理见[查询构建进度](../../usage/build-progress.md)。

### 各引擎的依赖与产出

| 引擎 | 层级 | requires | 产出 | 技术参考 |
|------|------|----------|------|---------|
| `AstronomyEngine` | astronomy | — | 恒星/行星派生参数、`system_catalog.yaml` 天体目录 | 无 pipeline 文档（缺口已登记 roadmap §七-2）；纯函数见 `engine/stellar_physics.py`、`satellite_dynamics.py`、`planet_dynamo.py` |
| `GeologicalEngine` | geological | astronomy | `maps/{planet}/` 保存压缩网格、地形和板块图层，可按需捕获阶段来源。 | [geological-pipeline.md](geology/geological-pipeline.md) |
| `ClimateEngine` | climate | astronomy, geological | 温度/降水/Köppen/风/洋流/月度场，写回 mesh | [climate-pipeline.md](climate/climate-pipeline.md) |
| `EcologyEngine` | ecology | climate, geological | 群系/NPP/可驯化/土纲/生物地理省图层 | [ecology-pipeline.md](ecology/ecology-pipeline.md)；设计动机见 [ecology-layer.md](../proposals/ecology/ecology-layer.md) |
| `CivilizationEngine` | civilization | ecology, climate, geological | 文明层 derived（消费 mesh 上的气候/生态字段） | [civilization-pipeline.md](civilization/civilization-pipeline.md)；Phase 3C 半结构化设计见 [civilization-layer.md](../proposals/civilization/civilization-layer.md) |

**地形管线七个阶段**（`GeologicalEngine` 内部，`map/terrain_pipeline.py:193`，
配置 = `terrain_config.yaml`；每阶段有内容指纹缓存，详见 geological-pipeline）：

| 阶段 | 名称 | 行号 | 细节 |
|------|------|------|------|
| 1/7 | CVT 网格 | `:296` | geological-pipeline §CVT |
| 2/7 | 板块剖分 | `:348` | 同 §板块（欧拉极分配在此阶段的字段分配里，不单列） |
| 3/7 | 构造时间演化 | `:397` | 同 §时间演化（Cortial 2019） |
| 4/7 | 边界检测 | `:491` | 同 §边界 |
| 5/7 | 地形合成 | `:575` | 同 §地形（海陆分类 water_class 在本阶段末尾写入） |
| 6/7 | 极地冰盖 | `:706` | 同 §8 极地冰盖（阶段开始前先标记封闭盆地湖泊，见 §9） |
| 7/7 | 导出 | `:893` | 同 §导出（大内流湖升级在本阶段开头） |

气候已由独立 `ClimateEngine` 构建，`stages` 选择 `climate` 会报错，不再属于地形阶段；
见 [climate-pipeline.md](climate/climate-pipeline.md)。冰盖之后、导出之前还有 truth 阶段
（`:715`）：物化 8K 高程 truth 并用它重采样网格，详见
[地质管线](geology/geological-pipeline.md) §10.1.1。

全球网格上不做河网汇流；渲染用的汇流、河流与湖泊在高分辨率画布链上计算，见
[canvas-chain.md](map/canvas-chain.md)。

区域后处理（管线之外）：**Gaea 局部精细化**——跑完全管线拿到地形/气候/土壤/植被后
选固定区域高分辨率细化，未实现，见 [gaea-refinement.md](../proposals/map/gaea-refinement.md)。

## 数据流

```
stellar/planets 参数（astronomy）
      │  luminosity / orbit / tilt / rotation / greenhouse
      ▼
GeologicalEngine ── terrain_pipeline 七阶段
      │  冰盖之后、导出之前物化 8K truth，并重采样 200k 网格
      │  maps/{planet}/terrain/truth.tif + mesh/ + geology/ + display/
      ▼
ClimateEngine ── 写回 mesh 气候字段，并导出 maps/{planet}/climate/
      ▼
EcologyEngine ── 群系 / NPP（消费 mesh 上的 T/P）
      ▼
CivilizationEngine ── 文明推演（消费地形/气候/生态底图）
```

DAG 之外还有一条观看链：卫星地表由浏览器表面合成器在打开地图页或球面页时就地出图，
解码高程 truth、按格 rasterize 群系类别、按群系反射色着色。它是纯派生观看产物，不进入
引擎 DAG，也不被后续层读取；服务端不渲染彩色图，构建不预渲染预览。技术参考见
[display-raster.md](map/display-raster.md)。

## 分支与增量重建

每个分支只重跑受影响的层（如 geological 层分叉只重跑地图段），引擎输出按层落在
分支目录；子阶段缓存按输入内容指纹失效（改 geography.yaml 不需要 `--force`）。
分支系统见 [layer-control-model.md](../proposals/methodology/layer-control-model.md) 与
[geological-pipeline.md](geology/geological-pipeline.md)。

HTTP 构建接口可以带 `start_layer`，让管线从指定层及其下游开始；`GET
/api/worlds/{name}/build-plan?branch=` 用与世界详情页相同的检查列出按 DAG 排序的引擎层、
最早上游待重算层和将重算的层链。构建成功会记录每层的输入投影：已登记共享参数按消费者
归属，未登记字段保持保守的整文件判断；状态优先比较投影，没有记录的旧构建回退到输入
YAML 与派生的 mtime 比较（地质层把 `maps/<planet>/` 算作派生）。每层按构建范围内的
产物判断，不要求 `world.yaml` 列出该层：没有 authored input、由引擎默认参数构建的层
只看派生是否存在，分支目录内的产物优先于从根目录继承的产物。参照世界根目录返回只读。
地图页的世界/分支栏用一条从左到右的层图标条显示这份计划，点击就地发起构建，完成后刷新
地图数据；计划是显示用的启发式，实际缓存仍由管线检查决定。接口细节见
[查询构建进度](../../usage/build-progress.md)。

## GCM 分支与高清画布

气候分支可从 GCM 字段读取长期月气候。演示世界的固定气候分支为 `gcm-t42`，
根世界的参数化气候用于快速诊断。地质来源改变时，先更新地形及冰盖，再刷新引擎气候、
GCM 地表输入和基准 GCM 运行，随后构建同分支的生态与文明输出。
GCM 降水通过完整原生父格与球面目标面积的交叠输出，过程分量分别保持月水量预算。
统计口径和接口见 [气候管线 14 节](climate/climate-pipeline.md#14-gcm-与参数化管线的定位后续开发)。

高清画布读取同批地质与气候来源。气候版本进入 TD 时，更新四个气候条件，
重新准备共享统计场，并完整生成地形块；两档总览图从同一批原生块输出。
已有河湖产物按新地形及月气候重算。画布条件、来源版本和生成接口见
[画布链 2.5 节](map/canvas-chain.md#25-条件场与气候通道)。
