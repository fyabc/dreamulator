# 地形合成

> 从 `src/dreamulator/map/terrain_synthesizer.py` 抽取。  
> 详细算法参考：`docs/design/pipelines/geology/geological-pipeline.md` §7

---

## 策略接口

通过 `terrain_algorithm` 配置选择算法。各算法共享双峰基准 + 板块偏移 + fBm 噪声管线，
仅在边界效应和特殊地貌处理上有差异。

| 算法 | 边界剖面 | 热点链 | 参考文献 |
|------|---------|--------|---------|
| `cortial2019_gaussian` | 对称高斯 | 无 | Cortial et al. (2019) §4 |
| `cortial2019_asymmetric` | 非对称 (windward/leeward) | Wilson (1963) 热点链 | Cortial + Willett (1999) + Wilson (1963) |

---

## 1. 双峰基准高程

| 地壳类型 | 默认高程 |
|----------|---------|
| continental | 850 m |
| oceanic | -3800 m |

每板块叠加随机偏移：均匀分布 $[-1500, +1500]$ m。

**地球物理依据**（自 design/pipelines/geological-pipeline.md §7.1 上浮，2026-08）：
地球高程呈**双峰分布**（hypsometric curve）——陆面平均 ~840 m、海底平均
~−3800 m。双峰源于陆壳（长英质，~2.7 g/cm³）与洋壳（镁铁质，~3.0 g/cm³）
的密度差导致的地壳均衡：两种地壳"漂浮"在不同均衡补偿深度上，中间过渡带狭窄。
这是把基准高程按地壳类型做双峰高斯分配（continental ~850±200 m、
oceanic ~−3800±500 m）的观测依据。

---

## 2. 构造边界效应

### `cortial2019_gaussian` — 对称高斯

高斯衰减模型：

$$\Delta H = A \cdot \exp\left(-\frac{d^2}{2\sigma^2}\right) \cdot \min\left(\frac{|v_n|}{10}, 1\right)$$

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `convergent_uplift_m` | 4000 | 汇聚边界抬升 |
| `divergent_depth_m` | 2000 | 离散边界下沉 |
| `boundary_influence_km` | 500 | σ = 影响半径 |
| 有效范围 | ~3σ = 1500 km | |

### 2.1 三类边界剖面公式（设计参考）

（自 design/pipelines/geological-pipeline.md §7.2 上浮，2026-08。以下为管线设计阶段的示意
公式；现行实现以上文 cortial2019 策略及 `terrain_synthesizer.py` 源码为准）

**汇聚边界**——上覆板侧山脉 + 俯冲板侧海沟（d 为到边界的有符号距离，上盘为正）：

```
rate_factor = min(v_n / 5.0, 2.5)
mountain = 2500 m · rate_factor · exp(−(max(d, 0) / 250 km)²)   # 陆-陆碰撞再 ×1.6
trench   = −3500 m · rate_factor · exp(−(max(−d, 0) / 150 km)²)
```

**离散边界**——中央裂谷 + 两翼山脊：

```
rate_factor = min(|v_n| / 3.0, 2.0)
rift  = −1000 m · rate_factor · exp(−(d / 100 km)²)
ridge = +1000 m · rate_factor · exp(−((|d| − 200 km) / 200 km)²)
```

**转换边界**——无显著高程效应，仅将地形粗糙度放大至 2×（σ = 200 km）。

**效应汇总**：

| 边界类型 | 正效应 | 负效应 | σ (km) | 速率因子 |
|----------|--------|--------|--------|----------|
| Convergent (C-C) | +4000m 山脉 | −5000m 海沟 | 250/150 | v_n/5.0 × 1.6 |
| Convergent (O-O) | +2500m 岛弧 | −3500m 海沟 | 250/150 | v_n/5.0 |
| Convergent (C-O) | +3000m 海岸山 | −4000m 海沟 | 250/150 | v_n/5.0 |
| Divergent | +1500m 山脊 | −1500m 裂谷 | 200/100 | \|v_n\|/3.0 |
| Transform | — | — | 200 | 粗糙度 ×2.0 |

**距边界粗糙度调制**（自 design/pipelines/geological-pipeline.md §7 上浮，2026-08）：

```
roughness = base × (1 + A · exp(−d / λ))    A = 1.0, λ = 300 km
```

边界附近地形更崎岖（近边界处调制因子最高 1+A），远离边界时 → 1。

---

## 3. fBm 噪声（分形布朗运动）

3D Simplex 噪声在球面 CVT 节点处采样：

$$H(x) = \sum_{i=0}^{N-1} \text{amplitude}_i \cdot \text{noise}(x \cdot \text{frequency}_i)$$

每倍频程：amplitude ×= persistence, frequency ×= lacunarity。
归一化：fBm /= max(|fBm|) → 值域 ≈ [−1, 1]，再乘振幅配置。

**Octave 物理尺度对照**（自 design/pipelines/geological-pipeline.md §7.6 上浮，2026-08；
设计阶段参数：振幅基准 1000 m、persistence 0.5、lacunarity 2.0）：

| Octave | 频率 f | 振幅 A (m) | 累积振幅 | 物理含义 |
|--------|--------|-----------|----------|----------|
| 1 | 1.0 | 1000.0 | 1000.0 | 大区域起伏（~6000 km） |
| 2 | 2.0 | 500.0 | 1500.0 | 次大陆起伏（~3000 km） |
| 3 | 4.0 | 250.0 | 1750.0 | 山脉尺度（~1500 km） |
| 4 | 8.0 | 125.0 | 1875.0 | 山岭尺度（~750 km） |
| 5 | 16.0 | 62.5 | 1937.5 | 丘陵尺度（~375 km） |
| 6 | 32.0 | 31.25 | 1968.75 | 细节起伏（~190 km） |

**区域噪声（低频，3 octaves）**：

| 参数 | 值 |
|------|-----|
| scale | 0.5 |
| amplitude_land | 1200 m |
| amplitude_ocean | 800 m |
| persistence | 0.6 |

**细节噪声（高频，6 octaves）**：

| 参数 | 值 |
|------|-----|
| scale | 2.0 |
| amplitude_land | 600 m |
| amplitude_ocean | 300 m |
| persistence | 0.5 |

距边界距离调制：`interior_factor = 1.0 + 0.5·exp(-d²/2σ²)`（板块内部噪声更强）。

---

## 4. `cortial2019_asymmetric` — 非对称边界 + 热点链

### 4.1 非对称山脉剖面

参考 [Willett (1999)](https://doi.org/10.1029/1999JB900248) 的造山带非对称侵蚀理论：
迎风坡降水多、侵蚀快 → 坡面更陡；背风坡干燥 → 坡面更缓。

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `mountain_asymmetry` | 0.4 | 0 = 对称；1 = 极强不对称 |
| `convergent_uplift_m` × 1.3 | ~5200 m | 陆-陆碰撞 (C-C) |
| `convergent_uplift_m` × 0.6 | ~2400 m | 洋-洋俯冲 (O-O, 岛弧)；只在岛屿目录关闭时使用，缺省岛弧由目录给出（`pipelines/geological-pipeline.md` 地形合成第 3 步） |

- 峰顶向俯冲板块方向偏移 `asymmetry × σ × 0.3`
- 前坡（迎风面）：`σ_front = σ × (1 - asymmetry × 0.5)`
- 后坡（背风面）：`σ_back = σ × (1 + asymmetry × 1.0)`
- 海沟在俯冲侧：深度约 `divergent_depth × 0.8`

### 4.2 热点火山链

参考 [Wilson (1963)](https://doi.org/10.1139/p63-094) 的热点假说：
板块在地幔固定热点上移动，形成年龄递进的线状火山链。

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `hotspot_count` | 3 | 热点数量（0 = 关闭） |
| 初始高度 | 3000 m | 活火山高程 |
| 衰减率 | 0.85/cell | 指数衰减（~1350 km 链长） |

热点链方向由板块欧拉极运动方向自动确定。

**地幔柱/超级隆起设计参考**（自 design/pipelines/geological-pipeline.md §7.1 上浮，2026-08）：
地幔柱（mantle plume）从深部地幔上升，在地表产生火山热点；大型地幔上涌可产生
直径数千公里的隆起区域（mantle superswell，参考 Gleba 的 mantle superswells
设计），叠加可选的中央破火山口凹陷：

```
uplift(d) = A · exp(−(d / σ)²)                        # 宽尺度高斯隆起
uplift −= D_caldera · exp(−(d / σ_caldera)²)          # 可选中央破火山口凹陷
```

其中 d 为到热点中心的大圆距离，σ 为热点半径。

### 4.3 老造山带

[Şengör (1990)](https://doi.org/10.1016/0012-8252(90)90082-3) 指出古缝合线可远离活跃板块边界：板块碰撞后
漂移分离，残留的造山带（如乌拉尔山脉、阿巴拉契亚山脉）作为线状高地保留在大陆内部。

**衰减律。** 剥蚀速率随平均高程增大，Airy 均衡又把约 82% 的剥蚀厚度回弹回来，所以造山带停止增厚后的
高出量按指数衰减（Pinet & Souriau 1988）。计入均衡后的 e 折时间约 70 My：Pazzaglia & Brandon (1996) 的
dz̄/dt = c(v − k_d·z̄ − e_c) 给出 1/(c·k_d) ≈ 68 My，对 Pinet & Souriau 数据的全球重拟合约 69 My；地表过程
模型给出的范围很宽（Baldwin et al. 2003 在不同侵蚀律下从几 My 到 100 My 以上）。衰减不到零：侵蚀阈值与
沉积供给反馈能让起伏维持两三亿年（Egholm et al. 2013），而山根转变为榴辉岩后不再提供浮力（Leech 2001）。

| 量 | 取值 | 依据 |
|---|---|---|
| e 折时间 τ | 70 My（50–130 My） | Pazzaglia & Brandon 1996，观测拟合 |
| 残留脊线 h_r | 400 m | 地球 20 万格 ETOPO 格子平均：阿巴拉契亚南段 587 m、北段 301 m、乌拉尔 359 m（第 90 百分位高出相邻地台） |
| 老带平均高出量 | 约 80–210 m | 同上，带内平均；楔形剖面的平均是脊线的一半，与 h_r 一致 |
| 再抬升的老带 | 斯堪的纳维亚约 1020 m、大分水岭约 780 m | 新生代地幔或裂谷抬升，不属于衰减律 |

引擎实现见 `design/pipelines/geological-pipeline.md` §7.2（`map/paleo_orogens.py`）：老造山带只沿历史输入的
缝合带放置，残留山脊 Δh(t) = h_r + (h₀ − h_r)·e^(−t/τ)，h₀ 取本世界典型碰撞的脊线。三联点演化理论
（[Burke & Dewey 1973](https://doi.org/10.1086/627930)）解释的拗拉槽由 geography.yaml 手写表达。

### 4.3.1 动力地形

地幔流对地表的径向应力使地表偏转 h = σ_rr / (Δρ·g)（Hager & Clayton 1989），Δρ 在空气下约 3300、水下约
2300 kg/m³，同一应力在水下的偏转大 1.43 倍。浮力形式 h = −(1/Δρ)∫K(l, z)·δρ(z) dz 中核函数随深度衰减，短波
衰减更快；绝对黏度不改变 h。观测（水负载）：海洋残余地形在 10³ km 波长上峰值约 ±1 km，在约 10⁴ km（二阶）
上只有约 ±0.5–0.8 km，比多数流动模型预测的 ±2 km 小（Hoggard et al. 2016；Davies et al. 2019）；大陆残余地形在
1000–5000 km 尺度上多为 ±1–2 km，来自岩石圈厚度差与小尺度对流（Stephenson et al. 2024）。引擎实现见
`design/pipelines/geological-pipeline.md` §7.1 第 1 步（`map/dynamic_topography.py`）：引擎流场只有二阶极向
环流有径向分量，动力地形取二阶带谐，幅度按地球二阶分量标定。

**活跃边界沿线形态**（2026-09-29，同轮上浮）：

- **传播裂谷沿线伸展梯度**（Vink 1982，转引自 Laptev Sea 裂谷建模综述）：裂谷
  尖端地壳伸展量小、成熟段大——红海成熟段宽 180–350 km，Afar/Manda Hararo
  传播尖端 ~50 km 地堑（[Illsley-Kemp et al. 2018, *Geochemistry, Geophysics,
  Geosystems*](https://eprints.bbk.ac.uk/id/eprint/25527/2/25527.pdf)；红海
  陆-洋过渡经典工作见 Cochran & Martinez 1988, *Tectonophysics*）。实现为
  宽度+入海深度的平滑沿线调制，一条边界呈现红海↔东非相变。
- **轴线 en-echelon 错列**：裂谷轴局部化于先存弱带，段间侧向错步——红海系
  Manda Hararo 段横跨 Danakil 微板块右旋错步（同上 Illsley-Kemp et al. 2018
  及其引文）。实现为轴线侧向蜿蜒场。
- **造山带 salient/recess**：阿巴拉契亚 Pennsylvania salient 的运输方向沿走向
  变化 ~100 km 量级（冲断带 salient-recess 交汇处的斜向汇聚研究，见
  *Thrust Tectonics and Hydrocarbon Systems* 相关章节综述）。实现为汇聚带
  剖面中心侧移场。

> 参考文献：
> - Allen, M.B., Şengör, A.M.C., & Natal'in, B.A. (1995). "Junggar, Turpan and
>   Alakol basins as Late Permian to Early Triassic extensional structures."
>   *Journal of the Geological Society*, 152, 327–338.
> - Cochran, J.R., & Martinez, F. (1988). "Evidence from the northern Red Sea on
>   the transition from continental to oceanic rifting." *Tectonophysics*.
> - Illsley-Kemp, F. et al. (2018). "Initiation of a proto-transform fault prior
>   to seafloor spreading." *G³*.
>   <https://eprints.bbk.ac.uk/id/eprint/25527/2/25527.pdf>
> - Kröner, A. (1981). "Precambrian plate tectonics." Elsevier.

### 4.4 克拉通内部的盆地、高地与低地

克拉通是长期相对稳定的古老大陆区域。稳定描述的是构造历史，不规定今天的海拔。
[地体拼合史](plate_tectonics.md)可以帮助解释地下物质的分区，但古老基底的埋深、
上覆沉积层的厚度和地表高程是三个不同的量。若基底高程为 $z_b$，现存盖层的垂向厚度为 $H_s$，
无冰地表的高程就是 $z_b+H_s$。这个几何关系不能单独预测沉积负载引起的[均衡响应](isostasy_elevation_limits.md)。

**盆地为什么会成组出现？** [Perron 等（2021）](https://doi.org/10.1051/bsgf/2020038)对撒哈拉型陆内盆地的热力学与力学模拟表明，
大陆拼合留下的岩石圈横向密度差异，配合岩石圈强度、差异侵蚀和缓慢垂向运动，可以形成相邻的盆地与隆起带。
在论文所取的条件下，沉降可持续超过 2.5 亿年。远场应力的变化还会改变次级盆地的格局。
这是一种区域机制，不能据此把每条古缝合线都画成今天的山脊，也不能把地下数千米的沉降直接画成地表深坑。

**为什么有的古老大陆内部反而很高？** [Gernon 等（2024）](https://doi.org/10.1038/s41586-024-07717-1)研究了冈瓦纳裂解后的大陆边缘和内陆高原。
在他们提出的模型中，裂谷边界断层附近形成陡崖，侵蚀使崖线后退；岩石圈根部的扰动向内陆传播，
部分深根被移除后，均衡抬升可以支撑更广阔的内陆高地。论文估计的崖线后退速率约为每百万年 1 千米，
深部扰动迁移速率约为每百万年 15 至 20 千米。两者不是同一条移动的边界，也不适用于所有大陆。

**地表过程会保留哪些差别？** [Naylor 等（2021）](https://doi.org/10.1126/sciadv.abj2938)重建了劳伦泰冰盖南部的冰前地形和现代基岩面。
他们估算，过去约 260 万年间，冰流走廊的平均侵蚀速率为每百万年 35 米，非冰流区为每百万年 22 米。
侵蚀和堆积还重组了排水网络。这里需要区分长期冰蚀留下的地貌和今天叠在基岩上的冰厚，
也不能把这个区域的侵蚀率套到没有经历冰盖覆盖的内陆。

#### 可选的内陆低地近似

`map/terrain_synthesizer.py` 提供按汇聚边界距离降低内陆高程的经验选项。
它适合表达指定的内陆低地倾向，不是对上述长时间构造过程的求解。

`_apply_interior_lowlands` 在**海平面校准之后、岛弧/内部地貌之前**执行：以汇聚
边界 cell（`boundary_type == "convergent"` 且 `distance_to_boundary_km == 0`）为
源做多源 BFS，得每个 cell 到最近汇聚边界的距离 `d`；下压量用 Hermite smoothstep
从 0（边缘）渐变到满深（`d ≥ distance_scale_km`）：

```
lowering = depth × smoothstep(d / scale)
elev     = softmax(elev − lowering, sea_level + floor)   # 软钳制，只降陆壳 cell
```

`floor` 把下压**软钳制**在海平面之上（logsumexp 光滑最大值，非硬钳 `max`）——
**校准后的海岸线不变**（目标陆面比不变），低地也不会全部堆在同一个高度。
老造山带（§4.3）在海平面校准之前已叠加，随大陆基准一起下压，相对高度不变；下游的岛弧（洋壳）在此之上
叠加，裂谷与盆地则下切（部分低于海平面，成内流湖或内海）。

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `interior_lowland_enabled` | true | 是否启用（false = 关闭） |
| `interior_lowland_depth_m` | 600 | 深部最大下压量（m） |
| `interior_lowland_distance_scale_km` | 1500 | 下压 0→满深的距离（km） |
| `interior_lowland_floor_m` | 0 | 下压后离海平面最低高度（m，0=海平面） |

> 参考文献：
> - Cogley, J.G. (1984). "Continental margins and the extent and number of the
>   continents." *Reviews of Geophysics*, 22(2), 101–122.
> - ETOPO1 Global Relief Model（NOAA NGDC）——地球陆均高 ~350–500 m。

### 4.5 沉积填充：闭合盆地填平 + 外流湖

内部低地把深部压到海平面以下后，`floor` 软钳制先把它们钳到 ~0m（保住海岸线）。真实
世界接着用上游搬运来的沉积物把这些**闭合盆地**填到**溢流点**（通往海洋的最低出口），
盆地重新排水。没被填满的残余（溢流点以下留下的洼）就形成**外流湖**——水面在溢流点、
向外排水（如五大湖、贝加尔湖）。

`_apply_deposition_fill` 参照 [Landlab SinkFiller](https://landlab.csdms.io/generated/api/landlab.components.sink_fill.fill_sinks.html)
（Tucker et al. 2001）：以海洋为源做 priority-flood → 得每 cell 的溢流点高度 → 把
**被内部低地钳制的 cell**（低于溢流点的）填到溢流点。**天然的海/海峡没被钳制，不会被填**。
留一小部分盆地（`lake_fraction`，仅 ≥20 格的大盆地）填到 `spill − lake_depth_m`，标记
`is_lake` 为外流湖。**只调整内陆海拔、不动海岸线**（陆地面积比保持 28%）。

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `deposition_enabled` | true | 是否启用 |
| `lake_fraction` | 0.2 | 留作外流湖的盆地比例 |
| `lake_depth_m` | 50 | 湖面低于溢流点深度（m） |

> 参考文献：
> - Tucker, G.E., Lancaster, S.T., Gasparini, N.M., Bras, R.L., & Rybarczyk, S.M.
>   (2001). "An object-oriented framework for distributed hydrologic and
>   geomorphic modeling using triangulated irregular networks." *Computers &
>   Geosciences*, 27(8), 959–973.（Landlab SinkFiller 的算法来源）
> - Barnes, R., Lehman, C., & Mulla, D. (2014). "Priority-flood: An optimal
>   depression-filling and watershed-labeling algorithm." *Computers &
>   Geosciences*, 62, 117–127.

---

## 5. 海陆重分类

| 条件 | 重分类 |
|------|--------|
| 海拔 > 0 + oceanic crust | → `transitional`（岛屿/海山） |
| 海拔 < 0 + continental crust | → `transitional`（陆架/海底峡谷） |

---

## 6. 高程合成叠加

（自 design/pipelines/geological-pipeline.md §7.1 上浮，2026-08）

最终节点高程为各贡献项之和：

```
elevation = base_elev + boundary_effect + hotspot_uplift
          + fBm × amplitude × interior_factor (+ tidal)
```

- `interior_factor`：板块内部噪声稍大（大陆内部高原/盆地）。设计稿取
  `1.0 + 0.3 × (dist_to_boundary / max_dist)`；现行实现的内部调制公式见 §3。
- `tidal`：潮汐形变项（P₂ Legendre），仅潮汐锁定天体。

---

## 完整配置参数

**源码**：`pipeline_types.py::TerrainPipelineConfig`

| 参数 | 默认值 | 类别 |
|------|--------|------|
| `continental_elevation_m` | 850 | 基准 |
| `oceanic_elevation_m` | -3800 | 基准 |
| `plate_elevation_spread_m` | 1500 | 随机偏移 |
| `boundary_influence_km` | 500 | 构造 |
| `convergent_uplift_m` | 4000 | 构造 |
| `divergent_depth_m` | 2000 | 构造 |
| `noise_octaves` | 6 | 噪声 |
| `noise_persistence` | 0.5 | 噪声 |
| `noise_lacunarity` | 2.0 | 噪声 |
| `noise_amplitude_land_m` | 600 | 噪声 |
| `noise_amplitude_ocean_m` | 300 | 噪声 |
| `sea_level_m` | 0.0 | 海平面 |
| `interior_lowland_enabled` | true | 内部低地 |
| `interior_lowland_depth_m` | 600 | 内部低地 |
| `interior_lowland_distance_scale_km` | 1500 | 内部低地 |
| `interior_lowland_floor_m` | 0 | 内部低地 |
| `deposition_enabled` | true | 沉积填充 |
| `lake_fraction` | 0.2 | 沉积填充 |
| `lake_depth_m` | 50 | 沉积填充 |

---

## 地形生成方法的输入与解释范围

同样一条有明确走向的谷地，可以由不同方法生成。判断一幅地形图能验证什么，先要区分哪些结构属于输入，哪些是计算结果。以下是文献中的方法，不代表本库实现了这些求解器。

- [Lagae 等（2009）](https://doi.org/10.1145/1576246.1531360)用稀疏分布的局部波纹核合成噪声。核函数可以控制空间频率和方向。这能表达定向纹理，但纹理本身不给出[褶皱的成因、段端或接合关系](mountain_belt_morphology.md)。
- [Génevaux 等（2013）](https://doi.org/10.1145/2461912.2461996)先构造分级河网，再组织周围的地形。作品中出现预定的河道是这一方法的设计结果。若要检查生成的高程能否自行排水，应独立计算[地表汇流](hydrology.md)，并比较河道、汇流点和出口。
- [Cordonnier 等（2016）](https://doi.org/10.1111/cgf.12820)将构造抬升与流水侵蚀结合。抬升速率是单位时间内的垂向变化，不是山脉现有的高度。即使两地海拔相同，抬升和河流下切的历史也可以不同。
- [Shobe 等（2017）的 SPACE 1.0 模型](https://doi.org/10.5194/gmd-10-4577-2017)区分基岩侵蚀、冲积层的侵蚀与沉积，以及水流搬运的泥沙。基岩降低并不意味着相同体积的固体已离开流域，还要检查沉积物储量与出口通量。相关量纲和收支见[地表输运](surface_transport.md)。

## 参考资料

- Musgrave, F. K. (1993). *Methods for Realistic Landscape Imaging*.（fBm 地形基础）
- opensimplex 库文档（3D Simplex 噪声）
