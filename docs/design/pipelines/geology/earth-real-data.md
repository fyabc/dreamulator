# 真实地球数据导入（earth 主世界）

> 本文档汇总 earth 验证世界所需的**真实地球输入数据**：来源、格式、许可、导入脚本、
> 输出与相互依赖。与「气候验证观测数据」分开——后者见 [climate-validation.md](../climate/climate-validation.md)。

---

## 1. 概览

earth 主世界的 `maps/planet_earth/` 数据**不是合成管线生成的**，而是由四个专用
导入脚本从真实数据集重建，按依赖顺序执行：

```
ETOPO1（高程）──► PB2002（板块+地壳）──► GSHHG（水掩膜）──► NCEP/GPCP/Beck（气候观测）
```

| # | 数据 | 来源 | 许可 | 导入脚本 | 输出字段 |
|---|------|------|------|----------|----------|
| 1 | **ETOPO1** 高程 | NOAA NGDC | Public domain | `import_earth_elevation.py` | `elevation` |
| 2 | **PB2002** 板块 | Bird 2003 (doi:10.1029/2001GC000252) | ODC-BY | `import_earth_tectonics.py` | `plate_id`、`crust_type`、`boundary_type` |
| 3 | **GSHHG** 水掩膜 | Wessel & Smith 1996 | LGPL-3 | `import_earth_watermask.py` | `water_class` |
| 4 | **NCEP/GPCP/Beck/SODA** 气候 | NOAA PSL / figshare / APDRC | 见下 | `import_earth_climate.py` | `koppen_class`、`temperature_C`、`precipitation_mm`、`ocean_current_east/north_m_s`、月均 msgpack |

地球原始数据缓存位于 `work/earth/`。其中 `etopo1/` 保存高程，`pb2002/` 保存板块与地壳数据，`gshhg/` 保存海岸线和湖岸线，`koppen/` 保存 Beck 压缩包与观测栅格。NCEP、GPCP 与 SODA 数据位于 `work/climatology/`。这些缓存均不纳入 Git。下载与导入共用 `DREAMULATOR_WORK_DIR` 指定的工作根目录，详见[气候验证工作流](../../../usage/climate-validation-workflow.md)。

### 1.1 版本化基础地形包

开发数据包已经实现。发布程序只执行高程、板块和水域导入，并在独立暂存目录生成基础地形。包中恰好包含目标行星的 `elevation.png`、`plates.json`、`map.yaml` 和一个网格文件；网格可以使用现行压缩 MessagePack 格式或兼容的旧压缩 JSON 格式。气候观测另行导入，模型气候在分支上计算。

清单记录导入配方、网格格式版本、兼容性指纹、代码版本和逐文件摘要。兼容性指纹由配方与网格格式决定，代码版本只记录来源。仓库中的固定索引 `data/dev-data/index.json` 记录发布资产以及包摘要和清单摘要。下载和离线安装都必须匹配该索引。

安装器先校验清单版本、配方指纹、四个文件的路径与摘要、网格的种子与节点数，并检查网格不含气候数据。全部通过后才写入目标目录，单个文件使用原子替换；四个文件并非一次目录事务。已有气候网格会触发拒绝，避免基础地形安装清除地球观测或模型结果。地球主世界的后续计算提示始终指向分支。

实现由 `src/dreamulator/datapkg/`、`src/dreamulator/cli_data.py` 和 `scripts/release/publish_dev_data.py` 维护。安装命令与依赖见[数据包用法](../../../usage/cli.md#数据包data)。

---

## 2. 数据源明细

### 2.1 ETOPO1 高程（`import_earth_elevation.py`）

- **URL**：`https://www.ngdc.noaa.gov/mgg/global/relief/ETOPO1/data/ice_surface/grid_registered/netcdf/ETOPO1_Ice_g_gmt4.grd.gz`
- **格式**：NetCDF（gzip），10801×21601，1 arc-minute（~1.8 km）。
- **流程**：下载 → 重采样到 4096×2048 → 建 CVT 网格（`num_nodes` 可配，earth 用 200 000）
  → 逐 cell 采样高程 → 写 `elevation.png` + `cvt_mesh.json` + `map.yaml`。
- **注意**：默认 `--output-dir` 指向 `layers/geological/input/maps/earth`（历史遗留，非标准
  `maps/planet_earth`）。导入到 earth 主世界必须显式传
  `--output-dir <world>/maps/planet_earth`。

### 2.2 PB2002 板块 + CRUST1.0 地壳 + PB2002 边界（`import_earth_tectonics.py`）

- **URL**（板块几何）：`https://raw.githubusercontent.com/fraxen/tectonicplates/master/GeoJSON/PB2002_plates.json`
- **URL**（欧拉极）：`https://mirror.pyrocko.org/peterbird.name/oldFTP/PB2002/PB2002_poles.dat.txt`
- **URL**（边界步骤）：`https://mirror.pyrocko.org/peterbird.name/oldFTP/PB2002/PB2002_steps.dat.txt`
- **URL**（地壳类型）：`https://igppweb.ucsd.edu/~gabi/crust1/crust1.0-addon.tar.gz`
- **流程**：52 板块多边形 → 点-in-多边形分配 `plate_id` → **地壳类型**采样 CRUST1.0
  （Laske et al. 2013，36 种地壳类型 → continental/oceanic/transitional）→ **边界类型**采样
  PB2002 `steps.dat`（7 类手工分类 SUB/OSR/OTF/CRB/CTF/OCB/CCB → convergent/divergent/
  transform，最近步段距离 ≤ 200 km 赋值）→ 写 `plates.json`。
- **地壳口径**：CRUST1.0 真实地壳类型 → continental ~33% / transitional ~5% / oceanic ~62%
  （含大陆架为 continental，大陆坡/岛弧/裂谷/减薄地壳为 transitional）。

### 2.3 GSHHG 水掩膜（`import_earth_watermask.py`）

- **URL**：`https://www.soest.hawaii.edu/pwessel/gshhg/gshhg-shp-2.3.7.zip`
- **格式**：ESRI shapefile（自写极简 `.shp` 解析器，无额外依赖），用 intermediate 分辨率的
  L1（岸线/陆地）+ L2（湖泊）+ L5（南极冰缘）。南极洲的**陆地由冰缘 L5 界定**（L1 是基岩岸线，
  冰盖覆盖后基岩岸线多在海底），需把 L5 并入陆地多边形，否则南极洲整块被判成海洋。
- **流程**：GSHHG 5 级层级（ocean=0/land=1/lake=2/…）→ `classify_ocean_land` 逐 cell 判定 →
  内陆湖泊按面积分档（阈值 = 海洋调节尺度² = 60 000 km²）：里海/红海/黑海 → `ocean`，
  死海/吐鲁番 → `land`。红海/黑海在 GSHHG 岸线里已通过窄海峡连通为海洋，**与 200k 网格
  分辨率无关**（海峡不会被低精度堵死）。
- **纯函数**：`water_bodies.py`（`read_shp_polygons`、`points_in_rings`、`rings_area_km2`、
  `classify_ocean_land`）。

### 2.4 NCEP/GPCP/Beck 气候观测 + SODA 洋流（`import_earth_climate.py`）

- **Köppen**：Beck et al. (2018) Present Köppen-Geiger，5 arc-min
  （`https://doi.org/10.1038/sdata.2018.214`，figshare 下载，CC-BY）。
- **温度**：NCEP/NCAR Reanalysis 1 `air.mon.ltm.nc`（2.5° 月均气候态，NOAA PSL）。
- **降水**：GPCP v2.3 `precip.mon.mean.nc`（2.5° 月均，NOAA PSL，需算 12 月气候态）。
- **海平面气压**：NCEP/NCAR Reanalysis 1 `slp.mon.ltm.nc`（2.5° 月均，NOAA PSL）。
  归档两份：**绝对 SLP**（`slp_monthly`，原始场直读，前端「海平面气压」层）与
  **规范 ΔSLP**（`pressure_monthly`，M2-A0③）。ΔSLP 在 **native 2.5° 网格**上计算
  （带参照 = 同月同 5° 带 SODA 海洋格均值；空带用最近含海洋带，与引擎
  `zonal_mean_monthly` 同语义）再双线性采样到 cell——与前端 `OBS_SLP_ANOM_X10`
  参照（`generate_spatial_reference.py`）成员集合全同，root 自比对残差
  |max| < 0.001 hPa（旧 CVT 侧带计算与前端参照成员集不一致，root 偏差层曾读
  ±2-7 hPa、南极冰缘 48 hPa）。
- **冰盖折算 mask**（`slp_reduction_unreliable`，per-cell bool）：陆地 + 高程
  ≥ 1500 m + 最热月 < 0 °C 的格上，再分析「海平面」气压是穿数公里冰盖的
  **折算虚拟量**（NCEP R1 在东南极高原读出 +60~69 hPa ΔSLP 伪影）——前端所有
  气压族图层（SLP/ΔP/ΔSLP 偏差）将其置灰，native 参照侧同规则打 −32768 哨兵
  （陆格且最热月 < 0 °C，`observedSlpAnomAt` 返回 < −50 即无可信参照）。
- **洋流**：SODA v3.15.2（Carton et al. 2018, doi:10.1175/JCLI-D-18-0149.1）表层（~5 m）
  月均气候态 1993–2022，逐 cell 年均（`soda_currents_mon_clim.nc`，由
  `scripts/earth/download_validation_data.py` 从 APDRC OPeNDAP 构建）。SODA 文件缺失时
  回退到引擎 Stommel 正压求解器（以导入的 NCEP 风驱动——此时 earth 与生成世界同源，
  是模拟值而非观测值）。

**流程**：观测数据采样到 cell 中心（Beck 最近邻、NCEP/GPCP/SLP/SODA 双线性）→ 写
mesh（`cvt_mesh.msgpack.gz`）的 per-cell 字段（`koppen_class`/`temperature_C`/
`precipitation_mm`/`temperature_hottest/coldest_month_C`/`wind_east/north_m_s`/
`ocean_current_east/north_m_s`/`slp_annual_hpa`/`pressure_anomaly_annual_hpa`/
`slp_reduction_unreliable`/`distance_to_coast_km`）+ `climate_monthly.msgpack`
（`t_monthly`/`p_monthly`/`pressure_monthly`/`slp_monthly`，量化 int16，与
`export._quantize_int16` 同格式，月份按 3 月春分起排序）→ 次要导出
（`koppen.json`/`temperature.png`/`precipitation.png`/`climate_metadata.json`）。

观测导入还将同一份 Beck 分类保存为 `koppen-observed.msgpack.gz`，保留原始 4320 × 2160 格点和类别编号。若只需为已导入的观测地图补这个文件，可运行 `uv run python scripts/earth/import_earth_climate.py --koppen-raster-only --beck-tif <Beck_KG_V1_present_0p083.tif 的路径>`，无需构建地球主世界或改写网格。发布和静态导出按实际提供网格的结果目录分发该栅格；有独立模型网格的分支不会继承它。前端提供观测网格和原始观测两个显示选项，不使用较粗的 NCEP 和 GPCP 月值重算观测类别。

> 派生字段来源：最热/最冷月 = NCEP 月均 max/min；距岸距离 = `graph_distance_to_coast`
> （`water_class` 图 Dijkstra）；风 = NCEP `uwnd/vwnd.mon.ltm.nc` 年均。
> **风是 sigma 0.995（~40m）近地面风**，比 10m 风系统偏弱 ~2–3 倍（NCEP derived surface
> 无 10m 风）；量级仅供参考，方向正确。`sst_anomaly_c` 无对应观测场，保持 None
> （前端洋流箭头渲染为中性色）。

> 实现在 `src/dreamulator/import_earth_climate.py`（供 `publish_world_data.py` 复用）；
> `scripts/earth/import_earth_climate.py` 是薄壳 CLI 入口。

> **earth 基础世界从不 build 气候**：它的气候字段是**真实观测**，不是引擎模拟。验证时用它
> 作 ground truth 去对比演示世界等生成世界的模拟精度（见 climate-validation.md）。

> **UCC 年度描述量也在 root 上（观测派生）**：`export_earth_yearly.py` 从观测月度序列
> （NCEP/GPCP，即 root 的 `climate_monthly.msgpack`）逐 cell 计算 UCC 描述量与
> profile-v0 分类（`classify_v0`），写 root 的 `climate_yearly.msgpack`。这不违反
> 「root 永不 build」——整条链路零引擎参与，是观测的确定性变换（与 Beck 2018 Köppen
> 列同属「观测经已声明算法的派生」）；文件内 `data_source: "observation"` +
> provenance 块声明来源，引擎导出的对应文件标 `"model"`。

### 南极的柯本分类为何随显示模式变化

「高分辨率观测」原样显示 Beck 2018 的 5 角分分类，其中南纬 60° 以南含有 518 个 BWk
（冷沙漠）像素和 218 个 BSk（冷草原）像素。像素数不代表面积占比。这些斑块已经存在于原始
分类栅格中，并非地图渲染产生。[Beck 2018 的分类规则（表 2）](https://www.nature.com/articles/sdata2018214/tables/3)
先判断是否属于 B 类（干旱），只有不满足干旱阈值才考虑 E 类（极地）。因此，即使最暖月均温低于
0 °C，像素也可能被划为干旱类。类别本身不能说明该处没有冰盖，也不能区分实际的低降水与上游
温度或降水数据的局地偏差。

「观测网格」先在网格中心采样同一份 Beck 分类，再将 NCEP 再分析数据中最暖月均温低于 0 °C 的陆地单元
归为 EF（冰盖气候）。因此，两种视图不只是分辨率不同，也采用了不同的冰盖分类口径。比较两张图
时应注明使用的口径，不应把这些差异当作前端降尺度误差。

### 里海为何会显示陆地柯本类别

Beck 2018 的 5 角分栅格在里海水面上也有分类值。例如，北纬 42.5°、东经 50.0° 的像素是
BWk，北纬 38.5°、东经 51.5° 的像素是 BSk。「高分辨率观测」保留这些原始类别，不叠加
Dreamulator 的水体掩膜。这些颜色不是前端把沿岸的类别插值到水面造成的，仅凭分类栅格也无法确定
上游为何保留这些水面像素。

「观测网格」使用[水掩膜](#23-gshhg-水掩膜import_earth_watermaskpy)将里海格点视为水域，导入时
标记为 `Ocean`，地图使用 Dreamulator 的水域色阶，而不是 Beck 的陆地分类。

---

## 3. 导入命令（一次性重建 earth）

```bash
uv run python scripts/earth/import_earth_elevation.py \
    --output-dir data/worlds/earth/maps/planet_earth \
    --resolution 4096x2048 --mesh-nodes 200000 --seed 42 --skip-download

uv run python scripts/earth/import_earth_tectonics.py \
    --output-dir data/worlds/earth/maps/planet_earth

uv run python scripts/earth/import_earth_watermask.py \
    --output-dir data/worlds/earth/maps/planet_earth

uv run python scripts/earth/import_earth_climate.py \
    --output-dir data/worlds/earth/maps/planet_earth

uv run python scripts/earth/export_earth_yearly.py \
    --output-dir data/worlds/earth/maps/planet_earth
```

> 直接在 `data/worlds` 上重建（输出被 `.gitignore` 忽略、不污染工作区）；发版时
> `scripts/release/publish_world_data.py` 会按依赖顺序跑这 5 个脚本并打包上传。

---

## 4. 数据模型字段

四个导入脚本填充 `VoronoiCell`（`src/dreamulator/map/models.py`）的以下字段：

| 字段 | 来源 | 值 |
|------|------|-----|
| `elevation` | ETOPO1 | 米（绝对高程） |
| `plate_id` / `crust_type` / `boundary_type` | PB2002 | 真实板块 / 地壳 / 边界类型 |
| `water_class` | GSHHG | `"ocean"` / `"land"`（权威海陆判据，供气候+前端渲染） |
| `koppen_class` / `temperature_C` / `precipitation_mm` | NCEP/GPCP/Beck | 真实气候（年均温度 / 年降水 / Köppen） |
| `ocean_current_east_m_s` / `ocean_current_north_m_s` | SODA | 真实洋流（年均东/北分量，m/s） |

`water_class` 是**权威海陆判据**，替换了 `elevation >= 0` 符号判定。前端
（`layerBakes.ts`、`MapCellInspector.tsx` 等）用 `water_class` 决定蓝/绿着色；
气候引擎的 `is_land` 用它区分陆/海。

---

## 5. 耐久性护栏

earth 的 `terrain_config.yaml` 设 `elevation_source: imported`，地质引擎
（`engine/geological.py`）检测后**跳过合成管线**，防止 `build earth --only geological`
用合成地形覆盖已导入数据——`d7384dc`「双世界全量重建」曾因此把 ETOPO1 高程覆盖成合成地形。

---

## 6. 已知限制

- **海岸 cell 采样**：`water_class` 用 cell 中心点判定，~26% 陆地（真实 ~29%），比高程符号
  （~29.5%）略低，源于海岸 cell 中心落在水面。改用 land fraction 是后续优化。
- **小内陆水体**：面积阈值把死海等小湖判为 `land`（气候影响可忽略）；里海/红海/黑海判为
  `ocean`。完整区分「内陆水 vs 干盆地」仍需水掩膜数据集（GSHHG 已提供）+ 面积分档。
- **气候观测分辨率**：NCEP/GPCP/SLP 是 2.5°（~280 km），比 200k 网格（~1°）粗，高海拔细节
  （珠峰等）被平均掉；Beck Köppen 是 5 arc-min（高分辨率，与温度/降水分辨率不一致）。要逐 cell
  高精度需换 ERA5（0.25°）或 WorldClim（1 km），属可选升级。

---

## 7. 相关文档

- [climate-validation.md](../climate/climate-validation.md) — 气候验证的**观测参考数据**（ERA5/GPCP/Beck Köppen），
  与本文的「输入数据」互补。
- [plate_tectonics.md](../../../knowledge/geology/plate_tectonics.md) — PB2002 与 OCB 地壳分类的知识条目。
- [map-workflow.md](../../../usage/map-workflow.md) — §10「导入外部高度图」与通用导入按钮。
- 竞品参照：[competitor-analysis.md](../../competitor-analysis.md) 气候层（ExoPlaSim/climlab）。
