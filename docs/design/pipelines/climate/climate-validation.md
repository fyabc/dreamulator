# 气候引擎验证指南

> 本文档描述如何下载真实地球观测数据，用于验证 dreamulator 气候引擎的输出精度。

> **更新历史**：2026-11-07 从气候迭代提案迁入首份评分卡基线，并更新相关小节引用。
> 下方快照只记录 2026-11-01 的测量，当前验证应重新读取相同口径下的产物。

<details>
<summary>首份评分卡历史快照</summary>

### 首份评分卡基线（2026-11-01）

这是本轮初始评分卡，不代表现行成绩。地球模型取 `earth/climate-dev`，观测取 earth root，
下表按六大洲分别统计后等权平均。气温误差使用均方根误差（RMSE），降水型相关描述空间型态。

| 大洲 | 柯本类别 | 大类 | 夏半年气温 RMSE | 冬半年气温 RMSE | 夏季降水型相关 | 湿季相位 |
|---|---:|---:|---:|---:|---:|---:|
| 北美 | 29.3% | 59.3% | 4.09 K | 8.39 K | −0.02 | 56.2% |
| 南美 | 30.7% | 60.7% | 3.90 K | 4.67 K | 0.40 | 62.5% |
| 欧洲 | 24.4% | 57.2% | 3.67 K | 4.68 K | 0.27 | 32.5% |
| 非洲 | 46.2% | 74.9% | 4.23 K | 5.48 K | 0.29 | 49.7% |
| 亚洲 | 18.2% | 51.4% | 4.23 K | 6.48 K | 0.47 | 44.7% |
| 澳洲 | 6.9% | 25.7% | 2.64 K | 6.67 K | −0.27 | 46.5% |
| **等权均值** | **25.9%** | **54.9%** | **3.79 K** | **6.06 K** | **0.19** | **48.7%** |

柯本参照同时报告 Beck 2018 与 Beck 2023，等权类别吻合率分别为 25.9% 与 25.5%，
各大洲相差不超过 1.4 个百分点。

真值替换归因将观测温度或降水送入同一分类器；下表按全部可用陆地格统计，
与六大洲等权平均的口径不同。增量的单位是百分点。

| 替换 | 吻合率 | 相对模型的增量 |
|---|---:|---:|
| 全部用模型 | 33.5% | — |
| 换成观测温度 | 43.0% | +9.5 |
| 换成观测降水 | 52.5% | +19.0 |
| 温度与降水都换 | 68.6% | +35.1 |

观测降水替换的收益大于观测温度替换，因此本轮先追查降水段。
两者都替换后仍有差距，不能把这一分类结果当作无误差的独立真值。

演示世界根世界与 GCM 固定气候分支（`gcm-t42`）的同期对照如下。
已排除 45–75° 的海洋和小于 GCM 格距的岛屿，可用格占 80.9%；GCM 是模型参照。

| 项 | 模型 | GCM 参照 |
|---|---:|---:|
| 15–30°N 年降水 | 450 mm | 1194 mm |
| 0–15°N 年降水 | 1732 mm | 2273 mm |
| 60–75° 陆地季节振幅 | 10.0 K | 36.9 K |
| 陆地干旱类占比 | 38.2% | 22.8% |
| 陆地热带类占比 | 16.7% | 36.6% |

本快照随本次文档整理保存，未重跑模型或更新分支产物。逐轮结果由 git 和 `CHANGELOG.md` 保留，
收口结论见[气候迭代提案](../../proposals/climate/climate-engine-round.md)。

</details>

---

## 目录

1. [概览](#1-概览)
2. [数据源清单](#2-数据源清单)
3. [下载与预处理](#3-下载与预处理)
4. [运行验证](#4-运行验证)
5. [验证指标说明](#5-验证指标说明)
6. [已知限制](#6-已知限制)
7. [验证策略：多线证据与反过拟合](#7-验证策略多线证据与反过拟合)
8. [引擎改动的验收标准](#8-引擎改动的验收标准)

---

## 1. 概览

验证流程对比三个维度的模拟结果与真实观测：

```
真实地球 DEM (ETOPO1)
       │
       ▼
  气候引擎计算 → temperature, precipitation, Köppen
       │
       ▼
  对比观测数据 → RMSE, R², 匹配率
```

**快速验证**读取已保存的模型气候，使用 `src/dreamulator/validate_climate.py` 内置的纬向观测参考。验证当前代码时先构建模型分支。

**完整验证**（需下载数据）：逐 cell 对比 Beck et al. (2018) Köppen 观测图。

---

## 2. 数据源清单

### 2.1 地形数据（引擎输入）

| 数据 | 来源 | 格式 | 大小 | 分辨率 |
|------|------|------|------|--------|
| **ETOPO1** | [NOAA NGDC](https://www.ngdc.noaa.gov/mgg/global/) | NetCDF (.grd.gz) | ~400 MB | 1 arc-min (~1.8 km) |

**下载方式**：自动（`import_earth_elevation.py` 从 NOAA 直接下载）。

### 2.2 参考气候数据（验证目标）

| 数据 | 来源 | 格式 | 大小 | 分辨率 | 用途 |
|------|------|------|------|--------|------|
| **ERA5 月均温** | [Copernicus CDS](https://cds.climate.copernicus.eu/) | NetCDF | ~5 GB | 0.25° | 温度验证 |
| **GPCP v2.3** | [NOAA PSL](https://psl.noaa.gov/data/gridded/data.gpcp.html) | NetCDF | ~3 MB | 2.5° | 降水验证 |
| **Beck et al. 2018 Köppen** | [figshare](https://doi.org/10.1038/sdata.2018.214) | GeoTIFF | ~10 MB | 5 arc-min | 气候分类验证 |

> **快速模式**：温度/降水的 zonal mean 参考值已硬编码在 `src/dreamulator/validate_climate.py` 中，
> 无需下载上述数据即可运行快速验证。仅 Köppen 完整验证需要下载 Beck 2018 数据。

### 2.3 数据许可证

| 数据 | 许可证 |
|------|--------|
| ETOPO1 | Public domain (NOAA) |
| ERA5 | Copernicus License (free for non-commercial research) |
| GPCP v2.3 | Public domain (NOAA) |
| Beck et al. 2018 | CC BY 4.0 |

---

## 3. 下载与预处理

> 操作步骤已移至 [../usage/climate-validation-workflow.md](../../../usage/climate-validation-workflow.md) §1–4。

---

## 4. 运行验证

> 操作步骤已移至 [../usage/climate-validation-workflow.md](../../../usage/climate-validation-workflow.md) §5。

---

## 5. 验证指标说明

### 5.1 温度

GCM 的全球均温采用高斯球面面积权重，近地面气温统一读取 `tas`。
跨分辨率比较使用相同轨道相位覆盖，重映射后的全球积分与原网格积分共同核对。
短波吸收、反射率、向外长波、云量和海冰提供升温的收支证据；
晴空辐射与共同配置干预用于进一步分离成因。分辨率参照与独立地球观测分别验收。
统计实现与时间基准见 [GCM 气候统计](../../../knowledge/climatology/gcm_climate_statistics.md)。

| 指标 | 含义 | 阈值 | 理想值 |
|------|------|------|--------|
| RMSE | zonal mean 的均方根误差 | < 5 °C | < 2 °C |
| Bias | 系统偏差（模型 - 观测） | — | 0 °C |
| R² | 空间相关性 | > 0.8 | > 0.95 |

### 5.2 降水

有限面积输出分别核对大尺度与对流分量的父格月水量，覆盖完整陆海面积。
CVT 分区与单张投影画布使用各自球面足迹，浮点编码误差单独记录。
预算闭合通过后，以独立观测检查山地空间分配；天气驱动的地形雨按其过程适用域另行验收。

| 指标 | 含义 | 阈值 | 理想值 |
|------|------|------|--------|
| RMSE | zonal mean 的均方根误差 | < 800 mm/yr | < 300 mm/yr |
| Bias | 系统偏差 | — | 0 mm/yr |
| R² | 空间相关性 | > 0.6 | > 0.85 |

### 5.3 Köppen 分类

空间正确性（逐 cell）是主指标；直方图匹配（Match rate / Group R²）只做粗校验。

| 指标 | 含义 | 阈值 | 理想值 |
|------|------|------|--------|
| Cohen's Kappa | 逐 cell 一致率扣除随机期望（30 类混淆矩阵） | > 0.25 | > 0.5 |
| 空间准确率 | 逐 cell 30 类精确命中率（`--spatial`） | > 30% | > 50% |
| 群组准确率 | 五大群（A-E）精确命中率 | > 50% | > 70% |
| Match rate | 与 Beck 2018 的面积加权匹配率（辅助，无空间信息） | > 50% | — |
| Group R² | 五大气候群（A-E）的面积相关性（辅助，无空间信息） | > 0.7 | — |

> **为什么 Kappa 是主指标**：Match rate / Group R² 是全局直方图重叠，不含空间信息——
> 把雨林整体标在撒哈拉、沙漠整体标在亚马逊，只要各类总量对，也能拿满分，但对架空世界
> 用户毫无意义。空间准确率含空间信息，但被类别不平衡夸大（30 类里瞎猜也有 5–8% 保底
> 命中）。Kappa = (准确率 − 随机期望) / (1 − 随机期望)，扣掉「碰巧蒙对」后的净提升，
> 是三者里最诚实的空间指标。

### 5.4 常见问题与调优

| 现象 | 可能原因 | 调整方向 |
|------|---------|---------|
| 全球温度偏高 | 温室效应过强 | 降低 `greenhouse_warming_K` |
| 赤道-极地温差过大 | 环流弱 | 降低 `lat_gradient_c` |
| 沙漠偏湿 / 内陆降水铺得过开 | 湍流扩散 κ 过强，海洋水汽过度扩散到陆地 | 减小 `moisture_diffusivity_m2s`（config 字段，默认 1e6） |
| 内陆过干（雨林塌成沙漠） | κ 过小，水汽到不了内陆 | 增大 κ / 调 Budyko 再循环参数 |
| 极地温度不够冷 | 反照率未考虑冰盖 | 调整纬度梯度 |

### 5.5 站点诊断（单点季节行为）

§5.1–5.3 的 RMSE / R² / Kappa 都是**空间或统计指标**：它们说「雨林、沙漠、苔原各有多少、
放在哪里对不对」，却看不到「北京 7 月该刮南风、该下 180 mm 雨」这种**单点的季节行为**。
一个模型可以雨林、沙漠的空间分布都对，却让夏季风在东亚/南亚根本没建立——Kappa 对此无感。

`scripts/climate/station_diagnostics.py` 补上这个角度。它内置 26 个参考站（按 Köppen 类型分层，
覆盖 Af 到 ET 各主类，偏重季风区），在 CVT 网格上找最近 cell，采样模型逐月温度/降水/风向，
对比硬编码的标准气候态（WMO / CMA / IMD，来源标在脚本 docstring），输出一张「年均温 /
季节振幅 / 年降水 / 7 月风向 / 1 月风向」的逐站偏差表。

它是**诊断锚点而非验收门槛**：改气候引擎后跑一遍，看季风风向、季节振幅、干湿季有没有被
连带破坏。2026-08 的「东亚/南亚季风没建立」「亚马逊 Af 退化」都是它比 Kappa 更早暴露的。

观测数据当前硬编码，后续可扩展为 ERA5 / CRU 打包文件（脚本 docstring 已留 TODO）。

---

## 6. 已知限制

1. **zonal mean 参考值**：从 ERA5/GPCP 提取，分辨率为 2° 纬度带。无法捕获经度方向的误差
   （经度结构由逐格 obs 参考补充：`generate_climate_obs.py` → `climate_obs.json`）。
2. **单点校准风险**：§1–5 的全部验证仅针对现代地球——这在校准意义上充分，
   作为泛化验证不充分（见 §7）。
3. **CVT 网格分辨率**：200k cell ≈ 51 km 间距，仍不足以分辨狭促地形驱动的局地气候
   （如狭窄海峡、城市尺度热岛）。

---

## 7. 验证策略：多线证据与反过拟合

> 来源：2026-08-03 验证方法论调研。结论：**现代地球是校准点，不是验证**。
> 业界用模型无法被观测直接证伪的状态（古气候、太阳系端元、理想化实验）
> 检验泛化能力。本节定义本引擎的分层验证计划。

### 7.1 为什么仅验证现代地球会过拟合

引擎的云/对流/水汽/热输送参数化全部在地球态（快自转、23.4° 倾角、N₂-O₂-H₂O
大气、太阳光谱）标定，而世界引擎必须覆盖的参数空间里地球是**非典型点**。
文献在案的失效模式：

- **慢自转云反馈**：Yang et al. (2013) 的次恒星点云稳定效应是高引也是高争议结论——
  THAI 四模型比对显示 GCM 在次恒星云量上严重分歧，根源是地球调优方案被推出
  标定域。本引擎无云物理，此项偏差方向由硬编码决定（见 climate-pipeline.md §13
  地球标定常数）。
- **Earth-bias**（Rushby 2016 命名）：CO₂/H₂O 反馈被默认在不同光谱/自转/海洋
  几何下同样运作（Shields et al. 2016 综述 M 矮星宜居性问题）。
- **地转近似失效**：潮汐锁定 / 高倾角世界的 eyeball 态与昼夜梯度超出
  geostrophic 平衡适用范围。
- **相变盲区**：失控温室、CO₂ 大气坍塌、雪球态是不连续相变，温和现代态
  调出的模型会径直走过或放错位置。

### 7.2 业界四支柱

| 支柱 | 做法 | 检验对象 |
|---|---|---|
| **PMIP 古气候协议** | 中全新世 6 ka / LGM 21 ka / 末次间冰期 127 ka / 上新世暖期 / DeepMIP（PETM、EECO） | 隔离单一强迫 → **响应**对不对，而非均值态对不对 |
| **THAI / CUISINES 系外比对** | 多个 GCM 跑标准化 TRAPPIST-1e 用例（干/湿两档）；无观测 → 模型间一致 + 物理合理性 + 极限情形 | 独立代码间分歧 = 参数化伪影探测器 |
| **太阳系端元压测** | Venus（737 K / 92 bar）、Mars（CO₂ 坍塌）、faint-young-Sun、金星宜居史（Way et al. 2020） | 机制级证伪：已知参数复现已知终态 |
| **理想化 + 过程诊断** | Held-Suarez、aquaplanet（APE）、Taylor 图、Hadley 宽度 / ITCZ 位置、ECS 多线约束（Sherwood et al. 2020） | 动力与过程物理符合理论 |

### 7.3 本引擎分层验证计划

| Tier | 内容 | 状态 | 成本 |
|---|---|---|---|
| **T3 单调性 / 物理合理性**（先做） | 纯理论断言，零数据依赖（见 §7.4） | **已建** (8 tests: 5 pass + 3 xfail) | 最低 |
| **T2 太阳系端元复现**（性价比最高） | Venus / Mars / airless / 演示世界 HZ 断言（见 §7.5） | **已建** (4 tests) | 低 |
| **T1 现代地球**（现有） | §1–5 的 ETOPO1 / Beck / ERA5 / GPCP 流程 | **已建**（降级为"一条证据线"） | — |
| **T1 回归门**（新增） | 演示世界 200k 基线快照 → CI 回归对比（见 §7.8） | **已建** (`tests/validation/test_regression.py`) | 中（~90s） |
| **T4 古气候体制检验** | LGM 型（低 CO₂）/ 始新世型（高 CO₂ 无冰）边界条件 → 核查**体制**而非数值；定量对比用 DeepMIP 代理库 | 规划中 | 中 |
| **T5 模型间比对 / JWST 仿真** | THAI 式比对需多个独立引擎 | 暂缓（单项目不现实） | 高 |

### 7.4 T3 单调性断言清单（设计）

不需要任何数据集，只需理论——捕获最严重的地球过拟合 bug：

- 全球均温随 `stellar_luminosity_sol`、`greenhouse_warming_K` 单调上升
- 冰-反照率反馈产生双稳态：光照低于阈值 → 雪球态（全球海洋封冻）
- 高倾角 → 极地增温、赤道降温（年均）
- 快自转 → Hadley 胞变窄（当前 30° 边界为可配置常数，此项待行星化后方可断言，
  见 climate-pipeline.md §13）
- 无大气极限：`greenhouse_warming_K=0` 时 T_surf → T_eq（黑体）
- 日照相同的快/慢自转世界：慢自转经向温度梯度更弱

实现形态：`tests/validation/test_physical_plausibility.py`（小网格 n=144 快速跑），
可进 CI（已集成）。共 8 个测试：5 pass（光照/温室/反照率单调性、无大气极限、
倾角季节性振幅）+ 3 xfail（冰-反照率双稳态、高倾角极地增温、Hadley 宽度自转依赖待后续实现）。

### 7.5 T2 端元复现（设计）

对 EBM 级引擎，这是**最有效的单一泛化检验**——恰好覆盖奇幻世界会触及的
光度/气压/温室极端：

| 端元 | 输入参数 | 断言 | 状态 |
|---|---|---|---|
| Venus | L=1.0, d=0.723 AU, albedo=0.75, p=92 bar, GHG≈500 K | T_min > 300 K；全 cell > 50°C | ✅ `tests/validation/test_end_members.py` |
| Mars | L=1.0, d=1.524 AU, albedo=0.25, p=0.006 bar, GHG≈3 K | T_mean < −40°C；无 Af/Aw/Cfa/Cfb 类 | ✅ 同上 |
| 无大气裸岩 | GHG=0, albedo=0.1 | T_land_mean ≈ T_eq（误差 < 25°C） | ✅ 同上 |
| 演示世界 HZ 中心 | L=0.0357, d=0.2795, GHG=78 K | T_mean > 0°C；T_max > 15°C；液态水体制存在；EF < 50% 陆地 | ✅ 同上 |

### 7.6 替代数据（T4 及后续）

- **古气候代用指标**：叶缘分析 / CLAMP（年均温）、δ¹⁸O、TEX₈₆ 海温、冰川地质；
  Judd et al. (2024, *Science*) 的 485 Myr 地表温度综合；DeepMIP 代理数据库
  （结构化模型-数据对比目标）。
- **深时体制检验**（查体制不查数值）：雪球地球（须产生全球冰封）、PETM（+5–9°C
   transient）、白垩纪温室（无冰极地）。
- **太阳系实测**：Venus / Mars / Titan 表面测量作为端元真值。
- **JWST 新兴观测**（首批系外气候边界条件）：TRAPPIST-1b 昼侧 ~500 K ≈ 无大气
  裸岩（Greene et al. 2023）、1c 排除厚 CO₂（2023）、内行星热再分配弱
  （Ducrot et al. 2024；Gillon et al. 2025 首批热相曲线）。

### 7.7 首个实现 PR

`tests/validation/`：T3 单调性断言 + T2 Venus/Mars 复现（§7.4/§7.5）。
纯 Python 属性测试，与性能基准套件（perf plan §三）同期搭建，进 CI 门。

### 7.8 T1 回归门（演示世界 200k 基线）

**目标**：每次气候引擎代码变更后，在演示世界 200k 数据集上重新运行气候模拟，
与提交的基线快照对比全局指标——防止无意中的精度退化。

**基线快照**：`tests/validation/baselines/demo-200k.json`（schema v1）。
包含温度均值、降水均值、Köppen 分类分布、陆地占比。使用以下命令生成/更新：

```bash
uv run python tests/validation/baselines/generate_baseline.py demo \
    --planet satellite_demo
```

**回归测试**：`tests/validation/test_regression.py`（`@pytest.mark.slow`）。
加载提交的 200k CVT mesh，运行气候模拟，逐项对比基线指标。各指标容差：

- 全球均温：±2.0°C
- 陆地/海洋均温：±3.0 / ±2.0°C
- 全球/陆地降水：±200 mm/yr
- Köppen 组分布：±8 pp
- 陆地占比：±2%（绝对）

**运行**：`pytest tests/validation/test_regression.py -m slow`

**CI 集成**：默认 CI 跳过 slow 测试（`pyproject.toml` 中 addopts 排除 `slow`）。
回归门在代码评审阶段由开发者手动运行，或通过独立的 `slow` CI job 触发。

### 7.9 泛化得分（分层复合 + 并列报告）

> 来源：2026-08-21 讨论。把「现代地球准确率」扩成「多线并列的泛化得分」，防止
> 单一地球基准过拟合。用户提出的「加权求和」在此落地，但拆成**三层并列**而非
> 扁平加权——因为非地球数据的形态不同（定量网格 vs 体制/单点），不能直接加权成
> 一个「准确率」。

**数据形态二分**（为什么不能扁平加权求和）：

| 形态 | 数据集 | 能算什么 |
|---|---|---|
| **定量网格级**（有逐 cell 参考场） | 现代地球（Beck/ERA5/GPCP）+ 古地球 LGM（CHELSA-TraCE21k） | % 准确率（同单位，可加权） |
| **体制/单点级**（仅若干数值或有无断言） | 金星 737K/92bar、火星 ~210K、泰坦 94K、TRAPPIST-1b/c 亮温 | pass/fail 比例（非 %） |

**分层复合评分**（三列并列 + 一个汇总）：

```
① 定量气候准确率 = w1·现代Köppen + w2·现代T + w3·现代P + w4·LGM T/P   （同单位）
② 体制合规率     = 端元断言通过数 / 总断言数                          （T2 扩展）
③ 物理单调性     = T3 测试通过率                                      （已建）

复合「泛化得分」只作汇总展示；防过拟合价值在「并列看差异」，不在单一数字。
```

**纪律（关键）**：**只在现代地球上校准**；泛化得分与各并列列是**只读体检**，不进
目标函数。若对着加权和调参，等于把过拟合从「地球一点」摊到「几个点」——还是过拟合。
并列列无法被调权重糊弄，合成数可以。

**数据获取渠道**（已确认可得，按性价比排序）：

| 数据 | 可得性 | 用途 | 备注 |
|---|---|---|---|
| **CHELSA-TraCE21k**（LGM→现代，1km 月度 T/P） | ✅ CC BY 2.0，全量 3.8TB，可只取 21ka 单时间片 + 降采样 | 最高价值：同一颗行星的「冷体制」定量网格 | ⚠️ CCSM3 降尺度产物，非纯观测 |
| MARGO（LGM 海温）/ BIOME6000（花粉→群系） | ✅ 纯观测 | 古气候纯观测补充（稀疏） | §7.6 已列 |
| 泰坦（94K、甲烷循环） | ✅ 可加端元断言 | T2 扩展 | — |
| TRAPPIST-1b/c | ✅ JWST 已发表 | 单点亮温断言（无大气→裸岩平衡温） | §7.6 已列 |

**落地顺序**：① 下载 LGM 单时间片 T/P，重采样到 CVT mesh（复用 `convert_koppen_map.py`
采样模式），生成 `lgm_obs.json`；② `validate_climate.py` 加「LGM 准确率」列与地球并列；
③ 补 Titan + TRAPPIST 断言进 `test_end_members.py`；④ 汇总成三列并列报告
（`climate validate --generalize`）。

**与「同物理 / 第一性」原则的呼应**：泛化得分正是「同物理」的可测量形态——引擎对
Earth（三圈环流）、LGM（冷体制）、金星/火星（极端端元）、演示世界（宽 Hadley 两圈）用**同一套
代码路径**，泛化得分衡量的是这套路径在离开地球标定域后还剩多少正确性。

---

## 8. 引擎改动的验收标准

本节定义一次气候引擎改动要通过哪些检查才算完成。改动先按是否改变数值分成两类，
分类不同，要求也不同。本节是验收口径的单一事实源；某一轮的具体目标指标与实验记录
不写在这里，写在对应提案与 `CHANGELOG.md`。

**测量工具**：`scripts/climate/scorecard.py` 一次给出地球与演示世界两张表，按本节的口径
统计——地球各大洲等权、演示世界排除 GCM 不可信区域，并附真值替换归因与各阶段耗时：

```bash
uv run python scripts/climate/scorecard.py                      # 两张表
uv run python scripts/climate/scorecard.py --world earth
uv run python scripts/climate/scorecard.py --json scorecard.json
```

逐格偏差定位仍用 `diagnose_climate_bias.py` 等诊断脚本；评分卡只回答「这次改动能不能过」。

### 8.1 数值等价类改动

并行化、缓存、向量化与纯重构属于这一类。要求是**逐位不变**：

- 演示世界根世界与 `earth/climate-dev` 的逐格温度、降水、月度场与柯本分类全部与改动前
  完全相同（不是「在容差内」，而是逐位相同）；
- 全量测试通过；
- 记录改动前后的气候阶段耗时。

逐位不变做不到时，这项改动就不属于本类，按 8.2 验收。

### 8.2 物理或结构类改动

改变结果的改动按科学与创作双轨验收（引擎纪律第 10 条），两轨分开判定，不混用。

**守恒与自洽（硬门槛，不满足则不进入后续检查）**

| 项 | 门槛 |
|---|---|
| 全球水账本残差 | 不超过全球总降水的 0.1% |
| 土壤水库周期稳态残差 | 不超过 0.01 毫米 |
| 迭代收敛 | 外层迭代达到收敛判据，不靠跑满上限退出 |

水账本残差指预算内核的面积加权总降水与所有后处理之后的总降水之差；账本外的截断
（如收敛哨兵）计入残差，不得默默删水。

**地球对观测（各大洲等权）**

统计口径是各大洲等权、海上字段各洋盆等权，不按面积加权——否则大洲面积会掩盖小洲的
退化。参照数据见 §2，柯本参照同时报 Beck 2018 与 Beck 2023（2026-11-01 加入 Beck 2023，
便于与同模型类的实现同口径比较）。每轮看以下指标：

- 柯本类别吻合率与大类吻合率；
- 陆地 6–8 月与 12–2 月的气温 RMSE；
- 分季节的降水型空间相关；
- 分纬带的季节振幅（最热月减最冷月）；
- 湿季相位是否正确；
- 风向偏差在 45° 以内的比例。

判定规则：**本轮声明的目标指标必须改善，且没有任何大洲退化超过容差**。容差为柯本
吻合率下降不超过 1 个百分点、气温 RMSE 上升不超过 0.2 K、降水型相关下降不超过 0.02。
此外 §7.4 的物理单调性断言与 §7.5 的端元复现必须全部通过。

**洋面判据（2026-11-02 整理）**

洋面长期只用降水型相关一项把关，而 2026-11-02 的干预实验表明这不够：规定观测风后热带洋面
降水减蒸发的型相关从 0.07 升到 0.76，柯本类别吻合却从 26.0% 微降到 24.6%。柯本只在陆地评分、
判据是温度与季节性的组合，洋面降水型态再准也不进这个指标。所以洋面要有自己的一组判据，按
「有独立观测、且能判别某一环节对错」分四组，用法见其后的三条口径。

*一、水循环（判降水链）*

| 判据 | 观测 | 判什么 |
|---|---|---|
| 降水型空间相关 | GPCP | 雨带形状 |
| 降水减蒸发的型相关 | GPCP 与潜热通量 | 水汽辐合，实即风场 |
| 纬向平均降水的峰值纬度与强度 | GPCP | 雨带位置，单个数即可判 |
| 洋面蒸发的量级与经向形状 | 潜热通量 | 蒸发闭合 |
| 干湿季振幅与湿季相位 | GPCP 逐月 | 雨带的季节迁移 |

*二、海面温度（判洋流与热输送，上游闸）*

| 判据 | 判什么 |
|---|---|
| 纬向平均海温剖面的 RMSE | 经向热输送总量 |
| 同纬度的东西岸温差（逐洋盆） | 西边界流与东岸上升流 |
| 赤道东西温差 | 冷舌强度 |
| 混合层海温的季节振幅与相位 | 季节热容量闭合 |
| 海冰边缘纬度（两半球、两季） | 极地能量收支 |

这一组放在水循环之前看：海温观测质量最高，而且它是上游量，海温错则降水必错，所以它能把
「降水错因为海温错」与「降水错因为风错」分开。

*三、风与气压（判动力链）*

| 判据 | 判什么 |
|---|---|
| 风向偏差 45° 以内的比例 | 风场型态 |
| 风速的纬向平均剖面 | 信风与西风带幅度 |
| 五个东边界的沿岸风幅度与符号 | 沿岸上升流的前提 |
| 海平面气压的型相关与作用中心强度 | 副热带高压的经度结构 |
| 风应力量级 | 洋流驱动 |

*四、守恒与自洽（无需观测，硬门槛）*

水账本残差、全球平均降水等于全球平均蒸发、洋面能量收支的全球平均、以及结果对外层迭代次数
不敏感。最后一项是湿槽失败的地方（迭代无定点，见
[湿槽迭代结论](../../proposals/climate/climate-engine-round.md#33-湿槽迭代)）。

*口径三条*

1. **分层验收**：第四组是硬门槛，第二组海温是上游闸，第一与第三组才是目标指标。顺序与 §8 的
   「数据口径 → 守恒自洽 → 大尺度过程 → 区域误差」一致。
2. **洋盆等权**，不按面积加权，与本节开头的口径相同。2026-11-02 的诊断里三个洋盆差异很大
   （大西洋 0.38、太平洋 0.05），面积加权会让太平洋盖住其余两个。
3. **多尺度报告**：同一个量在不同尺度上可以给出相反结论——现行产品的热带洋面降水减蒸发在
   逐格只有 0.07，平滑到 11° 则为 0.53。所以洋面型相关报一条随平滑尺度变化的曲线，不报单个数，
   否则「大尺度对、小尺度错」会被一个数字掩盖。

**分辨率稳定性**

地球 10 万格与 20 万格构建的柯本类别占比相差不超过 1 个百分点（技术债 9 的量化口径）。

**演示世界对 GCM（参照，不是真值）**

GCM 是另一个模型，它自身的已知缺陷不得当作引擎的错误（纪律第 10 条：模型派生的事实
不称独立真值）。比较时排除 GCM 不可信的区域：

- 45–75°N 的海洋与海冰区（平板海洋没有洋流，同配置地球参照在 55–65°N 偏冷约 10 K）；
- 尺度小于 GCM 格距（约 310 公里）的岛屿，那里的数值基本是周围海洋格点的值；
- **与那片海冰相邻的高纬陆地**（2026-11-01 补）：冬季过量海冰会让相邻陆地的冬季过冷、季节
  振幅过大，所以 45–75° 的陆地季节振幅同样不能用 GCM 裁决，依据见
  [季节热容量闭合的证据边界](../../proposals/climate/seasonal-heat-capacity-closure.md#4-证据边界与验收)。

在余下区域比较纬向温度与降水、陆地柯本大类占比、分纬带季节振幅；要求差距不扩大。
两边分歧时尽量用地球观测裁决，而不是假定 GCM 正确。证据与归因台账见
[wave6 交叉核查](../../audit/wave6-gcm-ebm-crosscheck.md)。

**速度**

每轮记录气候阶段耗时，退化不超过 10%。

**创作验收（与科学验收分开）**

演示世界的公开气候取自 GCM 固定气候分支，引擎改动不改这份公开气候，也不针对单个世界调参。
预测不符合作者意图时，调的是作者允许的输入或叙事，不是物理模型；无观测真值的世界
不得以「维持原状」充当科学验证。

---

## 参考资料

- ETOPO1: Amante, C. & Eakins, B.W. (2009). *ETOPO1 1 Arc-Minute Global Relief Model*. NOAA.
  https://www.ngdc.noaa.gov/mgg/global/
- ERA5: Hersbach, H. et al. (2020). The ERA5 global reanalysis. *Q. J. R. Meteorol. Soc.*
  https://doi.org/10.1002/qj.3803
- GPCP: Adler, R.F. et al. (2016). Global Precipitation Climatology Project.
  https://doi.org/10.1175/1520-0493(2003)131<0296:TVGPCP>2.0.CO;2
- Beck, H.E. et al. (2018). Present and future Köppen-Geiger climate classification maps.
  *Scientific Data*, 5, 180214. https://doi.org/10.1038/sdata.2018.214

**验证策略（§7 来源）**

- PMIP4/CMIP6 古气候协议: Kageyama, M. et al. (2018). *GMD* 11, 1033. https://gmd.copernicus.org/articles/11/1033/2018/ · https://pmip.lsce.ipsl.fr/ · DeepMIP: https://www.deepmip.org/
- THAI 系外行星模式比对: Fauchez, T. et al. (2020). *GMD* 13, 707. https://gmd.copernicus.org/articles/13/707/2020/ · Turbet, M. et al. (2022). *PSJ*. https://iopscience.iop.org/article/10.3847/PSJ/ac6cf1 · Sergeev, D. et al. (2022). *PSJ*. https://iopscience.iop.org/article/10.3847/PSJ/ac6cf2 · CUISINES: https://iopscience.iop.org/collections/2632-3338_CUISINES
- 太阳系端元: Kasting, J. (1988). *Icarus* 74. https://www.sciencedirect.com/science/article/pii/0019103588901169 · Caldeira, K. & Kasting, J. (1992). *Nature* 360, 721. · Forget, F. & Pierrehumbert, R. (1997). *Science*. https://www-mars.lmd.jussieu.fr/mars/publi/science97.pdf · Ramirez, R. et al. (2014). *Nature Geoscience*. · Way, M. et al. (2020). Venusian climates. https://arxiv.org/abs/2003.05704
- Faint young Sun: Feulner, G. (2012). *Rev. Geophys.* https://courses.seas.harvard.edu/climate/eli/Courses/EPS281r/Sources/Faint-young-sun-paradox/more/Feulner-2012-review.pdf
- 慢自转云反馈: Yang, J., Cowan, N. & Abbot, D. (2013). *ApJL* 771, L45. https://iopscience.iop.org/article/10.1088/2041-8205/771/2/L45/pdf · Earth-bias: Rushby, A. (2016). https://ueaeprints.uea.ac.uk/58503/ · M 矮星宜居性: Shields, A. et al. (2016). https://ar5iv.labs.arxiv.org/html/1610.05765
- 理想化实验与诊断: Held, I. & Suarez, M. (1994). *BAMS*. https://journals.ametsoc.org/view/journals/bams/75/10/1520-0477_1994_075_1825_apftio_2_0_co_2.xml · Thatcher & Jablonowski (2016, moist aquaplanet). https://gmd.copernicus.org/articles/9/1263/2016/ · Taylor diagrams: https://climatedataguide.ucar.edu/climate-tools/taylor-diagrams · ECS 多线约束: Sherwood, S. et al. (2020). *Rev. Geophys.* https://agupubs.onlinelibrary.wiley.com/doi/full/10.1029/2019rg000678 · Hadley/ITCZ: Watt-Meyer & Frierson (2019). https://journals.ametsoc.org/view/journals/clim/32/4/jcli-d-18-0434.1.xml
- 古气候代用指标: Royer, D. (2012, 叶缘分析综述). https://droyer.wescreates.wesleyan.edu/Royer_2012_PSP18_leaf-climate_review.pdf · CLAMP. https://palaeo-electronica.org/2006_2/clamp/clamp.pdf · Judd, E. et al. (2024, 485 Myr 温度史). *Science*. https://www.jessicatierneyclimate.com/s/Judd2024Science.pdf · DeepMIP 代理库: Lunt, D. et al. (2019). https://gmd.copernicus.org/articles/12/3149/2019/
- JWST 系外气候观测: Greene, T. et al. (2023, TRAPPIST-1b). *Nature*. https://www.nature.com/articles/s41586-023-05951-7 · TRAPPIST-1c 排除厚 CO₂. *Nature*. https://www.nature.com/articles/s41586-023-06232-z · Ducrot, E. et al. (2024). https://arxiv.org/abs/2412.11627 · Gillon, M. et al. (2025, 首批热相曲线). https://arxiv.org/abs/2509.02128
