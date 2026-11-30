# 架空世界设计模式

可复用的世界配置模板。每个模式说明概念、YAML 编码方式和源码引用。

---

## 模式 1：分支与层级继承

**概念**：类似 Git branch，在任意学科层（天文/地质/气候）分叉世界，
共享上游数据，仅存储分叉层及之后的修改。适用于 "what-if" 推演
（"如果大陆形状不同会怎样？"）。

**实现**：
- `data/worlds/<name>/branches/<branch>/branch.yaml` 声明 `fork_point` 层级
- 引擎通过 `LayerResolver.find_input()` 沿继承链向上搜索
- 数据合并使用 `_inherit: true` 标记，Pydantic `model_validator` 处理

**YAML 示例**：

```yaml
# data/worlds/myworld/branches/pangea/branch.yaml
name: pangea
fork_point: geological
description: "盘古大陆分支 — 在 geological 层分叉"
```

```
基础世界 (main)
├── maps/planet_earth/
│   ├── elevation.png           ← 基础地形
│   └── plates.json
│
└── branches/pangea/
    └── maps/planet_earth/      ← 存在时优先于父世界（map/manager.py 解析顺序）
        ├── elevation.png       ← 覆盖：盘古大陆
        └── plates.json         ← 重新生成
```

**参考**：
- `docs/design/architecture.md` — 层级架构与分支管理
- `src/dreamulator/resolver.py` — LayerResolver 实现
- `src/dreamulator/branch_manager.py` — Branch CRUD

---

## 模式 2：双星 / 多星系统

**概念**：在 `stellar.yaml` 中声明多个恒星，通过 `orbits` 表定义
层级轨道关系（如 A-B 互绕 + 行星绕 AB 质心）。

**YAML 示例**：

```yaml
# layers/astronomy/input/stellar.yaml
stars:
  - id: star_A
    spectral_class: G
    mass: 1.0
    position: { x: -0.5, y: 0, z: 0 }

  - id: star_B
    spectral_class: K
    mass: 0.7
    position: { x: 0.5, y: 0, z: 0 }

orbits:
  # 双星互绕（质心在原点）
  - body_id: star_A
    parent_id: null
    semi_major_axis_au: 0.5
    eccentricity: 0.0

  - body_id: star_B
    parent_id: null
    semi_major_axis_au: 0.5
    eccentricity: 0.0
    mean_anomaly_epoch_deg: 180  # 与 A 相对

  # 行星绕双星质心（P-type / circumbinary）
  - body_id: planet_tatooine
    parent_id: null              # 绕系统质心
    semi_major_axis_au: 2.5
    eccentricity: 0.02
```

**参考**：
- `src/dreamulator/models/world.py` — Star/OrbitBody 模型
- `src/dreamulator/engine/astronomy.py` — 双星宜居带计算
- `src/dreamulator/viewers/utils/scale.ts` — `computeOrbitalPosition()` 多层级位置解析

---

## 模式 3：行星类型与水文配置

**概念**：通过 `planet_type`、`atmosphere`、`hydrosphere` 等字段
定义行星表面特征。`PlanetMesh` 根据类型自动着色。

**YAML 示例**：

```yaml
# layers/geological/input/planets.yaml
bodies:
  - id: planet_earth
    planet_type: terrestrial
    mass_earth: 1.0
    radius_km: 6371
    hydrosphere:
      water_coverage: 0.71
    atmosphere:
      surface_pressure_atm: 1.0
      composition:
        N2: 0.78
        O2: 0.21
        Ar: 0.009

  - id: planet_ocean
    planet_type: ocean_world        # 类地 + 100% 海洋
    mass_earth: 1.2
    radius_km: 6800
    hydrosphere:
      water_coverage: 0.98
    atmosphere:
      surface_pressure_atm: 3.0

  - id: planet_gasgiant
    planet_type: gas_giant
    mass_earth: 318
    radius_km: 69911
```

**行星类型表**（`PlanetMesh.tsx::PLANET_TYPE_LABELS`）：

| Type | 中文 | 渲染 |
|------|------|------|
| `terrestrial` | 类地行星 | 蓝绿褐混合（基于 water_coverage） |
| `gas_giant` | 气态巨行星 | 橙棕色 |
| `ice_giant` | 冰巨行星 | 青蓝色 |
| `ocean_world` | 海洋世界 | 深蓝色 |
| `dwarf` | 矮行星 | 灰棕色 |

**参考**：
- `src/dreamulator/models/world.py` — Planet 模型
- `src/dreamulator/viewers/PlanetMesh.tsx` — `getPlanetColor()`

---

## 模式 4：CVT 网格参数化

**概念**：调整球面 CVT 网格参数以控制地形精度和生成时间。

**YAML 示例**：

```yaml
# layers/geological/input/terrain_config.yaml
seed: 42
num_nodes: 100000     # 节点数（引擎默认；现行标准世界用 200000）
jitter_sigma: 0.3     # Fibonacci 初始扰动（0 = 无扰动，0.3 = 推荐）
lloyd_iterations: 8   # Lloyd 松弛迭代次数（越高 cell 越均匀）
```

**参数指南**（200k cell ≈ 51 km/cell，地球级世界现行标准；量级参考：mesh 阶段
200k 约 2.5 s——Numba 内核优化后，全管线（含构造演化 + 气候）基线 ~391 s，
见 roadmap v0.36.0 口径）：

| 场景 | num_nodes | lloyd_iterations |
|------|-----------|-----------------|
| 快速原型 | 32768 | 4-5 |
| 引擎默认 | 100000 | 8 |
| 现行标准（earth / 演示世界） | 200000 | 8 |

**参考**：
- `src/dreamulator/map/pipeline_types.py` — TerrainPipelineConfig
- `src/dreamulator/map/cvt_mesh.py` — `generate_cvt_mesh()`, `fibonacci_sphere()`
- `docs/design/pipelines/geology/geological-pipeline.md` §3 — CVT 网格生成算法

---

## 模式 5：地形配置覆写

**概念**：通过 `terrain_config.yaml` 覆写高程范围、海平面、噪声等参数。

```yaml
# layers/geological/input/terrain_config.yaml
elevation_min_m: -11000
elevation_max_m: 9000
sea_level_m: 0.0

# 地形合成
continental_elevation_m: 850      # 大陆基准高程
oceanic_elevation_m: -3800        # 洋底基准高程
boundary_influence_km: 500        # 构造边界影响半径
convergent_uplift_m: 4000         # 汇聚边界抬升
divergent_depth_m: 2000           # 离散边界下沉

# 噪声
noise_octaves: 6
noise_persistence: 0.5
noise_lacunarity: 2.0
noise_amplitude_land_m: 600
noise_amplitude_ocean_m: 300
```

**不同世界类型的推荐值**：

| 参数 | 类地行星 | 干旱世界 | 海洋世界 |
|------|---------|---------|---------|
| `sea_level_m` | 0 | -500 | +200 |
| `continental_elevation_m` | 850 | 600 | 400 |
| `noise_amplitude_land_m` | 600 | 800 | 300 |

**参考**：
- `src/dreamulator/map/pipeline_types.py` — TerrainPipelineConfig
- `src/dreamulator/map/terrain_synthesizer.py` — `synthesize_terrain()`

---

## 模式 6：地图图层依赖图

**概念**：通过 `registry.yaml` 声明栅格/矢量图层的依赖关系，
DAG 引擎在 upstream 修改时自动标记 downstream 为 `stale`。

```yaml
# <world>/maps/<planet>/registry.yaml（注册表随地图产物存放）
raster_layers:
  elevation:
    layer_type: elevation
    source: imported
    file_path: elevation.png
    depends_on: []
    stale: false
  temperature:
    layer_type: temperature
    source: engine-derived
    depends_on: [elevation]
    stale: true        # elevation 更新 → BFS 级联标记 stale

vector_layers:
  plates:
    layer_id: plates
    format: plates-json
    depends_on: [elevation]
    stale: false
  provinces:
    layer_id: provinces
    format: geojson
    depends_on: [plates]
    stale: true
```

**图层标识**（`MapLayerType`）：栅格层 `elevation`（可编辑）、`terrain` /
`temperature` / `precipitation` / `biomes` / `plates_raster` / `boundaries`
（引擎派生）；矢量层 `plates` / `provinces`（文明行省，可编辑）。

**级联失效**：`mark_downstream_stale()` BFS 遍历依赖图。

**参考**：
- `src/dreamulator/map/manager.py` — `mark_downstream_stale()` / `update_registry_on_elevation_change()`
- `src/dreamulator/map/models.py` — MapMetadata, MapLayerRegistry, MapLayerType
- `docs/design/pipelines/map/map-system.md` — 图层依赖关系 DAG

---

## 模式 7：地图自适应配色

**概念**：地形着色自动适配行星实际高程范围——色标断点基于 `elevMinM`/`elevMaxM`/
`seaLevelM` 动态计算，无需手动调色；地球类/浅海/深谷世界同一套代码自动适配。
配色方案（海洋 NOAA ETOPO1 + 陆地 ESRI Natural Earth）与断点公式见
[map-system.md](../design/pipelines/map/map-system.md) 的渲染章节与
`src/viewers/map/utils/colorScales.ts` 的 `generateAdaptiveTerrainScale()`。

---

## 模式 8：PID 自适应参数调节

**概念**：比例-积分-微分控制器（PID controller）用于自动调节模拟参数，使系统在
变化条件下缓慢收敛到目标状态（板块数量稳定、海陆比等），模拟真实地质过程的惯性。
当前唯一接线用途：构造演化的板块裂解率 λ₀ 调节（板块数量稳定在 12–15）。
算法细节（滑动平均 / 触发阈值 / 调整上限）与实现见
[../knowledge/geology/cortial_2019_notes.md](../knowledge/geology/cortial_2019_notes.md)
§D.12；代码在 `src/dreamulator/map/tectonic_simulator.py` 的 `_evolve_cortial2019()`。

---

## 模式 9：地理锚定（geography.yaml）

**概念**：默认地形是纯程序化的（大陆落在哪由纬度偏好 + fBm 决定，作者无法控制）。
对于已经在设定文档里写死海陆格局的"样板世界"，用机器可读的 `geography.yaml`
把命名地貌编码为**锚点**，引擎据此构建逐 cell 陆地偏置场并以全局阈值分配地壳，
让"主大陆在 90°W、远侧洋在 0°"这类设定真正落地。

这是"受控想象引擎"的典型范例：作者给定宏观格局（锚点），程序补全微观细节
（fBm 海岸线、岛链碎裂），两者经一个混合权重 (`anchor_weight`) 调和。

**业界先例**：Gleba 的"自定义陆块概率图导入"、Azgaar 的 heightmap 模板/手绘。

```yaml
# layers/geological/input/geography.yaml
version: 1
land_fraction_target: 0.28      # 缺省则用 terrain_config.target_land_fraction
hemisphere_land_bias: 0.10      # >0 北半球偏陆（sin(lat) 平滑加权）
reapply_after_tectonics: true   # 构造演化后重新锚定（防大陆随板块漂移）

features:
  - name: 主大陆
    kind: continent             # continent/archipelago/plateau/ocean_basin/
    lon: -90.0                  #   rift_sea/shallow_sea/isthmus
    lat: 0.0
    radius_deg: 35.0            # 圆半径；拉长特征 = 半短轴（半宽）
    strength: 0.85              # + 陆地 … − 海洋；|s|>1 可"切开"下伏大陆
    elongation: 1.6             # 半长轴/半短轴（≥1，1=圆）
    bearing_deg: 0.0            # 半长轴朝向（0=北，90=东）

  - name: 裂谷海
    kind: rift_sea
    lon: -90.0
    lat: 0.0
    radius_deg: 3.0
    strength: -2.0              # 强度须超过主大陆(+0.85)才能切穿
    elongation: 11.0            # 狭长裂谷
    bearing_deg: 0.0

  - name: 南极浅海
    kind: shallow_sea
    lon: 0.0
    lat: -90.0
    radius_deg: 20.0
    strength: -0.2
    elevation_target_m: -120.0  # 高程钉扎：陆缘浅海 120 m 水深
    pin_strength: 1.0           # 0–1；核提供空间软边
```

**调参要点**：

| 目标 | 做法 |
|------|------|
| 大陆落在指定位置 | 正 strength 锚点，半径按目标面积反推 |
| 大洋保持无陆 | 负 strength 锚点覆盖该区域 |
| 裂谷切开大陆 | rift_sea 的 `|strength|` 须大于下伏大陆 strength |
| 群岛而非整块大陆 | 弱正 strength（~0.1–0.2），让 fBm 噪声把陆地碎成岛链 |
| 全球海陆比 | `land_fraction_target`（全局阈值精确命中） |
| 陆缘浅海 / 地峡高度 | `elevation_target_m` 钉扎（负=水深、正=陆高，相对校准海面）；默认只调与目标同侧的格子、不改海陆 |
| 用钉扎造陆桥或开海峡 | 钉扎地物加 `pin_crosses_sea_level: true`，允许把格子拉过海平面 |
| 临界海峡（冰期关闭） | 浅海钉扎 + `terrain_config.yaml: sea_level_offset_m: -120` |
| 裂谷不被横穿造山抬出海面 | 自动：强负偏置场抑制汇聚抬升（无需作者干预） |
| 手绘大陆大形 | 上传 `geography_raster.png` 灰度概率图，与 feature 叠加（Gleba 模式） |

**已知限制**：
- 海岸线偏直（海陆判定在 cell 粒度 ~51 km，见 geological-pipeline.md §4.4）
- 钉扎后不重跑校准：大陆级钉扎（>5% 表面）会偏离 `land_fraction_target`，需自调
- `sea_level_offset_m ≠ 0` 时前端色标仍按 0 m（实验旋钮定位）

**参考**：
- `docs/design/pipelines/geology/geological-pipeline.md` §4.4 — 地理锚定算法与注入点
- `src/dreamulator/map/geography.py` — `GeographySpec` / `build_land_bias_field()` / `apply_geography_crust()`
- `data/worlds/demo/layers/geological/input/geography.yaml` — 演示世界实例

---

## 模式 10：文档模板渲染（Jinja2 占位符）

**概念**：世界事实（天体物理、气候/生态聚合等）的单一来源是 `system_catalog.yaml`
+ 各层 `*_summary.yaml`，由 `guard/facts.py::build_fact_context` 组装为**事实上下文**
（见 harness.md §5）。此前参数还被**手抄**进多个 Markdown 文档、衍生值靠手算，
改一次参数要手动同步多处且屡有遗漏。现在：参数表类文档写 **Jinja2 占位符**，
在**读取时**（API `layer-documents`/`design-documents` 端点）与**静态导出时**
（`export_static.py`）统一从事实上下文渲染；**渲染产物不落盘、不进 git**——渲染是
<1ms 纯函数，是缓存而非引擎产物。模板因此成为唯一被 git 跟踪的来源，从机制上
杜绝漂移。

占位符**按实体寻址**：`{{ entities.<id>.<field> }}`（天体，稳定 ID）+ 
`{{ aggregates.<layer>.<field> }}`（气候/生态/文明聚合）。旧的角色键
（`body` / `star` / `orbit` / `derived` / `satellite`）已废弃。

```markdown
<!-- 模板化前（手抄，易漂移） -->
| 太阳日 | **3.42 天（82.0 小时）** | 1/(1/3.25 − 1/67) |

<!-- 模板化后（渲染时从事实上下文填充） -->
| 太阳日 | **{{ entities.satellite_demo.solar_day_days | round2 }} 天（{{ entities.satellite_demo.solar_day_days | hours | round1 }} 小时）** | 1/(1/{{ entities.satellite_demo.rotation_period_days }} − 1/{{ entities.planet_giant.period_days | round0 }}) |
```

**Filter 清单**（`doc_render.build_environment()`）：

| filter | 作用 | 示例 |
|--------|------|------|
| `round0`/`round1`/`round2` | 四舍五入到整数/1/2 位 | `{{ entities.planet_giant.period_days \| round0 }}` → 67 |
| `hours` | 天 → 小时（×24），常与 round 组合 | `{{ entities.satellite_demo.period_days \| hours \| round0 }}` → 78 |
| `pct` | 小数 → 百分比字符串 | `{{ entities.star_demo.evolution_progress \| pct }}` → 8.8% |
| `group` | 千分位分组定长（`group`/`group(1)`） | `{{ entities.satellite_demo.hill_radius_km \| group }}` → 66,715 |
| `"%.2f"\|format(...)` | 定长小数（保尾随零） | → 1.20 |

**降级行为**（`render_body()` 返回 `(text, rendered)`）：

| 情形 | 行为 |
|------|------|
| 无占位符的文档 | 原样直通，`rendered: true` |
| 缺 `system_catalog.yaml`（fresh clone / 分支未构建） | 返回模板原文 + `rendered: false`，前端显示横幅提示 |
| 个别变量缺失（节被按需省略） | 按源码回显 `{{ path }}`，不崩溃 |
| 语法错误 / 沙箱违规 | 返回原文 + warning 日志，`rendered: false` |

**分支继承**：分支继承父世界的模板，但用**分支自己的** `system_catalog.yaml`
渲染。覆写了天文 input 却未构建 derived 的分支**不回退**根世界数据——那可能已是
不同的恒星系——而是降级显示源码。

**调参要点**：

| 目标 | 做法 |
|------|------|
| 参数表数值模板化 | 确认字段在 `system_catalog.yaml` 对应实体中存在，写占位符 + 选合适 filter |
| 链式手算量 / 观测量 / 叙事量 | 保留手写（不做成占位符） |
| 定长小数（如 1.20） | `"%.2f" \| format(...)`（`round2` 会丢尾随零） |
| frontmatter | 永不渲染——标题/tags 勿放占位符 |

**参考**：
- `src/dreamulator/doc_render.py` — `parse_frontmatter()` / `load_render_context()` / `render_body()` / filters
- `src/dreamulator/guard/facts.py::build_fact_context` — 事实上下文（实体 + 聚合）
- `src/dreamulator/engine/physical_inputs.py::build_system_catalog` — `system_catalog.yaml` 的生产者（含卫星动力学派生量：`hill_radius_km`/`a_rh_ratio`/互希尔间距/`synchronous_orbit_radius_km`/自转轴方位；物理源 `engine/satellite_dynamics.py`）
- `docs/design/roadmap.md` #22 — 世界参数单一来源（两阶段）背景
- `data/worlds/demo/layers/astronomy/input/orbital_dynamics.md` — 演示世界模板化实例

---

*模式将持续从代码库中提取和补充。每个模式的 "参考" 给出了源码位置以便查阅。*

## 模式 11：世界气候声明（climate.yaml）

**概念**：气候分类的 cell 级结果（UCC 码）栖身在一个**世界级上下文**里——
「全行星都是 `An`」对金星和对冰封海洋意义完全不同。作者用 `climate.yaml`
声明这个上下文（行星气候态 + 递减率等），引擎把它抄进 UCC 导出文件的元数据；
声明住 YAML、产品住 msgpack，两层永不相混。这是「方案与档案分离」原则在
作者侧的落点。

**业界先例**：行星气候态类型学（runaway / moist greenhouse / temperate /
snowball 的全球均温分档，Wolf 2017；Goldblatt 2015）——学界行星级分类与
格点级分类（Köppen 谱系）本就分属两层，本模式把两层显式接起来。

注释齐全的样例（含各状态的判定线索与现行递减率声明值）：
`docs/ucc/climate-input.sample.yaml`，放置到 `layers/climate/input/climate.yaml`
即生效路径；字段语义规范见 `docs/ucc/specification.md` §5.1。

```yaml
# 最小可用（全部字段可省——缺席即引擎默认）
version: 1
climate_state: temperate        # 行星气候态（词汇见样例注释）
lapse_rate_c_per_km: 6.5        # -H 高地修饰语的环境递减率
```

## 模式 12：固定气候分支（climate_source: gcm）

**概念**：作者有时想让某个分支的气候直接采用一次全球气候模式（GCM）运行的结果，而不是
EBM 引擎的模拟结果，比如拿 GCM 当作这个世界气候的参照版本，再在它上面推演生态和文明。
固定气候分支在 climate 层分叉，天文层和地质层从父世界继承；`branch.yaml` 里的
`climate_source: gcm` 让气候引擎只导入预先算好的逐格字段，不做模拟，`--force` 也不例外。
下游的生态层和文明层照常从这份气候构建。GCM 的结果属于模型态，所以它只出现在分支上，
这与「模型态只写在分支上」的规则一致。

**数据放置**：逐格字段文件 `layers/climate/input/gcm_fields.msgpack.gz` 是作者指定的输入，
但 `build` 无法重新生成它（重新生成要跑好几个小时的 GCM），而且体积在几十 MB 量级，
所以它不进 git，随 `worlds-data` release 发布。旁边的 `.provenance.json` 进 git，记录来源
运行、代码版本、文件的 SHA-256 和网格指纹。

**两道校验**：构建时文件的 SHA-256 必须和 provenance 一致，继承网格的指纹（格点 id、经纬度、
高程、海陆掩膜）必须和生成字段时一致。父世界地形一旦变化，GCM 运行本身就失效，构建会失败
并要求在新网格上重跑 GCM，不会悄悄沿用旧数据。

```yaml
# data/worlds/<world>/branches/<branch>/branch.yaml
name: <branch>
parent: null
fork_layer: climate          # climate_source: gcm 要求在 climate 层分叉
description: 气候层固定为 ExoPlaSim T42 GCM 结果（712 ppm 冷启动基线），不由气候引擎模拟
climate_source: gcm          # engine（默认，模拟）或 gcm（导入固定的 GCM 字段）
```

**参考**：
- `src/dreamulator/models/branch.py` — `ClimateSource` 枚举与分叉层校验
- `src/dreamulator/gcm/fields.py` — 字段文件读写、网格指纹、`apply_field_set`
- `src/dreamulator/engine/climate.py` — `_climate_source` 与 `_apply_pinned_gcm_climate`
- `docs/usage/exoplasim-gcm.md` §9 — 建立分支、输出字段文件、release 发布与校验规则

## 模式 13：有年代来源的俯冲侧别

作者可以在 `layers/geological/input/plate_history.yaml` 声明稳定板块对的下插关系。
地形、海沟和岛弧消费同一当代来源，运动学演化按地质年龄查询其有效时段。
该模式适合板块编号已经固定的世界，来源的年代范围与地物形状分别记录。

```yaml
subduction_polarities:
  - id: western_slab
    plates: [plate_west, plate_east]
    down_going: plate_west
    source_kind: author
    evidence: 作者规定的西侧下插关系
    valid_from_age_myr: 30
    valid_until_age_myr: 0
```

年代单位为距今百万年；较老端点包含，较新端点属于下一时段，当代零年龄包含。
省略 `valid_from_age_myr` 时，声明只用于当代。观测来源将 `source_kind` 设为 `observation`，
并在 `evidence` 中提供资料引用。相同板块对的相反方向在重叠年代内构成输入冲突。
板块旋转保留编号；板块裂解后的父子继承和沿边界分段方向由后续历史契约扩展。

参考实现为 `map/subduction_polarity.py` 与 `map/orogen_contract.py`，
字段语义见 [历史契约 3.4](../design/proposals/geology/history-contract.md#34-作者输入格式)。

## 模式 14：固定来源的地形批次

地形来源采用后，生成输入按独立批次保存。`canvas.json` 的 `height_refinement` 记录连续来源、
参考高程哈希和求积阶数，`coarse_source` 记录六通道 TD 共享场及其统计参照的相对路径、形状与哈希。
新均值与已接受的均值减第五百分位之差分别保存，四个气候编码通道保持该批次的参考值。
常规生成 worker 校验这些字段后再生成高清地形，原批次可继续作为创作参照。

常规 `canvas refine` 按画布显式选择原生山带来源，从原始 S3 参考准备完整新目录。
作者配置、地质来源档案、造山契约和模型快照共同构成输入依据；球面条件积分及共享统计场
通过核验后安装整批。选定来源的准备回执与布局一起保存，完整高清采用按其范围另行验收。
各画布可显式选择已接受的统计参照。原 S3 高程参考与接受统计分别记账，参照的完整条件、
共享场哈希和查询顺序一同封装；条件相同时直接复用参照，来源变化时保留其统计幅度。

地质来源可另行保存为 `terrain_sources.npz` 与 `terrain_sources.json`，后者采用
`terrain-source-fields-v1` 并记录源网格精度、数组单位及地形指纹。原阶段数组与连续重建结果分别保存，
地形版本改变后重新生成对应来源。地质来源导出属于可选的开发和生产准备入口，
其输出与其他推导产物遵循相同的存储规则。

接口见 [画布管线 2.5.2](../design/pipelines/map/canvas-chain.md#252-连续地形来源)
与 [地质管线 7.6](../design/pipelines/geology/geological-pipeline.md#76-参数表)。

## 模式 16：可移交的局部区域包

作者可以给独立局部高度图配一份显式月气候，生成同时包含高程、TD 条件场与月径流的区域包。
这个包可以交给另一套环境细化和渲染，来源世界的数据不必随包保留。
气候声明使用地表月均温及参考月降水量，空间场与高程的覆盖范围相同。

```yaml
temperature_basis: surface
description: 作者提供的局部气候情景。
temperature_C: temperature-monthly.npy
precipitation_mm: precipitation-monthly.npy
```

两个空间数组的形状同为 `(N, N, 12)`，文件名相对于 YAML 所在目录解析。
源像素尺度、高程映射、窗口放置假设与气候说明都随包归档；未给出输入的生态和冰厚仍保持缺失。
完整参数由[局部图入口](../usage/cli.md#独立局部高度图)维护，输入契约由[区域包实现参考](../design/pipelines/map/region-pack.md)维护。
源码为 `src/dreamulator/map/region_import.py` 与 `src/dreamulator/map/region_inputs.py`。

## 按来源尺度选择局部细化

创作时先声明输入可靠表达的尺度，再选择原图水文、原图混合或地形重绘。
下面的 YAML 是任务规划示例，供创作者记录来源假设；它不作为区域命令的配置文件读取。

```yaml
source:
  native_resolution_km: 50.0
  description: 原图表达区域地势，上传前插值到较细的文件网格。
refinement:
  mode: blend
  preserve_wavelength_km: 200.0
  cap_depression_depth: false
```

执行时将这些值传给 `region build` 的模式与尺度选项。原图输入保留，供体与混合结果分别保存，
可选排水修整作为显式地形编辑。水文与渲染使用最终采用高程，小窗从同一母网格裁出。
模式枚举与分频实现在 `src/dreamulator/media/terrain_blend.py`，编排与缓存核查在
`src/dreamulator/media/terrain_refine.py`；参数用法见[地形视频链](../usage/terrain-chain.md#②-区域构建与细节模式)。

## 模式 18：保留原图的高程输入

作者上传的原始高度图和映射属于地质输入，显示栅格与球面网格属于构建产物。
API 在 `layers/geological/input/elevation_imports.yaml` 按行星登记声明，并以内容哈希保存原图。
分支覆盖声明时保持父世界不变，删除构建产物后可以从原图和种子重建。

下面的声明示意采用仅陆地灰度图，白色代表 6000 m，海底统一假设为 −3800 m。
实际哈希由 API 根据上传字节生成，作者不应手填占位值：

```yaml
planet_gaia:
  sha256: <上传原图的六十四位 SHA-256>
  provenance:
    source_format: png-8bit
    source_filename: authored.png
    output_resolution: [2048, 1024]
    mapping:
      mode: threshold
      sea_level: 0.0
      max_m: 6000.0
      seafloor_m: -3800.0
```

原图以 `input/elevation_sources/<sha256>.bin` 保存，解码器按内容识别格式。
实现见 `map/elevation_input.py` 与 `engine/geological.py`，完整契约见
[地图系统](../design/pipelines/map/map-system.md#高程语义与导入契约)。

## 模式 19：用配方恢复真实基础地形

真实数据导入的世界在地质输入中声明导入配方。另一台机器根据同一配方选择兼容的数据包，随后在分支上计算模型结果。基础地形与气候观测分开准备，地球主世界保留真实观测状态。

下面的地质配置声明 ETOPO1 冰面高程、4096 × 2048 像素栅格、200000 个网格节点和种子 42：

```yaml
elevation_source: imported
terrain_import:
  provider: etopo1
  dataset: etopo1_ice_surface_grid_registered
  resolution: [4096, 2048]
  mesh_nodes: 200000
  seed: 42
  importer_version: 1
```

执行 `dreamulator data fetch earth --branch climate-dev` 时，命令按有效配方查询固定索引，校验发布包并准备基础地形。已有气候参考不能通过基础地形包覆盖。
包边界与兼容性由[真实地球数据管线](../design/pipelines/geology/earth-real-data.md#11-版本化基础地形包)维护，下载依赖和离线安装由[数据包用法](../usage/cli.md#数据包data)维护。
实现见 `src/dreamulator/map/pipeline_types.py` 与 `src/dreamulator/datapkg/`。
