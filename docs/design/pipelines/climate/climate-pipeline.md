# 气候引擎实现架构

> 本文档描述 dreamulator 气候引擎的模块职责、执行顺序、各阶段物理细节与输出格式。
> 组织方式：§1 模块与调用方 → §2 按真实执行顺序的总流程 → §3–§8 各阶段细节
> （温度/气压/风场/洋流/降水/Köppen）→ §9–§11 集成与导出 → §12–§14 验证/限制/后续。
> 对应源码：`src/dreamulator/engine/climate_physics.py`、`climate_seasonality.py`、
> `monsoon_circulation.py`、`src/dreamulator/map/climate_simulator.py`、`ocean_circulation.py`。
> 物理公式见 [knowledge/climatology/energy_balance.md](../../../knowledge/climatology/energy_balance.md)
> （EBM/水汽收支）与 [knowledge/climatology/ocean_currents.md](../../../knowledge/climatology/ocean_currents.md)（Stommel）。

> **更新历史**：2026-11-07 将气候迭代提案中的已实现机制整理到本文，补齐求解与缓存说明，
> 并按源码核对土壤水库、地形凝结分配与收敛哨兵的当前行为。

<details>
<summary>收口前的验证记录（2026-09-27）</summary>

以下数值属于 D1 与湿槽默认开启时的验证快照，与各大洲等权评分卡的口径不同。
当时的温度纬向相关系数平方为 0.991，均方根误差为 2.08 °C，偏差约 +1.0 °C；
降水纬向相关系数平方为 0.46，均方根误差为 387 mm/年，偏差为 −52 mm/年。
柯本分布匹配率为 68.9%，五大类的一致性系数为 0.534，三十类逐格准确率为 28.0%。
该快照的水量账本残差为总降水的 −0.20%，当时的哨兵裁剪涉及 112 格。
这些读数不描述当前的守恒重分配行为；完整变更与区域记录由 git 和 `CHANGELOG.md` 保留。

</details>

---

## 求解器与入口

| 场景 | 当前路径 |
| --- | --- |
| CLI 世界构建 | `dreamulator build` 在 Node.js 22.18 或更新版本可用且输入兼容时，默认运行 TypeScript 快速气候核心。Python 负责构建顺序、世界输入、分支与产物。 |
| 浏览器世界构建 | 从高度图创建的浏览器世界默认使用同一 TypeScript 核心。Worker 通过 Pyodide 生成地质网格、转换数据和导出。兼容条件见[浏览器高度图世界构建](../frontend/browser-playground.md#浏览器高度图世界构建)。 |
| 气候试算 | 参数实验台使用 TypeScript 快速气候核心。API 通过 Node.js 调用，静态站在 Worker 中调用。 |
| API 世界构建 | 可运行快核且输入兼容时默认使用 TypeScript 快速气候核心。构建面板显示预选求解器与兼容原因，任务结果记录实际运行的求解器。 |
| CLI 兼容路径 | Node.js 不可用或版本过旧、存在明确的旧辐射覆盖或母行星增温、显式设定零 CO₂ 时，自动构建使用 Python EBM 并说明原因。明确绑定快核的分支遇到这些限制时失败并说明原因。 |
| 冻结 GCM 分支 | 气候层读取导入的全球环流模型（GCM）定版场，写回世界网格并导出气候层。 |
| 观测锚点 | Earth 主干保存真实地球数据。气候模型在分支运行。 |

核心入口是 [气候层引擎](../../../../src/dreamulator/engine/climate.py)。地质引擎的默认阶段跳过气候相位，由气候层管理正式结果；显式请求地形管线的气候相位时，仍由 Python EBM 执行。参见 [Python EBM 的公式与参数](#1-架构总览)及[浏览器气候运行时](../frontend/browser-playground.md)。

参数化正式构建和快核试算会校验自转周期与绕恒星公转周期。两者相差不超过 0.1% 时，日平均辐照模型无法表示近似固定的昼夜分布，运行入口会返回对应原因。冻结 GCM 分支仍按照导入场的处理规则构建。[模型能力检查](../frontend/browser-playground.md#模型能力检查)

生效输入区分行星资料和需要保留的旧气候覆盖。气候层输入中明确保存的反照率或等效温室增温，以及浏览器高度图世界偏离预设值的同类设置，属于旧气候覆盖。已启用的母行星增温也需要旧模型。兼容构建在气候摘要保存实际求解器、兼容原因和输入。旧版参数仍按反照率比例或温度增量读取。

已有 Python EBM 结果的世界或分支，如果仍使用偏离内置默认值的反照率或等效温室增温，自动构建继续选择兼容路径。显式绑定快核的分支按其声明处理。构建计划和运行入口使用同一套选型规则。[构建计划 API](../../../../src/dreamulator/api_routes/worlds.py) · [气候求解器选型](../../../../src/dreamulator/engine/climate.py)

### 快速引擎的来源与改进

快速气候核心以 World Orogen 的气候算法为复现基线，对照提交 `47edc28` 的源码与运行结果。核心沿用季节温度、风、洋流和降水之间的耦合顺序。Dreamulator 加入了由世界参数驱动的轨道日照与 CO₂ 辐射强迫、考虑恒星光谱的冰雪反照率，以及球面 CVT 网格和气候图层的适配。[World Orogen 气候源码](https://github.com/raguilar011095/planet_heightmap_generation/tree/47edc28acc17719b6bed03e211d20eb87441c2be/v2/js/climate)

World Orogen 的该参考版本按 GNU GPL v3.0 发布。当前快速核心各模块的代码来源与分发许可尚待逐项核对。[上游许可证](https://github.com/raguilar011095/planet_heightmap_generation/blob/47edc28acc17719b6bed03e211d20eb87441c2be/LICENSE)

### 快速引擎的输入和网格

Python 解析世界与分支输入，得到轨道年长、倾角、偏心率、近日点相位、半长轴处辐照度、恒星有效温度、自转角速度、半径、重力、参考海平面气压和 CO₂ 分压。CO₂ 分压由大气中的摩尔分数和总表压得到。未给出 CO₂ 成分时，核心采用基线长波参数。[Python 适配器](../../../../src/dreamulator/map/fast_climate.py)

快核的 Node 和浏览器入口接收版本化的生效输入清单。清单用秒、米、帕、开尔文、瓦每平方米和度表达物理值，并保存 CO₂ 摩尔分数、北半球春分坐标下的近日点相位和可用的历元平近点角。浏览器和 Node 共用把清单转换为快核单位的函数。结果保留生效清单，并可独立读取旧结果的原有配置指纹。[清单](../../../../src/dreamulator/climate_input.py) · [快核适配](../../../../frontend/src/climate-core/orogenGridExchange.ts)

快速核心固定使用 360 × 180 的经纬网，即 64,800 个 1° 格。每个经纬格用 3 × 3 个球面面积加权采样点估算与 CVT 的交叠，按照地质层的海陆分类计算陆地比例、陆地平均高程和全格平均高程。温度与洋流在 1° 网格计算，气压、近地风和柱水汽主要在 3° 网格计算。CVT 格数和高程图的像素分辨率可独立于这两档求解网格调整。

Python 将行星强迫以 JSON、地表格点数组以二进制交给离线 Node 子进程。子进程输出月场和运行元数据，Python 再转换为世界数据。随 Python 安装包分发的核心可以直接运行。[Node 入口](../../../../src/dreamulator/node_climate.mjs)

### 快速求解顺序

1. **计算初始温度与冰雪。** 根据轨道位置与太阳赤纬计算各纬度的日平均辐照。二维能量平衡用年平均、一年一次和一年两次的周期分量求季节温度，陆地、开阔海面和覆冰海面使用不同的有效储热。线性长波描述温度越高、向外散热越多的响应。CO₂ 对长波的附加强迫为 `5.35 ln(x / 362 ppm)` W/m²，其中 `x` 是 CO₂ 摩尔分数。季节雪、常年冰雪和海冰按恒星光谱加权计算反照率，回馈吸收的短波。[温度实现](../../../../frontend/src/climate-core/orogenTemperature.ts) · [能量平衡与物理依据](../../../knowledge/climatology/energy_balance.md#二维季节能量平衡)
2. **由温差诊断气压、风和海洋输热。** 气压由温度场推算的纬向气压带、区域热力异常和海上副热带脊合成，全球均值对齐输入的参考气压。低层风按气压梯度、科里奥利力和线性摩擦的平衡求得。风应力驱动洋流诊断，平流、涌升等过程给出混合层净热通量。把风与海洋输热送回温度求解，再用更新后的温度重算风、气压和洋流。[气压与风](../../../../frontend/src/climate-core/orogenCirculation.ts) · [洋流与海洋输热](../../../../frontend/src/climate-core/orogenOcean.ts)
3. **由水汽输送计算降水。** 在六个季节时点用有限体积法计算柱水汽的水平输送和蒸发、降水收支。水汽求解后，将结果投回 1° 格网，应用地形和锋面降水参数化，再插值到十二个月。柱水汽预算与订正后的地图降水分开核对。[降水实现](../../../../frontend/src/climate-core/orogenRain.ts) · [水汽收支](../../../knowledge/climatology/precipitation.md#六个季节点的柱水汽预算)
4. **完成月温。** 降水诊断的陆面湿度和云反照率进入最后一轮温度求解，产出十二段代表性的近地面气温。CLI 日志与浏览器构建面板报告各计算阶段。两端共享球面网格投影与二进制字段打包。[核心调度](../../../../frontend/src/climate-core/orogenClimate.ts) · [球面网格适配](../../../../src/dreamulator/map/fast_climate.py) · [字段打包](../../../../frontend/src/climate-core/orogenGridExchange.ts)

模型求的是周期气候。日平均辐照、固定次数的水热反馈和诊断环流使它能快速给出月平均值。昼夜温差、瞬时天气、深海环流和逐年冰量变化需要更完整的气候模型。

### 图层导出与输出格式

Python 按采样足迹将月场映回 CVT，并按地形高差修正温度。输出的第一个月段从北半球春分起算，此后按一个轨道年的十二等分排列。模式内部使用行星实际的年长，外发降水率则累积为 365.25 地球日参照年的等效月降水量，每个参考月为 365.25/12 地球日。柯本分类使用最终的月温和月降水，分类规则与 Python EBM 共用。[柯本分类](../../../knowledge/climatology/koppen_classification.md) · [时间基准约定](../../../ucc/specification.md)

| 产物 | 内容 |
| --- | --- |
| `mesh/cvt_mesh.msgpack.gz` | 格点年均气温、年降水、最冷与最热月温、绝对年均海平面气压、年均风与洋流以及柯本分类。 |
| `temperature.png`、`precipitation.png`、`koppen.json` | 年均气温与年降水的量化地图，以及逐格分类。量化范围见 `climate_metadata.json`。 |
| `climate_monthly.msgpack` | 按 CVT 格点顺序保存逐月气温、降水、风矢量及气压异常。每个字段以 int16 和各自的比例、偏移量编码。快速核心用海平面气压减去同纬带海洋均值，得到月气压异常。没有海洋的纬带使用整带均值。 |
| `climate_monthly.npz` | 保存同批月温、月降水的 float32 科学数组，以 SHA-256 绑定同批显示包。气候月场读取器优先使用这份文件，只有显示包的旧产物可以直接反量化。 |
| `climate_yearly.msgpack` | 由月场计算统一气候描述（UCC）、连续描述量和缺失状态，供分类及下游使用。引擎结果用参照年，观测导入可声明各自的统计窗口。 |
| `climate_metadata.json` 与 `climate_summary.yaml` | 分别保存地图编码与气候摘要。两者均通过 `climate_solver` 记录实际运行的求解器，取值为 `orogen`、`ebm` 或 `gcm`。 |

模型气候图层写入 `maps/<planet>/climate/`。构建存在权威高程元数据时，气候元数据还保存 `derived_from_truth`。全球地图、生态层及区域细化沿用共用的地图和气候包格式。年度包的分类编码、数据来源及两种年长基准见 [UCC 规范](../../../ucc/specification.md)。[导出实现](../../../../src/dreamulator/map/export.py) · [地图结果契约](../../data-model.md#4-权威来源与过期) · [画布气候通道](../map/canvas-chain.md#25-条件场与气候通道)

### 验证口径

用 Earth 的同地形模型分支与真实观测比较月度气温、降水、气压和柯本分布。先对齐地形、时间窗和统计网格，再检查区域误差。Nacrea 使用 `gcm-t42-712` 做跨世界对照，GCM 输出作为模型参照。运行速度单独记录核心求解、网格转换和产物导出；同为 1° 求解网格时，20 万格世界的导出耗时可以超过核心计算。[气候验证方法](climate-validation.md) · [验证工作流](../../../usage/climate-validation-workflow.md)

## 目录

1. [架构总览](#1-架构总览)
2. [执行顺序](#2-执行顺序)
3. [温度](#3-温度)
4. [气压（季风强迫）](#4-气压)
5. [风场](#5-风场)
6. [洋流](#6-洋流)
7. [降水](#7-降水)
8. [Köppen 分类](#8-köppen-分类)
9. [DAG 引擎封装 `climate.py`](#9-dag-引擎封装-climatepy)
10. [地形管线集成](#10-地形管线集成)
11. [图层导出与输出格式](#11-图层导出与输出格式)
12. [验证方法](#12-验证方法)
13. [已知限制与调优方向](#13-已知限制与调优方向)
14. [GCM 与参数化管线的定位、后续开发](#14-gcm-与参数化管线的定位后续开发)

---

## 1. 架构总览

### 时间基准约定（M2-A0④ 审计，2026-09-18）

气候引擎同时使用两种时间基准，**每个量的基准如下表固定**；比率类量（AI、Köppen
比）的分子分母必须同窗：

| 量 | 时间基准 | 说明 |
|----|---------|------|
| 水汽预算全部通量（E、P、W/τ、κ 扩散） | **率 / 365.25 天参考年** | 单位约定而非物理年长——`mm/yr` 始终指「365.25 天当量的率」；物理时间尺度（τ=9 天驻留、平流 e 折长度 u·τ）用真实秒 |
| 月度场（`climate_monthly.msgpack` 的 T/P/ΔP/风） | 参考年月（30.44 天当量） | 年率的 /12 切片；演示世界「月」≠ 当地历法月（当地月 = 轨道年/12 = 8.33 天），跨世界比较见 UCC 提案 |
| PET（沉降干旱门 `potential_evapotranspiration_hamon`） | **率 / 365.25 天参考年**（`_DAYS_PER_REFERENCE_MONTH`） | M2-A0④ 修复：此前喂轨道月（`orbital_period/12`）使 PET 变成轨道年累计，AI = P(参考年率)/PET(轨道年累计) 混窗——Earth 无感（两基重合），演示世界（100 天年）AI 偏湿 ×3.65 |
| Budyko 陆地再循环 `E_land = E_pot·P/(E_pot+P)` | 率 / 参考年 | E_pot 走 `evaporation_rate`（同预算基）✓ 内部一致 |
| 土壤水桶（`soil_bucket_monthly`） | mm / 参考月（P 与 E_pot 同为年率/12） | 桶内 P、E、R、S 全部同月基——容量 C（mm）是绝对储量，与月基通量直接可比 |
| 太阳几何/季节（赤纬、年内日序、季节 EBM 相位、ITCZ 迁移） | **当地轨道时间**（`orbital_period_days`） | 物理量，随世界变化 ✓ |
| Köppen 阈值（mm/yr、mm/月经验线） | Earth 校准应用于参考年率 P | 声明为 Earth 惯例分类（Earth 校准值本就是地球年总量，与参考年率基对 Earth 重合）；异星当地年累计归 UCC |
| 生态 Miami NPP / Whittaker（消费 P） | 同 Köppen 惯例 | Earth 年校准 + 参考年率基；当地年口径待生态线复核 |

修复后 AI 在所有世界同窗比较；Earth 逐位不变（其轨道年 = 参考年）。

**模块清单**（三个纯函数库 + 一个编排器 + 两个挂载件 + 三个入口/出口件）：

- `engine/climate_physics.py` — 纯物理函数库：温度链（辐射平衡/温室/直减率）、风场输入
  （三圈环流、地形阻挡、Coriolis）、蒸发（Clausius–Clapeyron）、Köppen 分类器。无 I/O、
  无 RNG，全部函数接收 numpy 数组、系数经参数传入。
- `engine/climate_seasonality.py` — 辐照季节模型 + 一维能量平衡模型（North 1975 Legendre
  谱方法）+ Held-Hou（1980）单圈剖面 + 季节 EBM（显式热输送）。
- `engine/monsoon_circulation.py` — 季风链纯函数：月度纬向平均基准、海陆热力对比气压
  异常、边界层动量平衡风、跨赤道季风西风带。
- `map/climate_simulator.py` — 主编排器 `simulate_climate()`：在 CVT mesh 上按 §2 的
  Stage 顺序执行全链并把结果写回 `VoronoiCell` 字段。
- `map/ocean_circulation.py` — 洋流三步（Stommel 流函数、SST 平流、涌升），在 Stage 2.5
  挂载；也提供风场分解（东/北分量基）等切空间工具。
- `map/stationary_wave.py` — ④ 定常波响应 v1 求解器（roadmap ④，已否证保留）：默认
  关闭的已接线组件，见 §5.6。
- `map/stationary_wave_two_level.py` — ④ v2 两层 Gill 响应（Lee-Wang-Mapes 2009 两模态
  模型，k-块对角带状求解 + 下沉干燥门消费），见 §5.6。
- `map/climate_config.py` — 世界气候配置加载（`terrain_config.yaml` + 行星物理参数解析），
  是诊断脚本的统一配置入口（`load_climate_config`）。
- `engine/climate.py` — DAG 引擎封装 `ClimateEngine`：`dreamulator build` 气候层的
  独立入口（§9）。
- `map/export.py` — 图层导出（PNG / koppen.json / metadata / 月度 msgpack，§11）。

**调用方**：

| 调用方 | 入口 | 场景 |
|--------|------|------|
| 地形管线 | [地形管线](../../../../src/dreamulator/map/terrain_pipeline.py)的气候阶段 | 显式指定 stages 时在地形管线内顺跑气候；`dreamulator build` 默认由 `ClimateEngine` 构建气候 |
| DAG 引擎 | [气候引擎](../../../../src/dreamulator/engine/climate.py)的 `ClimateEngine.run()` | 独立重建气候层（`--only climate` / 分支气候分叉） |
| 验证器 | `src/dreamulator/validate_climate.py` | 内存重建后逐格对观测基准 |
| 诊断脚本 | `scripts/climate/diagnose_*.py` | 经 `climate_config.load_climate_config` 加载与构建完全相同的配置 |

无论从哪个入口进来，调参文件都是同一个 `terrain_config.yaml`（climate 分支的在
`layers/geological/input/` 下，随 `find_input` 沿层级链向上继承）——独立气候构建与地形
管线因此不会分叉（`climate.py:100-115` 注释）。

---

## 2. 执行顺序

`simulate_climate(mesh, config)`（`climate_simulator.py:138`）是一个单遍函数，按下列顺序
执行。行号是 `climate_simulator.py` 的锚点；每步的物理细节在 §3–§8 展开。控制台输出按
6 个相位显示进度（`1/6`–`6/6`）。

1. **准备**：从 `mesh.cells` 提取 elevation / 纬度 / 海陆掩码 / 3D 节点。海陆判定用
   地质管线的 `water_class`（连通性洪泛写入；裸 `elevation >= 0` 会把低于海平面的内流
   盆地误判为海洋，`climate_simulator.py:178-183`）；大洋级内陆湖（`is_lake`）单列
   （:190-196）。`is_lake` 由地质管线写入：地形合成的沉积填充留下一部分湖，之后
   `mark_closed_basin_lakes` 再标记低于海平面的封闭盆地。
2. **Stage 1 温度**（相位 1/6，:206）——产出年平温度场 `t_mean_C`：
   辐射平衡 + 温室 → 全球均温锚点 → 年平纬向剖面（1D EBM 或 Held-Hou 单圈，
   :210-240；副热带下沉增温以「存档增量」形式记在 `_dt_subsidence` 上，:259，
   写入 :328-336）→ 年均冰反照率反馈（`ice_albedo_feedback` :391-396）→ 海洋按
   SST 剖面覆写（`_ocean_surface_temperature` :404）、季节冰湖保留陆地温度 → 沿海
   调节（:429-443）→ 年平向风海洋平流 4.1-B（:448-473）→ 海拔直减率
   （`moist_lapse_rate` :491）→ 向星半球增温（:505）。细节 §3.1–§3.5。
3. **季节块**（无相位号，:514-577）——产出月度温度 `t_monthly_C`：地表热容量（海/陆/
   沿海/湖分型，:514-528）→ `compute_seasonal_climate` 解季节 EBM（:529）→ **B0c 数据
   契约**：月度序列以 Stage-1 年平场重新定水平（EBM 的振幅保留、水平值换成含直减率/
   平流/SST 的年平场，:555-563）→ 季节冰湖 0 °C 冰点钳（:572）。细节 §3.6。
4. **Stage 2 风场**（相位 2/6，:580）——产出月度风 `wind_monthly[12]` 与年风 `wind`：
   有向边表与邻域平均算子在此建一次、后续共用（:588-590）。三圈环流背景（ITCZ 位置
   :553，`_seasonal_mean_cell_wind` 调用 :615）→ 月度气压异常 ΔP（B2 海陆对比，
   :645）→ 175 km 尺度分离平滑（:662）→ 图上最小二乘梯度（:667）→ 边界层动量平衡
   月度风异常（:675）→ 组装 `wind_monthly = 背景(经向季移) + 跨赤道西风带 + 季风异常`
   （:709；R1 2026-10：背景风按 δ(m)=itcz(m)−mean(itcz) 做经向采样平移，
   `meridional_shift_sample`——否则月度水汽预算看到静止辐合带、雨带无法迁移；
   δ 的阻尼系数 `itcz_damping` 由年长可推导（地球 0.6 拟合值按海洋惯性因子重标度）
   → 逐月地形阻挡（:713）→ **年风 = 12 个月度场的矢量平均**（B0b 契约，:730）→
   写回 cell 的年风东/北分量（:747）→ 月度 4.1-B 海洋调节（距平式，修改
   `t_monthly_C` 的季节形状、保年均水平，:750-777）。细节 §4、§5。
5. **Stage 2.5 洋流**（相位 3/6，:801，`ocean_currents_enabled` 门控 :807）——SST
   修正后的 `t_mean_C` 回流给后续蒸发与 Köppen：风应力（镜像约定，`compute_wind_stress`
   :838）→ 逐海盆 Stommel 流函数（`detect_ocean_basins` :852，< 20 cell 的小盆跳过
   :863）→ semi-Lagrangian SST 平流（`advect_sst_semilagrangian` :896）→ 洋流/距平
   写回 cell（:918-920）→ 涌升 SST 修正（`apply_upwelling_sst_correction` :942）→
   洋向陆温度距平平流（`advect_temperature_anomaly` :968）。细节 §6。
6. **Stage 3 降水**（相位 4/6，:985）——产出年降水 `precipitation_mm` 与月度
   `p_monthly`：`_compute_precipitation_monthly_budget` 逐月质量守恒水汽收支（:991）。
   三条**互斥**的闭合回路可在此追加（守卫 :1021-1035，一次只开一个）：
   `wet_trough_enabled`（**默认 true**，2026-09-27 用户裁决）GW6 湿槽回路
   （ΔP 湿增量 → 重解风场 → 重解水汽收支，iterations=3，:1206-1395，§5.7）；
   `stationary_wave_enabled`（默认 false）④ v1 两趟定点回路（pass-1 降水 → 定常波
   ΔSLP → 重解风场 → 重解水汽收支，:1041-1098）；`stationary_wave_v2_enabled`
   （默认 false）④ v2 两层 Gill ω 回路（§5.6）——启用 ④ 任一版本须显式
   `wet_trough_enabled: false`（互斥守卫）。`convective_pickup_gate_enabled`
   与湿槽**联锁**：要求 `wet_trough_enabled` 同开，否则 raise（:1032-1035，
   标定域理由见 §7）。细节 §7、§5.6、§5.7。
7. **Stage 4 Köppen 分类**（相位 5/6，:1402）——产出 `koppen_codes`：先做分类所需的
   月度极值预计算（`warm_cold_half_precip` / `seasonal_precip_extremes`，:1413-1414）
   → **Stage 3.5 下沉增温的干旱度门控释放**（降水已知后从 `t_monthly_C` 扣回，
   :1418-1451）→ **单一温度权威终聚合**（湖冰钳 → 年温/极值从月序导出，:1459-1477）
   → 月度场暂存到 mesh 私有属性供导出（:1478-1494）→ `koppen_classify`（:1496）。
   细节 §3.7、§3.8、§8。
8. **写回**（相位 6/6，:1521 起）：逐 cell 写 `temperature_C` / `precipitation_mm` /
   `koppen_class` / 月度极值 / `distance_to_coast_km` 等 `VoronoiCell` 字段。

风向/洋流的下游消费者：年风场写回 `wind_east_m_s` / `wind_north_m_s`（:601-603），
洋流写回 `ocean_current_east_m_s` / `ocean_current_north_m_s` / `sst_anomaly_c`
（:723-727），经网格文件（`cvt_mesh.msgpack.gz`）进入前端。

---

## 3. 温度

### 3.1 全球锚点与年平纬向剖面

`equilibrium_temperature` 从恒星光度/轨道距离/反照率算黑体平衡温度，
`surface_temperature` 加温室效应得到全球均温 `t_surf_C`——一切温度场的绝对水平由它
锚定（:154-160）。太阳常数按光度与距离缩放后共享给 EBM 与季节模型（:164）。

年平纬向剖面按 `ebm_1d` 分三路（:173-277）：

- **`ebm_1d=true` + `hadley_extent_deg ≥ 90`（单圈体制，慢自转）**：`solve_held_hou_temperature`
  解 Held & Hou (1980) 四次方剖面（平坦副热带 + 极冠），温差 ΔT ∝ Ω²。翻转环流把陆海
  均质化，无单独的陆地扩散率。**E1（2026-09-16）**：其后接 `apply_eddy_relaxation`——
  HH 是无涡旋轴对称极限，慢自转涡旋残差（演示世界 Ω=0.318 处 ≈ 地球峰值的 50%，
  Kaspi & Showman 2015 Fig 8b）把剖面进一步向全球均温弛豫：Legendre 模态衰减
  `θ_n → θ_n/(1 + D_eddy·n(n+1)/B)`（n≥1，n=0 不动保均值；与 EBM 同机器），
  `D_eddy = 0.69·D_land·min(1,Ω)^0.6`（0.69 与 α=0.6 均从 Fig 8b 推导；
  交叉佐证 = 斜压 onset 超临界性 a/L_R 2.4 vs 7.8）。
  演示世界走这条路（其 terrain_config.yaml 设 `ebm_1d: true` +
  `hadley_extent_deg: 90`）。
- **`ebm_1d=true` + 三圈体制（类地）**：`solve_1d_ebm_temperature` 解 North (1975) 谱
  方法一维 EBM——`0 = D d/dx[(1−x²)dT/dx] + Q(x)(1−α) − (A+B·T)`，x = sin φ，Legendre
  模态闭式解 `T_n = [Q_n(1−α) − A δ_n0] / [B + D n(n+1)]`
  （`climate_seasonality.py:276`）。倾角/偏心率/近日点进辐照项。陆地用大气份额扩散率
  `ebm_diffusion_land_wm2k`（默认 0.28 ≈ 0.8× 总输送 0.35）并乘 Ω^0.3 标度
  （Kaspi & Showman 2015，:196-208）——更暖的副热带 + 更冷的极地 = **大陆度**。
  副热带下沉增温（`subsidence_warming_c`，:219-233）：扩散 EBM 的经向输运纯降梯度，
  会把副热带扩散冷；真实 Hadley 环流的下沉支反而加热它。把 Hadley 胞内向胞面积加权
  均温弛豫（胞缘 ~8° 过渡带），**增量先存档在 `_dt_subsidence`**，待 Stage 3.5 按干旱
  度门控释放（§3.7）——下沉增温物理上只属于干燥下沉支。earth 走这条路（其
  terrain_config.yaml 设 `ebm_1d: true` + `hadley_extent_deg: 30` 观测锚定）。
- **`ebm_1d=false`（legacy，无世界在用）**：`latitude_temperature` sin² 剖面 +
  `diffuse_heat_graph` 图扩散（可选 `lat_gradient_from_omega` 自动梯度），函数保留仅为
  兼容（:239-277）。

**Hadley 边界的确定（P3，2026-09-16）**：`hadley_extent_deg = 0`（默认）= 从
Held-Hou 热罗斯贝数定律推导 `φ_H ≈ R_t^{1/2}`（`hadley_extent_from_rotation`，
R_t = 2gHΔ_H/(Ω²a²)，Δ_H 由 `radiative_equilibrium_contrast` 从世界自身日射推出；
Guendelman & Kaspi 2019）。地球推导 23.3°、演示世界恰好打满 90° 上限——但推导值贴
体制悬崖（R_t=2.49 对阈值 2.467），两世界均显式钉住（earth 30 = 观测锚，
演示世界 90 = GCM PoC mass-streamfunction 证据），推导值作新世界默认。极胞起点被钳到
≥ Hadley 边界（防重叠）。

年均冰反照率反馈（`ice_albedo_feedback`，:280）在剖面上追加，默认 earth 配置走季节版
（§3.6）。**E2（2026-09-16）**：冰增量 `_t_ice_increment` 在此归档——斜压带（§7）
读「最终场 − 冰增量」（陆格），风暴带不再追冰缘跑（反馈是响应不是强迫）。

### 3.2 海洋与内陆湖下垫面

海洋 cell 被 `_ocean_surface_temperature` 的「阻尼纬向梯度剖面」覆写——剖面
锚定在行星全球均温上：地球强迫下重现地球 SST 剖面，恒星强迫/温室变化时整体 1:1 平移
（:287-294）。**E4（2026-09-16）过程化世界偏差**：锚定形状是地球*观测*（内含地球
OHT），照搬到异星是隐式地球标定——传入 `config` 时叠加过程化偏差

`T_world = anchor(lat) + [EBM_OHT(world; D_OHT) − EBM_OHT(earth_ref; D=0.37)]`

其中柱扩散 `D_OHT = 0.37 × [0.65 + 0.35·P^0.3]`（海洋份额 0.65 风驱不随 Ω 标度 +
大气份额 Ω^−0.3，Trenberth & Caron 2001 分解）；地球强迫下偏差恒为零（同参数自消，
零回归风险），两个 EBM 解都锚定同一 `t_surf_c`（偏差不带全球均值漂移）。演示世界
效果：极地海温 +5~7°C、赤道 −3~4°C（其 9° 倾角的 n=2 辐射四极模比地球弱 23%，
赤道相对均温抬升更小——真实物理）。

海冰覆盖的海面不取冰点附近的开阔水温。海冰把海洋与大气隔开（Semtner 1976 的零层海冰热力学），
冰面与上方空气平衡，年均可远低于 0 °C；若取 −1.8 °C，能量限制的蒸发公式会在冰区给出约 500 mm/yr
的虚假蒸发，观测只有约 100 mm/yr 量级。冰面温度因此采用 NCEP 海冰区纬向平均地表温度的观测锚定剖面，
与开阔洋面分支一样随行星气候整体平移（`_ocean_surface_temperature`）。

大洋级内陆湖（`water_class == "ocean"` 且 `is_lake`，如里海/五大湖）不是深海洋热库：
**季节冰湖**（年平陆地温度 ≥ 0 °C）保留陆地 EBM 温度 + 陆地热容量 + 冬季 0 °C 冰点钳
——淡水湖与大陆气温平衡，五大湖冬天 ~0 °C 而不是纬向海温剖面的 +12 °C；**永冻湖**
（年平 < 0 °C）保留开阔洋 SST——海冰面已是正确的冻结表面（:295-309）。

### 3.3 海洋影响向内陆的输送（两道）

- **沿海调节**（各向同性）：海平面陆地温度向最近海洋 SST 弛豫，内陆按
  `coastal_moderation_scale_km` 指数衰减（默认 None = 推导值 ≈421 km：边界层
  平流图像 L=U·ρcp·h/λ，R2 2026-10 取代裸常数 500；config 可显式覆盖）；在直减率**之前**施加，高冰盖仍
  冷；冰覆海洋 SST ~−2 °C 使其自动冰感知（:311-331，距离场来自
  `_graph_distance_to_coast` :1918）。
- **年平向风海洋平流 4.1-B**（方向性）：陆地年温向**上风向**海洋的 SST 弛豫，按
  `maritime_advection_scale_km`（默认 1500 km，气团 e 折长度，Berg 1944）衰减——盛行
  西风把海洋暖量送进中纬大陆。冰门：年温 < −10 °C 的极地冰盖不参与（避免被冷洋面
  「加热」，:339-357）。**月度孪生 = 距平式**（Stage 2 末尾，§5.4、:617-630）：把陆地
  季节距平向上风向海洋的距平阻尼——年均水平严格不变（年水平的职权属于带冰门的年平
  版，两孪生不双重计费），形状效应 = 深内陆冬暖/夏凉（莫斯科型冬季过冷的解法），
  同时阻尼陆地过大的季节振幅（§13 振幅族的技术债同向受益）。

### 3.4 海拔直减率

仅陆地、仅海平面以上（低于海平地的「陆地」cell——冰盖基岩、内流盆地、中心落在陆架
上的岛 cell——钳到 h = 0，避免把 −2.9 km 洋底采样外推成 +19 °C 热点，:370-381）。
`variable_lapse_rate=true`（默认）时直减率随温度分型：湿绝热——暖空气释放潜热 → 热带
高原 ~4.7 °C/km，极地冰盖 ~6.5 °C/km（`moist_lapse_rate`，:359-369）。函数取有界 logistic

    Γ(T) = Γ_min + (Γ_max − Γ_min)·σ((T_mid − T)/T_width) ,

缺省 Γ_min = 4.5、Γ_max = 6.5 °C/km、T_mid = 10 °C、T_width = 8 °C，T 为海平面折算温度；27、10、0、−20 °C
分别给出约 4.7、5.5、6.1、6.5 °C/km。地球台站隐含的有效地表直减率按温度而不按纬度分裂（热带高地约 4.2–5.2，
中高纬约 6 以上），因此不设纬度带。其他重力的世界按干绝热直减率 g/c_p 同比缩放两端极限。

### 3.5 向星半球增温

潮汐锁定卫星（演示世界母巨行星的红外 + 反射光）的向星面加热：以 `sub_planet_longitude_deg`
为中心的余弦衰减，幅度 `sub_planet_warming_c`（:384-389）。

### 3.6 季节块（月度温度）

1. **地表热容量**由 `seasonal_heat_capacity` 按海陆与距海岸距离计算。季节冰湖使用
   `seasonal_lake_heat_capacity` 覆盖，并采用相同的周期缩放。参数与公式见第 3.6.1 节。
2. **季节 EBM**由 `compute_seasonal_climate` 使用月度辐照驱动，调用
   `monthly_temperature` 计算年谐波振幅与相位。夏季仍冻结的格点保留冰反照率，
   缩小季节振幅；输送阻尼与年均 EBM 共用扩散系数及自转标度。
3. **B0c 交接**（:430-442）：季节 EBM 自带辐射/热容量循环但**没有海拔维**——高原
   cell 会落在海平面等效的纬向温度上（安第斯 4 km：月均 +16 °C vs 年平 −3.3 °C），毒化
   t_hot/t_cold、月度蒸发与月度展示层。契约：**月度序列的形状/振幅取 EBM，水平值平移
   到 Stage-1 年平场**（`t_monthly += t_mean − mean(t_monthly)`，均匀平移使 min/max 重推
   是精确变换，:439-442）。这是年平链给月序定水平的**唯一**位置——交接之后月度序列
   是唯一权威，导出年温由终聚合重新导出（§3.8）。
4. **湖冰钳**（:447-449）：淡水湖冬季表面停在冰点（冰盖封住辐射失热），不跟大陆的
   零下循环——物理常数，非地球标定。
5. **距离季**：月度辐照乘以 `orbital_distance_factor` 给出的 (a/d)²。偏心率取直接绕恒星运行的那一级天体
   （`resolve_orbital_elements` 沿父链查找），卫星自身轨道的偏心率只驱动潮汐加热。近日点相位由
   `resolve_perihelion_day` 从近日点黄经 ϖ = Ω + ω 与自转轴方位换算到「第 0 天为北半球春分」的季节坐标；
   无法确定自转轴时保留缺省 0，即近日点在春分。近日点在春分或秋分时距离季与倾角季正交，不加强任一半球的季节；
   近日点接近至日时才产生半球不对称。

#### 3.6.1 有效热容量与谐波响应

`engine/climate_seasonality.py` 的 `period_scaled_heat_capacity` 将地球年标定的有效热容量
分成大气柱与地表份额。大气柱份额当前固定采用地球近似值 `C_atm = 1.02×10⁷ J/m²/K`，
不按各世界的气压与重力重新计算；地表份额按热穿透深度缩放：

    C(P) = C_atm + (C_earth − C_atm)√(P/P_earth) ,
    P_earth = 365.25 d .

`P` 是轨道年长。此处的认识论类别为近似推导：大气项取柱质量热容量的近似，地表份额
锚定地球季节响应，平方根指数来自周期导热的穿透深度。地球年长下缩放比例为一，
恢复输入的标定值。物理说明见[有效热容量的周期标度](../../../knowledge/climatology/energy_balance.md#有效热容量的周期标度p-穿透深度)。

| 配置参数 | 地球年标定值与含义 |
|---|---|
| `seasonal_land_heat_capacity` | 默认为 2.0×10⁷ J/m²/K，包含陆地与大气的有效储热。 |
| `seasonal_ocean_heat_capacity` | 默认为 2.0×10⁸ J/m²/K，对应约 50 m 海洋混合层。 |
| `seasonal_lake_heat_capacity` | 默认为 4.0×10⁷ J/m²/K，对应约 10 m 湖面参与层。 |
| `seasonal_coastal_scale_km` | 管线配置默认为 250 km，是地球年的海岸过渡长度。 |

纯函数 `seasonal_heat_capacity` 的 `coastal_scale_km` 参数缺省为 500 km，管线调用时传入
配置中的海岸尺度。函数将海岸长度也乘以 `√(P/P_earth)`。海洋格点使用缩放后的海洋容量，
陆地格点以 `C = C_land + (C_ocean − C_land)exp(−d/L)` 从海岸向内陆过渡，
其中 `d` 是距海岸距离，`L` 是缩放后的长度。季节冰湖的容量覆盖使用同一个周期缩放函数。

`monthly_temperature` 从十二个月的入射短波提取年傅里叶谐波 `ΔQ_ω`，计算

    T_amp = ΔQ_ω(1−α)/√(B_eff² + (ωC)²) ,
    φ_lag = arctan(ωC/B_eff) ,
    B_eff = B_rad + 6D ,
    ω = 2π/(P × 86400 s/d) .

`B_rad` 与 `D` 的单位为 W/m²/K，`6` 来自主导季节四极模的 `n(n+1)`，其中 `n = 2`。
调用方使用 `D = ebm_diffusion_wm2k × rotation_period_days^0.3`，自转周期以地球日为单位；
它与轨道年长的热容量缩放是不同的输入。地球默认 `B_rad = 2.0`、`D = 0.35`，
因此 `B_eff = 4.10 W/m²/K`。冰反照率反馈调整振幅，热惯性决定相对辐照峰值的相位滞后。
现行实现保持单一有效热容量；短年体制的证据边界、海冰候选否证与结构候选见
[季节热容量闭合提案](../../proposals/climate/seasonal-heat-capacity-closure.md)。

### 3.7 下沉增温的干旱度门控释放（Stage 3.5，执行于降水之后）

Stage 1 存档的 `_dt_subsidence`（§3.1）在降水已知后释放（:1418-1451）：下沉增温物理上
属于干燥下沉支——在湿润的副热带边缘会被湿对流与蒸发冷却抵消。**只有 Köppen 干旱比
与 UNEP P/PET（Hamon，`potential_evapotranspiration_hamon`）双判据都判湿润的低地才
释放**（`subsidence_aridity_gate`，结点钉在 Köppen BW/BS 与干湿边界上，无新增调参
量）；高地 ≥ 1.5 km 恒保留；赤道上升支的负增量（湿对流性质）不释放。均匀平移保持
季节振幅与暖/冷半月排序，Köppen 预计算数组仍有效。

单遍近似：Stage 2–3 消费的是释放前温度——这正是 T↔P 定点耦合要移除的不自洽
（`climate_simulator.py:1432-1440` 自引；见
[proposals/climate-steady-coupling.md](../../proposals/climate/climate-steady-coupling.md) 与 §14）。

### 3.8 单一温度权威：终聚合（切片 6，astra §2.2 目标架构）

导出的年温场是**导出量**：季节湖冰钳先作用于月序，然后
`t_mean_C = ⟨t_monthly_C⟩`、`t_cold/t_hot = 月序 min/max`——月度序列是温度的唯一
权威，恒等式 ⟨t_monthly⟩ ≡ `temperature_C` 由构造成立（**含湖 cell**，旧的
「终重定心 → 再冰钳」顺序在湖 cell 上破坏恒等式），与风场 B0b 契约（§5.4）同规则。

B0c 交接（§3.6）之后的修正分两类：

1. **双场水平对齐**（CLIM-01 同步平移）——Stage 2.5 洋流三步（SST 平流/涌升/洋向陆
   距平平流）与 Stage 3.5 下沉释放：年场与月序同加一个增量，恒等式逐阶段保持，
   Stage 3 的年/月消费方看到同一水平。
2. **仅作用月序**——湖冰钳（冬季月抬到 0 °C，净为正）与月度 4.1-B 海洋调节（§3.3，
   **距平式**——由构造严格保均值，只改季节形状不产生净漂移）。湖冰钳的净效应经终
   聚合**流入**年温，不再被重定心从月序反向抹除（旧顺序把漂移量从每个月扣回）。
   4.1-B 月度孪生曾是水平式弛豫——与 Stage 1 年平版构成双重计费（同一弛豫施加两次，
   净增温经聚合流入年温），距平式和解终结了这个矛盾（孪生和解，2026-09-19）。

Stage 3.5 释放只作用月序（年温与极值由本节聚合重新导出，无手工簿记）。降水（Stage 3）
在本聚合**之前**完成——年温的变化不回灌 P/ET，T↔P 的双向一致性归
[proposals/climate-steady-coupling.md](../../proposals/climate/climate-steady-coupling.md)。

---

## 4. 气压

季风的驱动场是**月度海陆热力对比气压异常 ΔP**（M4 季风链，纯函数在
`engine/monsoon_circulation.py`）。

> **ΔP 统一定义（M2-A0③，2026-09-18）**：任何「月度气压异常」字段
> （引擎 `pressure_monthly`、obs 导入器、前端 `spatialReference` 的 ΔSLP）一律 =
> **该月 SLP − 同月·同纬 5° 带·海洋格点平均**（海陆对比语义、含年平结构）。单一
> 实现于 `import_earth_climate.ocean_band_anomaly_monthly`（obs 侧共用）；引擎侧
> `pressure_anomaly_monthly` 的 ΔT 参考即此语义（B2 海洋参照）。2026-09-18 前的
> obs 侧另有两套不一致定义：导入器减本地年均、spatialReference 减全经度平均——
> 已废弃。
>
> **口径一致性细则（2026-09-25）**：① 空带（无海洋成员，如南极 [−90,−80)）
> 两侧统一用「最近含海洋带」参照（obs 侧旧「本带全格均值」fallback 曾使南极
> 内陆 ΔP 变成带内相对量：mean-zero 伪影 + 带缘 ±35 hPa 断崖，已修）。
> ② obs 侧 ΔSLP 在 **native 2.5° 网格**上计算（SODA 海洋掩膜）再双线性采样到
> cell，与前端 `OBS_SLP_ANOM_X10` 参照成员集合全同——root 自比对残差
> |max| < 0.001 hPa（旧 CVT 侧计算的成员集不同，偏差层曾读 ±2-7 hPa）。
> ③ **冰盖折算 mask**：陆地 + ≥1500 m + 最热月 < 0 °C 的格，再分析 SLP 是
> 折算虚拟量（NCEP R1 东南极 +60~69 hPa 伪影）——前端气压族图层置灰
> （`slp_reduction_unreliable` 格字段；native 参照侧 −32768 哨兵）。
> ④ **绝对海平面气压（SLP）** 与 ΔP 口径分离。观测与 GCM 数据提供逐月绝对场，
> 引擎的绝对场由纬向气压带与热力项组成，目前保存年均 `slp_annual_hpa`，详见第 4.1 节。

链条四步（执行于 Stage 2 内）：

1. **纬向平均基准**（`zonal_mean_monthly`，`monsoon_circulation.py:208`）：逐月、按
   符号纬度带（5°）求纬向平均温度。
2. **气压异常**（`pressure_anomaly_monthly`，:267，调用在
   `climate_simulator.py:645`）：ΔT = 细胞温度 − 同纬度纬向平均（**B2 海洋参照**：
   按符号分带使南北半球不互染；**全值含年平**——B0b 契约不扣年平，月度 ΔP 全海陆
   对比 → 月度风 → 矢量平均 = 年风，年风因此携带定常海陆结构——冬季西伯利亚高压 ≫
   夏季热低压）。静力响应：ΔP = −P_sfc·E·ΔT_eff/T̄，E = r·[1 − (H/h)(1 − e^(−h/H))] ≈ 0.10，其中
   r = `_BL_AMPLITUDE_RATIO` = 0.6 是边界层平均与地表温度异常之比（Lindzen & Nigam 1987 的衰减剖面量级），
   h = `_HEAT_LOW_DEPTH_M` = 3.2 km 是热低压层内线性衰减的深度（≤700 hPa 封顶，Lavaysse et al. 2009），
   H = 8.5 km 是气压标高。高程结构按异常符号分支（**B4**，2026-09-25）：
   暖异常（ΔT≥0）用 ΔT 并乘 B1 衰减 exp(−z/8.5km)·exp(−z/3km)（对流加热参数化
   ——Boos-Kuang 低地锚定 + 水汽尺度，4.8 km 高原响应 ~11%）；冷异常（ΔT<0）用
   **气团分量** ΔT_airmass = min(ΔT + Γ·z, 0)、无高程衰减——Γ = 引擎温度场同款逐格
   `moist_lapse_rate`（4.5-6.5 °C/km），ΔT+Γ·z 是对引擎自身高程降温的精确逆变换
   （零新参数）：递减率致冷（热带高地/岛屿，气柱≈环境）→ 距平精确归零（B3 曾给
   演示世界 7.8 km 山脉 +10.6 hPa 常年假高压、抽干湿润赤道岛）；气团致冷（逆温/极团，
   整柱冷于环境递减廓线——东南极 = 全球最强 SLP 正距平，冬季西伯利亚高压在海平面）
   → 海平面全幅响应。地球检验：干盒锚（diagnose_monsoon_dp_shape）撒哈拉 7 月
   1.13×、西伯利亚 1 月 1.14×（目标带 0.8-1.25）、蒙古 1 月 0.58×（带下，已申报：
   观测目标本身是 1.4 km 高原折算值，标定线后解）；格陵兰 7 月 +0.04（观测 +0.75，
   B3 过冲 +3.19 消除）。已申报近似：标准递减率假设对深逆温高原（冬西藏、南极内部）
   过校正 → 冷高偏弱，精化 = 折算差分项 exp(z/H_cold)−exp(z/H_std)（stage-2 已登记）。
3. **尺度分离平滑**（`_smooth_graph` :1562，调用 :662）：51 km 网格的海陆镶嵌让原始
   异常场的梯度被海岸线噪声主导——平滑的目标是马赛克噪声尺度，不是任何动力调整尺度
   （热低压是被海陆热力对比**持续强迫**的结构，不存在自由调整问题；早期 500 km 的
   Rossby 半径依据是对自由距平的误用）。Jacobi 平滑到
   `_MONSOON_PRESSURE_SMOOTHING_KM` = 175 km（:2154；pass 数 = 2·(175/cell_km)²，
   每 pass 是一步惰性随机游走）——2026-09-22 平滑尺度扫描：σ=150–200 km 把马赛克
   噪声压到季风信号的 ~1/17 同时保住 ~70% 梯度，σ=500 km 砍掉 65–85%。**未平滑的
   raw 场保留**：④ 定常波分量在平滑前叠加（§5.6）。
4. **梯度**（`_graph_least_squares_gradient` :1590，调用 :667）：逐 cell 最小二乘拟
   合、单位「每弧度」除以行星半径换算 Pa/m——不用加权差分（幅度依赖网格间距）。

### 4.1 绝对海平面气压

引擎在 `map/climate_simulator.py` 中逐月计算绝对海平面气压，将纬向气压带与海陆热力项相加，
随后把十二个月的均值写入 `VoronoiCell.slp_annual_hpa`。这一路径用于输出与气压评分，
尚未用于替换背景风。月度季风强迫 `pressure_monthly` 仍独立计算，不能当作绝对气压读取；
引擎内部逐月绝对场目前没有写入月度气候文件。

`engine/climate_physics.py` 的 `zonal_pressure_profile` 使用逐月 ITCZ 纬度、Hadley 边缘和
极地胞边界确定气压带位置。四个幅度为相对基准海平面气压的地球观测锚定量，标定域为地球，
基于南半球年均 NCEP 剖面；当前实现按自转角速度比的 `4/3` 次方与 Hadley 宽度比缩放幅度。
基准气压使用世界配置的 `surface_pressure_hpa`。

| 气压带 | 地球锚定幅度 |
|---|---|
| 赤道槽位于 ITCZ。 | 幅度为 −2 hPa。 |
| 副热带高压位于 Hadley 边缘。 | 幅度为 +5 hPa。 |
| 副极地低压位于极地胞起点。 | 幅度为 −27 hPa。 |
| 极地高压位于极点。 | 幅度为 +2 hPa。 |

`thermal_pressure_anomaly` 以同纬度 2° 带内所有格点的逐月平均温度为参照。
地表温度差通过 `ΔT_column = ΔT + Γz` 外推至海平面，暖、冷异常使用相同关系，
其中 `Γ` 与温度阶段采用的递减率一致，单位为 K/km，`z` 为非负高程并换算为 km。
气压响应为 `−P₀ × projection_fraction × ΔT_column / T_ref`，温度参照使用开尔文且下限为 200 K，
投影比例为 0.3，属于地球标定的柱静力响应份额。
这与季风强迫对暖侧高程的衰减用途不同，两者仍由各自函数计算。

气压评分使用 `scripts/climate/scorecard.py` 的 `pressure_table`。模型优先读取年均绝对
海平面气压，旧数据缺字段时回退至年均距平；与观测比较前，两侧各自扣除纬向均值，
再报告分区 RMSE、型相关以及作用中心的位置与强度。这种经度结构评分不能代替绝对纬向
剖面的验收。洋面副高仍不足，背景风替换的前置检验及后续方案见
[由气压场推地面风](../../proposals/climate/surface-wind-from-pressure.md)。

---

## 5. 风场

### 5.1 背景：三圈环流（年均）

`_seasonal_mean_cell_wind`（:1683，调用 :615）给出完整的地表纬向风场（信风/中纬西风/
极地东风），胞界是行星参数（慢自转得到扩张的 Hadley 胞），环流跟随 ITCZ 的**年均**
位置。地转（热成）风分量已移除：模型没有动力副热带高压，θ 热成风在所有纬度都是东风、
只会削弱 Ferrel 西风，而裸地表气压梯度（测高 exp(−h/H)）在陆上加 ~30 m/s 的地形噪声
（:475-485）。

### 5.2 跨赤道季风西风带（月度）

`cross_equatorial_monsoon_wind`（`monsoon_circulation.py`，调用 :549-563）：量级用可
推广标度 ε·Ωa·sin(φ_itcz_max)（D/F 子项 2，替换 f·v_n/k_d 的地球特调），随 ITCZ 逐月。
在跨赤道带内**只替换背景纬向风**为西风、保留背景经向辐合结构——恢复索马里急流/几内亚
湾西风的水汽通道而不移动辐合带。这是**唯一保留逐月的胞圈项**：胞圈本身的逐月迁移
（每用自己的 ITCZ 偏移环流）会把辐合带锐化成扫掠雨带、使副热带过度季节化（Csa/Dsb
膨胀），v1 不含（技术债 24；经向支 + 季风槽北移已否证，见 proposal §5）。

### 5.3 边界层动量平衡（月度异常）

`monsoon_boundary_layer_wind`（`monsoon_circulation.py:403`，调用 :675）：对 §4 的
ΔP 梯度解

```
0 = −∇ΔP/ρ − f k̂×v − k_d·v
```

局地东/北分量闭式解。两个极限：f→0（赤道）退化为沿梯度直流——跨赤道季风气流的涌现
机制；k_d→0 退化为地转风（北半球低压在风向左侧，Buys-Ballot）。拖曳率按地表分型
（`monsoon_circulation.py:150-151`）：水面 `_DRAG_RATE_S` = 1e-5 s⁻¹（C_D ≈ 1.3e-3）、
粗糙植被 `_DRAG_RATE_LAND_S` = 2e-4 s⁻¹（~20× 水面；k_d = C_D·|U|/h_BL，可推导量）。
陆面拖曳防止 f→0 退化 v = G/k_d 在赤道陆地上把风放大到 ~20 m/s（亚马逊 ~1 m/s，见
[atmospheric_circulation.md](../../../knowledge/climatology/atmospheric_circulation.md) §4.5）。

### 5.4 月度组装与年风契约（B0b）

```
wind_monthly[m] = 三圈背景(经向季移 δ(m)) + 跨赤道西风带[m] + 季风异常[m]
wind_monthly[m] ← 地形阻挡（逐 cell 标量缩放，线性）           (:568)
wind = wind_monthly.mean(axis=0)                              (:730)
```

年风 = 12 个月度场的**矢量平均**——观测定义本身（NCEP 年气候态就是月风的矢量平均）。
洋流链是这一原则的唯一例外，仍消费年风：58 个洋盆逐月求解约增加 10 分钟；50 m 混合层的热惯性（约 70 天）
强烈阻尼月度风应力距平，年平近似是合法的粗粒化；Stommel 链也在年平风应力上标定。月度洋流登记为技术债 24，
待季节风应力落地后再做。
B0b 契约（技术债 24）：**月度场是主、年场是导出**，恒等式由构造保证。所有年消费方
（cell 存储、Stommel 链、4.1-B 平流、年水汽预算、海岸不对称步）读这同一个源
（:575-585）。

组装后紧接：年风东/北分量写回 cell（:599-603，切空间基 `east_north_basis`）；
**月度 4.1-B 平流**（:617-630）——陆地月度温度向上风向海洋的**月度**温度弛豫（同
§3.3 的年平版；衰减长度 = `maritime_advection_scale_km` × √(P/P_earth)——周期机械
的水平皮肤深度，年平稳态版不缩），暖化深大陆冬季。

### 5.5 风向约定（镜像）

引擎内部风场统一**物理约定**（真东基 = 经度增加方向，对 NCEP 校验；技术债 24 根部
统一）。唯一例外：**标定过的洋流链**（Stommel/涌升/距平平流）吃的是 legacy 镜像约定
——根部翻转会连锁打反整链符号，故在 Stage 2.5 入口做一次 `_to_physical_wind`
involution 换回镜像（:653-662、:1965、:2050-2058）。

### 5.6 ④ 定常波两趟回路（v1 默认关；v2 两层 Gill 已实施，默认关）

这几条路径（v1、v2 与 GW6 湿槽 `wet_trough_slp_anomaly`）的柱压项 p_s = p₀·e^(−z/H) 用大气下垫面高度
`atmos_surface_m`：陆地取地表高程，海洋取海面高度，不读海底深度。

**v1**：`stationary_wave_enabled = false`。开启时在 Stage 3 内跑两趟定点
（`climate_simulator.py` ④ 块）：pass-1 降水 → 柱潜热 → 定常线性正压涡度方程
（`map/stationary_wave.py::compute_slp_wave_anomaly`，Sardeshmukh & Hoskins 1988 /
Rodwell & Hoskins 2001）→ ΔSLP_wave 叠加到 raw ΔP 上重过「平滑 → 梯度 → 边界层风」链
→ 重解水汽收支。趟间欠松弛（`stationary_wave_relaxation` = 0.5）。v1 保真度不足（地表
温度热成风基本态代理），机器保留（v2 两层 Gill 已实施，见下），细节见
[proposals/climate-layer-improvement.md](../../proposals/climate/climate-layer-improvement.md) §2
「定常波响应」。

**v2（2026-09-17，与 v1 互斥）**：`stationary_wave_v2_enabled = false`
（`pipeline_types.py`）。开启时走 Lee-Wang-Mapes 2009 两模态模型
（`map/stationary_wave_two_level.py::compute_omega_wave_anomaly`）：pass-1 P → Q̇
（`precip_to_heating`）→ 扣纬向环均值 → k-块对角带状求解（zonal 平均基本态 → 经度
rFFT 后按 wavenumber 块对角，0.16 s/月）→ 中层 w = −p_m∇²χ̂/(ρ_m·g) → **陆地
k_rain 下沉干燥门**（`climate_physics.subsidence_rainout_gate`，质量守恒乘性调制，
与 storm/SST 门在 `_compute_precipitation_monthly_budget` 的 `omega_gate_monthly`
钩子复合）→ 重解水汽收支。**风场保持 pass-1**（v1 的 ΔSLP→BL 风 1/f 放大路径不
再消费）。求解器全验证（Case-1 退化 Matsuno-Gill/Case-4 反气旋对/R&H ω 签名三基本
态不变号/慢自转波导加宽，`tests/test_stationary_wave_two_level.py` 27 项）；消费门
2026-09-17 标定无信号（强迫自引用——模型沙漠湿偏差加热淹没 R&H 下沉），结点保守
弱斜率，待供给端沙漠 P 偏差修复后重标定（`diagnose_desert_wetness --wave-gate`，
存档驱动）。

### 5.7 GW6 湿槽回路（W 供给路线，默认开）

`wet_trough_enabled = true`（`pipeline_types.py:620`），与 ④ v1/v2 **互斥**
（守卫 `climate_simulator.py:1021-1028`：一次只开一个闭合回路——每轮一个闭合假设）。
开启时在 Stage 3 内：pass-1 降水 → 柱潜热（`wet_trough_heating_weight = "total"`；
备选 `"pickup"` = NPH09 深对流份额加权，预登记消融臂）→ **湿槽 ΔSLP**
（`stationary_wave_two_level.py::wet_trough_slp_anomaly` :489：湿槽静力映射 +
赤道混合 + ΔP_wet 幅度帽）叠加到 raw ΔP 重过「平滑 → 梯度 → 边界层风 → 年风」链
→ 重解水汽收支；Picard 欠松弛 `wet_trough_relaxation = 0.5`、
`wet_trough_iterations = 3`（回路块 :1206-1395）。**pickup 门与本回路联锁**
（:1032-1035，标定域理由见 §7）。

轮 7 ω 合成门（`wet_trough_omega_gate_enabled`，`pipeline_types.py:641`，默认关）：
从同一两模态解的中层 w 合成陆面下沉干燥门——**已否证**（结构复核符号全反；与
v1 基本态代理、v2 消费门标定构成 ④ 系列三连否证，同指「纬向平均基本态撑不起
副热带经度结构」）。机制代码保留，重启前提 = 真经度依赖基本态（局域斜压/瞬变
涡旋）或 GCM 后端。

**默认开（2026-09-27 用户裁决，原 `bd9bac1` 默认关收口被推翻）**：实测速度
代价 2.9×（earth 1091s；旧记 6.4× 系 D1 前口径），≤2× 门槛经用户豁免，
S1-S4 速度优化以更高优先级在册。裁决依据（全部 2026-09-27 实测）：D1 低
Froude 阻挡并入后 κ 分布匹配 **68.9%**（validate 权威口径；追偿判据 ≥67.8% 达成，余量 +1.1pp）、
恒河 1.21×/华南 0.77× 季风盒进 obs±25% 带、台账 −0.20%、演示世界同物理回归
PASS（向星点岛/山脉/台账全保）。**迭代次数是按地球拟合的停止点，不是收敛**：
回路增益大于 1，限幅压住气压增量但不给出定点；两轮 κ 低 4.3 pp，十轮使各大洲等权
柯本分类吻合从 26.0% 降到 18.3%，三轮恰在附近最好（2026-11-02 实测；局地湿静力能闭合作为替换候选已否证，见
[湿静力能辐合闭合](../../archive/moist-static-energy-convergence.md)）。**已登记局限
（用户裁决）**：西非雨带走廊族（撒哈拉/萨赫勒过湿、伪湿槽干锚 2.4×、几内亚
过冲）= 单层框架局限，三条机制路线（本地 k 门/轨迹 k 调制/加热权重）独立
证伪，归 ④/GCM 阶段 E 或长期登记。设计依据 → proposal §5。

---

## 6. 洋流

> 详细物理（Ekman / Sverdrup / Stommel / 海峡闸门）见
> [knowledge/climatology/ocean_currents.md](../../../knowledge/climatology/ocean_currents.md)。

Stage 2.5 挂载（风场之后、降水之前），单向单遍——不做 SST↔风的迭代回耦合。
`ocean_currents_enabled` 门控（:639）。三步（`map/ocean_circulation.py`）：

1. **Stommel 流函数解**（`solve_ocean_gyre`，调用 :695）：风应力（镜像风，:662-663）→
   旋度（`compute_curl_z`）→ 对每个海盆（`detect_ocean_basins`，< 20 cell 的小盆跳过
   ：686-693）解 β 平面摩擦涡度方程，西边界强化（WBC）作为摩擦边界层**自然涌现**
   （不手贴 ×3 系数）。流函数形式在赤道无 1/f 奇点（β = 2Ωcosφ/a 在赤道最大）——
   演示世界慢自转（Ω=0.31Ω⊕）下地转求逆会除零，流函数是唯一全程良态的极小模型。
   **西边界急流仍未解析**：Stommel 边界层宽 δ = R/β 在地球约 62 km、演示世界约 165 km，
   都不超过三格，图拉普拉斯的数值粘性把它摊过数格，所以解出的流速远低于观测的
   100–250 cm/s。当前速度场直接从流函数梯度得到，不施加亚格子急流增速。
   `compute_curl_z`、`assemble_east_gradient` 与 `_graph_gradient` 都按米计算导数，
   `assemble_graph_laplacian` 取平方米面积。求解前，算子与右端同时除以对角元绝对值的中位数，
   雅可比预条件的对角阈值再按归一化后对角元的相对尺度取值，避免绝对阈值吞掉米制小量。
   海岸的零流函数边界条件在压缩稀疏行（CSR）矩阵上向量化施加；速度场供海温平流、存储与显示使用。
2. **SST 沿流平流修正**（`advect_sst_semilagrangian`，:711）：semi-Lagrangian 沿流溯源
   弛豫（时间尺度 `ocean_sst_advection_days`），暖流增温/寒流降温；修正后的 SST 写回
   `t_mean_C`，进入 Stage 3 蒸发与 Stage 4 Köppen（:721）。
3. **涌升**（`compute_upwelling_index` + `apply_upwelling_sst_correction`，:731-734）：
   风应力旋度 → 沿岸上升流 → 东边界冷舌（`ocean_upwelling_enabled` 门控）。

之后**洋向陆温度距平平流**（`advect_temperature_anomaly`，:744-761）：SST 距平（含涌
升）沿盛行风向平流到下风向海岸（带符号：暖的西边界流暖化下风向海岸，冷的东边界流冷
化），取代旧的各向同性图扩散耦合。

逐 cell 洋流字段（`ocean_current_east_m_s` / `ocean_current_north_m_s` / `sst_anomaly_c`）
写入 `VoronoiCell`（:918-920），经气候回写进入 `cvt_mesh.msgpack.gz`，前端本地烘焙流线。

**配置**（`TerrainPipelineConfig` 的 `Ocean` 小节）：`ocean_currents_enabled`、
`ocean_drag_coefficient`、`ocean_mixed_layer_depth_m`（H_ml）、`ocean_bottom_friction_s`
（Stommel R，调 WBC 比）、`ocean_sst_advection_days`（τ）、
`ocean_temperature_diffusivity`（D₀）、`ocean_coastal_influence_km`、
`ocean_upwelling_enabled`。

**已知局限**（极向热输送弱 / 西边界流急流被网格抹平 / SST 距平结构偏弱 / 半封闭海）
单一事实源 = [proposals/climate-layer-improvement.md](../../proposals/climate/climate-layer-improvement.md) §4。

---

## 7. 降水

`_compute_precipitation_monthly_budget`（:2724，调用 :991）——**逐月质量守恒的柱水汽
收支方程**（`_solve_moisture_budget` :2170，公式见 energy_balance.md §8），逐月求解
12 次（月度风场 + 月度温度驱动的蒸发与对流雨出），年降水为 12 个月之和：

```
∇·((1−φ)·W u) + k_rain(x)·W − ∇·(κ∇W) = E          （柱水汽稳态收支）
P = k_rain(x)·W + P_oro + P_route                     （格点年降水率）
k_rain(x) = (1/τ)·(1+storm)·gate(ΔSST)·pickup(W/W_sat)·coastal·subplanet ,  τ = 9 d
φ = 1 − exp(−max(Δz − z_LCL, 0)/H_cc)                 （上坡边的地形凝结份额）
H_cc = R_v·T² / (L_v·Γ) ≈ 2.0–2.6 km                  （CC 抬升干燥尺度）
V_oro[e] = A_h·φ_e·|c_e|·W[d]                         （上坡边的凝结体积率）
P_oro[i] = (1/A_i)·Σ_{e: 触及 i} V_oro[e]/2            （边两端等体积分配的地形雨）
P_route[i] = Σ_{i 的入流边} share·k·(W_j − W_sat_j)⁺   （冷阱超额的上风路由雨）
```

各项含义：**W** = 柱水汽（可降水量，mm）；**u** = 地表风（m/s）；**E** = 蒸发源
（mm/yr：海洋格能量限制、陆地格土壤桶或 Budyko 再循环）；**k_rain** = 雨出率
（1/yr），基底 1/τ（τ = 9 天水汽驻留时间）乘五个空间调制因子——storm = 斜压风暴
路径增强、gate(ΔSST) = §5-α SST 对流门、pickup = §5-β 对流临界门（默认关）、
coastal = 海岸辐合调制（切片 3）、subplanet = 向星对流锚（切片 4，演示世界专用）；
**κ** = 湍流水汽扩散率（m²/s）；**φ** = 空气跨上坡边抬升 Δz 后按 Clausius–Clapeyron
凝结的水汽份额，z_LCL = 800 m 抬升凝结高度偏移、Δz = 边两端地形高差（海平面基准
max(elev,0)）；**R_v** = 水汽气体常数 461 J/(kg·K)、**L_v** = 凝结潜热 2.5×10⁶ J/kg、
**Γ** = 湿绝热直减率（`moist_lapse_rate`，4.5–6.5 °C/km）；**c_e** = 边平流系数
（迎风有限体积离散，1/yr）；**P_route** = 冷阱（W ≤ W_sat 钳制）截断的雨出率沿入流
边按到达通量份额路由回上风暖区的部分（share ∝ |c|·W上游，切片 2）；**W_sat(T)** =
CC 饱和柱水汽（`column_water_saturation`）。

地形凝结公式中的 h 是边的高端格，d 是低端来流格，A 是格子面积，V_oro 是将凝结率乘面积得到的体积率。
每条边的凝结水等体积分给两端，各格再除以自身面积，因此地形雨的总水量保持不变。

**守恒恒等式**：地形衰减造成的通量汇由地形凝结雨补入，冷阱截断量原额路由回上风。
收敛哨兵只在邻格间转移降水，面积加权的 **Σ A·P = Σ A·E** 在浮点精度内成立，
各阶段的前后总量由水账本核对；哨兵无法转移的超额会保留并报告。

其中 gate = **§5-α SST 对流门**（`sst_convection_gate`，2026-09-16）：WTG 下冷距平
洋面（上升流/东边界流）雨出效率坍缩、水汽输出到暖池再雨出——两分支分段线性 ramp
（热带/外热带结点 = GPCP 海洋格标定），ΔSST = SST − 符号化 5° 带海洋格 cos 加权均值
（逐月随 t_m 场），正距平 f≡1（暖池/WBC 走廊结构安全）、f_min = 0.2（层积云 drizzle
尾）、仅海洋格；config `sst_convection_gate_enabled`。触发覆盖现状与残余 → proposal
§5-α/§4（ΔSST 结构窄：冷舌缺失）。

pickup = **§5-β 对流临界雨出门**（`convective_pickup_gate`，2026-09-17，
config `convective_pickup_gate_enabled`，**与 GW6 湿槽联锁**：要求
`wet_trough_enabled` 同开，否则 raise——门结点在供给修复后的 W 场态上重标定，
未修复 W 场上全陆洋共位于 x≈0.16-0.18、ramp 会扼死季风陆地，见
`climate_simulator.py:1032-1035` 与 §5.7）：降水是柱水汽的临界现象（Neelin-Peters-
Hales 2009——临界值以下雨出趋于零、95% 降水在 0.8 w_c 以上），观测的雨出效率
τ = W/P 在深沙漠（约 150 天）与对流区（7-10 天）之间差 15-20 倍，而引擎基底是全局
均匀的 9 天。门把 k_rain 乘上 f(W/W_sat)（W_sat 用冷阱同一个
`column_water_saturation`，所以冷区 x≈1 自动豁免、暖池 x=1 不动）。门作用于
**陆+洋全域**：过境洋面（孟加拉湾这类）被适度压制后柱水汽回升，更多水汽得以输送到
季风陆地，陆地柱水汽越过临界值后门打开、雨在那里落下——这个「自释放」回路要求
陆洋统一处理，只做陆地会切断供给。

**iterate-twice 求解结构**（每次求解保持线性）：年和每个月都先用基底 k_rain 解一遍
得到 W₀，由 W₀ 算出门，带着门重解得到 W₁，再在 W₁ 上重算门、再解一次。第二步不可
省——单次迭代把门钉在未门控的 W₀ 上，恒河这类被饿死的柱子永远等不到门重开（首轮
验收实测：恒河降水掉到 0.35×，正是这个结构性缺陷）。两次迭代是对 k(W) 真非线性
不动点的 Picard 逼近，物理上对应对流在日尺度上随柱水汽调整、月平均闭合取其平衡。
结点与 f_min = 9d/150d 是 `climate_physics` 的模块常数（标定模式
`diagnose_desert_wetness --pickup-gate`），不是 config 旋钮。

迎风有限体积（边平均风速保证成对边通量反对称）+ 湍流扩散 κ∇²W（κ 为 config 字段
`moisture_diffusivity_m2s`，默认 1e6 m²/s）+ 直接稀疏 LU 求解。质量守恒逐月由构造
保证（见上方守恒恒等式），年总量因而也守恒；ITCZ / 副热带干带从风场自然涌现。

**雨出率空间调制**：`k_rain(x)` 非常数——风暴路径等增强机制当作**雨出效率的空间调
制**（τ 更短 → 雨出更高效），而非加法降水项。这保证全球 ΣP = ΣE（Held & Soden
2006：降水受地表/辐射能量预算约束，只能从平流来的柱水汽中析出，不能凭空加）。

**月度风场**：`wind_monthly[m] = 背景 + 跨赤道西风带 + 季风异常`（§5.4）。月度降水直
接来自逐月预算，Köppen 第三字母（s/w/f）用真实月度值。

**执行步骤**：

1. **年预算先行**：Budyko 再循环曲线 `E_land = E_pot·P/(E_pot+P)` 是**年水量平衡**关系
   （Budyko 1974），先在年场上解固定点（`_LAND_RECYCLING_*` 松弛迭代）得到收敛的陆地
   蒸散。Budyko 的角色 = **长期统计参照 + 月度第一遍的水分限制**（若逐月直接套曲线，
   Jensen 不等式会系统性低估陆地蒸散，实测 490 → 319 mm/yr）——跨月记忆由下一步的
   土壤桶提供。
2. **逐月水汽收支**（×12，第一遍）：海洋蒸发送月度温度（能量限制 ~3%/°C，基准
   `evaporation_base_mm` = 1000 mm/yr @15 °C）；风暴路径增强用年场（急流季节摆动为二阶
   效应），与 §5-α SST 门复合为公共 k_rain 因子（逐月门随 t_m 场）。有向边表建一次
   复用。
2b. **土壤水桶**（`soil_bucket_enabled`，CLIM-02 bucket / astra §2.3）：第一遍月降水
   驱动 Manabe (1969) 单层桶至**周期稳态**（`soil_bucket_monthly` 纯函数：
   `E_m = min(E_pot_m, S+P_m)`、`R_m = 溢流`、逐 cell 逐月 `P = E + R + ΔS` 精确闭合），
   默认初始蓄水量由二分法直接求年度映射的定点，返回值同时报告求解步数和年末蓄水残差。
   `max_cycles` 限制二分步数，`tol_mm` 限制初始蓄水区间宽度；指定 `s_init_mm` 时仅作瞬态诊断。
   桶 ET 替换无记忆的 Budyko 月估计、**重解 12 个月**（第二遍）。截断两遍定点——
   pass-2 的 ΔE 残差打印在构建日志（console `soil bucket:` 行），不静默当收敛。
   容量 `soil_water_capacity_mm`（默认 150 = Manabe 经典值）是作者可调的世界参数
   （根区有效持水量）；v1 无积雪库（全部 P 按液态入桶——雪季补给的时机偏移是下一个
   闭合假设，不在本轮）。径流 R 不回灌海洋预算（海洋 E 能量限制、水量上无感）。
3. **地形抬升凝结**（求解器内，CLIM-02 切片 1）：空气跨上坡边抬升 Δz 冷却 Γ·Δz，
   CC 饱和比湿按 exp(−Δz/H_cc) 下降（`cc_lift_drying_scale`，H_cc = R_v·T²/(L·Γ) ≈
   2.0–2.6 km，零自由参数）——入流通量系数衰减为 (1−φ)·c，凝结的 φ 份额按等体积分给
   边两端，再换算为各格的 `P_oro`。**一个守恒机制同时给出迎风地形雨与背风雨影**（到达背风
   的气柱已被削耗），取代旧的两处账本外后处理（迎风凭空加雨 + föhn 乘法删雨，均
   2026-09-18 退役）。稳态守恒预算下迎风总降水只是温和抬升（凝结多为「重标记」本地
   本要下的雨），主信号在背风亏损——与旧「凭空加水」机制的迎风大包有本质区别。
   Budyko 固定点与年/月两条求解路径自动消费同一机制。
4. **斜压风暴路径**（年场，:2842）：雨出率增强 `_storm_enhance`——幅度 ∝ 自身场赤道-
   极差 × Ω^0.3 × 蒸发，作为 `k_rain` 调制而非加法项；`_eddy_enhance` 同比例增强涡旋
   水汽扩散 κ。带位置由 `_baroclinic_band`（:2629）从纬向平均温度的经向梯度推导
   （Eady 不稳定性跟随 ∇T）：中心取 |dT/dφ| 峰值纬度（限制在 20° 以上），σ 取半峰全宽
   /2.355（钳制 5–20°）；第三返回值 = 剖面自身的赤道-极差，作风暴幅度的**自身场**归一化
   基准（E2，2026-09-16：取代 config/auto `lat_gradient` 双轨，杀同物理裂缝）。带输入 =
   「最终场 − 冰反照率增量」（陆格，`ice_increment_c` 穿参）——冰缘梯度是反馈不是强迫，
   风暴带不追冰缘跑（演示世界冰缘 58-72° 曾吸走 ∇T 峰值、把风暴增强错投中纬之外）。
   梯度推导让单圈行星也得到弱而真实的斜压带——旧的胞圈边界方案（φ=(φ_H+φ_P)/2）
   在单圈行星退化为零宽，但慢自转 GCM 表明瞬变涡旋「减弱而不为零」（Gnanaraj et al.
   2025; Showman & Kaspi 2010）。
5. **海岸不对称雨出调制**（CLIM-02 切片 3，求解器内 k_rain 场）：向岸风携带洋面水汽
   → 海岸辐合抬升本地雨出效率、离岸（陆地源）风抑制，f = 1 ± ε·ρ_air·|U_zonal|·
   q_sat(T)·s_per_year/P_bg（ε 与 [0.5,1.5] 截断 = 观测拟合类常数，纪律 #9；通量形式
   ρ·|U|·q_sat 为物理量纲）。与 storm/SST/ω 门同乘复合进 k_rain——守恒（任意 k 场
   ΣP=ΣE），且不再虚假缩放地形凝结/冷阱路由雨。西风带季节性未建模，同一场作用于
   全部 12 个月与年解。**内陆 reach（2026-09-30）**：首格因子从最近海岸格按
   exp(−d/L) 向内陆衰减，L = 250 km × √(P_solar/1 d)（钳 [1,3]；海风/海岸辐合穿透
   ∝√P_day，潮汐锁定世界取基准 L）——演示世界 82 h 太阳日 → L ≈ 462 km ≈ 2.7 格，
   消除旧 1 格断崖（#54206）；ε 幅度不随日振幅标度（保守，防双重计费）。
6. **次行星对流锚雨出调制**（CLIM-02 切片 4，求解器内 k_rain 场）：潮汐锁定天体的
   宿主永悬向星点上空 → 稳定加热锚定该处对流（次星对流锚），以向星点为中心的高斯
   雨出效率增强 `1 + warming_c·200/P_ref · exp(−(Δang/15°)²/2)` 复合进 k_rain——守恒
   （取代旧加法增雨的凭空造水）。`sub_planet_warming_c=0` 禁用（Earth）。σ=15° 与
   200 mm/yr/°C 幅度 = 待文献锚的作者启发式（纪律 #9 已标注，向星对流锚真实强度归
   阶段 D）。
7. **冷陷阱**（`_apply_cold_trap`，求解器末端，CLIM-02 切片 2）：冷空气柱装不下超过
   饱和量的水汽，解出的 W 钳制到 W_sat(T)；但被钳掉的雨出率 k·(W−W_sat)⁺ **不删除**，
   而是沿该格的入流边按到达通量份额（share ∝ |c|·W上游）路由回上风暖格雨出——物理上
   这部分水汽本来就会在空气还暖的上游（如南极海岸而非高原腹地）凝结落下。公式见本节
   顶部主方程的 P_route 项；路由后冷阱环节不再破坏 ΣA·P = ΣA·E。
8. **收敛哨兵**（`_convergence_sentinel`，CLIM-02 切片 5）：每格年降水阈值为
   α·k_rain·W_sat(max(T, 0 °C))，其中 α = 8 按地球强地形凝结的量级取值，属于观测拟合常数。
   阈值随温度变化，对暖低地较宽松，对冷高地较严格；0 °C 的温度下限表示冷区的平流供给。
   触发时由日志报告。`_spread_over_sentinel` 将超额体积按邻格的剩余容量分配，最多传播 24 步；
   无剩余容量时，水留在原格，账本的哨兵阶段记录前后总量。月度场按重新分配后的年总量缩放，
   保持每格已有的季节形状；原本没有降水的接收格按十二个月等分。该操作属于数值稳定化，
   不代表地形凝结的过度集中已从机制上消除。

**关键设计**：ITCZ、副热带干带、极锋全部从水汽收支的 ∇·(W u) 自然涌现，**无纬度硬
编码**——对 Earth 三圈环流与演示世界宽 Hadley 两圈体制（`hadley_extent=52`，GCM 定标）同一套代码自动适配
（见 `scripts/climate/diagnose_wind_divergence.py`）。

**区域诊断**：`scripts/climate/diagnose_monsoon_regional.py` 读已构建地图的月度数据，
对比关键季风区/对照区的月度降水与观测气候态并给出各区 Köppen 构成。

**守恒约束与文献参照**：

- **Held & Soden (2006)**：全球降水受能量预算约束（ΣP = ΣE），`P = W/τ` 即其雨出弛豫
  形式；雨出效率空间可变（风暴路径 τ 短、副热带 τ 长）。
- **Trenberth et al. (2007)**：海洋 E−P = +40×10³ km³/yr（净源）、陆地 P−E = +40
  （净汇），海洋→陆地输送 ≈ +110 mm/yr（海洋均值）；模型标定目标。
- **climlab**（Betts-Miller 对流 + LargeScaleCondensation）：降水是「已有湿度/柱水汽
  的汇」（弛豫/凝结），从不凭空加法——与本文件 `k_rain(x)·W` 同构。
- **PlaSim/ExoPlaSim**（Kuo 对流）：对流降水 ∝ 水汽辐合，天然守恒。
- **WAM-2layers**（van der Ent 2014）：水汽标记追踪；~40% 陆地降水来自陆地再蒸发，
  作再循环率标定目标。
- **Savenije (1995) / van der Ent & Savenije (2011)**：内陆降水沿水汽轨迹指数衰减
  `P = P₀·exp(−x/λ)`，但再循环长度 λ 区域依赖（热带 500–2000 km、沙漠 >7000 km），
  由当地 E/P 决定而非距海距离——这是 Budyko 再循环取代距离衰减的依据。

**诊断辅助**：`_surface_divergence`（:2583）有限体积逐 cell 散度，供
`diagnose_wind_divergence.py` 使用。

---

### 7.1 求解与缓存

月度预算由[气候模拟器](../../../../src/dreamulator/map/climate_simulator.py)组织，
十二个月在每一遍求解中读取冻结的强迫，结果始终按月序归约。
在支持 `fork` 的宿主上，命令行等主线程调用方可以使用进程池。默认进程数取可用 CPU 数与十二中的较小值，
也可用 `DREAMULATOR_CLIMATE_WORKERS` 指定进程数，取 1 时强制串行。
本机 API 在工作线程中执行构建，用串行路径避免在服务线程内启动基于 `fork` 的进程池。
浏览器中的 Pyodide、WASI 和不支持 `fork` 的宿主也采用串行路径。串行与并行调用相同的月份求解器，并按同一月序归约。

预算的网格边图、边几何、场数组和压缩稀疏列（CSC）装配结构在网格实例上缓存。
[稀疏排序模块](../../../../src/dreamulator/map/sparse_ordering.py)的 `nested_dissection_order`
在首次装配时计算几何嵌套剖分顺序，将每个区域的分隔集排在子区域之后。
展开邻接表时，重复次数使用 NumPy 的平台索引类型，使同一排序代码兼容 64 位宿主和 32 位 WebAssembly。
矩阵直接按该消元顺序装配，SuperLU 使用 `NATURAL` 排序，不在各次分解中重算最小度顺序。
风场平滑结果按输入风数组的内容哈希与预算缓存键复用，保持串行路径的运算结果。

有土壤桶的月度预算执行两遍，第二遍用桶的蒸散更新右端；默认关闭对流临界门时，
两遍的矩阵可以相同，但当前不同时缓存十二个月的 LU 分解因子。
复用稀疏结构与消元顺序不等于复用数值分解。
数值等价改动按[气候验证第 8.1 节](climate-validation.md#81-数值等价类改动)检查存储输出，
性能测量记录在[性能剖析文档](../../profiling.md)。

### 7.2 块体蒸发的启用边界

[气候物理模块](../../../../src/dreamulator/engine/climate_physics.py)已提供 `bulk_ocean_evaporation`，
输入包括海温、风速、海洋掩膜、相对湿度与海气温差，返回以毫米每年表示的蒸发。
当前预算仍调用现行的海温驱动蒸发方案，块体公式没有接入产品。
启用前先检验模型风的幅度与空间结构，并对齐海气温差和风速高度；
物理依据与常数定义见[能量平衡第 8 节](../../../knowledge/climatology/energy_balance.md#8-降水与水循环)。

## 8. Köppen 分类

`koppen_classify`（`climate_physics.py`，调用 :1496）吃月度真值：

- **极值预计算**（:894-900，`warm_cold_half_precip` / `seasonal_precip_extremes`）：
  最干/最湿月、暖季/冷季降水、夏干/冬湿/冬干/夏湿四个对立量——第三字母 s/w/f 的判据
  全部来自水汽收支的真实月度值。
- **b/c 第三字母**（B0d，Kottek 2006）：≥ 10 °C 的月数（`t_months_ge10`，:992）——
  B0c 交接让 t_monthly 与年平场水平一致后这个门槛才有意义。
- 只对陆地 cell 分类（`is_land`），海洋 cell 置 None。

### 「月数」判据选的是年的份额，不是绝对天数

Köppen 的「月」在地球上同时是「季节周期的十二分之一」和「约 30 天」两个意思，二者在地球上
重合，在年长不同的世界上就分叉。本库的 `t_months_ge10` 数的是分箱个数
（`gcm/to_mesh.py:354` 与 `map/climate_simulator.py:1794` 都是
`(t_monthly >= 10.0).sum(axis=1)`），也就是**保住年的份额**：四个箱恒等于轨道年的三分之一，
无论那是地球的 122 天还是演示世界的 33 天。代价是它不再代表绝对的生长季长度，而植物生长是
按天累积的，所以演示世界的 b/c 字母按生长季读会偏宽。

这与上面时间基准表里降水阈值的处理是**不同的选择**，因为两类判据的性质不同。降水阈值
`20·T + offset` 是一个速率门槛，折算到 365.25 天参考年即可消除年长依赖，没有歧义。「几个月
高于 10 °C」是一个时长判据，份额与绝对天数只能保一个，Köppen 的口径内无解。

出路不在 Köppen 而在 UCC：它报的是**时间份额**（`t_below_frac` 一类）与无量纲比值
（`AI`、`deficit`、降水集中度），这些量重新分箱不改变，因此不必在份额与天数之间选边。
裁决与证据见 [UCC 时间基准契约](../../../ucc/specification.md) §2 与
`docs/ucc/research/ucc-time-basis-duality-2026-09-21.md`。

分箱宽度本身对极值类判据的影响不小：用演示世界的 GCM 月度场把同一年重新分箱，陆地最干箱从
每参照月 30.4 毫米（12 箱、每箱 8.3 天）升到 55.1 毫米（3 箱、每箱 33.2 天），而 Af 与 Am
的门槛正是最干月 60 毫米；陆地年较差同时从 13.8 K 降到 7.5 K。所以报 Köppen 码时必须一并
声明分箱口径。

---

## 9. DAG 引擎封装 `climate.py`

```python
class ClimateEngine(BaseEngine):
    name = "climate"
    layer = Layer.CLIMATE
    requires = ["astronomy", "geological"]
    input_files = ["stellar.yaml", "stellar_derived.yaml", "planets.yaml"]
    output_files = ["climate_summary.yaml", "maps/{planet_id}/temperature.png", ...]
```

执行链（`engine/climate.py`）：

1. 读 planets.yaml 取第一颗类地行星；恒星光度/轨道距离来自天文层（卫星对宿主恒星解
   析），行星物理（倾角/自转/半径/温室）来自 planets.yaml。
2. `terrain_config.yaml`（经 `find_input` 沿层级链继承）加载 `TerrainPipelineConfig`
   ——与地形管线同源，调参不分叉；随后 `resolve_and_apply_physical_parameters` 用
   基准物理量（光度/距离/倾角/自转/温室）覆写 config 中的任何同名值
   （`climate.py:134-139`）。
3. 从 geological 层派生目录加载带海拔的 CVT mesh（`_load_cvt_mesh_from_geological`）；
   缺 mesh 则引擎失败返回。
4. 按分支的 `climate_source` 选择气候来源（`_climate_source`，:171、:336）：
   - `engine`（默认，root 构建恒为此值）：`simulate_climate(mesh, config)`（:200）；
   - `gcm`（固定气候分支）：不模拟，`--force` 也不会；`_apply_pinned_gcm_climate`（:348）
     从分支的 `layers/climate/input/gcm_fields.msgpack.gz` 读取逐格 GCM 字段，先核对文件的
     SHA-256 与 git 里的 provenance 一致，再核对网格指纹（格点 id、经纬度、高程、海陆掩膜）
     与生成字段时一致，然后写回年均字段、Köppen 和逐月数组，清空洋流、海温距平与下游派生字段
     （`gcm/fields.py::apply_field_set`）。任何一道校验失败，引擎都返回失败并说明原因。
     使用方法见 [`../../usage/exoplasim-gcm.md`](../../../usage/exoplasim-gcm.md) §9。
5. 把结果写回 `cvt_mesh.msgpack.gz`，再用 `export_climate_layers(mesh, export_dir, config)`（:213）导出图层；
   `climate_summary.yaml` 记录 `climate_source`，固定气候分支还记录 `gcm_provenance`。

诊断脚本侧的对应物是 `map/climate_config.py::load_climate_config`——同一套
terrain_config + 物理参数解析，保证诊断与构建读同样的配置。

---

## 10. 地形管线集成

地形管线（`map/terrain_pipeline.py`）中气候的位置：

- **Stage 6 Climate**（:615-627）：`simulate_climate(result.mesh, config)` 在地形合成
  （Stage 5）之后原地执行；配置与 DAG 引擎同源（同一 terrain_config.yaml）。
  `GeologicalEngine` 的默认阶段列表不含这一相位，因为 `ClimateEngine` 才是气候字段的
  权威来源；只有显式指定 stages 时地形管线才会内嵌运行气候。
- **封闭盆地湖泊**（:630-636）：气候相位之后、冰盖之前，`mark_closed_basin_lakes`
  把与全球海洋不连通的低于海平面盆地标记为 `is_lake`，沉积填充已标记的湖泊保持不变
  （见 [geological-pipeline.md](../geology/geological-pipeline.md) §9）。地形管线不做河网汇流。
- **Stage 8 Export**（:650 起）：全图层导出；导出前把大型内流湖（里海类比）升级为
  气候意义上的洋（`upgrade_large_endorheic_lakes`）。它放在封闭盆地标记之后，因为
  低于海平面的封闭盆地才是气候相关的内陆海，单靠沉积填充留下的湖会低估它们。

数据流：`terrain_config.yaml → terrain_pipeline → simulate_climate(mesh) → 写回
cvt_mesh.msgpack.gz + export_climate_layers → maps/{planet}/temperature.png / precipitation.png /
koppen.json / climate_monthly.msgpack`。

---

## 11. 图层导出与输出格式

`export_climate_layers(mesh, output_dir, config)`（`export.py:700`）的产物：

| 文件 | 格式 | 内容 |
|------|------|------|
| `temperature.png` | 16-bit 单通道 PNG | 年平温度，范围记录于 metadata（标称 [−40, +50] °C） |
| `precipitation.png` | 16-bit 单通道 PNG | 年降水（标称 [0, 6000] mm/yr） |
| `koppen.json` | JSON | per-cell 分类 + 统计汇总 |
| `climate_metadata.json` | JSON | 量化范围、类目表、导出分辨率 |
| `climate_monthly.msgpack` | MessagePack | N×12 月度场（见下） |
| `climate_yearly.msgpack` | MessagePack | N 个 per-cell UCC 连续描述量（见下） |

PNG 与 elevation.png 同编码，前端解码：

```typescript
const temperature = tMin + (pixelValue / 65535) * (tMax - tMin);  // from climate_metadata.json
```

`koppen.json`：

```json
{
  "cells": { "0": "Cfa", "1": "Aw", ... },
  "summary": { "Cfa": 3200, "Aw": 1500, "BWh": 4800, ... },
  "num_cells": 200000
}
```

`climate_monthly.msgpack`：月度场**不进 `cvt_mesh.msgpack.gz`**（N×12 数组会使 mesh 体积翻
倍），而是 `simulate_climate` 把它们暂存在 mesh 私有属性上（`_t_monthly_c` /
`_p_monthly_mm` / `_wind_east_monthly` / `_wind_north_monthly` / `_pressure_monthly`，
:1478-1494），导出时读出、int16 量化后写入单独的紧凑文件（`export.py` 读
`getattr(mesh, "_t_monthly_c", None)` 等）。API 侧 `GET /maps/{world}/climate-monthly`
直接吐这个文件（`api_routes/maps.py:207`）。

`climate_yearly.msgpack`：UCC-01 的年度尺度气候量容器，首批内容 = UCC 连续描述量
（ucc-review §4.2，计算见 `map/ucc.py` 的 `compute_descriptors`）。导出时从月度序列
逐 cell 现算，月度参考需求来自 `potential_evapotranspiration_hamon_monthly`
（`engine/climate_physics.py`，与 aridity gate 的年值 Hamon 共享同一日率核心，
月度和 ≡ 年值）。数值字段为 raw float32，未定义值存 NaN、原因由 uint8 状态数组
（`ai_status` / `deficit_status`，取值见文件内 `status_codes` 枚举）表达；元数据内嵌
`result_metadata()`（format_version + 参考年/月时间约定）+ `demand_model` +
`freeze_threshold_c`。引擎输出使用 12 个等长参考月，`p_total_mm` 为每参考年的降水毫米数；
导入文件可以声明当地窗口，总量按其自身的 `p_total_basis` 解读。AI 为窗口不变量。
该文件定位为「年度尺度气候量」的通用容器，后续年风应力、年辐射等年度量也归入此文件。
API 侧 `GET /api/worlds/{world}/maps/{planet}/climate-yearly`
（`api_routes/maps.py` 的 `get_climate_yearly`）。

API 服务与静态导出均原样传递年度文件，不重标记文件内部的版本和时间声明。
地图公共元数据的序列化及真实文件对照见[地图结果契约](../map/map-system.md#地图结果元数据与静态一致性)。

同一文件还带 **UCC 分类字段与季节性描述量**（UCC-01 第四步，当前 profile =
**v2**，见 `map/ucc.py` 的 `classify_v2` 与 `PROFILE_CURRENT`；v0/v1 保留可复现）：
`profile`（版本标识）、`thermal_bands` / `supply_bands`（码 → 名枚举，供需档 =
arid/semi_arid/transitional/humid）、`ucc_thermal`（uint8 热量带码）、`ucc_supply`
（uint8 供需档码，255 = 不适用——海洋或 AI 非 valid）、`ucc_supply_status`（uint8，
复用 `status_codes`）、`ucc_modifiers`（uint8 位掩码：bit0 = continental、
bit1 = water_stress、bit2 = highland）。v2 新增：`p_harmonic1` / `p_harmonic2`
（降水质量的一/二次圆谐幅度，f32）、`p_phase` + `p_phase_status`（雨-需求相位，
符号化周期分数）、`ucc_shape` / `ucc_phase`（uint8 索引进 `shape_codes`/
`phase_codes`，255 = 无字母）、以及 `p_total_ref365_mm` + `p_total_basis`
（p_total 双基准收口：`p_total_mm` 随文件声明的时间基（引擎 = 参考年；太阳系
导入 = 本地窗口年），`p_total_ref365_mm` 恒为 365.25 日口径，跨世界可比）。
**世界级声明**（-H 判据输入）：`climate_state`（行星气候态词汇，见 spec §5.3）
与 `lapse_rate_c_per_km`（声明的环境递减率；无大气天体不声明）。v2 简码用
区域语法（spec §5.4，解析器 `ucc.parse_ucc_code`）：热量 A/C/D/E（Köppen
同向，B 全局退役）+ 供需 a/p/t/u；连字符分隔的区域各以大写字母开头——
`S` 季节性区（l 强季节、g 干季、m/d 单·双雨季、h/o 雨热同·反季）、`H`
高程区；
v1 及更早文件由前端按 `profile` 字段自动回退旧字母。分类在导出层一次性算好，
前端只读码不重新分类（阈值共享由构造保证）；无这些字段的旧导出在前端降级为
透明图层。`data_source` 区分 `"model"`（引擎导出）、`"observation"`（earth root
的观测派生文件，见 earth-real-data.md §2.4 末）与 `"gcm-climatology"`（太阳系
参照天体）。逐 cell 计算由共享助手 `ucc.yearly_cell_arrays()` 承担（引擎导出
`map/export.py:write_engine_climate_yearly()` 与太阳系/观测导出
`import_solar_common.write_ucc_yearly()` 两个写入端共用）；引擎世界在描述量/
分类语义变更后无需全量重建——`scripts/climate/regen_climate_yearly.py` 从盘上
`climate_monthly.msgpack`（int16 量化，分辨率远低于数据自身精度）反量化重导出。

写入端有两处：引擎构建路径（`export.py`），以及导入器侧共享模块
`import_solar_common.write_ucc_yearly`——earth root 的 `export_earth_yearly.py`
与太阳系参照世界（UCC-01 4d，reference_anchor、永不 build）的导入器都走它。
导入器侧文件额外携带 `bin_days` / `window_days`：缺省即参考月/参考年，非地球
窗口（如火星月 ≈ 57.25 地球日）必须显式声明——`p_total_mm` 按该窗口报总量，
AI/deficit 是窗口不变量、跨世界直接可比（时间契约见
`docs/ucc/specification.md` §2）。

---

## 12. 验证方法

验证设计（数据源、指标、多线证据策略）单一事实源 =
[climate-validation.md](climate-validation.md)。方式：ETOPO1 真实高程输入
（earth/climate-dev 分支，200k cells）对比 Beck 2018 Köppen / ERA5 温度 / GPCP 降水；
诊断脚本区分「引擎 bug」vs「参数微调」。

当前验证使用同批模型产物与独立观测，统计口径由气候验证指南第 8 节维护。
首份各大洲等权评分卡见[历史基线](climate-validation.md#首份评分卡基线2026-11-01)，
后续比较须对齐权重、参照版本和统计月份，不能直接混用不同批次的成绩。

```bash
uv run python scripts/climate/diagnose_koppen_confusion.py     # 逐类 precision/recall/F1 + 混淆矩阵
uv run python scripts/climate/diagnose_latitudinal_profile.py  # 海陆分离 T/P 纬向剖面
uv run python scripts/climate/diagnose_koppen_spatial.py       # 空间准确率热图
uv run python scripts/climate/diagnose_wind_divergence.py      # 风场辐合/辐散纬向剖面
```

---

## 13. 已知限制与调优方向

### 当前状态

| 机制 | 状态 |
|------|------|
| 温度（年平） | ✅ 1D EBM 正式求解 + 大陆度（`ebm_diffusion_land_wm2k`）+ 单圈 Held-Hou 分支 + E1 eddy relaxation；导出年温 = 月温终聚合（§3.8） |
| 温度（季节） | ✅ 显式热输送（B+6D，Ω 标度）+ 季节冰反照率 + B0c 交接 + 单一温度权威（§3.8） |
| 气压 | ✅ B2 海洋参照月度 ΔP（全值，含年平）+ 175 km 尺度分离（2026-09-22 尺度扫描修正，原 500 km Rossby 依据系误用）+ B3/B4 符号条件高程衰减与冷支气团分解（§4） |
| 风场 | ✅ 三圈背景 + 跨赤道西风带（可推广标度）+ 季风异常月度风场；年风 = 月矢量平均 |
| 洋流 | Stommel 流函数与米制算子已实现，海温平流、涌升和洋向陆距平平流沿用当前管线；西边界急流保持未解析限制。 |
| 降水 | ✅ 质量守恒逐月水汽收支 + 雨出率空间调制（E2 冰缘脱钩 + 自身场幅度 + §5-α SST 对流门）+ Budyko 陆地再循环 |
| ④ 定常波 | ⚪ v1/v2 两趟回路已接线，默认关（v2 两层 Gill 已实施；轮 7 ω 合成门三连否证——重启前提 = 真经度依赖基本态或 GCM 后端，§5.6） |
| GW6 湿槽 | ✅ **默认开**（2026-09-27 用户裁决：速度 2.9× 豁免 ≤2× 门槛、S1-S4 提优先级；演示世界同物理 PASS；西非族 = 登记单层框架局限，§5.7） |

### 已知局限

- **高地季节振幅偏大**：季节 EBM 没有海拔维度，B0c 交接只平移月序的水平，不改振幅；海拔 4.5 km 以上格点的
  季节振幅中位数约 33 K，真实高原约 20 K，高地最热月仍可超过 10 °C，与 D 群冬季振幅偏差同源。

残余偏差清单与实现顺序的单一事实源 =
[proposals/climate-layer-improvement.md](../../proposals/climate/climate-layer-improvement.md) §7
（已登记不主动项：D 群崩溃/沿海振幅/半封闭海/风场规则性/卫星特有光照；单圈世界
E1-E4 已实施——E3 已否证（Faulk 2017 细读方向反转）、E1/E2/E4 ✅、φ_H 从 Ω 推导 ✅）。
本文仅保留结论：

- **季风残余**：ΔP 框架只能给「大陆热低压」向岸流，覆盖不了「海洋高压西缘」（百慕大
  高压型 = 动力下沉）；LLJ 垂直结构与季风槽北移超出单层引擎，归架构升级
  （steady-coupling / 双层 Gill / 简化 GCM）。
- **单圈残余**：宽 Af 带 = 单圈无副热带下沉干带 + 低倾角无干季的正当物理（E3 已否证，
  不修）；演示世界的流函数场仍受输入风应力结构限制。SST 对流门已实现，
  冷舌和沿岸上升流的不足仍限制其作用，后续方案见气候层改进提案第 4 节。

### 地球标定的方案常数（影响异星保真度）

| 参数 | 默认 | 说明 |
|------|------|------|
| `ebm_diffusion_wm2k` | 0.35 | 总经向热输送 D，Earth ΔT≈41°C 标定 |
| `ebm_diffusion_land_wm2k` | 0.28 | 陆地（大气）输送，≈0.8×总输送 |
| `moisture_diffusivity_m2s` | 1e6 | 柱水汽湍流扩散 κ，大标定轮标定 |
| `storm_track_amplitude_mm` | 900.0 | 斜压风暴路径幅度 |
| `evaporation_base_mm` | 1000.0 | 15 °C 洋面年蒸发基准（能量限制 ~3%/°C） |
| `coastal_moderation_scale_km` | None（推导 ≈421） | 沿海调节 e 折长度（BL 平流推导，可覆盖） |
| `maritime_advection_scale_km` | 1500 | 4.1-B 向风海洋平流 e 折长度（Berg 1944 气团尺度） |

> 其余水汽收支/季风物理常数在代码内（非 config，所有世界共享）：驻留时间
> `_MOISTURE_RESIDENCE_DAYS` = 9 天（:2123）、陆地蒸散基准因子
> `_LAND_EVAPOTRANSPIRATION_FRACTION` ≈ 0.55（:2142）+ Budyko 再循环参数
> （`_LAND_RECYCLING_*` :2165-2167）、季风气压平滑 `_MONSOON_PRESSURE_SMOOTHING_KM`
> = 175 km（:2154）、边界层拖曳 `_DRAG_RATE_S`/`_DRAG_RATE_LAND_S`（水面/植被，
> `monsoon_circulation.py:150-151`）、E4 海洋柱输送 `_OHT_COLUMN_WM2K` = 0.37 +
> `_OHT_OCEAN_SHARE` = 0.65（TC2001 分解，`climate_simulator.py`）、E1 涡旋标度
> `_EDDY_SHARE_EARTH` = 0.69 / `_EDDY_OMEGA_EXPONENT` = 0.6（Kaspi 2015 Fig 8b，
> `climate_seasonality.py`）、§5-α 门结点（GPCP 标定 + `_SST_GATE_F_MIN` = 0.2，
> `climate_physics.sst_convection_gate`）。

---

## 14. GCM 与参数化管线的定位、后续开发

### 14.1 消费范围

参数化管线提供快速的世界构建与诊断；GCM 提供经独立协议验收的全球大气来源。
演示世界的公开气候、生态与文明使用 GCM 固定气候分支（`gcm-t42`），根世界的参数化结果作为快速参照。
原生大气场供天气包及模式比较使用，守恒重采样后的地表月气候供分类、水文和画布使用。
这些输出分别保存来源文件、地形指纹、时间口径与方法声明。

GCM 分辨率比较先统一统计。`gcm/diagnostics.py` 的 `summarize` 用高斯面积权重计算
近地面全球均温，赤道和极地也读取 `tas`，整层大气均温独立保存。
`scripts/climate/gcm/run_exoplasim.py` 从实际 namelist 读取步长，取末 120 条记录，
按十二个已覆盖的轨道相位箱等权平均，并记录相位覆盖。
`scripts/climate/gcm/compare_resolution.py` 比较共同物理时间窗口，读取模式打印的实际
扩散幂次、临界波数和扩散时间，并用球面交叠积分给出各纬度带对全球差异的贡献。
输入包含晴空辐射时，工具把短波变化分成晴空吸收变化和云辐射效应变化。
分辨率比较同时核对步长、数值扩散、地表取样和代码补丁，共同配置干预用于判断
这些变化对云与海冰的影响。短暖启动对照用于描述瞬态响应，平衡差异另按长积分验收。
统计定义及参数化来源见 [GCM 气候统计](../../../knowledge/climatology/gcm_climate_statistics.md)。

### 14.2 长期降水的有限面积输出

`gcm/native_partition.py` 的 `NativePrecipitationField` 保存完整高斯父格、球面面积
与十二个月的大尺度和对流降水。长期插值形状在每个父格内按分量月配额归一，
零配额保持零值；分区读取重新核对预算。原始总场与分量之和按源浮点精度核验，
输出总降水由两分量相加得到。

`gcm/area_remap.py` 用球面解析面积为经纬度矩形构建交叠权重，周期经度和两极
参与完整覆盖。`gcm/cvt_area.py` 从源格心重建球面 Voronoi 分区，细分大圆边界并裁切
原生积分单元。独立球面面积与相邻细分的交叠变化共同检查几何收敛，
通过后将权重列归一到原生面积。输出保存双精度目标积分面积、格心指纹及几何误差。
温度、风场与气压使用各自既有取样规则；气温递减率订正参照目标高程与 GCM 高程差。

投影画布用 `map/canvas_precipitation.py` 的实际球面足迹读取同一降水档案。
曲边在经度与纬度正弦构成的等面积坐标中裁切，以投影雅可比的独立求积检查面积，
相对几何容差为 2e-6。单张画布的覆盖水量与原生全球预算分别记录；
跨画布所有权按其独立分区计算。画布月温度和月降水先量化到导出精度，
蒸散与径流随后使用双精度计算，消费者可从实际月文件复现水文输入。

#### 14.2.1 地形暴露增量

`gcm/terrain_exposure.py` 实现 `terrain-exposure-increment-v1`。空间权重参照
Böhner 与 Antonic 的地形暴露指标及 SAGA wind effect 算法，父格分配参照 CHELSA
的配额归一框架。地形指标属于地球经验参数化，面积归一承担水量守恒。

算子在完整球面沿上游大圆取样，以 300 km 为搜索支持，初始步长取积分单元格距，
后续步长乘 1.5。高程和距离采用米制，角度变换、对数响应与四分之一次幂阻尼
沿用参考算法的数值约定。细地质地形与原生 GCM 地形计算相同指标，二者之比
给出原生模式未解析的地形增量。海洋地形使用海平面，陆地读取真实地球或生成世界的 CVT 高程。

高频 `prl` 按轨道相位和最低模式层风向累加，32 个风向箱提供降水加权求积。
每月仅用该增量改变大尺度降水 `prl` 的空间权重，对流降水 `prc` 保留长期分配。
两个分量分别按每个完整父格的面积月水量归一，全年干父格保持干燥。
地球验收检查山地父格内的对数误差、相关性和六处迎背风比值；
当前方法获得有限的空间增益，原生模式的区域偏差仍计入适用范围。

准备命令读取已有地质网格、长期降水底场及同源高频年，生成独立档案：

```bash
python scripts/climate/gcm/refine_precipitation.py \
    --world data/worlds/demo --planet satellite_demo \
    --baseline native-precipitation.npz --weather snapshots.nc \
    --out refined-precipitation.npz
```

`gcm_to_mesh.py --precipitation-field` 将档案映射到 CVT；
`--precipitation-coverage` 可复用已核验的球面交叠权重。
档案记录长期父数据、高频驱动、地质网格哈希和经验参数来源。
方法依据见 [地形暴露与降水分配](../../../knowledge/climatology/precipitation.md#地形暴露与守恒降水分配)。

### 14.3 高频状态与 TD 消费

频繁快照使用当前时点的谱湿度诊断缓存。`gcm/runner.py` 在隔离构建中提供
频繁输出时每步刷新的变换，补丁、二进制与重启输入共同记录。
比湿与派生相对湿度按相同缓存时点读取，原始重启字段保持其物理状态。
原生云水的辐射诊断与凝结倾向产生的降水分别定义，湿稳定度按对应气块近似核验。

画布附带月气候读取有限面积的地形暴露细化场，供分类、生态及水文消费。
新版本进入 TD 时，`refresh_canvas_climate` 在独立
未生成批次中设置 `refresh_conditioning=True`，更新海平面年均温、月温度标准差、
年降水及月降水变异系数，保留接受版高程条件。
`td_canvas_worker.prepare_coarse_statistics` 设置 `refresh_climate=True`，
由新查询提供均值和气候编码，均值减第五百分位之差沿用接受参照。
全部地形块使用这份共享场和新条件生成，两档高清图消费同一批块。
接口与来源约束见 [画布链 2.5 节](../map/canvas-chain.md#25-条件场与气候通道)。

已接受地形可以单独刷新附带气候。此时保留生成条件、共享场及地形块，
`canvas.json` 分别声明生成时的气候来源和新的消费气候来源，S2 水文按新月值重算。
原生天气包继续使用原大气来源。

线性动力地形雨和 ICAR 保留候选范围。算子不变性、边界收敛、
过程适用域、父格月预算与独立地球空间质量共同决定采用，设计依据见
[画布条件提案 4.1](../../proposals/map/canvas-conditioning-structure.md#41-第-4-步gcm-气候场的守恒重采样与地形雨候选)。
其他气候后端见 [GCM 方案](../../proposals/climate/climate-gcm-plan.md)，
参数化管线的稳态耦合见 [稳态耦合](../../proposals/climate/climate-steady-coupling.md)。

### 14.4 科学月字段与冻结契约

`map/export.py` 同时写出逐月显示文件 `climate_monthly.msgpack` 和科学文件
`climate_monthly.npz`。科学文件保留固定 GCM 字段的 float32 精度，温度单位为 °C，
降水单位为 mm/reference month，数组顺序为格、月。十二个相位月从北半球春分起算，
参考月为 365.25/12 地球日。文件以 SHA-256 绑定同批显示文件。
`load_climate_monthly` 优先读取科学文件；UCC 年描述符重生成和画布准备共用此入口。
显示端继续使用现有 MessagePack 接口。

定版科学数据另提供 `layers/climate/derived/surface_climate_200k.npz` 和
`surface_climate.json`，包含格 ID、位置、高程、海陆、面积、逐月温度与降水、
风、气压异常及 Köppen 分类。降水积分使用 `precipitation_area_km2`，
网格原面积保存在 `area_km2`；两个面积的数值口径分别声明。
完整父格与分量月预算保存在 `native_precipitation.npz`，23 km 画布通过球面足迹读取同一来源。

冻结说明记录方法版本、原生大气来源、地表网格版本、父数据哈希、字段单位及失效资产。
地形生成版与地表气候版分别固定，月气候、年描述符、生态、水文输入与全球图层保持同批来源。
