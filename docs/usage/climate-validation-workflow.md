# 气候验证工作流

气候引擎对真实地球观测数据验证的**操作步骤**：导入真实高程、下载参考数据、
运行验证、保存报告。

设计与原理见 [../design/pipelines/climate-validation.md](../design/pipelines/climate/climate-validation.md)：
数据源清单（§2）、验证指标说明（§5）、已知限制（§6）、多线证据策略（§7）。

> 脚本默认指向 `data/worlds`。earth 验证世界的构建产物（`maps/`）已被 `.gitignore`
> 忽略，直接在 `data/worlds` 上重建即可，通常无需额外 `--world-dir`/`--data-dir`。

---

## 预下载验证数据

预下载脚本将 ETOPO1 高程（约 400 MB）放在 `work/earth/etopo1/`，将 Beck 柯本分类（约 68 MB）放在 `work/earth/koppen/`。气候导入会在缺少栅格时从该目录的压缩包中提取。气象和洋流数据位于 `work/climatology/`。

设置 `DREAMULATOR_WORK_DIR` 可以替换 `work/` 根目录。源码环境中的相对路径以仓库根目录为基准。用 `--dry-run` 可检查缓存，跳过洋流下载可用 `--skip-soda`。
如需**离线运行**或**预下载**，执行：

```bash
uv run python scripts/earth/download_validation_data.py
```

下载完成后可离线运行：
```bash
uv run python scripts/earth/import_earth_elevation.py --skip-download
uv run dreamulator build earth --branch climate-dev --only climate
uv run python scripts/climate/convert_koppen_map.py
uv run dreamulator climate validate earth --branch climate-dev --spatial
```

---

## 测试体系一览

气候验证按成本和依赖性分四层，全部位于 `tests/validation/`：

| Tier | 文件 | 内容 | 数据依赖 | 耗时 | CI |
|---|---|---|---|---|---|
| **T3 物理合理性** | `test_physical_plausibility.py` | 3 项物理合理性断言（单调性等） | 无 | < 1s | ✅ 每次 push |
| **T2 确定性** | `test_determinism.py` | 同输入同种子的可复现性 | 无（合成网格） | < 1s | ✅ 每次 push |
| **T1 回归门** | `test_regression.py` | 演示世界 200k 基线对比：温度、降水、Köppen 组分布、陆地占比 | 本地生成的演示世界 200k 基线（缺失时跳过）与 CVT mesh | ~90s | ❌ `@pytest.mark.slow`（手动触发） |
| **T1 现代地球** | `dreamulator climate validate`（CLI） | 读取模型分支保存的气候，与 ERA5、GPCP 和 Beck 参考比较。 | 已构建的模型网格。逐格比较还需要 Beck 参考。 | 秒级，随网格规模变化。 | 准备产物后可离线执行。 |

**运行速查**：

```bash
# 快速测试（每次 CI 自动跑）
pytest tests/validation/ -m "not slow"

# 完整回归（代码评审时手动触发）
pytest tests/validation/ -m slow -v

# 现代地球验证（需先准备数据，见 §1-4）
dreamulator climate validate earth --branch climate-dev --dataset all
```

**标记说明**：
- `@pytest.mark.slow` — 默认被 `pyproject.toml` 的 `addopts` 排除，需显式 `-m slow` 运行
- `@pytest.mark.xfail` — 预期的失败（引擎尚未实现的物理），实现后从 xfail → XPASS 报警

**基线快照**：`exports/climate/baselines/demo-200000.json`（schema v2，本地生成、不入 git）。
当引擎改动导致指标有预期内变化时，重新生成基线：
```bash
uv run python tests/validation/baselines/generate_baseline.py demo --planet satellite_demo
```

---

## 1. 导入真实地球高程（必需）

```bash
# 安装验证脚本依赖（xarray, netCDF4, tifffile）
uv sync --extra validation

# 自动下载 ETOPO1 (~400 MB)，生成 terrain/exchange.png + CVT mesh
uv run python scripts/earth/import_earth_elevation.py

# 指定输出目录和分辨率（规范位置：<world>/maps/<planet>/；省略 --output-dir 时
# 脚本默认写到旧版层级路径 layers/geological/input/maps/earth，manager 仍能回退识别）
uv run python scripts/earth/import_earth_elevation.py \
    --output-dir data/worlds/earth/maps/planet_earth \
    --resolution 2048x1024 \
    --mesh-nodes 32768

# 跳过下载（使用已缓存的文件）
uv run python scripts/earth/import_earth_elevation.py --skip-download --skip-mesh
```

**输出文件**：
- `maps/planet_earth/terrain/exchange.png` — 16-bit PNG 高度图（2048×1024）
- `maps/planet_earth/mesh/cvt_mesh.msgpack.gz` — CVT 网格（32768 cells），每个 cell 的 elevation 从真实 DEM 采样
- `map.yaml` — 地图元数据
- `metadata.json` — 数据来源 + 编码参数

## 2. 下载 Beck et al. 2018 Köppen 地图（可选）

完整 Köppen 验证需要 Beck et al. (2018) 的全球气候分类图。转换脚本会自动下载
Beck 图（或读缓存），对 `climate-dev` 分支的 200k Earth mesh 逐 cell 采样，输出
`koppen_obs.json` 到 `maps/planet_earth/`（与 mesh 并排）。

```bash
# 自动下载 + 转换（对 climate-dev 200k mesh 采样）
uv run python scripts/climate/convert_koppen_map.py

# 或显式指定 GeoTIFF / mesh / 输出
uv run python scripts/climate/convert_koppen_map.py \
    --tif path/to/Beck_KG_V1.zip \
    --mesh data/worlds/earth/branches/climate-dev/maps/planet_earth/mesh/cvt_mesh.msgpack.gz \
    --output data/worlds/earth/branches/climate-dev/maps/planet_earth/koppen_obs.json
```

> `koppen_obs.json` 已加入 `.gitignore`（可再生，不入库）；新 clone 需先运行
> `scripts/climate/convert_koppen_map.py` 生成本地参考文件，否则 Köppen 诊断会提示
> "koppen_obs.json not found"。

## 3. 下载 NCEP/NCAR 温度数据（可选）

参考纬向温度剖面改用 **NCEP/NCAR Reanalysis 1**（免费，无需 API key）。
长期月均温（12 个月气候态，~650 KB）：

```bash
curl "https://downloads.psl.noaa.gov/Datasets/ncep.reanalysis.derived/surface/air.mon.ltm.nc" \
    -o data/earth/NCEP_air_mon_ltm.nc
```

> ERA5（Copernicus CDS，需注册 + ~5GB）与 NCEP 纬向形态差 <0.5°C；NCEP 免费零门槛，足够作形状基准。

## 4. 下载 GPCP 降水数据（可选）

```bash
# GPCP v2.3 月均降水（~20 MB，无需 API key）
curl "https://downloads.psl.noaa.gov/Datasets/gpcp/precip.mon.mean.nc" \
    -o data/earth/GPCP_precip_mon_mean.nc
```

> **纬向参考数组的生成**：`validate_climate.py` 里的 `_ZONAL_TEMP_REF` /
> `_ZONAL_PRECIP_REF` 是**硬编码**的 2° 纬向均值（90N→88S），由上述原始数据
> 一次性算出。重生成脚本见 `scripts/earth/generate_validation_reference.py`。
>
> **逐格参考（前端 Δ* 偏差图层）**：`scripts/earth/generate_spatial_reference.py`
> 把 NCEP（温度/气压/风）、GPCP（降水）、SODA（洋流）**原生网格**（各自分辨率，
> 错位 ~1.25°，勿互相重采样）打包成前端 `frontend/src/viewers/map/spatialReference.ts`，
> 双线性采样逐格观测——高原不再因海拔「永远偏冷」。ΔT/ΔP 之外新增 ΔSLP（月 ΔP）、
> Δ风、Δ洋流（矢量偏差 Δu/Δv 箭头）三个开发图层（「开发」分组，devMode + Earth 才显示）。

---

## 5. 运行验证

### 5.1 运行验证

```bash
# 对 climate-dev 分支运行完整验证（温度 + 降水 + Köppen 分布 + 陆地占比）
dreamulator climate validate earth --branch climate-dev

# 仅验证温度（ERA5）
dreamulator climate validate earth --branch climate-dev --dataset era5

# 仅验证降水（GPCP）
dreamulator climate validate earth --branch climate-dev --dataset gpcp

# 仅验证 Köppen 分布匹配（Beck 2018）
dreamulator climate validate earth --branch climate-dev --dataset beck2018

# 额外加逐 cell 空间准确率（需 koppen_obs.json，见 §2）
dreamulator climate validate earth --branch climate-dev --dataset beck2018 --spatial

# 保存验证报告
dreamulator climate validate earth --branch climate-dev --output-dir reports/climate/
```

**`--spatial` 说明**：默认**不含**逐 cell 空间对比（3b）；加 `--spatial` 才跑
`validate_koppen_spatial`（需要 `koppen_obs.json`）。分布匹配（3）与空间准确率（3b）
是两个独立指标——见 §6 结尾的指标辨析。

命令评分指定分支已保存的模型。若分支从生态等下游层分叉，使用该分支继承的气候产物。
气候层或更早分叉的分支需要自己的构建结果。Earth 主干提供真实观测，验证命令会要求选定模型分支。
报告输出请求分支、实际产物分支和求解器。要验证当前代码，先用 `build --only climate --force`
重建该分支，再运行验证。

逐格验证从产物所属分支读取 Beck 参考。新生成的参考记录格点编号和经纬度的摘要。
已有参考用种子和格数校验，并在报告中标明该校验范围。需要确认逐格身份时，在本次评分的网格上重新采样。

### 5.2 保存验证报告

```bash
dreamulator climate validate earth --branch climate-dev --output-dir reports/climate/
```

生成 `reports/climate/climate_validation.json`。

### 5.3 回归测试（演示世界 200k 基线）

```bash
# 生成/更新基线快照
uv run python tests/validation/baselines/generate_baseline.py demo \
    --planet satellite_demo

# 运行回归对比（标记为 slow，默认 CI 跳过）
uv run pytest tests/validation/test_regression.py -m slow -v
```

基线快照位于 `exports/climate/baselines/demo-200000.json`，
包含温度、降水、Köppen 分类、陆地占比的全局指标。
回归测试读取构建好的 200k CVT mesh，运行气候模拟，逐项对比基线；基线缺失时跳过。

---

## 6. 诊断脚本

这些脚本读取正式构建保存的气候。要验证当前代码，先在目标分支构建一次，再对同一批产物运行所需诊断。地球主干是观测参照，模型气候应保存在分支上。

```bash
uv run dreamulator build earth --branch climate-dev --only climate --force
uv run python scripts/climate/diagnose_koppen_spatial.py
uv run python scripts/climate/diagnose_koppen_confusion.py
uv run python scripts/climate/diagnose_latitudinal_profile.py
uv run python scripts/climate/diagnose_wind_divergence.py
uv run python scripts/climate/diagnose_monthly_validation.py --observations /path/to/ncep
```

空间诊断按经纬度统计柯本分类正确率，混淆矩阵显示最常互相误分的类别。二者都核对 Beck 观测采样网格。纬向剖面诊断对照 ERA5 气温和 GPCP 降水，分别列出全带、陆地和海洋统计。风场诊断从保存的年均近地风计算辐散。月度验证将月气温和可用的月风换算为地球日历月，再与 NCEP 比较。

各脚本默认读取 `earth` 下的 `climate-dev`，可以用 `--world`、`--planet`、`--branch` 和 `--world-dir` 指定模型结果。依赖柱水汽预算、旧雨影或旧海温平流中间量的实验可以从仓库历史复现。

## 7. 两次构建的差异对比

改气候引擎后，用小差异难以在前端看出效果。使用 `scripts/climate/climate_diff.py` 对比两次构建：

```bash
# 改前保存基线
cp -r data/worlds/demo/maps/satellite_demo data/worlds/demo/maps/_baseline

# 改代码 → 构建
uv run dreamulator build demo --only climate --force

# 对比
uv run python scripts/climate/climate_diff.py \
    data/worlds/demo/maps/_baseline \
    data/worlds/demo/maps/satellite_demo
```

输出：全局摘要（T/P/Köppen/biome）、纬度带平均差异、Top-N 变化最大的细胞。
