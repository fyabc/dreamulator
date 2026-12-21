# 大气环流

dreamulator 风场的科学基础与实现映射：科里奥利参数、三胞环流、地转风与
热成风式的温度-气压耦合。本文最初为已归档 Python 气候模拟器的 Stage 2 反写
（2026-08），现行快速核心位于 `frontend/src/climate-core/` 与 `map/fast_climate.py`；
正文中的 `climate_simulator.py` 符号只记录历史出处（见 archive/python-ebm.md）。

## 1. 科里奥利参数

```
f = 2Ω sin(φ),   Ω = 2π / T_rot
```

源码：`climate_physics.py:coriolis_parameter()`——`rotation_period_days` 为参数，
异星自转周期直接进入 f（慢自转 → f 小 → 地转风弱、天气尺度大）。

## 2. 三胞环流（Hadley / Ferrel / Polar）

纬向平均经圈环流的地表风带：

| 胞 | 纬度带 | 地表风 | 实现峰值风速 |
|----|--------|--------|-------------|
| Hadley | 0–H | 信风（东风） | −5 m/s（赤道峰值，余弦剖面） |
| Ferrel | H–P | 西风带 | +8 m/s（胞中心峰值） |
| Polar | P–90 | 极地东风 | −3 m/s（极地峰值） |

地球默认 H=30°、P=60°。源码：`climate_physics.py:hadley_cell_wind()`，
边界已参数化（`hadley_extent_deg` / `polar_cell_start_deg`，3A.3a）。

**经向风**（`hadley_cell_wind` 的另一输出，驱动 ITCZ 辐合与洋流风应力旋度）：
Hadley 胞地表支流向赤道，峰值经向风 M = 1.5 m/s（地球参考，随 Ω^(-1/3) 标度）。
近赤道用**软肩部**剖面 `u = M·sin(πt)·(s + (1−s)·sin(πt))`（t=|lat|/h，s=0.2），
赤道斜率降到 s·π（纯正弦为 π）——把 ITCZ 辐合带加宽，避免有限体积散度在
51 km 网格上把赤道风反转放大 ~100× 成单 cell 尖峰（ITCZ 偏强）。

**慢自转标度**：Held–Hou 理论给出 Hadley 胞宽度
φ_H ∝ (gHΔθ/Ω²a²)^{1/2}——Ω 减半 → φ_H 显著加宽。演示世界（Ω=0.31 Ω⊕）
用 H=90°、P=90°（单圈，抵极）。当前实现把边界当方案常数；严格做法是按 Ω 动态计算
（roadmap 3A.3a 中期项；现状与后续见 `climate-pipeline.md` §13 已知局限）。

## 3. 地转风（概念保留，引擎已移除独立地转风分量）

大尺度水平风近似满足科氏力与气压梯度力平衡：

```
u_g = −(1/ρf) ∂p/∂y,   v_g = (1/ρf) ∂p/∂x
```

地转平衡仍是理解风场的概念框架（`climate_simulator.py:_geostrophic_wind()`
实现 `v_g = r̂×∇p/(fρ)`，作为参考实现保留），但**年均背景风场已不再叠加独立的
地转风分量**（2026-09 移除），原因有两个，都源于「模型没有动力学的副热带高压」：

1. **地形噪声**：`pressure_from_temperature()` 的地表气压含 `P₀·exp(−h/H)` 气压项，
   在山地边缘产生巨梯度（5 km 高原 ≈ 500 hPa 落差），`r̂×∇p/(fρ)` 把它放大成
   大陆上 ~30 m/s 的散乱风，淹没相干的三胞西风。
2. **热成风方向反号**：改用位温 θ 的海平面气压（去除地形）后，θ 场是赤道单调热低压，
   梯度处处指向极地 → 地转风在**所有纬度都是东风**，在中纬抵消 Ferrel 西风。

因此大尺度风场 = **纯三圈环流**（`hadley_cell_wind`，信风/西风/极地东风完整自洽），
季风的季节海陆反转由月度季风异常单独承担。若未来引入动力学副热带高压，可恢复
地转风分量。

## 4. 气压场（温度→气压）

静压公式 + 热低压修正（热低压项用**位温 θ**，捕获抬升热源）：

```
P(h) = P₀ exp(−h/H),  H ≈ 8500 m × (9.81/g)      # 标高随重力缩放
θ = T + Γ_d·z,  Γ_d = g/c_p                       # 位温（干绝热递减率，推导量）
P ← P − 20 hPa × norm(θ)                          # 暖位温→低压
```

高原地表冷但气柱暖（抬升热源，青藏高原/安第斯/埃塞俄比亚），用位温 θ 才能把高原
正确判为热低压——地表 T 会误读成冷异常（符号反）。
源码：`climate_physics.py:pressure_from_temperature()`。这是"温度场驱动风场"的
耦合点——也是 EBM（见 `energy_balance.md`）与环流的接口。

### 显式日照的边界层风压

快速气候的显式日照方案用边界层温度估算海平面气压。给定共同的边界层顶参考高度，静力方程给出的底部气压与 `exp(g H / (R T))` 成正比。这里 `T` 是近地空气绝对温度，`g` 是重力加速度，`R` 是干空气气体常数。厚度 `H` 取平均气柱最底层的静力厚度。暖气柱在参考高度以下所需的压差更小。程序把气压的面积加权均值约束到输入的参考海平面气压。共同的参考高度加顶压是一种闭合假设，估算的是显式冷暖分布对应的气压信号。

风由水平气压梯度、科里奥利力和二次阻力的稳态平衡诊断。阻力加速度为 `C_D |u| u / H`，`C_D` 是按海陆面积混合的经验阻力系数。自转越慢，风越接近沿压降流动。近地风和风应力驱动的海流作为气候诊断，暂未耦合回显式路线的水热求解。 [实现](../../../frontend/src/climate-core/rotationClimatology.ts)

## 4.5 季风边界层风

海陆**季节**热力对比产生的气压异常 ΔP 驱动边界层风（`engine/monsoon_circulation.py`）。
右手 ENU 基底下科氏加速度为 −f k̂×v（北半球 f>0 时偏向运动方向右侧），稳态平衡：

```
0 = G − f k̂×v − k_d·v ,   G = −∇(ΔP)/ρ

v_e = (k_d·G_e + f·G_n) / (k_d² + f²)
v_n = (k_d·G_n − f·G_e) / (k_d² + f²)
```

- f→0（赤道）：`v = G/k_d`，直接下坡流——跨赤道季风气流（索马里急流型）；
- k_d→0：地转平衡，沿等压线，北半球低压在风向左侧（Buys-Ballot）；
- 有摩擦时风向斜穿等压线指向低压：北半球热低压得到气旋式（逆时针）流入——
  南亚夏季风西南气流的动力学来源。

**拖曳系数** `k_d = C_D·|U|/h_BL`（代码按地表类型区分，`_DRAG_RATE_S` / `_DRAG_RATE_LAND_S`）：
- 开阔水面 / 光滑地表：C_D ≈ 1.3e-3 → k_d ≈ 1e-5 s⁻¹；
- 粗糙植被（密林）：C_D ≈ 0.03 → k_d ≈ 2e-4 s⁻¹。

**标定锚点（区域风速，独立于端到端气候验收）**：

| 区域 | 观测地表风 | 季风异常风目标 |
|------|-----------|---------------|
| 亚马逊（密林） | 1–2 m/s（全年） | ~1 m/s |
| 索马里急流（洋面） | ~18 m/s（850 hPa） | ~10 m/s |

参考：巴西地表风 1980–2014（地面站+再分析，亚马逊年均 1–2 m/s）；
Masiwal & Dixit (JAS 80(3)) 索马里急流 850 hPa 月均最大 ~18 m/s。

> 教训（2026-08-30）：f→0 退化项本身没错（正确生成 ~10 m/s 索马里急流），但若 k_d
> 全网格统一用开阔水面的 1e-5，会把亚马逊（密林、应高拖曳）的温和 ΔP 放大成 ~20 m/s
> 假强风 → 干季水汽被抽干、亚马逊 Af→Aw。修法 = k_d 按地表类型区分。

## 4.6 跨赤道季风西风带

三胞环流的纬向风在 Hadley 带内是**对称东风**（`hadley_cell_wind` 只依赖 |φ−ITCZ|），
缺了季风的标志性特征：跨赤道低层流（冬季半球 → 夏季半球 ITCZ）一旦越过赤道，
受科氏力偏转成**西风**——索马里急流 / 几内亚西风带。`cross_equatorial_monsoon_wind()`
在跨赤道带内**只替换背景纬向风**为该西风（保留背景经向辐合结构）：

```
u_scale = ε_u · Ω a · sin(φ_itcz_max)      # 西风（科氏偏转）
```

- `Ω a` = 赤道自转线速度（角动量标度），`sin(φ_itcz_max)` = ITCZ 最大迁移的正弦
- **ITCZ 迁移阻尼的年长标度**（2026-10）：ITCZ 跟随太阳下点（Hartmann 2016 Ch.7），
  地球观测振幅比 ±14°/±23.4° ≈ 0.6 为拟合聚合值；其他年长按一阶低通重标度
  `damping(T) = 0.6·g(T)/g(365.25 d)`、`g=1/√(1+(2πτ/T)²)`、τ_itcz=20 d（热带
  辐合带有效热惯性，GCM 交叉验证：ExoPlaSim 演示世界 aquaplanet 99.7 d 年实测
  雨带迁移 11.1° 峰峰 ≈ 公式 ±5.9°）。迁移还须体现在**背景风场的经向季移**
  上（`meridional_shift_sample`），否则月度水汽预算的辐合带静止、雨带不迁移
  （太阳加热强度），`ε_u ≈ 0.015` = 边界层摩擦衰减（物理常数，共享所有世界——
  慢自转/小倾角世界自动得弱西风）；
- 幅度只依赖 ITCZ 最大迁移纬度（非局地纬度），钟形 `g = sin(π·|φ|/|φ_itcz|)`
  （赤道 0 → 峰值 → ITCZ 0）。这是对子项 1 `u = f·v_n/k_d` 的**量级替换**——后者随局地
  f 增长，一旦季风槽北移就会过强 ~6×。

符号在两半球恒为西风，赤道与跨赤道带之外为零——不动信风与中纬 Ferrel（技术债 24「扫掠
雨带」否证来自移动整个环流，这里是局部反转）。

**标定锚点**：几内亚湾 / 印度 7 月地表西风 ~+2 m/s（NCEP sig995；δMCD/δTH 分解
`diagnose_moisture_decomp.py` 结论 ② 的直接修复）。跨赤道西风随 ITCZ 逐月迁移，作为
`wind_monthly` 的季节支——年平 `wind` 是逐月风矢量平均导出的「平均西风」（「逐月为主、
年平为导出量」契约，B0b）。

**已否证方向（防重试，2026-09-14）**：跨赤道流的**经向支**（v 指向 ITCZ）与**季风槽
北移**（陆地温度峰值判据）——v 向北缺「ITCZ 北侧向南」的辐合结构导致几内亚辐散，
季风槽用温度峰值无法区分湿润对流 vs 干热沙漠（撒哈拉误判北移）；两者属「稳态耦合」
大工程（`climate-steady-coupling.md`），函数 `monsoon_trough_latitude()` 保留供未来参考。
恒河/华南的西南/东南风供给缺口因此仍开放（归 LLJ 子项 3 + ④ 反气旋）。

## 5. 已知简化（与真实大气的差距）

- 纬向平均：无瞬变涡动（天气系统）、无急流核心结构；
- 无 ITCZ 的动力位置求解（ITCZ 降水见 `precipitation` 规划文档）；
- 季风边界层风是单层（无垂直结构），k_d 按地表类型二分（水面/植被，§4.5）；
- 跨赤道西风已补方向（§4.6），但低空急流（LLJ）垂直结构仍未解析——水汽通量的
  850 hPa/地面 ~1.8× 量级缺口是单层风的已知残留（δMCD/δTH 结论 ③，D/F 子项 3）；
- 垂直结构单层——递减率与稳定度处理见 `energy_balance.md` §海拔。

## 6. 与引擎的对应关系

| 知识 | 引擎函数 | 状态 |
|------|---------|------|
| f = 2Ωsinφ | `climate_physics.py:coriolis_parameter()` | ✅ |
| 三胞纬向风 | `climate_physics.py:hadley_cell_wind()` | ✅（边界参数化） |
| 地转风 | `climate_simulator.py:_geostrophic_wind()` | 参考实现（未接管线，见 §3） |
| 温度→气压 | `climate_physics.py:pressure_from_temperature()` | ✅（位温 θ） |
| 季风边界层风 | `engine/monsoon_circulation.py:monsoon_boundary_layer_wind()` | ✅（f→0 退化 + 边界层平衡，k_d 按地表区分） |
| 跨赤道季风西风带 | `engine/monsoon_circulation.py:cross_equatorial_monsoon_wind()` | ✅（ε·Ωa·sin(φ_itcz_max)，随 ITCZ 逐月） |
| Hadley 宽度 Ω 标度 | 3A.3a 中期 | 📋 |
| 瞬变涡动 / 急流 | 长期愿景（简化 GCM） | ❌ |

## 7. 慢自转与环流胞数转换

### 7.1 文献综述

**Kaspi & Showman (2015)**（*ApJ* 804:60，[arXiv:1407.6349](https://arxiv.org/abs/1407.6349)）用理想化湿润 GCM
（T42 分辨率、slab ocean、Betts-Miller 对流）扫描 Ω = 1/16 ∼ 8 Ω⊕，结论：

- **环流体制由 Rossby 数 Ro = U/(ΩL) 控制**。Ro ≪ 1 = 旋转主导（地球，多胞）；Ro ≳ 1 = 平流主导（慢自转，单胞）
- **Ferrel 胞出现阈值**：Ω > **1/4 Ω⊕**。低于此值 Ferrel 消失，环流退化为单一 Hadley 胞达极地
- **涡动 vs 平均流热输运转换**：0.2 Ω⊕（Fig. 8b）。低于此值涡动输运"变号"——平流（Hadley）完全主导
- **急流数目 ∝ Ω**：快自转 → 多急流；慢自转 → 单一副热带急流 + 赤道超旋转（Venus/Titan 型）

**实验室验证**（Sukhanovskii et al. 2023, *GApFD*）：浅层旋转流体实验中三胞结构
仅在有限参数范围内存在。

### 7.2 质量流函数（Kaspi & Showman Fig. 5）

| Ω (×Ω⊕) | 总流函数 (10¹¹ kg/s) | 体制 |
|-----------|---------------------|------|
| 1/16 | 8.7 | 单胞 Hadley |
| 1/8 | 5.1 | 过渡 |
| **1/4** | **4.2** | **Ferrel 刚出现** |
| 1/2 | 3.0 | 弱 Ferrel |
| **1** | **1.9** | **地球：完整三胞** |
| 2 | 1.2 | 多窄胞 |

> **注意**：流函数值大 = Hadley 强，不代表 Ferrel 强。实际上慢自转行星 Hadley 宽且强，
> 处理更多总质量；Ferrel 是叠加其上的弱涡动驱动分量。

### 7.3 dreamulator 中的应用

**演示世界**：Ω ≈ 0.32 Ω⊕（恒星自转周期 3.14 天，潮汐锁定于一颗气态巨行星）。
专用 GCM（ExoPlaSim T21，2026-10 路线 1 定标轮）给出 Hadley 外缘 **52.6°**
（pCO2 450–1500 ppm 四臂同值）——引擎取 `hadley_extent_deg=52`、
`polar_cell_start_deg=52`（`terrain_config.yaml`）：**宽 Hadley + 高纬浅极地胞
的两圈体制，无组织化 Ferrel 胞**。

| 指标 | 地球 | 演示世界 | 说明 |
|------|------|--------|------|
| Ω | 1 Ω⊕ | 0.32 Ω⊕ | 潮汐锁定于巨行星 |
| Hadley 边界 | 30° | 52°（GCM 定标） | 慢自转宽 Hadley |
| Ferrel / 极地胞 | 有（30°–90°） | 仅浅极地胞（52°–90°），无 Ferrel | 两圈体制 |
| 温度剖面 | 扩散 EBM | 扩散 EBM（D ∝ P_rot^0.3 自动 Ω 标度） | 同一闭合分支 |

**结论**：演示世界是宽 Hadley 两圈体制，经向热输送仍以翻转环流（MOC）为主导、
涡旋输送弱（§7.6）；温度闭合走扩散 EBM 分支（与地球同一套代码，Ω 标度自动）。
Held–Hou (1980) 四次方剖面 T(φ)=T_mean+ΔT·(1/5−sin⁴φ) 仅在
`hadley_extent_deg=90` 的单圈闭合分支使用（演示世界已切换出去，分支保留给
真正的抵极单圈世界）。

### 7.4 罗斯贝变形半径

**罗斯贝变形半径** L_d 是旋转层结流体中重力波与科里奥利力平衡的特征长度：

```
L_d = N · H / f
```

其中 N 为 Brunt–Väisälä 频率（~0.01 s⁻¹），H 为大气标高（~8 km），
f = 2Ω sin(φ) 为科里奥利参数。

L_d 决定了大气的"记忆长度"——小于 L_d 的结构受重力波调控，大于 L_d 的结构受
行星旋转调控。在 dreamulator 中，L_d 控制以下**临界纬度依赖性**：

| 应用 | 标度 | 说明 |
|------|------|------|
| **副热带干燥带宽** (σ) | ∝ 1/sin(H) | H = Hadley 边界纬度。低纬 H 小 → sin(H)小 → L_d 大 → 干燥带宽；极地 L_d 小 → 窄 |
| 涡动尺度 | ∝ L_d | 天气系统中急流/气旋的特征宽度 |
| 急流间距 | ∝ L_d | 快自转行星多急流（窄 L_d → 多波数） |
| 洋流西边界层宽度 | ∝ L_d^(1/2) | Stommel 边界层理论 |

**dreamulator 应用**：`climate_simulator.py` Step 6 的 Gaussian subtropical
suppression 宽度 σ = 2.5° / sin(H)。地球（H=30°）→ σ=5°；演示世界（H=52°，
GCM 定标）→ σ≈3.2°。

**参考资料**：
- Vallis, G.K. (2017). *Atmospheric and Oceanic Fluid Dynamics*, ch. 5.
- Chelton, D.B. et al. (1998). "Geographical variability of the first
  baroclinic Rossby radius of deformation." *J. Phys. Oceanogr.* 28.

### 7.5 代码中的简化

当前 `climate_physics.py:hadley_cell_wind()` 对所有三胞统一施加
Ω^(-1/3) 风速标度（Hill et al. 2019），Ferrel 西风峰值 = 8.0 × ω_scale m/s。
这对 Ferrel 是过高估计（慢自转时涡动应减弱而非增强）。
**已知局限**：roadmap 3A.3a 中期计划细化 Ferrel/polar 强度标度。

### 7.6 宽 Hadley（慢自转）体制下的涡旋活动

「宽 Hadley/单圈 = 没有涡旋」是不成立的过度简化。慢自转 GCM 的一致结论是：
瞬变涡旋随 Ω 降低而减弱，但不消失；定常涡旋（驻波）的比重上升。
Gnanaraj et al. (2025) 的水行星旋转速率扫描显示，慢自转端 Hadley 胞扩张、
对流层变干，但斜压涡旋热通量依然可测；Hermosilla Canobra (2026) 用 Isca
模型扫到 0.083 Ω⊕，发现涡旋驱动的经向输送效率低于直接平流但仍非零；
Showman & Kaspi (2010) 的潮汐锁定水行星里，定常涡旋主导角动量输送并塑造
降水分布。

对引擎的含义（2026-08-29 落地，技术债 20 ⑥；2026-09-16 E 包升级）：斜压雨出带的
位置不取环流胞边界（单圈时退化为零宽），而是从纬向平均温度的经向梯度推导——Eady
不稳定性跟随 ∇T，带中心取 |dT/dφ| 峰值、σ 取半峰全宽/2.355（`_baroclinic_band`）。
幅度基准 2026-09-16 起改为**模型自身场的赤道-极差**（第三返回值；取代 config/auto
`lat_gradient` 双轨）。**E1 涡旋热输送参数化**（2026-09-16）：Kaspi & Showman 2015
Fig 8b 原文读数——涡旋极向热输送对 Ω **非单调**（峰在 Ω≈Ω⊕，快转端涡旋尺度变小、
慢转端斜压性变弱两端都衰落）；Ω=1 处涡旋/大气总输送份额 = 3.4/4.9 ≈ 0.69，慢支
演示世界点（Ω=0.318）比值 ≈ 0.5 → α = ln0.5/ln0.318 ≈ 0.6。引擎以
`D_eddy = 0.69·D_land·min(1,Ω)^0.6` 在 Held-Hou 剖面上做 Legendre 模态弛豫
（`apply_eddy_relaxation`，与 EBM 同算子）。交叉佐证：斜压 onset 超临界性
a/L_R（演示世界 2.4 vs 地球 7.8，onset 在 1–2）独立给出「刚好激活但很弱」。

**ITCZ 宽度 vs Ω 的方向（Faulk et al. 2017 原文细读，2026-09-16 裁决）**：自转
变慢 → 收敛带**变宽**（原文 "As rotation slows and the convergence zone widens"）；
体制转换在 Ω/Ω⊕ ≤ 1/8（冬半球胞两极贯通、上升带变宽）；演示世界（0.318）在阈值
之上，属「窄上升」体制、ITCZ 被钉在 ≤60–70°。据此「慢自转 ITCZ 收窄」方向**已否证**
（曾记于 proposal §7，方向记反）；低倾角慢自转世界的宽 Af 带（无副热带下沉干带 +
无干季）是正当物理。另：该文 solstice 冬胞在 Ω ≤ 1/8 才全球化——慢自转宽胞的
文献上限，与 ExoPlaSim PoC 在演示世界（0.318）观测到的全球单胞（质量流函数全
半球同号）之间存在倾角依赖（9° 弱季节 forcing 更接近年均对称解）。

### 7.7 两层 Gill 型定常波响应（④ v2 的动力学母本）

**Matsuno-Gill 结构**（Gill 1980）：定常线性浅水系统对局地加热的响应 = 赤道俘获
波族的叠加——加热以东沿赤道的阻尼 Kelvin 尾（e 折尺度 ~c_g/γ 量级）、以西两半球
成对的 Rossby 涡旋（高层反气旋、低层气旋，旋转方向两半球相反）、纬圈平均的
Walker 型翻转（上升限于加热区、补偿下沉在其周围）。赤道俘获尺度 L_R = √(c_g/β)
（c_g = 60 m/s 时 ≈ 14.6°），随 Ω^(-1/2) 加宽——慢自转世界波导更宽。

**Lee-Wang-Mapes 2009 两模态模型**（J. Climate 22:272，④ v2 实现母本）：两层
（250/750 mb）定常线性原始方程，变量分解为正压（层平均）与斜压（层差/2）模态。
关键结构性质：

1. **静止基本态下正压方程严格解耦**（剪切相互作用源 ψF ≡ 0）——模型退化为纯
   Matsuno-Gill（其 Case-1）。这是「不需基本态风场」的架构性优点：斜压响应直接
   由加热解出，基本态保真度不构成瓶颈（论文并指出斜压响应基本不受背景流影响）。
2. **斜压→正压激发只能经垂直背景风剪切**（纯正压背景同样解耦——其 Case-2）；
   剪切激发的正压信号只在正压西风背景下传向高纬（teleconnection）。
3. **WTG 热力学闭合**（其 eq 17）：γφ̂ + c²_g∇²χ̂ = −ΛQ̇（略去水平温度平流 →
   正压位势不出现，方程组以四个标量场封闭：ψ, ψ̂, χ̂, φ̂）。
4. 参数（论文 §3）：c_g=60 m/s（Kleeman 1989/Zebiak 1986 惯例）、γ=(2d)⁻¹（Gill
   1980）、r₁=(10d)⁻¹、r₀=(20d)⁻¹、A₀=A₁=1e6 m²/s。

**Rodwell-Hoskins 机制链**（R&H 1996 QJRMS 122:1385 / 2001 J. Climate 14:3192）：
季风潜热加热 → Gill 型响应 → 加热**西侧** Rossby 波列与中纬西风交互 → 沿等熵面
下沉 → 绝热增温减湿 → 副热带反气旋/沙漠维持（东地中海-撒哈拉-中东被印度季风
部分维持——「沙漠与季风是同一枚硬币的两面」）。线性模型中该下沉舌表现为加热
西侧离赤道的 ω 正距平（离赤道源 + 现实急流基本态下：撒哈拉 +3.5e-3、中东
+5.2e-3 Pa/s，源区 −3e-2）。S&H 1988 的对应表述：20°N/110°E 季风加热可激发横跨
北半球的定常 Rossby 波。**适用边界**：Kelvin 波东传支同样重要（北美副高自亚洲
季风、南大西洋副高自南美季风的东传维持，R&H 2001）；纯线性斜压模型在中纬的
斜压分量欠准（论文自述），方向性诊断（下沉/上升）比幅度可靠。

**球面适用性**（Shamir & Gerber 2023, JFM 964:A32）：β 平面近似只在快自转准确
（重力波在一个自转周期内只走球面直径的一小部分）；慢自转（金星/泰坦/慢转系外
行星）必须球面处理。地球管线在球面纬向网格上直接离散（非 β 平面截断），对
演示世界（Ω=0.318）自然成立——实测赤道俘获宽度按 Ω^(-1/2) 加宽（52°→80° 1/e 宽）。

引擎实现（2026-09-17，`map/stationary_wave_two_level.py`）：zonal 平均基本态 →
算子与经度无关 → 经度 rFFT 后按 wavenumber k 块对角（交织排列 + 带状求解器，
0.16 s/月）；消费取中层 w = −p_m∇²χ̂/(ρ_m·g) 作陆地降水效率门。标定轮发现
**强迫自引用**阻塞（模型沙漠湿偏差加热淹没 R&H 下沉），详 proposal §2。

## 参考资料

- Held, I.M., & Hou, A.Y. (1980). "Nonlinear axially symmetric circulations." *JAS 37*.
- Hartmann, D.L. (2016). *Global Physical Climatology* (2nd ed.), ch. 4–7.
- Vallis, G.K. (2017). *Atmospheric and Oceanic Fluid Dynamics*, ch. 12.
- Gill, A.E. (1980). "Some simple solutions for heat-induced tropical circulation."
  *QJRMS 106*:447–462.
- Lee, S.-K., Wang, C., & Mapes, B.E. (2009). "A simple atmospheric model of the local
  and teleconnection responses to tropical heating anomalies." *J. Climate 22*:272–284,
  doi:10.1175/2008JCLI2303.1.
- Rodwell, M.J., & Hoskins, B.J. (1996). "Monsoons and the dynamics of deserts."
  *QJRMS 122*:1385–1404; (2001). "Subtropical anticyclones and summer monsoons."
  *J. Climate 14*:3192–3211.
- Sardeshmukh, P.D., & Hoskins, B.J. (1988). "The generation of global rotational flow
  by steady idealized tropical divergence." *JAS 45*:1228–1252.
- Shamir, O., Garfinkel, C.I., Gerber, E.P., & Paldor, N. (2023). "The Matsuno–Gill
  model on the sphere." *JFM 964*:A32.
- Kaspi, Y., & Showman, A.P. (2015). "Atmospheric dynamics of terrestrial exoplanets
  over a wide range of orbital and atmospheric parameters." *ApJ* 804:60.
  [arXiv:1407.6349](https://arxiv.org/abs/1407.6349).
- Hill, S.A., Bordoni, S., & Mitchell, J.L. (2019). "Constraints from invariant
  subtropical vertical velocities on the scalings of Hadley cell strength and
  downdraft width with rotation rate." *J. Atmos. Sci.* 76.
- Sukhanovskii, A., Popova, E., & Vasiliev, A. (2023). "A shallow layer laboratory
  model of large-scale atmospheric circulation." *GApFD* 117.
- Gnanaraj, C., et al. (2025). "The impact of the rotation rate on an aquaplanet's
  radiant energy budget." *Weather Clim. Dynam.* 6, 489–509.
- Showman, A.P., & Kaspi, Y. (2010). "Atmospheric dynamics of Earth-like tidally
  locked aquaplanets." *JAMES* 2.
- Hermosilla Canobra, S. (2026). "Circulation and cloud-cover fingerprints in
  aquaplanet atmospheres." Utrecht University MSc thesis.
- Faulk, S., Mitchell, J., & Bordoni, S. (2017). "Effects of Rotation Rate and
  Seasonal Forcing on the ITCZ Extent in Planetary Atmospheres." *JAS 74*,
  665–678. [AMS](https://journals.ametsoc.org/view/journals/atsc/74/3/jas-d-16-0014.1.xml).
- Masiwal, R., & Dixit, V. (2023). "Explaining dynamics and rapid onset of the Somali
  jet through its kinetic energy budget." *J. Atmos. Sci.* 80(3).
- 巴西地表风特征（1980–2014，地面站 + 再分析）：亚马逊盆地年均地表风 1–2 m/s，
  为全球最弱地表风区之一（季风异常风标定锚点，§4.5）。
