# 能量平衡模型 (Energy Balance Model)

> 本文介绍辐射平衡、季节性和水汽收支。旧版一维实现见[技术归档](../../design/archive/python-ebm.md)；正文中出现的 `climate_simulator.py` Stage 符号只记录该归档实现的出处，现行快速核心位于 `frontend/src/climate-core/` 与 `map/fast_climate.py`。现行快速核心的温度方法见[二维季节能量平衡](#二维季节能量平衡)。

---

## 1. 恒星辐射与平衡温度

### 核心公式

行星在没有大气情况下的黑体平衡温度：

$$T_{eq} = \left(\frac{L_*}{16\pi\sigma d^2}\right)^{1/4}$$

其中：
- $L_*$：恒星光度（W）。$L_\odot = 3.828 \times 10^{26}$ W
- $d$：行星轨道半长轴（m）。1 AU = $1.496 \times 10^{11}$ m
- $\sigma$：Stefan-Boltzmann 常数 = $5.670374419 \times 10^{-8}$ W/m²/K⁴
- 因子 $1/16$ 来自：球面积分（$1/4$）+ 截面比（$1/4$）

### 地球参考值

| 参数 | 值 |
|------|-----|
| Bond 反照率 | 0.306 |
| 平衡温度 | 254.6 K（−18.6 °C） |
| 地表实际平均温度 | 288 K（+15 °C） |
| 温室增温 | +33 K |

### 对应源码

```python
dreamulator.engine.climate_physics.equilibrium_temperature(
    stellar_luminosity_sol, orbital_distance_au, albedo
) -> float  # Kelvin
```

---

## 2. 温室效应

$$T_{surface} = T_{eq} + \Delta T_{greenhouse}$$

地球 $\Delta T_{greenhouse} \approx 33$ K（H₂O、CO₂、CH₄）。对不同大气成分：

$$\Delta T_{greenhouse} \approx 33 \times \frac{P_{atm}}{P_\oplus} \times f_{comp}$$

### 对应源码

```python
dreamulator.engine.climate_physics.surface_temperature(teq_kelvin, greenhouse_warming_K) -> float
```

---

## 3. 1D 能量平衡模型（经向温度分布）

### 核心公式

纬向平均温度 $T(\phi)$ 由稳态 1D 能量平衡模型（North 1975；Budyko 1969；climlab `EBM`）给出：

$$0 = D\,\frac{d}{dx}\Big[(1-x^2)\frac{dT}{dx}\Big] + Q(x)(1-\alpha) - (A + B\,T),\quad x=\sin\phi$$

- $Q(x)$：年均辐照（由 `monthly_insolation` 12 个月平均，随倾角/轨道变化）；
- $D$：经向扩散系数（W/m²/K，代表大气+海洋极向热输送）；
- $(A+BT)$：线性 OLR（Budyko 1969 出射长波辐射），$B$ 为辐射阻尼；
- $A$ 不是自由旋钮——内部标定使 $T_0$（Legendre n=0 模 = 面积加权全球均温）
  精确等于 `equilibrium_temperature` + `surface_temperature` 链给出的全球均温。

### Legendre 谱解法

Legendre 多项式 $P_n(x)$ 是扩散算子的本征函数（本征值 $-n(n+1)$），方程按模解耦：

$$T_n = \frac{Q_n(1-\alpha) - A\,\delta_{n0}}{B + D\,n(n+1)}$$

$Q_n$ 是吸收短波辐射 $Q(x)(1-\alpha)$ 的第 $n$ 阶 Legendre 系数。截断阶 $n_{legendre}=8$。

### 参数

| 参数 | 默认 | 含义 |
|------|------|------|
| `ebm_olr_b_wm2k` | 2.0 | 线性 OLR 系数 $B$（W/m²/K，Budyko 1969 物理量） |
| `ebm_diffusion_wm2k` | 0.35 | 经向扩散 $D$（W/m²/K，总输送 = 大气+海洋），Earth ΔT≈41°C 标定 |
| `ebm_diffusion_land_wm2k` | 0.2 | 陆地专用 $D$（仅大气输送，见 §4 大陆度） |

$D$ 由 caller 按自转标度：$D(\Omega) = D_\oplus \times P_{rot}^{0.3}$（Kaspi & Showman 2015
$\Delta T \propto \Omega^{0.3}$ 的等价形式——慢自转 → 更大 D → 更平的剖面）。稳态解自然
产生「输送压平」的副热带高原，对任意倾角/轨道自动适配。

### 对应源码

```python
dreamulator.engine.climate_seasonality.solve_1d_ebm_temperature(
    lat_rad, t_global_mean_c, *, albedo, obliquity_deg, solar_constant,
    orbital_period_days, eccentricity, perihelion_day, olr_b_wm2k, diffusion_wm2k,
) -> np.ndarray  # 纬向平均温度 °C
```

---

## 4. 大陆度（海陆温度对比）

1D EBM 给的是**纬向平均**温度，海陆同温。但陆地没有洋流输送，只有大气输送，所以
陆地温度更贴本地辐射平衡：**副热带更暖（BWh 保热）、极地更冷**。

### 物理

洋流承担地球极向热输送的 ~30–40%，陆地只看到大气 ~60%。故陆地用更小的扩散：

$$D_{land} \approx 0.6\,D_{total}$$

在 `simulate_climate` 中，1D EBM 用 `ebm_diffusion_land_wm2k`（默认 0.2）解陆地温度
（海洋随后被 `_ocean_surface_temperature` 覆盖），从而自然产生年均海陆对比。

### 效果（Earth climate-dev）

- 副热带陆地年均温回升 → `BWh→BWk`（热荒漠翻冷荒漠）从 3492 → 2284；
- 温度纬向 bias +2.6 → +1.5 °C。

### 对应源码

```python
# climate_simulator.py Stage 1
d_scaled = config.ebm_diffusion_land_wm2k * (config.rotation_period_days ** 0.3)
t_mean_C = solve_1d_ebm_temperature(lat_rad, t_surf_C, ..., diffusion_wm2k=d_scaled)
```

---

## 4.5 副热带下沉增温（Held-Hou 等面积均质化）

扩散 EBM 的经向输送是**纯下坡扩散**——把副热带（暖）的热量往极地扩散，所以副热带被
过度冷却（撒哈拉 21°C vs 观测 27–28°C），赤道则相对过暖（EBM 赤道 ~31°C vs 观测 ~26°C）。
但真实的 Hadley 环流在副热带是**下沉增温**（绝热压缩），翻转环流把热带-副热带均质化到
接近等温（Held & Hou 1980 的「等面积」约束：环流内的动力学温度 ≈ 该环流辐射平衡温度的
面积加权平均）。

`climate_simulator` Stage 1 在 EBM 陆地温度后、海洋 SST 覆盖前，把 Hadley 环流内
（|lat| < `hadley_extent_deg`）的陆地年均温松弛向该环流的**面积加权平均温度**
`t_cell = ⟨T·cosφ⟩/⟨cosφ⟩`，在环流边缘 ~8° 平滑过渡到 EBM。赤道降温、副热带增温一并
发生，均质化值对地球约 27.5°C（EBM 赤道 30.8°C 与 25°N 22.3°C 的等面积折中）。仅陆地
（海洋已由 SST 剖面覆盖）；`subsidence_warming_c=1.0`（0 关）。

参数与源码：

| 参数 | 默认 | 含义 |
|------|------|------|
| `subsidence_warming_c` | 1.0 | 均质化强度（1.0 = 完全等面积均质化，0 = 关） |

```python
# climate_simulator.py Stage 1（EBM 后、海洋 SST 前）
t_cell = np.average(t_mean_C[|lat| < φ_h], weights=cos(lat))  # 等面积均质化目标
t_mean_C[land] += subsidence_warming_c · w(|lat|) · (t_cell − t_mean_C[land])
```

参考：Held, I. M., & Hou, A. Y. (1980). *Nonlinear axially symmetric circulations in a
nearly inviscid atmosphere*. JAS 37, 515–533。

## 4.6 下沉增温的干燥度门控（4.2-①）

下沉增温物理上只属于哈得来胞的**干燥下沉支**：绝热压缩增温发生在副热带高压的下沉空气柱，
干地表无蒸发冷却，净增温全部体现在地表。湿润副热带边缘（季风海岸、Cfa 湿缘）年平下沉被
湿对流与蒸发冷却抵消，地表温度由局地辐射-平流平衡设定，不接受这份增温。§4.5 的均质化
增量因此在 Stage 1 存档（`_dt_subsidence`），Stage 3 降水落地后按干燥度**释放**（撤销）
湿润格的份额——温度步在降水之前，干燥度只能事后判定，这是 T↔P 双向耦合的单趟特例
（完整定点迭代见 `design/proposals/climate-steady-coupling.md`）。

门控三个维度（全部结点取自既有分类边界，无新调参）：

1. **只门控正增量**。增量为负处（赤道附近，均质化把过暖的赤道拉向胞均值）是**上升支**
   湿对流均质化、不是下沉增温，无论干湿一律保留。
2. **双干燥度指标取保守并集**（keep = max(keep_K, keep_AI)，两指标都说湿润才释放）：
   - **Köppen 干旱比** `r = P / max(20·T + offset, 1)`（offset 280/140/0 按暖冷半季
     集中度，Köppen 1936 / Kottek et al. 2006）：r ≤ 0.5（BW）全保留、r ≥ 1（湿润）
     全释放、BS 线性过渡。
   - **UNEP 干旱度指数** `AI = P / PET`，PET 用 Hamon (1961) 温度法：
     `PET_day = 29.8 · N_h · e_s(T) / T_K`（mm/day；e_s = 0.6108·exp(17.27T/(T+237.3)) kPa，
     Magnus；N 取 12 h——年均昼长处处 12 h，门控只作用于 |lat| ≲ 38°，季节 N×T 协变
     贡献 <5%）。年累计取 days_per_month = 365.25/12（**参考年基**）——AI 的分子
     （P，参考年率）与分母因此同窗，任何年长的世界都成立（时间基准约定见
     `climate-pipeline.md` §1）。参考值：20°C → ~2.86 mm/day ≈ 1045 mm/yr；
     27°C → ~1550 mm/yr。
     UNEP (1992) 分类：极旱 <0.05、干旱 0.05–0.2、半干旱 0.2–0.5、干半湿润 0.5–0.65、
     湿润 >0.65；keep 结点取 0.5 / 0.65（半干旱上界与湿润下界）。
   - **为什么需要 AI 第二判据**：引擎降水在**热下沉海岸系统性过湿**（下沉干燥缺参数化；
     波斯湾 modP ~475 vs obs ~175、撒哈拉西洋岸 391 vs 76、红海 454 vs 22）。单用
     Köppen r 会把这些真沙漠误判湿润、错误释放增温（格点级 −14°C）。AI 的分母 PET 随
     温度指数增长（Clausius-Clapeyron），27°C 下 PET ~1550 mm，P 过湿 3× 仍落在半干旱
     类——对模型降水误差鲁棒。
3. **高地豁免**（≥1500 m 不释放）。增量定义在海平面折算温度上、物理参照物是下沉支
   边界层，副热带边界层顶 ~850 hPa ≈ 1.5 km（标准大气）；更高地表与该层解耦（高原
   自身辐射平衡），且高地温度处理是独立登记项，门控不得暗中重调。

释放为**逐月均匀平移**（只作用月度序列；年温与 t_cold/t_hot 由终聚合
t_mean = ⟨t_monthly⟩ 重新导出——单一温度权威），季节振幅与暖冷半季月份排序不变。
单趟近似：Stage 2-3 消费的是释放前温度。

源码：`climate_physics.py` 纯函数 `dryness_offset_mm` / `dryness_threshold_mm` /
`potential_evapotranspiration_hamon` / `aridity_index_keep` / `subsidence_aridity_gate`
（`koppen_classify` 的 B 群阈值改调同一来源，单一事实源）；`climate_simulator.py`
Stage 1 存档 + Stage 3.5 释放。

参考：Hamon (1961) *Estimating potential evapotranspiration*, Proc. ASCE 87(HY3)
（公式形式另见 USGS HEC-HMS Hamon Method 文档：`ETo = c·(N/12)·ρ_sat`，c = 0.165 mm
per g/m³，与 29.8·N_h·e_s/T_K 恒等）；UNEP (1992) *World Atlas of Desertification*
（AI 分类）；Kottek et al. (2006) *Meteorologische Zeitschrift*（Köppen 阈值 offset）。

---

## 5. 海拔递减率

### 湿绝热递减率

$$T(h) = T_{surface} - \Gamma \times h$$

$\Gamma \approx 6.5$ °C/km（湿绝热递减率，地球平均）。

| 递减率类型 | 值 (°C/km) | 条件 |
|-----------|-----------|------|
| 干绝热 | 9.8 | 未饱和空气 |
| 湿绝热 | 4–7（典型 6.5） | 饱和空气（云内） |

### 温度依赖性

$$\Gamma(T) = \Gamma_{min} + (\Gamma_{max} - \Gamma_{min}) \cdot \sigma\!\left(\frac{T_{mid} - T}{T_{width}}\right)$$

暖（湿）极限 $\Gamma_{min} = 4.5$、冷（干）极限 $\Gamma_{max} = 6.5$ °C/km，logistic 过渡
$T_{mid} = 10$ °C、宽度 $T_{width} = 8$ °C，构造上有界于 $[\Gamma_{min}, \Gamma_{max}]$：

| T (°C) | 30 | 20 | 10 | 0 | −10 | −20 |
|--------|-----|-----|-----|-----|------|------|
| Γ (°C/km) | 4.65 | 4.95 | 5.5 | 6.05 | 6.35 | 6.45 |

暖空气含水汽多，凝结潜热减缓冷却 → 直减率更低。台站隐含有效地表递减率**按温度分裂而非
纬度**（2026-09-11 高地诊断，earth climate-dev）：热带高地 4.2–5.2（基多 4.5、库斯科 4.2、
亚的斯亚贝巴 4.4、阿尔蒂普拉诺 4.6–4.8），中高纬 ~6+。$\Gamma(T)$ 默认启用
（`variable_lapse_rate: true`），取代常数 6.5 与旧副热带硬纬度带（[15°, 35°] 边界在
青藏/安第斯/落基打出人工台阶线，且两个锚值 1.5/6.5 都与隐含值不符）。

### 对应源码

```python
dreamulator.engine.climate_physics.altitude_lapse_rate(temperature_c, elevation_m, lapse_rate_c_km)
dreamulator.engine.climate_physics.moist_lapse_rate(temperature_c)
```

---

## 6. 季节能量平衡模型

### 太阳赤纬

$$\delta = \arcsin(\sin\varepsilon \cdot \sin\nu)$$

$\varepsilon$ 为有效轴倾角，$\nu$ 为真近点角（圆轨道 $\nu = 2\pi d/P_{orb}$，偏心轨道加一阶
equation-of-center）。圆轨道下 $d=P/4$ 时 $\delta=+\varepsilon$（北半球夏至）。

### 日平均辐照

$$Q(\phi, \delta) = \frac{S_0}{\pi}\big[H_0 \sin\phi\sin\delta + \cos\phi\cos\delta\sin H_0\big]$$

日落时角 $H_0 = \arccos(-\tan\phi\tan\delta)$，极昼 $H_0=\pi$、极夜 $H_0=0$（Hartmann 2016 eq. 3.7）。

### 季节温度振幅（显式热输送）

季节振幅是季节 EBM（North & Coakley 1979；Budyko 1969）的周期解：

$$T_{amp} = \frac{\Delta Q_\omega(1-\alpha)}{\sqrt{B_{eff}^2 + (\omega C)^2}}$$

- $\Delta Q_\omega$：日平均辐照的年频率 Fourier 振幅（绝对量 W/m²）；
- $\omega = 2\pi/P_{orb}$：季节频率；
- $C$：下垫面热容量（J/m²/K，海陆差见下）；
- $B_{eff} = B + 6D$：**显式热输送的有效阻尼**——取季节信号主导的四极模 $n=2$，
  阻尼为 $B_{rad} + D\,n(n+1) = B + 6D$。这是与年平 1D EBM **同一个 D** 的显式经向
  热输送：中纬强涡旋阻尼不再被套用到极地，极地因此保留更大的季节振幅。

地球 $B_{eff} = 2 + 6\times0.35 = 4.1$ W/m²/K，极地季节振幅因此不被过度
压扁，夏季（t_hot）可以越过 10°C/0°C 线。

### 季节冰反照率反馈

季节反照率随月度温度阈值切换（固定点迭代 3 次）：

$$\alpha(T_{summer}) = \begin{cases} \alpha_{ice} & T_{summer} < T_{freeze}\\ \alpha_{land} & T_{summer} \ge T_{freeze} \end{cases}$$

- **副极地（Dfc，60°N）**：夏季融雪 → 反照率降 → 表面变暗 → 更暖；
- **冰盖（EF，80°N）**：夏季仍冻结 → 反照率维持高 → 反射太阳 → 仍冷。

这是区分 Dfc 与 EF 的本质（ice-albedo 双稳态）。不冻 cell 的季节振幅按
$(1-\alpha_{ice})/(1-\alpha_{land})$ 缩小。

### 光谱冰反照率（恒星光谱依赖）

冰/雪在可见光（λ ≲ 1.1 µm）高反照、近红外（λ > 1.1 µm）强吸收，所以有效冰反照率
取决于宿主恒星光谱（Shields et al. 2012, *Astrobiology* 12:1023）：太阳型星能量集中在
可见 → 高冰反照（雪 0.8、冰 0.5）；M 矮星能量集中在红外 → 低冰反照（雪 0.6→0.47、
冰 0.3→0.24），从而**抑制 M 矮星的冰反照率反馈**、拓宽宜居带。

$$α_{ice}(T_{eff}) = \frac{\int α(λ)\,B_λ(T_{eff})\,dλ}{\int B_λ(T_{eff})\,dλ}$$

本项目用**两段式简化**（非 Shields 逐字公式——原文用实测光谱反照率曲线 + 非普朗克
M 矮谱）：

$$α_{eff} = α_{vis}\,f_{vis} + α_{nir}\,(1-f_{vis})$$

- $α_{vis}$ = `ice_albedo_surface`（默认 0.7，太阳谱下雪/冰反照）；
- $α_{nir}$ = 0.2（近红外冰反照，代码 `_ICE_NIR_ALBEDO`）；
- $f_{vis}$ = 黑体谱 λ < 1.1 µm 能量占比（不完全普朗克积分 `_blackbody_fraction_below`）。

归一化使太阳（5772 K）精确返回 `ice_albedo_surface`（地球行为不变）：

| 恒星 | T_eff | α_ice_eff |
|------|:---:|:---:|
| 太阳 | 5772 K | 0.700 |
| 演示世界恒星（K6） | 4365 K | 0.605 |
| 3300 K 黑体 | 3300 K | 0.486 |

`stellar_temperature_k`（默认 5772）从天文层 `stellar_derived.yaml` 的 `computed_temperature`
注入，是推导量而非自由旋钮。源码 `climate_physics.spectral_ice_albedo`。

### 海陆热容量差（海洋性 vs 大陆性）

海洋混合层热容量大（$\rho_w c_p H_{ml} \approx 2\times10^8$ J/m²/K），陆地+大气
$\approx 2\times10^7$。热容量随距海岸距离指数插值（`seasonal_heat_capacity`，~500 km
e-folding）。这决定 C（海洋性）vs D（大陆性）分野——伦敦 Cfb vs 温尼伯 Dfb 相差 ~27°C。

### 有效热容量的周期标度（√P 穿透深度）

上表常数是**地球年标定值**——周期强迫下介质只在热穿透（皮肤）深度内储热：

$$\delta = \sqrt{2\kappa/\omega} \propto \sqrt{P_{orb}}$$

即短年世界的季节参与层更浅、有效热容量更小（Lohmann 2020 对海洋的标度分析
$h_T = \sqrt{k_v\,\Delta t}$，Eq. 21，并强调有效热容量「反映热量渗入介质的速率」、
是强迫周期的属性而非介质独有；$\delta=\sqrt{2\kappa/\omega}$ 是半无限固体周期导热的
经典结果，Carslaw & Jaeger / Turcotte & Schubert 教材）。大气柱份额 $C_{atm} =
c_p\,p_s/g \approx 1.02\times10^7$ J/m²/K（Lohmann 2020 同值）不随周期变化——大气
质量就在那里，穿透物理只作用于表面份额：

$$C(P) = C_{atm} + (C_{earth} - C_{atm})\cdot\sqrt{P/P_{earth}}$$

实现：`climate_seasonality.period_scaled_heat_capacity`（`seasonal_heat_capacity` 的
`orbital_period_days` 参数与湖容量 override 同走此函数）。地球（P = 365.25 d）精确
回退原值（ratio = 1）；演示世界短年（P ≈ 100 d）表面份额 ×√(100/365.25) ≈ 0.523 →
陆地 2×10⁷ → 1.5×10⁷、海洋 2×10⁸ → 1.1×10⁸（≈29 m 等效混合层），季节振幅放大。
认识论类别：近似推导（份额分解的大气项来自推导常数；表面项锚在地球站点振幅标定，
指数来自穿透物理；逐世界 $p_s/g$ 差异对集总常数二阶，取地球值）。

**同一比例的水平对应物（2026-09-30 第二臂）**：海洋影响的内陆 reach 也是周期
强迫的穿透深度——水平扩散皮肤深度 $\lambda = \sqrt{2K_h/\omega} \propto \sqrt{P}$。
两个 Earth 标定的空间尺度随 `seasonal_penetration_ratio(P)` 重标定：

- `seasonal_coastal_scale_km`（容量沿海混合 e 折，250 km）——季节机械的一部分；
- 月度 4.1-B 距平弛豫长度（`maritime_advection_scale_km` 1500 km 的**月度孪生**
  分支，演示世界 → 785 km）——周期机械；**年平孪生是稳态场，不缩**。

注意：地球 1500 km 是「平流（u·τ 气团尺度）+ 涡旋扩散」的复合标定，纯平流份额
不随周期变化——√P 形式只标度复合中频率依赖的部分（近似推导类，演示世界实测收口）。

### 内湖热容量（淡水湖，介于海陆之间）

大型内湖（里海/五大湖/程序化世界的内流海，`is_lake=True` 且 `water_class="ocean"`）
不是海洋混合层：它们是**大陆性水体**，表面温度与上空大陆空气平衡，且淡水在 0°C 封冻。
处理分两档（`climate_simulator.py` Stage 1）：

- **季节性冰湖**（年均陆地温度 T≥0）：表面温度取陆地 EBM 温度（而非开洋 SST 剖面），
  热容量 `seasonal_lake_heat_capacity = 4×10⁷` J/m²/K（≈ ρ_w·c_p·10 m 季节性温跃层，
  介于陆地 2×10⁷ 与海洋 2×10⁸ 之间），月度温度再钳制 ≥0°C（淡水冰点，物理常数非地球标定）。
  五大湖实测：冬季 0°C（观测 ~1°C）、夏季 ~19°C（观测 ~20°C）。
- **永久冰湖**（年均 T<0，如演示世界 78–80°N 内流海）：保留海冰面剖面（`_ocean_surface_temperature`
  的冰分支已正确），因为封冻湖表面即冰面。

### 方向性海洋调节（东西向海陆不对称，4.1-B）

季节 EBM 的辐射余弦在深内陆给出 ~2× 观测振幅（莫斯科冬 −25 vs 观测 −9），因为缺**东西向**
海洋调节——盛行西风把海洋的小振幅季节循环送进内陆。修法是**方向性海洋调节**，双孪生分工
（`maritime_advection_scale_km`）：**年平版**（Stage 1，带冰门）把陆地年温向上风向海洋 SST
弛豫，定年水平；**月度版**（`simulate_climate` Stage 2 后）为**距平式**——只把陆地季节距平
向上风向海洋的距平阻尼，年均水平严格不变（水平弛豫会与年平版双重计费）：

```
A_land[m] ← (1−w)·A_land[m] + w·A_ocean[m],   w = exp(−dist_upwind / L)
A[m] = t[m] − ⟨t⟩（季节距平；⟨⟩ = 年均，两条距平序列年均皆为零 ⇒ 保均值）
```

- `dist_upwind`：沿**物理风**（`east_north_basis` 约定，与前端 `wind_east_m_s` 一致；原始
  `hadley_cell_wind` 的 `east = north × r̂` 指向物理西，需翻转 east 分量）逆推的上风向离岸距离；
- L = 1500 km 海洋气团 e 折长度；
- **振幅阻尼自然涌现**：海洋季节距平远小于陆地（海洋热容量大），阻尼把陆地过负的冬距平与
  过正的夏距平同时压向海洋形状——冬暖、夏凉、年均不变；深内陆与高地过大的季节振幅同向受益。
- 遗留（§7 冬季季风）：annual 西风带把哈尔滨逆推到暖渤海 → 误暖 +12.5，真实冬季应由西伯利亚
  冷高压外流主导，待技术债 24 修方向。

### 对应源码

```python
dreamulator.engine.climate_seasonality.monthly_temperature(
    q_monthly, t_mean_c, heat_capacity, *, olr_b_wm2k, diffusion_wm2k,
    orbital_period_days, albedo, ice_albedo, ice_threshold_c, ice_albedo_feedback,
) -> np.ndarray  # (N, 12) 月度温度 °C

dreamulator.engine.climate_seasonality.compute_seasonal_climate(...)  # 高层入口
```

### 可调参数

| 参数 | 默认 | 含义 |
|------|------|------|
| `ebm_olr_b_wm2k` | 2.0 | 辐射阻尼 $B_{rad}$（W/m²/K，与年平 EBM 共用） |
| `ebm_diffusion_wm2k` | 0.35 | 经向扩散 $D$（与年平 EBM 共用） |
| `seasonal_land_heat_capacity` | 2.0e7 | 陆地+大气热容量 $C_{land}$（J/m²/K，**地球年标定值**——按世界年长 √P 自动重标定，见上节） |
| `seasonal_ocean_heat_capacity` | 2.0e8 | 海洋混合层热容量 $C_{ocean}$（J/m²/K，同上） |
| `seasonal_lake_heat_capacity` | 4.0e7 | 内湖季节性温跃层热容量 $C_{lake}$（J/m²/K，~10 m，同上） |
| `seasonal_coastal_scale_km` | 500.0 | 海洋调节 e-folding 长度（km，季节机械 → 随年长 √P 重标定） |
| `maritime_advection_scale_km` | 1500.0 | 方向性海洋调节 e-folding 长度（km，0 关闭；年平稳态版不缩，月度距平孪生随 √P） |
| `seasonal_ice_albedo` | true | 季节冰反照率反馈开关 |
| `ice_albedo_surface` | 0.7 | 雪/冰反照率（太阳谱下；其他恒星按 `spectral_ice_albedo` 光谱加权） |
| `seasonal_ice_threshold_c` | 0.0 | 夏季温度低于此值视为冻结（°C） |

---

## 7. 行星参数的影响

### 反照率

- 冰雪覆盖 → 高反照率（0.6–0.9）→ 更冷 → 更多冰雪（正反馈）
- 海洋 → 低反照率（0.06–0.10）→ 吸收更多热量
- 植被 → 中等反照率（0.15–0.25）

### 大气成分对温室效应的影响

| 气体 | 温室强度 | 地球分压 |
|------|---------|---------|
| H₂O | 强 | 可变（0–4%） |
| CO₂ | 中 | 0.04%（420 ppm） |
| CH₄ | 很强 | 1.9 ppm |
| N₂ / O₂ | 无 | 78% / 21% |

---

## 8. 降水与水循环

### 总体结构（质量守恒水汽收支，2026-09 完整形式）

降水是一个**质量守恒的柱水汽收支方程**（Held & Soden 2006 的 $P-E=-\nabla\cdot(W\vec u)$
在雨出参数化下的形式）。当前完整形式（CLIM-02 机制迁移后，实现细节见
`climate-pipeline.md` §7）：

$$\nabla\cdot\big((1-\varphi)\,W\vec u\big) + k_{rain}(\mathbf x)\,W - \nabla\cdot(\kappa\nabla W) = E$$

$$P = k_{rain}(\mathbf x)\,W + P_{oro} + P_{route}$$

各项含义：

- $W$：柱水汽（可降水量，mm），全球均 ~25 mm（Trenberth & Smith 2005）。
- $\vec u$：地表风（m/s）；$E$：蒸发源（mm/yr，海洋格能量限制、陆地格土壤桶）。
- $k_{rain}$：雨出率（1/yr），基底 $1/\tau$ 乘空间调制因子（风暴路径、SST 对流门、
  海岸辐合、向星对流锚等）；$\tau$ = 水汽驻留时间 ≈ 9 天（Trenberth 1998；
  van der Ent & Tuinenburg 2016 复核）。
- $\kappa$：湍流扩散 ≈ 1e6 m²/s（大气涡旋扩散率，展宽 ITCZ 到观测 ~10° 雨带，
  扩散长度 $\sqrt{\kappa\tau}\approx 900$ km）。
- $\varphi$：**地形凝结份额**——空气跨上坡边抬升 $\Delta z$ 冷却 $\Gamma\Delta z$，
  Clausius–Clapeyron 给出饱和比湿下降 $\varphi = 1-\exp(-\max(\Delta z - z_{LCL},0)/H_{cc})$，
  其中 $H_{cc} = R_v T^2/(L_v\Gamma) \approx 2.0$–$2.6$ km 为抬升干燥尺度
  （$R_v$ = 水汽气体常数 461 J/(kg·K)，$L_v$ = 凝结潜热 2.5×10⁶ J/kg，
  $\Gamma$ = 湿绝热直减率），$z_{LCL}\approx 800$ m 为抬升凝结高度偏移
  （未饱和气块在 LCL 之下不凝结，Smith 1979）。
- $P_{oro}$：迎风地形凝结雨 = 各上坡入流边上 $\varphi\cdot|c|\cdot W_{上游}$ 之和
  （$c$ 为边平流系数）；背风雨影由同一机制**涌现**（翻山气流已被削耗），
  无需独立参数化。
- $P_{route}$：冷阱路由雨——冷空气柱钳制在饱和值 $W_{sat}(T)$，被钳掉的雨出率
  $k(W-W_{sat})^+$ 沿入流边按通量份额路由回上风暖格（这部分水汽本就在上游暖区
  凝结）。

- **质量守恒由构造保证**：通量项的全局对消残差恰为 $\sum P_{oro}$，冷阱截断量
  经 $P_{route}$ 原额归还，故面积加权 $\sum A\,P = \sum A\,E$ 精确成立。唯一例外
  是收敛哨兵（$\alpha\,k_{rain}\,W_{sat}$ 逐格年降水帽，数值稳定化类，咬合时
  warning 并在构建账本中记账）。
- 离散：CVT 图上迎风有限体积（边平均风速保证成对边通量反对称）+ 图扩散，
  直接稀疏 LU 求解；地形衰减是边系数的乘法修正，保持线性。
- **ITCZ / 副热带干带从 $\nabla\cdot(W\vec u)$ 自然涌现**——辐合处 $W$ 高 → $P$ 高，无纬度硬编码。

### 海洋蒸发（水汽源，能量限制）

海洋蒸发是**能量限制**的（潜热通量不能超过可用净表面辐射），不是 C–C 饱和斜率：

```
evaporation = evaporation_base_mm × (1 + 0.03 × (SST − 15))   # mm/yr
```

- `evaporation_base_mm` 默认 1000（15 °C 洋面年蒸发），标定使全球洋均蒸发 ≈ 1143 mm/yr
  （Trenberth 2009 实测）。~3%/°C 是能量限制响应（Trenberth 2009；Held & Soden 2006），
  非饱和水汽压的 ~7%/°C。
**块体公式（已入库，暂未启用）**：上式只随温度变化，所以经向形状与观测相反——引擎给出赤道
附近最大且平坦，观测则在信风区最大（14°N 为 1821、16°S 为 1851 mm/yr）、赤道反而是低值
（1117），因为蒸发还取决于搅动边界层的风。湍流输送的标准写法是块体空气动力学公式：

$$E = \rho_{air}\, C_E\, |U|\,\bigl[q_{sat}(T_s) - \mathrm{RH}\cdot q_{sat}(T_s - \Delta T)\bigr]$$

- $C_E \approx 1.3\times10^{-3}$ 为水汽交换系数（道尔顿数，Large 与 Pond 1982；COARE 的中性值），
  与引擎动量阻力系数同量级；
- $\mathrm{RH} \approx 0.8$ 是洋面近地相对湿度，几乎处处如此（Peixoto 与 Oort 1992）；
- $\Delta T \approx 1.5$ K 为海气温差（空气比水面冷）。它不是可省的小项：湿度亏缺是两个饱和
  比湿之差，C–C 的陡度使 1.5 K 约相当于相对湿度亏缺那 20% 的三分之一，省掉它会损失四分之一的
  蒸发（实测洋均 865 对 640 mm/yr）。
- 静风下限 2 m/s 是数值稳定化：无风时蒸发由自由对流而非湍流输送进行，而 $|U|\to0$ 会给出零
  （Fairall 等 1996 的阵风速度同理）。

实现为 `bulk_ocean_evaporation`，带测试，但**产品仍用温度单变量式**：2026-11-03 实测表明，在
引擎自己的风下块体公式反而更差（全球型相关 0.33 对 0.80），因为模型风偏弱且形状相反（赤道偏强、
信风区偏弱）；在观测风下它在热带胜出（+0.35，而现行式为 −0.18，即与观测反相关）。所以顺序是
先修风、后启用，否则两个误差叠加。它在观测风下也只到观测洋均的 72%，差额来自均匀的海气温差
（西边界流上实为 3–5 K）与观测风的高度（σ=0.995 层接近 40 m 而非 10 m）。

- **陆地蒸散 = 土壤水桶**（Manabe 1969 单层桶，`soil_bucket_monthly`）：储量 $S$
  （mm，容量 $C$ = 根区有效持水量，默认 150 mm）逐月闭合
  $P_m = E_m + R_m + \Delta S$，其中 $E_m = \min(E^{pot}_m,\ S + P_m)$ 为实际蒸散
  （能量上限、水量约束），$R_m$ 为超过容量的溢流（径流/补给）。年度周期迭代至
  **周期稳态**（年末储量 = 年初，$\sum \Delta S = 0$，故年尺度 $\sum P = \sum E + \sum R$）。
  干湿季记忆由此涌现：湿季以潜在速率蒸散并充满储量，干季抽取储量维持蒸散。
  桶的强迫 $P_m$ 来自第一遍月解（该遍陆地 ET 用 Budyko 曲线
  $E = E_{pot}\cdot P/(E_{pot}+P)$ 估计），桶 ET 再驱动第二遍月解——截断两遍定点，
  残差打印在构建日志。Budyko 曲线（Budyko 1974）保留两个角色：年解的水分限制
  固定点、桶的初始化。陆地潜在蒸散率 = `_LAND_EVAPOTRANSPIRATION_FRACTION`
  （≈0.55，土壤/植被相对开阔水面的削减）× 能量限制速率。全球陆均蒸散实测
  ≈ 490 mm/yr（Trenberth 2009 水量收支）——桶方案下模型给出 ~500 mm/yr。

### 水汽输送（迎风平流 + 湍流扩散）

柱水汽 $W$ 在 CVT 图上沿风场迎风平流（`_solve_moisture_budget`），边平均风速保证守恒，
湍流扩散项展宽 ITCZ。传播距离由 $L = u\tau$ 随风速自适配（慢自转风强 → 水汽穿透更远），
分辨率无关（用 km 定义的物理量）。

### 地形降水与雨影（预算内通量凝结，2026-09 机制迁移）

地形雨与雨影是**同一个守恒机制的两面**：空气跨上坡边抬升时按 Clausius–Clapeyron
凝结（份额 $\varphi$，公式见「总体结构」），凝结部分在迎风格雨出为 $P_{oro}$；
翻过屏障的气流已被削耗，背风少雨**自然涌现**，无需独立的雨影参数化。早期的
「迎风加法雨 + 背风乘法雨影」两处后处理已退役——它们各自破坏水量守恒
（凭空加水 / 静默删水）。

### 其他调制与守卫（全部在预算内核或账本内）

- $k_{rain}$ 空间调制：斜压风暴路径增强、§5-α SST 对流门、§5-β 对流临界门
  （默认关）、海岸不对称辐合（切片 3）、向星对流锚（切片 4，潮汐锁定世界）——
  均为乘法调制，任意调制场下守恒保持。
- 收敛哨兵：逐格年降水帽 $\alpha\,k_{rain}\,W_{sat}(\max(T,0^\circ C))$（α=8，
  数值稳定化类），咬合时 warning + 账本记账。
- 详见 `climate-pipeline.md` §7。

### 对应源码

现行快速核心的降水与水汽预算位于 `frontend/src/climate-core/`（`orogenRain.ts` 等），Python 适配与导出位于 `src/dreamulator/map/fast_climate.py`；下列 `climate_simulator` 条目保留为归档实现的出处（见 `docs/design/archive/python-ebm.md`）。

```
# 现行快速核心：frontend/src/climate-core/ 与 src/dreamulator/map/fast_climate.py

# 归档实现（docs/design/archive/python-ebm.md）
dreamulator.map.climate_simulator._compute_precipitation_monthly_budget  # 月度预算编排 + 账本
dreamulator.map.climate_simulator._solve_moisture_budget                 # 守恒求解器（含 φ 衰减）
dreamulator.map.climate_simulator._apply_cold_trap                       # 饱和钳制 + 上风路由
dreamulator.map.climate_simulator._convergence_sentinel                  # 收敛哨兵
dreamulator.engine.climate_physics.cc_lift_drying_scale                  # H_cc 抬升干燥尺度
dreamulator.engine.climate_physics.soil_bucket_monthly                   # 土壤水桶（周期稳态）
dreamulator.engine.climate_physics.evaporation_rate                      # 能量限制蒸发（现行）
dreamulator.engine.climate_physics.bulk_ocean_evaporation                # 块体公式（暂未启用）
```

---

## 参考资料

- North, G.R., & Coakley, J.A. (1979). "Differences between seasonal and mean annual
  energy balance model calculations of climate and climate sensitivity." *J. Atmos. Sci.* 36, 1189.
- Budyko, M.I. (1969). "The effect of solar radiation variations on the climate of the Earth."
  *Tellus* 21, 611（线性 OLR $I = A + B T$ 的出处）.
- Manabe, S. (1969). "Climate and the ocean circulation: 1. The atmospheric
  circulation and the hydrology of the Earth's surface." *Mon. Wea. Rev.* 97,
  739–774（单层土壤水桶 $E = \min(E_{pot}, S+P)$ 的出处）.
- Kaspi, Y., & Showman, A.P. (2015). "Atmospheric dynamics of terrestrial exoplanets over a
  wide range of orbital and atmospheric parameters." *ApJ* 804:60（$\Delta T \propto \Omega^{0.3}$ 标度）.
- Shields, A.L., Bitz, C.M., Meadows, V.S., Joshi, M.M., & Robinson, T.D. (2012). "The effect of
  host star spectral energy distribution and ice-albedo feedback on the climate of extrasolar
  planets." *Astrobiology* 12:1023（M 矮星冰反照率抑制 + 雪 0.8→0.6 / 冰 0.5→0.3 锚点值）.
- Hartmann, D.L. (2016). *Global Physical Climatology* (2nd ed.). Elsevier. Eq. 3.7.
- Lohmann, G. (2020). "Temperatures from energy balance models: the effective heat capacity
  matters." *Earth Syst. Dynam.* 11:1195, doi:10.5194/esd-11-1195-2020（有效热容量随强迫
  周期变化——Eq. 21 穿透深度 $h_T=\sqrt{k_v\,\Delta t}$、大气柱参考值 $C_{pa}\approx
  1.02\times10^7$ J/m²/K 出处；√P 季节热容量标度的直接文献锚）.
- Pierrehumbert, R.T. (2010). *Principles of Planetary Climate*. Cambridge University Press.
- climlab: Rose, B.E.J. https://climlab.readthedocs.io/（`EBM` / `EBM_seasonal` 的对标实现）.
- [Energy Balance Model — Wikipedia](https://en.wikipedia.org/wiki/Energy_balance_model)
- [Climate Sensitivity — IPCC AR6](https://www.ipcc.ch/report/ar6/wg1/)

## 二维季节能量平衡

计算年度热量账时，时间周期内的净储热为零。将年度平均强迫写成 $F_0$，温度写成 $T_0$，线性长波斜率写成 $B$，线性方程的残差写成 $r_0$。在热力球面网格上对 $F_0-BT_0-r_0$ 作面积加权平均，便得到水平输运算子的全球净热汇。正值表示净带走热量。局地线性残差小表示数值解满足采用的方程，水平净热汇则检验该方程的全球输运是否守恒。诊断使用已经求解的三个保留谐波，取值在外层松弛和地理订正之前。 [季节能量账](../../../frontend/src/climate-core/seasonalEnergyBalance.ts) · [球面输运算子](../../../frontend/src/climate-core/sphericalHeat.ts)

自转原型另行提供逐格周期平均的吸收短波和出射长波。日均路线记录最后一轮反照率反馈实际采用的短波，并用松弛后、地理订正前的热力温度计算线性长波。显式日照路线记录辐射气柱实际计算的两项通量。比较时先对两项辐射分别作面积加权。日均路线两项辐射之差还包含水平输运的影响，周期闭合需查上面的输运账和线性残差。 [日均辐射诊断](../../../frontend/src/climate-core/orogenTemperature.ts) · [自转原型入口](../../../frontend/src/climate-core/fastRotationPrototype.ts)

在二维球面上，温度随纬度和经度变化。各格按海陆比例和结冰状态取有效面热容量 $C$。给定一个周期内的
太阳加热、反照率和海洋输热后，可以把强迫投影到年均、周年和半年三个分量。令 $n$ 为分量的阶数，
$\omega$ 为轨道角频率，则三个温度分量分别满足

$$
(B_n + \mathcal L + \mathcal U + \mathrm{i}n\omega C)\widehat T_n = \widehat F_n.
$$

$B_n$ 表示温度变化引起的单位面积热量损失。$\mathcal L$ 表示扩散造成的热量流出，$\mathcal U$
表示年均风沿上风方向输送温度造成的局地变化。非零频率的储热项使温度峰值晚于加热峰值，海洋的较大热容量也减小了振幅。
扩散在相邻格之间计算共享热通量，两个格子的热量变化相反。经度首尾相接，极点的经向热通量为零。求解时，
沿纬圈直接解相邻格之间的耦合并在粗网格上消除大尺度误差。[二维季节求解](../../../frontend/src/climate-core/seasonalEnergyBalance.ts)

以 World Orogen 为参照的温度核心用有限轮反馈更新积雪、海冰和海陆储热。雨量可估计云对短波吸收的影响，
湿地与开阔海面可增加热带季节温度的蒸发阻尼。月中的近地气温还受到高程、风输送的位温和冬季逆温影响。
这些闭合采用地球条件下的近似和经验参数，并在两个反馈阶段之间传递温度与积雪状态。[温度阶段](../../../frontend/src/climate-core/orogenTemperature.ts) · [North 与 Coakley，1979](https://faculty.washington.edu/battisti/589paleo2005/Papers/NorthCoakley.pdf) · [World Orogen 温度参考](https://github.com/raguilar011095/planet_heightmap_generation/blob/47edc28acc17719b6bed03e211d20eb87441c2be/v2/js/climate/temperature.js)

年均收支诊断在最后一轮固定强迫下记录吸收短波、海洋输热汇聚和季节风加热。扣除线性解的出射长波与水平净热汇后，余量应等于年均线性残差。季节风加热是各月风相对年均风的输运贡献，水平净热汇来自含年均风的求解算子。后者在球面积分下仍可能非零，因为上风方案搬运的是温度。能量平衡松弛和地理订正后的近地气温另外报告。近地温度的订正量不入辐射账，因为线性长波闭合的温度是求解器内部状态。 [年均账本实现](../../../frontend/src/climate-core/orogenTemperature.ts)

#### 季节海冰的潜热预算

快速气候用 $E=-\rho_i L_f h$ 表示每平方米海面的冰量。其中 $h$ 是按整个海面计的等效冰厚，$\rho_i L_f$ 是体积熔化潜热。覆盖率为 $c$ 时，覆冰区的实际厚度为 $h/c$。结冰时，开阔水面的等效热通量与经过冰层导热衰减的通量按面积合成。融冰时，只有覆冰区的等效热通量用于相变。每步用该热量更新 $E$ 和冰覆盖率，融尽时尚余的热量归于预先求得的海面热状态。

等效热通量由快核的海面平滑温度给出。结冰和融化系数沿用经验度日响应，换算成以 W/m² 计的热通量后再推进潜热。零度是该等效温度的经验分界。每轨道月积分两步。经过四个周期的预热后，取第五个周期的十二个月覆盖率。此方法适用于快速诊断，其结果受输入温度及度日系数的适用范围限制。 [预算实现](../../../frontend/src/climate-core/orogenIceBudget.ts) · [Eisenman 与 Wettlaufer，2009](https://doi.org/10.1073/pnas.0806887106)

移动日照原型在混合层冷却到海水冻结温度后，把继续损失的热量记入冰的潜热和近表层显热。暖季先融冰，冰融尽后剩余热量才继续升高海水温度。已有冰层的厚度决定当步表面至海水的导热系数，冰面因此可以比下方海水更冷，且能随昼夜较快变化。这是同一焓预算的不同状态。冻结阈值、体积熔化潜热和薄冰铺展尺度采用 EPS 的类地参数。原型在每步开始时读取冰的反照率，随后将同一步吸收的净热量全部计入焓。 [移动日照的海冰原型](../../../frontend/src/climate-core/rotationSeaIce.ts) · [EPS 冰热力实现](../../../frontend/src/eps/seaIce.ts) · [季节海冰的焓模型](https://doi.org/10.1073/pnas.0806887106)

移动日照的耦合周期沿用 EPS 的 9 m 海冰厚度上限，作为类地条件下的简化。限制厚度所需的融冰热量为 $\rho_i L_f \max(0,h-9\,\mathrm{m})$，以每平方米海面计。该热量由同相位尚有冻结余量的海域补偿，按海面积和距厚度上限的余量加权。限制冰厚时，地表的焓增量和补偿海域的失热进入同一账本。当全部海域均达到厚度上限且仍需补热时，原型会报告适用范围限制。周期求解同时核对首尾的焓和表面温度。 [逐相位海冰列](../../../frontend/src/climate-core/rotationPeriodicIce.ts) · [球面热量账](../../../frontend/src/climate-core/rotationClimatePrototype.ts)

可选的气柱湿度试算在解冻温区用开阔面积因子 $f(T_s)$ 的导数校正海面热量迭代。若本轮海洋蒸发潜热为 $E$，新增的线性热损失斜率为 $E f'(T_s)/f(T_s)$，并以本轮地温为线性化中心。额外项在求解达到该温度时相消，周期验算仍使用实际的蒸发和储热。在较松的冰面温度匹配下，薄冰列的热量漂移可能给出不一致的求根区间。若首轮匹配失败，冰列按地表热损失系数把通量精度换算为更细的冰面温度匹配精度，再计算区间。通过条件沿用同一套实际热量和温度残差。 [解冻面积导数](../../../frontend/src/climate-core/rotationMarineEvaporation.ts) · [周期求根](../../../frontend/src/climate-core/rotationPeriodicIce.ts)

非常长的单步可使牛顿迭代在冻融转折的两侧交替，难以缩小试算区间。原型保留已找到的两个残差异号端点，用二分完成单步地表通量求解，并用原残差门槛验收。单列焓预算与耦合水热预算仍分别核对。 [单步海冰通量求根](../../../frontend/src/climate-core/rotationPeriodicIce.ts)

固定日照的稳态试算把海面蒸发所用的开阔水面比例补为覆冰比例。海面在 271.35 K 以下全部计入冰面，达到 273.15 K 时全部计入开阔水面，中间用与蒸发一致的平滑函数过渡。辐射按陆地、开阔水面和冰面的面积分别求解，冰面的反照率随表面温度变化，光学参数与移动日照相同。这是面向类地海洋、固定照射和快速初建的稳态面积近似，冰层厚度和海洋流动仍需时变求解。 [开阔水面比例](../../../frontend/src/climate-core/rotationMarineEvaporation.ts) · [冰面反照率](../../../frontend/src/climate-core/rotationSeaIce.ts)

#### 开阔水面的不稳定浮力换热

水面比近地空气暖时，浮力形成的湍流可以增强换热。EPS 采用 Miller 等人的经验关系，把中性风剪交换速度 $v_n$ 和浮力项 $v_b$ 合成为 $v=(v_n^{1.25}+v_b^{1.25})^{0.8}$，其中 $v_b=0.0016max(0,Delta T_v)^{1/3}$。速度以 m/s 计，$Delta T_v$ 是海面比近地空气暖的虚温差，以 K 计。移动日照试验使用已有近地气温代理估算温差，沿用 7 m/s 的参考风速。向上新增感热为 $ho c_p A_w(v-v_n)max(0,T_s-T_a)$，其中 $A_w$ 是格内未结冰的水面比例。这笔热量从地表扣除并加到气柱。该候选尚在验收，关系中的经验系数及参考风速以类地海洋为适用背景。 [EPS 换热算子](../../../frontend/src/eps/stockBoundaryLayer.ts) · [移动日照的感热试验](../../../frontend/src/climate-core/rotationMarineEvaporation.ts)

#### 显式日照的近地空气诊断

显式日照原型同时输出地表温度和一种近地空气估计。它以中性湍流交换的接触空气温度为起点。当最低空气层的位温外推值高于地表温度时，再利用已求得的下行长波和稳定度估算当地薄灰层气温。灰层改变量的权重为 $1/\sqrt{1+(\omega\tau_{\mathrm{rad}})^2}$，其中 $\omega$ 是太阳日角频率，$\tau_{\mathrm{rad}}$ 是参考气柱的辐射响应时间。这样，固定日照时灰层可以充分调整，快速移动的昼夜中仍以原接触空气估计为主。灰层结果在周期水热求解之后计算，出射长波继续由同一个已求得的气柱给出。该估计用原生两米气温作比较，适用性受粗垂直网格、近地湍流和灰层假设限制。 [薄灰层实现](../../../frontend/src/climate-core/rotationStableBoundary.ts) · [显式气候诊断](../../../frontend/src/climate-core/rotationClimatePrototype.ts)

#### 按地表类型分离感热与蒸发潜热

两个热储层之间的合并交换系数由参考地表能量账给出，包含感热与潜热。在显式求解陆地储水和蒸发时，研究选项把合并系数的陆地份额乘以 $32/(32+38)$，再用实际蒸发计算潜热。两个参考通量以 W/m² 计，是现代地球陆地感热与潜热的估计。海洋沿用自身的分配。只做先验晴空辐射和云量估算时，继续用原交换系数维持完整的湍流通量。这个选项把地球平均通量分配用于粗格近似，仍需独立校验局地陆地蒸发、昼夜温差和不同自转条件下的收支。 [全球陆地能量账](https://epic.awi.de/37806/) · [热交换实现](../../../frontend/src/climate-core/rotationMarineEvaporation.ts) · [水热联算](../../../frontend/src/climate-core/rotationClimatePrototype.ts)

PlaSim 用最低大气层的温度向地面压力作干绝热外推，按地表与外推温度的差计算感热。移动昼夜原型的独立试验将陆地温差从 $T_s-T_{\mathrm{bulk}}$ 改为 $T_s-T_b\sigma_b^{-R_d/c_p}$，其中 $T_b$ 是五层气柱最低层温度，$\sigma_b$ 为该层压力除以地表气压。地表扣除的换热通量等量加到气柱。该对照沿用原交换系数，只检验换热温差的影响。粗气柱最低层的高度及热力状态和 PlaSim 的边界层有差异，因此还要核对地表换热系数、陆地水量和大气输热。 [PlaSim 感热交换](https://github.com/alphaparrot/ExoPlaSim/blob/5f8dff4aaa8d6cd8813e6e0cf21c49883cbfb7ff/exoplasim/plasim/src/fluxmod.f90#L483-L548) · [移动昼夜能量联算](../../../frontend/src/climate-core/rotationClimatePrototype.ts)

在低层位温研究选项下，还可按陆面体积理查森数调整感热系数。试验用最低层的压强高度、既有 7 m/s 参考风速与类地陆面粗糙度 2 m。稳定层抑制湍流，不稳定层增强湍流。这里的参考风来自类地交换配置，尚未由同步和不同自转率的原型风场推导。换热与温差在同一粗格内相乘，会漏掉格内风、温差和大气稳定度的相关变化。 [Louis 稳定度方案](https://doi.org/10.1007/BF00117978) · [EPS 陆面热交换](../../../frontend/src/eps/stockBoundaryLayer.ts) · [移动昼夜试验](../../../frontend/src/climate-core/rotationClimatePrototype.ts)

#### 二氧化碳分压与辐射强迫

快速核心接收 CO₂ 分压 `pco2Bar` 和行星总表压 `meanSeaLevelPressureHpa`。总表压须包含 CO₂。
这两个量采用干空气口径。换算成同一单位后，相除得到 CO₂ 摩尔分数。快速核心采用 Myhre 等人
从地球大气辐射传输计算拟合出的对数关系。快速核心将 362 ppm 定义为零强迫点，与用于
1981–2010 年观测评分的地球默认输入一致。

$$
C_{\mathrm{ppm}} = 10^6\frac{p_{\mathrm{CO_2}}}{p_{\mathrm{total}}},
\qquad \Delta F_{\mathrm{CO_2}}=5.35\ln\left(\frac{C_{\mathrm{ppm}}}{362}\right)\,\mathrm{W/m^2}.
$$

求解器将这项辐射强迫从线性出射长波的 203.3 W/m² 截距中扣除。CO₂ 从 362 ppm 加倍到 724 ppm 时，
同一温度下的有效散热减少约 3.71 W/m²。显式传入 362 ppm 或省略 CO₂ 输入均施加零强迫。诊断调用可以直接指定通量。
参考浓度和长波截距共同决定任意浓度下的散热。固定截距时，降低参考浓度会使同一浓度下的有效散热减少。
这个近似适用于近地球背景大气的浓度变化。压力在此用于换算摩尔分数，压强展宽、背景气体和重力引起的吸收变化
由更完整的辐射方案处理。零分压超出对数式的适用范围。[温室强迫实现](../../../frontend/src/climate-core/orogenGreenhouse.ts) · [现代地球设定](../../../data/worlds/earth/layers/geological/input/planets.yaml) · [Myhre 等，1998](https://doi.org/10.1029/98GL01908)

### 季节冰反照率反馈

季节反照率随月度温度阈值切换（固定点迭代 3 次）：

$$\alpha(T_{summer}) = \begin{cases} \alpha_{ice} & T_{summer} < T_{freeze}\\ \alpha_{land} & T_{summer} \ge T_{freeze} \end{cases}$$

- **副极地（Dfc，60°N）**：夏季融雪 → 反照率降 → 表面变暗 → 更暖；
- **冰盖（EF，80°N）**：夏季仍冻结 → 反照率维持高 → 反射太阳 → 仍冷。

这是区分 Dfc 与 EF 的本质（ice-albedo 双稳态）。不冻 cell 的季节振幅按
$(1-\alpha_{ice})/(1-\alpha_{land})$ 缩小。

### 光谱冰反照率（恒星光谱依赖）

冰/雪在可见光（λ ≲ 1.1 µm）高反照、近红外（λ > 1.1 µm）强吸收，所以有效冰反照率
取决于宿主恒星光谱（Shields et al. 2012, *Astrobiology* 12:1023）：太阳型星能量集中在
可见 → 高冰反照（雪 0.8、冰 0.5）；M 矮星能量集中在红外 → 低冰反照（雪 0.6→0.47、
冰 0.3→0.24），从而**抑制 M 矮星的冰反照率反馈**、拓宽宜居带。

$$α_{ice}(T_{eff}) = \frac{\int α(λ)\,B_λ(T_{eff})\,dλ}{\int B_λ(T_{eff})\,dλ}$$

本项目用**两段式简化**（非 Shields 逐字公式——原文用实测光谱反照率曲线 + 非普朗克
M 矮谱）：

$$α_{eff} = α_{vis}\,f_{vis} + α_{nir}\,(1-f_{vis})$$

- $α_{vis}$ = `ice_albedo_surface`（默认 0.7，太阳谱下雪/冰反照）；
- $α_{nir}$ = 0.2（近红外冰反照，代码 `_ICE_NIR_ALBEDO`）；
- $f_{vis}$ = 黑体谱 λ < 1.1 µm 能量占比（不完全普朗克积分 `_blackbody_fraction_below`）。

归一化使太阳（5772 K）精确返回 `ice_albedo_surface`（地球行为不变）：

| 恒星 | T_eff | α_ice_eff |
|------|:---:|:---:|
| 太阳 | 5772 K | 0.700 |
| 3930.8 K 黑体 | 3930.8 K | 0.563 |
| 3300 K 黑体 | 3300 K | 0.486 |

`stellar_temperature_k`（默认 5772）从天文层 `stellar_derived.yaml` 的 `computed_temperature`
注入，是推导量而非自由旋钮。源码 `climate_physics.spectral_ice_albedo`。

快速核心的 `stellarTemperatureK` 使用同一套 1.1 µm 分段和太阳谱归一化。它保留 5772 K 时
Orogen 的季节雪反照率 0.325，以及常年冰雪和海冰反照率 0.60。按演示世界恒星的 4365 K
光谱，两者分别为 0.303 和 0.525。温度求解用自己的雪冰覆盖率加权这些反照率，再计算吸收短波。
季节冰雪覆盖、基础纬度反照率和陆地云仍由快速核心的原有机制求得。这是地球标定的两段光学近似。
[快速核心冰雪反照率](../../../frontend/src/climate-core/orogenAlbedo.ts) · [ExoPlaSim 的双波段辐射](https://doi.org/10.1093/mnras/stac172)

### 开阔海面的光谱短波修正

分子散射截面近似随波长的四次方倒数变化。快核使用恒星的黑体光谱，在 0.316 至 100 微米之间积分光谱功率和散射截面，把 0.75 微米以下的功率作为发生分子散射的波段。有效散射厚度还随气柱质量 $p/g$ 变化。海洋日均反照率修正取当前恒星与太阳光谱的分子反射差，两边共用气柱质量、入射通量和太阳几何。 [ExoPlaSim 的两波段辐射](https://arxiv.org/abs/2107.07685) · [快核光谱积分](../../../frontend/src/climate-core/orogenOceanAlbedo.ts)

云遮蔽写作 $\exp(-\tau_c/\mu)$，其中 $\mu$ 为太阳天顶角余弦。等效云光学厚度 $\tau_c=0.265$ 来自固定海面、气压和云水的成对 T42 气柱回放，属于开阔海域的经验闭合。日均修正先按入射通量对各太阳角度加权，再乘网格中的开阔水面比例。该闭合保留两波段分子散射对恒星温度的响应，其云遮蔽幅度取决于标定时的云场。 [温度方程中的面积权重](../../../frontend/src/climate-core/orogenTemperature.ts)

### 低日照冰雪的近地逆温

日照很弱时，冰雪持续向天空散发长波。风弱且地面比上方冷时，稳定的空气抑制湍流回热，最贴近冰雪的空气可以冷很多。快核在最终 2 米气温中用雪面能量平衡估算这段降温。令 $T_a$ 为经高程订正的大尺度空气温度，$T_s$ 为雪面温度，求满足下式的降温 $Delta T=T_a-T_s\geq 0$。

$$
\varepsilon_s\sigma(T_s^4-\varepsilon_a T_a^4) =
S_{\rm abs} + (K_s+K_h)\Delta T.
$$

$S_{\rm abs}$ 是按快核的光谱雪冰反照率计算的吸收短波。陆地冰雪发射率 $\varepsilon_s$ 取 0.99。下行长波采用单一有效吸收系数，$\varepsilon_a=1-\exp(-\kappa p_s/g)$，其中 $p_s$ 是按高程估算的当地气压。$\kappa=9.3\times10^{-5}\ \mathrm{m^2/kg}$ 是用 Concordia 三个极夜月份的辐射和低层气温估计的平均值。它是干冷冰盖的近似，云和水汽变化较大时精度会降低。 [雪盖辐射与雪下传热](https://doi.org/10.5194/tc-16-2183-2022) · [Concordia 辐射资料](https://doi.org/10.1594/PANGAEA.935421) · [逆温层顶温度与向下长波](https://doi.org/10.1017/S0954102013000096)

雪下的等效导热系数 $K_s=\sqrt{kC\Omega/2}$ 来自均质雪层受周期温度扰动时的热响应。$k$ 取 0.25 W/(m·K)，体积热容量 $C$ 取 0.63 MJ/(m³·K)。用行星自转角速度 $\Omega$ 作为短时扰动的代理，并用 $T_a$ 作热交换参照。这一近似省去逐时雪温积分。$K_h$ 用近地风和 1 毫米雪面粗糙度计算中性湍流换热，再用非负的体积理查森数削弱回热。这里的理查森数衡量温差造成的稳定度相对于机械混合的强弱。求解用二分法，降温幅度乘冻结陆地比例、常年冰雪覆盖和低日照权重。薄层雪面降温用作 2 米气温订正。 [快核求解实现](../../../frontend/src/climate-core/orogenSnowInversion.ts) · [Louis 的稳定度方案](https://doi.org/10.1007/BF00117978) · [Dome C 的冬季逆温观测](https://doi.org/10.1002/qj.3450)

### 海陆热容量差（海洋性 vs 大陆性）

海洋混合层热容量大（$\rho_w c_p H_{ml} \approx 2\times10^8$ J/m²/K），陆地+大气
$\approx 2\times10^7$。热容量随距海岸距离指数插值（`seasonal_heat_capacity`，~500 km
e-folding）。这决定 C（海洋性）vs D（大陆性）分野——伦敦 Cfb vs 温尼伯 Dfb 相差 ~27°C。

### 有效热容量的周期标度（√P 穿透深度）

上表常数是**地球年标定值**——周期强迫下介质只在热穿透（皮肤）深度内储热：

$$\delta = \sqrt{2\kappa/\omega} \propto \sqrt{P_{orb}}$$

即短年世界的季节参与层更浅、有效热容量更小（Lohmann 2020 对海洋的标度分析
$h_T = \sqrt{k_v\,\Delta t}$，Eq. 21，并强调有效热容量「反映热量渗入介质的速率」、
是强迫周期的属性而非介质独有；$\delta=\sqrt{2\kappa/\omega}$ 是半无限固体周期导热的
经典结果，Carslaw & Jaeger / Turcotte & Schubert 教材）。大气柱份额 $C_{atm} =
c_p\,p_s/g \approx 1.02\times10^7$ J/m²/K（Lohmann 2020 同值）不随周期变化——大气
质量就在那里，穿透物理只作用于表面份额：

$$C(P) = C_{atm} + (C_{earth} - C_{atm})\cdot\sqrt{P/P_{earth}}$$

实现：`climate_seasonality.period_scaled_heat_capacity`（`seasonal_heat_capacity` 的
`orbital_period_days` 参数与湖容量 override 同走此函数）。地球（P = 365.25 d）精确
回退原值（ratio = 1）；演示世界短年（P ≈ 100 d）表面份额 ×√(100/365.25) ≈ 0.523 →
陆地 2×10⁷ → 1.5×10⁷、海洋 2×10⁸ → 1.1×10⁸（≈29 m 等效混合层），季节振幅放大。
认识论类别：近似推导（份额分解的大气项来自推导常数；表面项锚在地球站点振幅标定，
指数来自穿透物理；逐世界 $p_s/g$ 差异对集总常数二阶，取地球值）。

**同一比例的水平对应物（2026-09-30 第二臂）**：海洋影响的内陆 reach 也是周期
强迫的穿透深度——水平扩散皮肤深度 $\lambda = \sqrt{2K_h/\omega} \propto \sqrt{P}$。
两个 Earth 标定的空间尺度随 `seasonal_penetration_ratio(P)` 重标定：

- `seasonal_coastal_scale_km`（容量沿海混合 e 折，250 km）——季节机械的一部分；
- 月度 4.1-B 距平弛豫长度（`maritime_advection_scale_km` 1500 km 的**月度孪生**
  分支，演示世界为 785 km）——周期机械；**年平孪生是稳态场，不缩**。

注意：地球 1500 km 是「平流（u·τ 气团尺度）+ 涡旋扩散」的复合标定，纯平流份额
不随周期变化——√P 形式只标度复合中频率依赖的部分（近似推导类，演示世界实测收口）。

### 内湖热容量（淡水湖，介于海陆之间）

大型内湖（里海/五大湖/程序化世界的内流海，`is_lake=True` 且 `water_class="ocean"`）
不是海洋混合层：它们是**大陆性水体**，表面温度与上空大陆空气平衡，且淡水在 0°C 封冻。
处理分两档（`climate_simulator.py` Stage 1）：

- **季节性冰湖**（年均陆地温度 T≥0）：表面温度取陆地 EBM 温度（而非开洋 SST 剖面），
  热容量 `seasonal_lake_heat_capacity = 4×10⁷` J/m²/K（≈ ρ_w·c_p·10 m 季节性温跃层，
  介于陆地 2×10⁷ 与海洋 2×10⁸ 之间），月度温度再钳制 ≥0°C（淡水冰点，物理常数非地球标定）。
  五大湖实测：冬季 0°C（观测 ~1°C）、夏季 ~19°C（观测 ~20°C）。
- **永久冰湖**（年均 T<0，如演示世界 78–80°N 内流海）：保留海冰面剖面（`_ocean_surface_temperature`
  的冰分支已正确），因为封冻湖表面即冰面。

### 方向性海洋调节（东西向海陆不对称，4.1-B）

季节 EBM 的辐射余弦在深内陆给出 ~2× 观测振幅（莫斯科冬 −25 vs 观测 −9），因为缺**东西向**
海洋调节——盛行西风把海洋的小振幅季节循环送进内陆。修法是**方向性海洋调节**，双孪生分工
（`maritime_advection_scale_km`）：**年平版**（Stage 1，带冰门）把陆地年温向上风向海洋 SST
弛豫，定年水平；**月度版**（`simulate_climate` Stage 2 后）为**距平式**——只把陆地季节距平
向上风向海洋的距平阻尼，年均水平严格不变（水平弛豫会与年平版双重计费）：

```
A_land[m] ← (1−w)·A_land[m] + w·A_ocean[m],   w = exp(−dist_upwind / L)
A[m] = t[m] − ⟨t⟩（季节距平；⟨⟩ = 年均，两条距平序列年均皆为零 ⇒ 保均值）
```

- `dist_upwind`：沿**物理风**（`east_north_basis` 约定，与前端 `wind_east_m_s` 一致；原始
  `hadley_cell_wind` 的 `east = north × r̂` 指向物理西，需翻转 east 分量）逆推的上风向离岸距离；
- L = 1500 km 海洋气团 e 折长度；
- **振幅阻尼自然涌现**：海洋季节距平远小于陆地（海洋热容量大），阻尼把陆地过负的冬距平与
  过正的夏距平同时压向海洋形状——冬暖、夏凉、年均不变；深内陆与高地过大的季节振幅同向受益。
- 遗留（§7 冬季季风）：annual 西风带把哈尔滨逆推到暖渤海 → 误暖 +12.5，真实冬季应由西伯利亚
  冷高压外流主导，待技术债 24 修方向。

### 对应源码

```python
dreamulator.engine.climate_seasonality.monthly_temperature(
    q_monthly, t_mean_c, heat_capacity, *, olr_b_wm2k, diffusion_wm2k,
    orbital_period_days, albedo, ice_albedo, ice_threshold_c, ice_albedo_feedback,
) -> np.ndarray  # (N, 12) 月度温度 °C

dreamulator.engine.climate_seasonality.compute_seasonal_climate(...)  # 高层入口
```

### 可调参数

| 参数 | 默认 | 含义 |
|------|------|------|
| `ebm_olr_b_wm2k` | 2.0 | 辐射阻尼 $B_{rad}$（W/m²/K，与年平 EBM 共用） |
| `ebm_diffusion_wm2k` | 0.35 | 经向扩散 $D$（与年平 EBM 共用） |
| `seasonal_land_heat_capacity` | 2.0e7 | 陆地+大气热容量 $C_{land}$（J/m²/K，**地球年标定值**——按世界年长 √P 自动重标定，见上节） |
| `seasonal_ocean_heat_capacity` | 2.0e8 | 海洋混合层热容量 $C_{ocean}$（J/m²/K，同上） |
| `seasonal_lake_heat_capacity` | 4.0e7 | 内湖季节性温跃层热容量 $C_{lake}$（J/m²/K，~10 m，同上） |
| `seasonal_coastal_scale_km` | 500.0 | 海洋调节 e-folding 长度（km，季节机械 → 随年长 √P 重标定） |
| `maritime_advection_scale_km` | 1500.0 | 方向性海洋调节 e-folding 长度（km，0 关闭；年平稳态版不缩，月度距平孪生随 √P） |
| `seasonal_ice_albedo` | true | 季节冰反照率反馈开关 |
| `ice_albedo_surface` | 0.7 | 雪/冰反照率（太阳谱下；其他恒星按 `spectral_ice_albedo` 光谱加权） |
| `seasonal_ice_threshold_c` | 0.0 | 夏季温度低于此值视为冻结（°C） |

---
