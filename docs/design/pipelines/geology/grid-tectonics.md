# 网格板块、地理锚定与构造演化

本页展开[地质管线](geological-pipeline.md)的第 4 至 6 节，沿用章节号，便于查找参数。
显式演化及 `cortial2019` 使用网格板块路径。`material` 快速模式的自动拼接和地理锚定另见
[连续构造地貌](tectonic-landforms.md)。两条路径都向球面质心沃罗诺伊网格（CVT）写入模拟所需的字段，
但不能从一个格子的边界标签推回所有连续接触段。

## 4. 构造板块剖分

### 4.1 种子选取

在 CVT 网格上选取 ~20 个种子节点作为板块核心（`select_plate_seeds`，
`plate_generator.py`）：**变密度 Poisson-disc 采样**——每个候选种子抽取一个
log-uniform 尺度因子（~0.45–2.2）缩放自己的最小间距（基础间距 = 平均间距的
~0.3×），间距不足的候选被拒绝。大因子种子把邻居推远 → 大板块；小因子允许密集
堆叠 → 小板块。这样得到的板块大小分布**右偏**（少数大板块 + 一批小板块），接近
地球的幂律板块大小分布，优于均匀 Poisson-disc 的近等尺寸。

> **参考 Cortial 2019 §3**: 论文使用球面 Voronoi cell 作为板块，通过向测地距离
> 添加噪声来产生不规则的板块形状（`geodetic distance + noise warp`）。我们的
> Cortial 2019 Voronoi 剖分（§4.2）实现了类似的不规则性，且更容易控制板块大小分布。

板块种子目前只由该采样自动生成（无手动种子配置）；控制「哪里是陆」的正道是
地理锚定（§4.4 的 geography.yaml / 锚定灰度图）。

### 4.2 球面 Voronoi 剖分（Cortial 2019）

`voronoi_partition_warped` 从多个种子同时运行 Dijkstra 搜索。进入某格的成本由空间代价场与板块生长速度决定。
因此最少跳数不一定对应最小代价，结果也不保证是凸多边形。地理锚定见第 4.4 节。
构造时间步重新分区时，`tectonic_simulator.py` 保留板块权重，并在裂解、清理时更新，
以免每次都从无权质心出发而逐步抹平大小差异。算法背景见[Cortial 等人的球面板块模型](../../../knowledge/geology/cortial_2019_notes.md)。

#### 4.2.1 一次性板块名单（`plate_area_power_law > 0`）

Poisson-disc + 等面积 Voronoi 得到的板块大小分布偏窄，小板块也接近各向同性的多边形。
启用幂律分布时，程序按目标面积一次生成整个板块名单：

- **目标面积**服从归一化的 rank-size 幂律 `area_i ∝ i^-exponent`（Earth 的 PB2002 约 0.9），
  再乘一层对数正态散布（`plate_area_scatter`），使板块大小不是排名的确定性函数；
- **递归大圆切割**（BSP）：把目标列表按面积和配平成两组，用一条过当前区域质心的随机大圆把
  区域切成两块，切点按两组的面积比例分配，递归到每组只剩一块板。每块板都是凸球面多边形，
  面积与目标误差在格点量化以内；
- **小板块切条带**（目标面积 < `plate_sliver_max_area`，默认 0.8%，最多 `plate_max_slivers`
  块）：这些小板块先从原叶并入邻居，再从大板块边缘沿一条**连续的**边界段切出条带。条带用
  单种子 Dijkstra 生长，只允许在本段的连续边界上延伸，进入内侧格点的代价随深度增加；目标
  宽度由面积与 `plate_sliver_max_aspect`（默认 4）反推，并限制从种子出发的跳数，避免生成
  几千公里长的细带。切完检查大板块是否仍连通，若会被切断则换下一段边界。
- **形状保持**：quick 档在 roster 生成后跳过最终“从质心重做 Voronoi”的 warp，否则条带和
  凹形会被磨成紧凑凸块；evolving 档仍保留 warp，因为演化过程本身就会重剖分。

名单生成后还有一个**面积下限合并**（`plate_min_area`，模板 0.25%）：面积低于阈值的碎片
并入“共享边界足够多、当前面积最小”的邻居，把碎片分散开，避免同一大板块沿边界累积成细长
复合体；反复执行直到没有低于阈值的板块。Earth 参数下 110 个目标名单会先留下约
76 块，按 0.25% 合并后得到约 56 块，与 PB2002 的 52 块接近；合并会略微抬高最大板块比例
（约 24%）和边界段中位长度（约 3,500 km），属于“少板块、长边界”的取舍。

可选的**跨边界小楔**（`plate_wedge_max_segment_km > 0`）会在长边界的段中点切出一个小型横跨板块，
把一条长接触打断成两段；实测它增加了板块对数量，边界段中位反而略升（200k：56 主板块 + 24 楔
得到 80 块、段中位 4,141 km，而 110 板块名单为 76 块、2,727 km），所以默认关闭，保留为工具。

实现：`plate_generator.py::generate_plate_roster`、`_carve_small_plate_slivers`、`_carve_boundary_wedges`；
缓存指纹包含 `plate_area_power_law`、`plate_area_scatter`、`plate_sliver_max_area`、
`plate_weight_exponent`。

### 4.3 地壳类型分配

每个 cell 的地壳类型（大陆/大洋）通过 **5-octave 分形布朗运动（fBm）** 在板块内分配。
这替代了早期设计中按板块整体分配的方法，实现了更真实的大陆形状。

**算法**：

1. 每个板块获得大陆比例 f ∈ [`continental_fraction_min`, `continental_fraction_max`]（默认 0.25–0.65）；开启运动学推断时用 §4.3.1 的推断值
2. 对板块内所有 cell，使用 3D simplex noise（OpenSimplex）在 cell 的球面坐标 (x, y, z) 上采样
3. 5-octave fBm 叠加：`noise = Σ amplitude_k · noise3(x · f_k, y · f_k, z · f_k)`
   - persistence = 0.5（1/f 振幅衰减）
   - lacunarity = 2.5（频率倍增系数）
   - base_freq ∝ 1 / N_cells^0.15（自动适配板块大小）
4. 归一化后施加纬度偏差：`noise -= 0.3 · |lat| / 90°`（赤道偏向大陆）
5. 按 noise 值降序排列，前 f×100% 的 cell 标记为 continental，其余为 oceanic

**分形海岸线原理**：

fBm 具有 1/f 功率谱（Mandelbrot 1967），因此 noise 等值面——即大陆/大洋
边界——在所有可分辨尺度上表现出统计自相似性。随着 CVT 分辨率提高（更多 cell），
海岸线自动呈现更多细节，无需额外参数调整。

> **参考文献**：
> * Mandelbrot, B.B. (1967). "How Long Is the Coast of Britain? Statistical
>   Self-Similarity and Fractional Dimension." *Science*, 156(3775), 636–638.
> * Musgrave, F.K. et al. (1989). "The synthesis and rendering of eroded
>   fractal terrains." *SIGGRAPH '89*.

**可选的全局克拉通场（`continent_seeding_enabled`，引擎与 earthlike 模板均默认关闭）**。逐板块独立选格会让
相邻板块的陆壳斑块互不相关，默认参数下形成二十多个 >100 万 km² 的陆块。打开该选项后，
整个网格改用一张连续场打分：按球面最远点选 `continent_count` 个种子（默认 6），每个种子
带一个对数均匀的尺寸因子 `continent_size_variety`（默认 0.4），得分是种子距离项、
5-octave fBm 与纬度项的组合，`continent_seed_weight`（默认 0.6）控制种子距离项的权重；
`continent_coast_warp`（默认 0）再给种子距离项叠加一层高频 fBm，把光滑的种子等值线打碎成
分形海岸，而大陆内部与大陆数基本不变；`continent_coast_warp_freq`（默认 4）控制这层噪声
的频率，16 左右更接近海湾与岬角的尺度。全局取前 `continental_fraction` 比例的格为陆壳。种子是初始克拉通核，不是静态陆地掩膜，
板块边界仍可穿过大陆内部。该选项关闭时保持上面的逐板块算法。

#### 4.3.1 运动学地壳推断（`crust_kinematic_inference`）

该模式从板块几何与欧拉极推断地壳类型。推断用与最终欧拉极同源的
相干速度场（球谐极向场 + 环向对流胞），先拟合每个板块未施加陆壳减速的刚体旋转，再按同一套边界
判据统计其周界的汇聚/离散/转换边比例。每个板块得到一个"偏洋壳"分数：

`q = 0.6·ln(v/v̄) + 0.8·(f_div − f_conv) + ε`，ε ~ N(0, 0.35)

- 快的板块偏洋壳：陆壳有浮力根、拖慢板块，只有大洋岩石圈能维持高速（slab pull）。
- 周界以离散边缘为主的板块偏洋壳：拉张边界正在生成年轻洋壳。
- 周界以汇聚边缘为主的慢板块偏陆壳：碰撞带堆积陆壳。
- 随机项保证板块之间仍有变化，不把速度当成唯一决定因素。

把 q 标准化后得到 `z`，板块陆壳比例取 `f_p = target · exp(−k·z)`（`crust_kinematic_exponent`
默认 0.8），再按面积加权归一化，使所有板块的平均陆壳比例仍等于世界抽出的目标值；单块板块的
比例可低到接近全洋壳或高到接近全陆壳。这是观测拟合闭合（认识论类别：观测拟合），不是第一
性定律；文献没有"板块速度 → 陆壳比例"的唯一关系。

推断出的比例有两种用法。逐板块分配时直接作为该板块的 f。全局克拉通场开启时，种子只落在
`f_p > 0.12` 的板块上（不在快速洋壳板块上生成大陆核），种子尺寸乘 `0.5 + f_p`，整个场的
阈值仍用推断出的世界目标比例，因此大陆数、大陆大小与运动学一致，同时保留连续场的海岸形状。

推断用的 `omega_fit` 会传给 `assign_euler_poles` 复用，两步使用同一组对流谐波：
地壳与板块速度来自同一个速度场，二者的关系是自洽的。

程序化管线里 `crust_type` 只保留 continental/oceanic 二分，不产生 `transitional`：
地质上的过渡地壳由厚度与成分定义，不能用近海平面的高程代替。海陆与浅深由
`water_class` 与 `elevation` 表达，`transitional` 仅作为真实地球 CRUST1.0 导入的
合法取值保留。这样「land 但 oceanic」只剩火山岛与岛弧，本就应是洋壳。

### 4.4 地理锚定（geography.yaml）

两种板块算法共用地理规格。下文的板块种子、逐格切分和重锚定只适用于网格路径。
`material` 在[球面地体](tectonic-landforms.md#陆壳面积和陆缘形状)上按面积切分陆壳，不按模拟格重写归属。

默认的地壳分配（§4.3）是**纯程序化**的——大陆落在哪里完全由纬度偏好 + fBm
噪声决定，作者无法控制。对于想要固定海陆格局的世界（如演示世界），世界构建者往往已经在
设定文档里写死了海陆格局（哪个大陆在哪、多大的洋），需要让引擎**按设定生成**。

**业界先例**：Gleba 支持"自定义陆块概率图导入"来引导大陆生成；Azgaar 用
heightmap 模板/手绘高度图控制陆地。Dreamulator 的等价物是**机器可读的地理规格
→ 逐 cell 陆地偏置场 → 全局阈值**，实现在 `src/dreamulator/map/geography.py`。

#### 规格文件

`data/worlds/<world>/layers/geological/input/geography.yaml`（可选；缺省时管线
行为与 §4.3 完全一致）。由 `GeologicalEngine._load_config` 经
`load_geography_spec()` 载入并挂到 `config.geography`。

```yaml
version: 1
land_fraction_target: 0.28      # 缺省则用 config.target_land_fraction
hemisphere_land_bias: 0.10      # >0 北半球偏陆（按 sin(lat) 平滑加权）
reapply_after_tectonics: true   # 构造演化后重新锚定（见下）
features:
  - name: 中央大陆
    lon: -90.0
    lat: 0.0
    radius_deg: 35.0            # 圆半径；拉长特征 = 半短轴（半宽）
    strength: 0.85              # + 陆地 … − 海洋；|strength|>1 用于"切开"大陆
    elongation: 1.6             # 半长轴/半短轴（≥1，1=圆）
    bearing_deg: 0.0            # 半长轴朝向（0=北，90=东）
    noise_amplitude: 0.8        # 可选：边界粗糙化强度（0=光滑椭圆；见「陆地偏置场」）
    elevation_target_m: -120.0  # 可选：高程钉扎（相对校准海面 0 m；负=水深）
    pin_strength: 1.0           # 可选：钉扎信任度 0–1（核提供空间软边）
```

**`overlays`：地形微调层**：feature 列表分两层——`features:` 是主特征
（大陆、裂谷海、海峡），参与板块阶段（板块种子 `select_geography_seeds` / 地壳切分
`apply_geography_crust` / 海岸代价 / 构造后重锚定），编辑它们使 plates/tectonics
阶段缓存指纹失效 → **板块全球重生成**（新洋中脊/海岸——与改动处无关的远端地形剧变），
是"改世界"级操作；`overlays:` 是地形微调层（海岸粗化、群岛噪声、局部刻海/补陆），
只对地形合成可见（`all_features` 全量叠加），不进板块阶段、不进 plates/tectonics
指纹（`GeographySpec.plate_view()` / `plates_fingerprint()`，plates/tectonics 用
plate 视图 hash、terrain 保持全文件 hash）——编辑它们保持板块缓存命中、改动保持局部。
水量校准（`_apply_sea_level_calibration`）对 overlay 覆盖格**盲解**（`overlay_cell_mask`，
~86% 半径无噪声核盘，>40% 覆盖回退全局）：overlay 的增陆/刻海成为局部偏离，不拖动
全球海平面/海岸线；全球陆地比例随 overlay 净贡献漂移（局部编辑语义）。
编写规则平实说明在 `geography.yaml` 文件头部。

**地物形状**：每个 feature 与 overlay 是椭圆（中心、半径、拉长率、朝向）或多边形（`polygon`，[经度, 纬度] 点列，
大圆连边，`geography._polygon_kernel`）。多边形的核函数在轮廓外与轮廓上为 0，进入内部 `edge_deg` 后余弦升到 1；
内外判定在以顶点质心为切点的心射切面投影上用射线法（大圆边在该投影里是直线），距离是到闭合轮廓的角距离。`noise_amplitude` 把带符号距离平移最多
`noise_amplitude · edge_deg`。补丁尺度噪声的特征半径取 `size_deg`（椭圆的半短轴，或多边形质心到顶点的平均距离）。

**overlay 陆壳碎片**：正 overlay 代表陆壳碎片。偏置到海拔是 ±0.5
的双模门（`_apply_base_override`），+850 m 的大陆基准只给陆壳，洋壳格随后被年龄-深度覆写回 −3 到 −5 km，所以
正 overlay 在 terrain 合成开头把它的足迹 restamp 为陆壳（`_restamp_overlay_microcontinents`），这些格保留大陆
基准、跳过年龄-深度、接收全部程序化纹理。足迹是 overlay 核函数 > 0.05 的范围（`_overlay_claims`），半径按补丁
尺度的 fBm（基础波数 4/半径）乘以 1 ± `noise_amplitude`（轮廓起伏幅度，上限 0.9），所以碎片边缘——陆壳与
洋壳的台阶，也就是陆架坡折与外缘海岸——是不规则的，不是名义椭圆；起伏有上限，远处噪声离群点不会声明
单格碎陆。足迹与 strength 无关。负 overlay 不 restamp（刻海走 −0.5 门，陆壳在水下即陆间海）。overlay 与主
特征冲突时 overlay 优先（restamp 在 `_relabel_leaked_crust` 之后）。认识论：近似推导（真实碎片是减薄陆壳）。
控海峡与陆桥高度用 elevation pin。

**overlay 群岛切割（strength = 陆地占比）**：`_apply_overlay_archipelago_texture` 在全部后处理与海平面末次
微调之后、地理钉扎之前，在最终地表上处理每个正 overlay：碎片足迹内，补丁尺度 fBm（单个倍频，基础波数 3/半径，
岛约为半径的三分之一，在 54 km 格子上有数格大）最低 `1 − strength` 分位的格成为海峡，其余保持原高程，补丁内的
陆地占比因此精确等于 strength（0.3–0.6 群岛，1.0 实心碎片，大于 1 按 1）。海峡深度按到最近岛屿的图距离（格心距岸
约半个格距）给出：岛边为岸线深度 3 m，一个被动陆缘陆架宽度（88 km）内加深到 `shelf_break_depth_m`，再经一个陆架
宽度平滑加深到碎片块体之间的盆地深度 1000 m（拉薄陆壳碎片上的盆地与海槽约 0.5–1.5 km，如西兰洲）；fBm 低于切割
水平的程度把距离伸缩 0.5–1.5 倍，海峡中轴比两侧深。碎片外侧一个陆架宽度内、比坡折浅的洋壳格（未切割时绕高台
铺下的陆架，末次微调会让它露出成环）也按同一剖面处理。原本更深的格保持原深度。切割自实际海面量起，后续阶段
不会把海峡抬回水面。校准不看 overlay 足迹，切割成为局部偏差。编写规则平实说明在 `geography.yaml` 文件头部。

**陆壳划分中的洋壳斑点**：陆壳划分取带噪声得分的前 `target_land_fraction` 个格，噪声会在大陆内部留下零星的
洋壳格；它们拿洋壳基准，后续又被抬到海平面附近，成为大陆内部圆形的小洼地与小湖。`compute_geography_land_mask`
切完阈值后由 `_fill_oceanic_specks` 填补：不是世界大洋、不超过 20 格（约 6 万 km²，最小的残留洋盆量级）、且去噪后的
偏置场处处不低于 −0.3（不是作者画的海）的洋壳连通块改为陆壳。更大的封闭洋壳块视为盆地（与外海隔断的裂谷海、
深内陆盆地）保留。划分在板块阶段与构造演化后的重新锚定共用，所以板块、构造演化与地形看到同一份地壳；改动它
会让板块格局整体重新实现。

**壳声明与噪声**：feature-kernel 噪声把 kernel 实际半径放大到
(1+A)× 半长轴（A=4 → 5×），因此**阈值型壳决策必须吃无噪声场**——overlay 微陆块
restamp（`_restamp_overlay_microcontinents`）的轮廓起伏有 0.9 的上限；
不设上限时远处噪声尖峰会过门变成散碎单格陆（全球群岛杂讯，实测踩坑）。features 的壳
分位数（`compute_geography_land_mask`）仍吃带噪声场：分位数自适应 + 全局排名 +
`_relabel_leaked_crust` 清理，离群效应表现为特征外围的岛链纹理（现状保留；
改无噪声场试过、海岸形态劣化已回滚）。有机海岸线形态同时来自 fBm 分数混合与
terrain 阶段的带噪声场（base override/uplift damping/边界效应），噪声的纹理
使命不变。

#### 陆地偏置场

对每个 cell（单位球面坐标 **p**），把各 feature 的贡献叠加成偏置场
`field ∈ [-1, 1]`（正=陆地、负=海洋）：

1. 计算到 feature 中心 **c** 的大圆距 `d = arccos(p·c)`。
2. **圆/极点特征**：`q = d / radius`。
3. **拉长特征**（裂谷海、地峡）：在中心切平面内把偏移分解为沿半长轴分量
   `along` 与垂直分量 `across`，取椭圆度量
   `q = √((along/a)² + (across/b)²)`（`a = radius·elongation`、`b = radius`）。
   注意：切平面投影在**对跖点**会退化（偏移→0 → q→0，产生假性满强度），
   因此先令 `d > a` 的 cell 直接为 0——这同时排除了对跖点。
4. 核函数为余弦钟形（边缘 C¹ 连续）：`kernel(q) = 0.5(1 + cos(πq))`（q<1），
   否则 0。贡献 = `strength · kernel`。
5. 叠加全部 feature，再加 `hemisphere_land_bias · sin(lat)`，clamp 到 [-1, 1]。

**边界粗糙化**（`noise_amplitude > 0`）：`_feature_kernel` 把归一化距离缩放为
`q / (1 + noise_amplitude·noise)`，其中 `noise` 是逐 cell 的确定性 fBm
（seed 派生自 `config.seed`，octaves=5、lacunarity=2.5、persistence=0.5、
base_freq=15）——有效半径随噪声在 ±`noise_amplitude` 内扰动，椭圆/裂谷边缘变成
分形海岸线而非规整形状（proposal §4）。`noise_amplitude` 上限 3.0，但取值需 < 1
（避免 `1 + noise_amplitude·noise` 触及零除）。

#### 地壳赋值（全局阈值）

有 spec 时，`apply_geography_crust()` 用**全局阈值**替代 §4.3 的"每板块随机
比例"：

```
score = anchor_weight · field + (1 − anchor_weight) · fBm
```

`anchor_weight`（网格板块默认 0.6）混合锚定场与 fBm 纹理；
fBm 的 seed = `config.seed + 500`（确定性）。按 score 降序取前
`land_fraction_target × N` 个 cell 为 continental，其余 oceanic。这样：

- 命名大陆（正场强）稳定落在锚点；命名大洋（负场）被压到阈值以下。
- fBm 让海岸线保持分形、让弱场区（如前导点山系）叠加噪声产生复杂地形。
- 目标比例按格数确定全局排序的初始陆壳选取数量。

全局排序选取的是陆壳分配的初始数量。随后 `_fill_oceanic_specks` 填入大陆内部的小洋壳斑块，
`apply_geography_crust` 对非豁免板块按 `crust_plate_floor` 补足陆壳比例；
均值地理偏置低于 −0.3 的板块属于明确大洋，豁免这项下限。补入格按同一评分排序选取。
这两步可以增加陆壳面积，最终出露陆地面积由地形合成及海平面校准确定。
来源诊断分别保存排序掩膜、填充增量和下限增量，并使用 `plate_view()` 核对板块阶段输入。
地壳分配的阈值属于生成规则，评分的连续轮廓描述其几何支持，高程和厚度另按地质模型确定。

#### 注入点与构造漂移

- **plates 阶段**：`_generate_plates_impl` 检测到 `config.geography` 时改走
  `apply_geography_crust`（板块仍照常生成，供 tectonics/boundaries 使用，
  只有地壳被锚定）。
- **tectonics 阶段后**：构造演化只读取地壳数组，不搬运地壳，大陆不会离开锚点
  （roadmap 技术债 34）。若 `reapply_after_tectonics: true`，演化结束后用**同一 seed-确定场**
  重新锚定一次，得到的掩膜与演化前相同，差别只在按板块施加的地壳下限；而 tectonics 产生的边界/造山数据
  （`boundary_type`、`distance_to_boundary_km`、`convergence_rate_cm_yr`）独立存储，
  山脉得以保留。注意：重锚只重盖**地壳类型**（此时刻高程尚不存在）；
  高程锚定统一在地形合成阶段完成（见下）。

#### 汇聚抬升抑制

锚定只钉地壳的脆弱机制：横穿 authored 裂谷/海盆的汇聚边界会把 +4000 m 级
抬升加在洋壳 cell 上，把裂谷推上海面（演示世界的中央裂谷海曾测得 +927 m）。
修复：合成阶段在入口重算偏置场（纯函数，与地壳锚定逐位一致），对**正抬升项**
乘阻尼

```
damp = clip(2·bias + 2, 0.1, 1.0)   （bias < −0.5 时；否则 1.0，阈值处连续）
```

作用于 gaussian/asymmetric 两种边界效应的汇聚分支与岛弧后处理；海沟负项与
离散分支不动。数值核对：裂谷 bias=−1 走 O-O 幅度，抬升 ≤ 0.1×（≈+350 m），
叠最坏基底仍 <0。正常造山带（bias ≥ −0.5）完全无感。

仅有阻尼还不够：top-N 地壳阈值总会向 authored 海洋泄漏少量 continental cell
（演示世界裂谷核心 ~13%），它们拿 continental 双峰基准 + 板块偏移直接
隆起成高原。因此 |bias| > 0.5 处**双峰基准服从作者**（负侧用 oceanic 基准、
正侧用 continental 基准，`_apply_base_override`），锚定贯通到高程而不仅是
地壳类型——这正是 roadmap #9 的验收要求。

#### 高程钉扎（elevation_target_m）

带 `elevation_target_m` 的 feature 经 `build_elevation_pins()` 生成核加权的
(weight, target, strength) 场；合成阶段在**海平面校准与全部后处理（岛弧/内部
地貌/大陆架/沿海平原）之后**、海陆分类之前施加：

```
elevation += strength · clip(2·weight, 0, 1) · (target − elevation)
```

- 凸组合，不过冲；核在 w≥0.5 的核心饱和（离散网格上作者意图决定性），边缘平滑；
- target 相对**校准海面（间冰期 0 m）**钉住海底/陆地：`sea_level_offset_m = −120`
  时 −80 m 的海峡钉扎出露 → 海峡"冰期关闭"（临界洋流剧情的前提）；
- 无 target 时返回 None，管线逐位不变（默认行为保持）。

#### 密集偏置场导入（geography_raster.png）

`layers/geological/input/geography_raster.png`（可选；上传端点
`POST /api/worlds/{world}/geography-raster`，或地图页"⬆ 锚定灰度图"按钮）
把整幅灰度图作为**密集陆地偏置场**叠进锚定：灰度 [0,1] 映射到 bias [−1,1]
（中灰=中立），与 feature 场同级叠加后 clip：

```
field = clip(Σ feature 贡献 + hemisphere·sin(lat) + raster_weight · raster_bias)
```

- `raster_weight`（GeographySpec，默认 1.0，0=禁用）调和手绘形状与 feature；
- 导入场与 feature 场**同等待遇**：参与 plates 地壳切分、tectonics 后重锚、
  合成阶段的抬升抑制/基准服从/钉扎（bias 经 `sample_raster_at_cells` 按 cell
  最近像素采样，一次计算三处共用，纯函数确定性不变）；
- 典型用法：手绘大陆轮廓灰度图 → "形状是我的、地貌细节是物理的"混合世界；
  与 feature 叠用（raster 定大形、feature 钉裂谷/地峡高程）；
- 分支友好：raster 存 geological input，分支可替换/继承（resolver 逐层向上搜）。

**格式与采样**（见[锚定灰度图格式规范](../../../usage/map-workflow.md#锚定灰度图格式规范)）：
等距圆柱、任意分辨率；`sample_raster_at_cells` 按 cell 中心
`lon_lat_to_pixel`（像素中心约定，不 wrap）最近像素采样。解码经
`importer.import_heightmap`：16-bit PNG 全精度、16-bit TIFF、32-bit float TIFF
（越界 min-max 归一）、8-bit PNG（256 级，警告）、8-bit JPEG（256 级且有损，
警告）、多通道取首通道；
灰度 [0,1] → bias = 2v−1。上传端点统一重编码 `encode_elevation(…, 0, 1)`
落 16-bit PNG。仅 `config.geography is not None` 时参与（`geography.yaml`
可零 features）。

#### 海平面偏移旋钮（sea_level_offset_m）

`terrain_config.yaml` 新增 `sea_level_offset_m`（默认 0）。校准（"倒水"）仍按
`target_land_fraction` 求 datum；offset 移动**水面标量**而非地形数组——冰期是水体
移动不是地形移动。大陆架/沿海平原/岛弧 transitional 判定/海陆分类/气候陆海掩膜
（`fast_climate.py`）均使用此海平面基准。

#### 已知限制

- **格距限制。** 网格海陆分类只分辨格尺度的变化。比较细岸线时要查看全球高程，不能沿格边绘制后推断岸线形态。
- **浅海深度。** `shallow_sea` 配合 `elevation_target_m: -120` 可以指定目标高程为负 120 米的陆缘浅海。
- **offset 下游假设**：前端色标按水面 0 m 假设；
  `sea_level_offset_m ≠ 0` 仅用于实验性重建。
- **钉扎与海陆比**：钉扎只动核支撑区，对 `target_land_fraction` 的扰动 ≤
  核面积占比（演示世界地峡 ≈0.3pp）；大陆级钉扎（>5% 表面）需自行调 target。
  钉扎后不重跑校准（全局平移会放大局部操作且 target 相对水面→迭代不适定）。
- **参数需调优**：feature 的 radius/strength/elongation 是作者旋钮，需按渲染
  结果迭代（如"切开大陆"要求裂谷 `|strength|` 超过下伏大陆 strength）。
- **分支整层覆盖**：在地质层分叉的分支会整体覆写根世界的地质 input，须一并携带
  `geography.yaml`（及 `planets.yaml` / `geography_raster.png`），否则大陆退化为
  随机分布。这是分支系统的预期语义（见
  [audit/wave3-architecture.md](../../audit/wave3-architecture.md) §4）。

#### 板块边界对齐大陆边缘

海岸线与活动板界不是同一个对象。为了让构造带与作者指定的陆缘协调，网格分区使用
海岸代价，把边界吸到海岸附近（`geography.build_geography_coast_cost`）：

```
coast_cost = 1 + w · max(0, 1 − d / band)
```

其中 `d` 是到最近海岸格的测地距离，`band` 约为两倍平均格距，
`w = geography_boundary_weight`（默认 4.0）。代价对 Dijkstra 分区的格进入成本加权，
使大陆板块与海洋板块的生长前沿在海岸附近相遇。板块种子也按锚定连通域选择
（`select_geography_seeds`：每个面积占比不低于 0.5% 的连通陆块放一个种子），其余
种子按最远点采样铺开。同一固定海岸代价贯穿初始剖分、重采样和最终边界 warping，因此
演化中的分区仍受海岸位置约束。纯程序化世界没有锚定场，代价为空，行为不变。

这项代价只提高边界靠近海岸的倾向，不强制二者重合。

### 4.5 板块数据模型

板块模型为 `TectonicPlate`（`src/dreamulator/map/models.py`）：`id`、`name`、
`type`（PlateType 枚举）、`cell_ids`（CVT cell ID 列表）、`euler_pole`（欧拉极，
旋转轴单位向量 + `omega_rad_yr` 角速度）、`growth_speed_multiplier`（剖分生长速度
乘数）。板块运动统一用欧拉极表示（v = ω × P）。

### 参数表

| 参数 | 默认值 | 范围 | 物理含义 |
|------|--------|------|----------|
| `num_plates` | 20 | 5 – 120 | 板块数量；一次性名单模式下为总名单数（含小板块） |
| `plate_area_power_law` | 0 | 0 – 1.5 | >0 时启用一次性名单，目标面积服从 `i^-exponent` 幂律 |
| `plate_area_scatter` | 0.15 | 0 – 0.5 | 目标面积的对数正态散布 |
| `plate_sliver_max_area` | 0 | 0 – 0.05 | 目标面积低于该比例的小板块改为从大板块边缘切条带；0 关闭 |
| `plate_sliver_max_aspect` | 4.0 | 1 – 8 | 条带长宽比上限；越小越紧凑，过大易生成细带 |
| `plate_max_slivers` | 32 | 0 – 200 | 每个世界最多切多少条带；条带数量过多会显著拖慢 plates 阶段 |
| `plate_wedge_max_segment_km` | 0 | 0 – 5000 | >0 时长于该值的边界段中点切一个跨边界小楔；默认关闭 |
| `plate_wedge_length_km` | 1200 | 400 – 3000 | 小楔沿边界的长度 |
| `plate_wedge_width_km` | 500 | 100 – 1500 | 小楔向两侧伸入的深度 |
| `plate_max_wedges` | 16 | 0 – 64 | 小楔数量上限 |
| `plate_min_area` | 0 | 0 – 0.01 | 面积低于该比例的板块并入多数邻居；0 关闭 |
| `plate_weight_exponent` | 1.0 | 0.1 – 1.0 | 演化重剖分时压缩出生面积权重的指数；越小越不容易滚出巨头 |
| `plate_speed_mean_cm_yr` | 5.0 | 1–25 | 全部板块的面积加权平均地表速度（世界输入；地球约 5，演示世界 12.5） |
| `continental_fraction` | 0.35 | 0.1 – 0.8 | 大陆板块比例 |


---

### 4.6 欧拉极与板块运动学（plates 阶段的组成步骤）

#### 欧拉极分配

每个板块的运动由一个**欧拉极**（Euler pole）描述——球面上的一个旋转轴；
在惯性参考系中板块绕该轴做刚体旋转。

> 运动学公式已上浮至
> [knowledge/geology/plate_tectonics.md](../../../knowledge/geology/plate_tectonics.md)
> §欧拉极运动学：角速度换算 ω = v/R 与地球板块速度参考表、速度场
> v(P) = ω·(ê×P) 及其大小 |v| = ωR·sin α、边界相对速度与法向/切向分解、
> 无净旋转（no-net-rotation）参考系。

**实现要点**（`tectonic_simulator.py` / `plate_generator.py`）：

- **欧拉极分配**：默认（`coherent_motion`）按相干速度场最小二乘拟合每个板块的
  旋转轴；关闭时用随机单位旋转轴。潮汐锁定的天体（`tidally_locked`，由
  `physical_inputs.py::resolve_tidal_lock` 按自转周期与绕母体的开普勒周期相差不超过
  5% 推出）把速度场锚定在向星点与背星点的轴上。
- **相干速度场**（`plate_generator.py::_coherent_velocity_field` 与
  `_convection_harmonics`）：极向分量是 degree-2 场
  `v(P) = A·c·(c·P − â)`（`c = P·â`，`â` 为潮汐轴）。同步自转卫星的潮汐耗散在向星点
  与背星点最高、90° 环带最低，因此主模态是 degree-2 order-0 格局（Beuthe 2013）。
  纯极向场是梯度场（无旋），刚体拟合出的欧拉极会被强制垂直潮汐轴，板块相对运动以
  剪切为主、转换边界占比过高，所以叠加 `convection_harmonics` 个 degree-2 环向
  对流胞 `c·(â_k×P)`：随机轴向、幅度为潮汐场的 `convection_harmonic_amp` 倍，
  代表内部加热驱动的多胞对流涡量（差速旋转）。地球板块运动的 toroidal/poloidal
  比值约为 0.2–0.6（Lithgow-Bertelloni & Richards 1993），环向胞是对这一比值的
  机制化近似。每个板块的欧拉极由最小二乘
  `min ‖ω_k×P_i − v(P_i)‖²` 得到；全局刚体旋转被板块吸收，净旋转不影响相对速度，
  因此未单独实现。
- **大陆减速与速度归一**：每个板块的转速乘以大陆减速系数
  `1 − (1 − continental_plate_speed_factor) × 大陆格子占比`
  （`plate_generator.py::continental_slowdown`），然后全部转速按同一比例缩放，使面积
  加权平均地表速度等于 `plate_speed_mean_cm_yr`
  （`plate_generator.py::normalise_plate_speeds`）。板块之间的速度比来自速度场、大陆
  减速与裂解扰动，绝对速度来自世界输入。
- **板块排热检查**：总潮汐热流不决定板块速度。强潮汐加热的世界里大部分内热由热管火山
  带出，板块只排出传导部分（见演示世界的热流输入）。按半空间冷却，洋底平均热流约
  正比于板块速度的平方根，`tidal_physics.py::plate_heat_flux_w_m2` 由平均速度与陆地
  比例给出板块所排热流；超过 `plate_heat_flow_budget_w_m2` 时引擎给出警告。
- **速度场**：向量化叉积一次算出全部节点速度（单位球坐标 → 乘
  `radius_km × 1000` 得 m/yr）。
- **时间演化的 δt 自动缩放**（实现行为，见 §5 与
  `tectonic_simulator.py::_auto_compute_dt`）：
  `δt = 3 · √(4πR²/N) / v_max`——令最快板块每步移动 ~3 个 cell
  （100K cells 时 δt ≈ 2 My；`tectonic_dt_my > 0` 时显式覆盖）。

#### 参数表

| 参数 | 默认值 | 范围 | 物理含义 |
|------|--------|------|----------|
| `coherent_motion` | true | — | 用相干速度场拟合欧拉极；关闭时用随机单位轴 |
| `convection_harmonics` | 3 | 0–8 | 叠加的 degree-2 环向对流胞数量 |
| `convection_harmonic_amp` | 0.3 | 0.2–0.6 | 每个环向胞相对潮汐极向场的幅度；地球 toroidal/poloidal 约 0.2–0.6（Lithgow-Bertelloni & Richards 1993），0.3 是观测拟合，不是普适物理常数 |
| `convection_harmonic_amp_auto` | true | — | 用边界边占比与内部加热比例半推导幅度：`0.3·G·sqrt(f_int/0.37)`，截断 0.2–0.6 |
| `internal_heating_fraction` | 0.37 | 0–1 | 内部加热/总热流；Earth≈0.37，演示世界≈1（潮汐主导） |
| `tectonic_mode` | evolving | quick / evolving | quick 在 t=0 定格现状板块快照（不推进时间）；evolving 正向演化到 `tectonic_duration_my` |
| `tectonic_output_time_my` | null | — | evolving 模式的快照时刻（Myr）；null 表示演化到完整时长，quick 模式忽略 |
| `plate_speed_mean_cm_yr` | 5.0 | 1–25 | 面积加权平均地表速度（世界输入） |
| `plate_heat_flow_budget_w_m2` | 无 | 0.05–2 | 板块所排热流的上限（当代地表热流）；不设则不检查 |
| `continental_plate_speed_factor` | 0.3 | 0.2–0.5 | 纯大陆板块相对纯大洋板块的速度比（地球非洲约 2 cm/yr、太平洋约 10 cm/yr） |


---

## 5. 构造时间演化

`tectonic_mode: quick` 不推进时间。网格初态的累计汇聚量和伸展量为零，造山等环节可以使用有标记的先验。
`tectonic_mode: evolving` 由 `tectonic_simulator.py` 的 `run_tectonic_evolution` 正向推进至 `tectonic_duration_my`，
也可以用 `tectonic_output_time_my` 选择中间时刻，时间单位为百万年。选择演化模式会影响板块初始化路径，
不能假设相同种子的 `material` 快速世界只是演化世界的第一帧。

旧世界的 `tectonic_algorithm: static` 仍作为 quick 的兼容别名（运行时给出弃用警告），
`tectonic_algorithm: ""` 继续表示跳过整个构造阶段。默认值是 `evolving`，这样设了
`tectonic_duration_my` 或 `tectonic_steps` 的世界保持原有行为；earthlike 模板显式选用 quick。

`plate_subseeds > 1` 时，每块板块由若干邻近 Voronoi 子种子组成，轮廓可以凹、可以分段；
无作者地理时生效，作者地理仍是一块区域一个种子。

有 `geography.yaml` 时，海陆锚点定义的是目标时刻的地理。演化用海岸代价约束板块，结束时再按锚点赋予地壳类型。
这不等于在各时间步搬运每片地壳。跨时代的地体跟踪见[地质时间轴](../../proposals/geology/geological-timeline.md)与
[演化模式提案](../../proposals/geology/evolution-mode.md)。

### 5.1 当前实现：质心旋转 + 加权重剖分（固定网格）

**CVT 顶点在整个演化中永不移动**（移动顶点意味着每步都要重构 Delaunay）。
实现采用 Cortial 2019 原案的「质心运动 + 周期重剖分」策略（`_evolve_cortial2019`）：

1. **网格固定**：200K cell 是不动的观测站；演化状态保存在数组（高程、地壳类型、
   累积汇聚 s_arr / 累积伸展 e_arr）中，演化结束时一次性写回 cell。
2. **质心旋转**：重剖分时把每个板块的质心按各自欧拉极做 Rodrigues 旋转
   （`_rodrigues_rotate`），角度 = ω·δt·（距上次重剖分经过的步数），板块走满名义距离。
3. **周期重剖分**：每 `resample_every` 步（以及裂解事件后立即一次）以旋转后的
   质心为种子重跑 Voronoi 剖分——使用**出生面积乘性加权**的 Voronoi
   （`voronoi_partition_warped`），让板块尺寸偏态在迭代中不被拉平；有 geography.yaml
   锚定时剖分代价叠加海岸吸附成本，板界更倾向靠近陆缘。重复种子去重
   （`_assign_distinct_seeds`），新生板块有 ~25 步保护期不被重剖分吞掉。
4. **海沟弧弛豫**：重剖分的直线二分边界按 Frank (1968) 海沟弧模型弯成弧
   （`_trench_arc_relaxation`，逐（俯冲侧, 上覆侧）对累积弧矢高，最终边界 warping
   时重放）。
5. **累积汇聚与伸展**：重剖分后按经过的时长累积边界两侧的汇聚与伸展量
   （`_accumulate_convergence`），驱动 §4.5 的造山带与裂谷宽度。Cortial 原文的逐步高程效应
   （俯冲上隆、碰撞造山、洋脊剖面、侵蚀）不运行：地形合成会从地壳、边界和累积汇聚量重建每个格子的
   高程，演化出的高程会被整体覆盖（空操作对照实验逐格一致）。
6. **板块裂解**：`_rift_plates`（大板块更易裂解）。
7. **清理**：零 cell 板块移除（`_cleanup_empty`），尺寸权重与板块名册同步。
8. **终态整形**：演化结束后按边界类型分段整形（汇聚→弧、离散→雁列链、
   转换→直线，`_shape_boundary_segments`）→ 噪声 warping（`warp_boundaries`）→
   多数票平滑（`_smooth_partition`）→ 飞地合并（`_merge_plate_enclaves` /
   `_merge_enclosed_plates`）。

**时长模式**（`tectonic_duration_my > 0`，演示世界与 earthlike 模板）：演化时长是世界输入；步长按该世界最快
板块的实际速度推导（`_auto_compute_dt`：`δt = 3 · √(4πR²/N) / v_max`，最快板块每步最多移动约 3 格），
步数 = 时长 ÷ 步长（`_evolution_steps`），每步都重剖分；裂解率按每百万年给出（`rift_rate_per_my`），
裂解冷却期约 8 Myr。未设时长时沿用步数模式（`tectonic_steps`，v_max 假定 10 cm/yr、每 10 步重剖分）。
`tectonic_dt_my > 0` 时显式覆盖步长。

### 5.2 演化状态（当前实现）

cell 在演化中跟踪的状态：所属板块（cell→plate 映射）、地壳类型（continental /
oceanic）、**累积汇聚量 s**（km，驱动造山带宽度——critical taper，§4.5）、
**累积伸展量 e**（km，驱动裂谷宽度）、高程，以及**连续汇聚段**：格子落在汇聚边界上时累加经过的
时间与汇聚量，边界移走即清零，演化结束时写入 `convergent_duration_my` 与 `convergent_run_km`，
供历史契约推导碰撞开始时刻（第 6.1 节）。

### 5.3 时间步进循环（当前实现）

```
For step = 0 to tectonic_steps:
  1. 质心旋转: 每板块质心按欧拉极 Rodrigues 旋转（角度 = ω·δt，δt 自动缩放）
  2. 周期重剖分（每 resample_every 步 + 裂解后）: 出生面积加权 Voronoi
     （有 geography 锚定时叠加海岸吸附代价）→ 海沟弧弛豫（Frank 1968）
  3. 易主 cell 检测 → 累积汇聚/伸展量（s_arr / e_arr）
  4. 板块裂解: Poisson 概率（rift_base_rate，大板块更易裂）；碎片继承父板块
     转速并加 ±15% 扰动
  5. 清理: 零 cell 板块移除，权重同步
  6. 速度刷新（重剖分或裂解后）: 按板块当前的大陆格子占比重算大陆减速，再把全部
     转速归一到平均速度（_refresh_plate_speeds）。地壳不随板块搬运，板块边界移动后
     大陆占比会变，减速随之更新；归一也阻止裂解扰动逐代累积抬高速度
演化结束后: 边界分段整形 → 噪声 warping → 平滑 → 飞地合并 → 写回 cell
```

## 6. 边界检测与分类

在 CVT 网格的邻接图上扫描所有边，两端属于不同板块的边即为**板块边界**段。

> 边界运动学与地质学依据已上浮至
> [knowledge/geology/plate_tectonics.md](../../../knowledge/geology/plate_tectonics.md)
> §边界检测与分类：相对速度
> v_rel = (Ω_A − Ω_B) × P · R 及其法向/切向分解（v_n 汇聚为正、v_t 走滑），
> 各边界类型的地质效应（山脉/海沟/火山弧、洋中脊/裂谷、走滑断层）与
> 汇聚子类型（陆-陆碰撞、洋-洋俯冲、安第斯型俯冲）。

**实现要点**（`boundary_detector.py`）：

1. **邻接扫描**：遍历邻接表，以 `(min(a,b), max(a,b))` 去重，收集
   `BoundarySegment`（两端节点、两侧板块、中点坐标、`boundary_influence_km` 等字段）。
2. **相对速度分解**：先把 v_rel 投影到切平面（扣除径向分量），再沿边界法向分解
   （v_n 汇聚为正、v_t 走滑）。
3. **分段聚类分类**（`_classify_boundary_segments`）：按相邻板块对 `(plate_a, plate_b)`
   把边界 cell 聚类成连通段（`_cluster_cells`），每段用**段内平均法向**（指向另一侧板块的
   方向均值）+ 段质心的相对速度统一分类 → 边界类型连续成带，消除逐 cell `n̂` 噪声的斑驳。
   判据：`v_t/v_total ≥ 0.86` → transform（优先判据，保留斜向汇聚为汇聚）；
   否则 `v_n > +1.0 cm/yr` → convergent，`v_n < −1.0` → divergent，其余 → transform。
   用 Earth 的 PB2002 板块/欧拉极/边界类型做过对照，边界格总体一致率 88.8%。
4. **边界链追踪**：将共享节点的同类边界段贪心连成链（`BoundaryChain`），
   供山脉走向、海沟线等线性特征生成使用。

> **Cortial 2019 俯冲上隆公式**（详见
> [knowledge/geology/cortial_2019_notes.md](../../../knowledge/geology/cortial_2019_notes.md) §D.4）：
> $u_j(p) = u_0 \cdot f(d) \cdot g(v) \cdot h(\tilde{z})$
> 其中 $u_0 = 0.6$ mm/y, $r_s = 1800$ km, $h(\tilde{z}) = \tilde{z}^2$。
> 时间演化阶段不计算该上隆（其高程会被地形合成覆盖，见 §5.1）；最终高程由[地质管线](geological-pipeline.md#7-地形合成)的边界效应
> 给出。

### 参数表

| 参数 | 默认值 | 范围 | 物理含义 |
|------|--------|------|----------|
| `boundary_influence_km` | 500.0 | 100 – 2000 | 边界效应影响半径 |

### 6.1 历史契约：汇聚边界段（`orogen_contract.py`）

地形合成开始前，`build_orogen_contract` 按历史契约（`docs/design/proposals/geology/history-contract.md` §3）
整理每段汇聚边界的缩短史，供造山剖面和海沟计算读取，结果写入 `orogen_contract.json`。
文件采用 `orogen-contract-v2`：保留分段摘要，并在 `detail` 中保存完整精度的段参数、接触格归属、逐格汇聚量、
现今速率、逃逸比和保留缩短量。导出阶段同时记录接触格坐标、板块归属、行星半径及网格几何签名。
`load_orogen_contract` 可恢复这些量，并按格号与坐标核对所用网格；旧摘要文件在重新导出后用于来源重放。

`contact_history` 保存逐接触格的连续汇聚时长、连续与累积汇聚量、最近演化格号及迁移弦长。
`ContactConvergenceHistory` 的 `status` 标记匹配结果；未匹配格沿用数值契约的零值，来源格号与迁移距离为 null。
作者覆盖改变有效段参数与汇聚量，演化记录继续作为独立来源保存。旧 v2 数值 `detail` 的结构保持，历史字段缺省的文件仍可读取。
`geometry.interfaces` 保存所选段全部接触格对应的共享 CVT 边，`geometry.vertices` 保存共用顶点的球面坐标，
弧的两端按法向指向 `pro_plate` 定向。每条边同时记录接触格与正保留量接触格，零贡献段保留其界线；
`geometry.evolution_sources` 保存迁移来源格的坐标。来源范围、界线连接与后续山前、主谷几何分别处理。

`subduction_polarity` 以 `subduction-polarity-v1` 保存所有汇聚接触的类型、下插与上覆板块、来源定义和年代。
`subduction_polarity.py` 读取 `plate_history.yaml` 的明确板块对声明，作者声明与有引用的观测声明使用同一接口。
缺省的洋陆方向来自陆壳对比，洋洋方向来自原绝对速度近似，碰撞方向来自原板块尺寸近似；来源类别分别保存。
明确俯冲声明作用于洋陆和洋洋接触，碰撞段的侧别仍由其历史契约确定。
`resolve_contract_polarities` 在地形阶段的陆壳恢复和整理完成后保存 `terrain-crust` 快照，
海沟与岛弧共享其接触类型和侧别，陆架读取同一次海沟计算的作用域。
缓存命中时从已恢复的地壳建立相同快照，造山段缩短史保持原数值。
加载契约除几何签名外，还校验接触格的板块归属和相邻板块对。terrain 缓存版本为 50。

1. **接触格与类型**：汇聚边界上、速率高于 0.3 cm/yr、紧邻另一板块的格子。两侧各取该板块 500 km 内
   的陆壳占比：都过半为碰撞，俯冲侧取较小的板块；一侧过半为安第斯型，洋壳一侧俯冲；都不过半的洋—洋
   边界留给岛屿目录。同一板块对、相距 150 km 以内的接触格连成一段。
2. **碰撞开始时刻与积分汇聚量**：演化结束后的边界整形会把边界移开（演示世界上终态接触格到最近的演化
   汇聚格中位约 100 km，90 分位约 400 km），所以每个接触格读取 400 km 内最近的演化汇聚格的
   `convergent_duration_my` 与 `convergent_run_km`。留存缩短量逐格计算（边界会弯折、斜交程度沿走向变化，
   整段共用一个中位数会把正面段的汇聚量套到斜交段上）；段内中位数作为摘要，逐格量另存于契约的完整记录。
3. **作者覆盖**：`plate_history.yaml` 的 `collisions` 与 `andean_margins`（`load_collision_overrides`）
   按板块对或折线（两倍半宽内过半的接触格）认领段，可改写开始时刻（积分汇聚量随之取现今速率乘开始
   时刻）、断离时长、安第斯型缩短比与俯冲侧。
4. **侧向逃逸比**（`escape_ratios`）：碰撞接触格按 150 km 连成造山带前缘，W 为前缘沿走向的测地长度。
   出口是上覆板块 2W 内的边缘格：面向大洋俯冲的海沟（外移速度取四分之一压入速率），或与正在远离
   造山带（远离分量大于 0.5 cm/yr）的相邻板块之间的非汇聚边界（外移速度取远离分量，不小于四分之一
   压入速率）。每格逃逸比 = Σ 外移速度 × 格距 × exp(−D/W) / (U·W)，上限 1。
5. **留存缩短量**：碰撞格为 (min(积分汇聚量, 3000 km) − 180 km − 现今速率 × 断离时长) × (1 − 逃逸比)，
   不小于零，再加缩短比 × 碰撞前汇聚量（碰撞前的安第斯型阶段）；安第斯型为缩短比 × 积分汇聚量。3000 km 是
   地球最大碰撞（印度—亚洲）的量级：碰撞阻力让板块减速，而「指定现状」模式下大陆不动，合成边界可以在大陆
   内部持续汇聚几乎整段演化（演示世界最多约 8000 km）。断离时长缺省 10 My，缩短比缺省 0.026（地球洋陆边缘按汇聚量加权的观测值）。

一致性检查会提示作者指定的开始时刻是否超过构造演化时长，并统计碰撞太年轻、尚未开始增厚的段数。

### 6.2 边界几何整形

边界在演化结束后统一整形（`_shape_boundary_segments` 与 `warp_boundaries`），让三类边界
呈现各自的真实形态：

- **汇聚边界**：海沟与岛弧按小圆弧弯曲（`trench_arc` 默认 1.0，弧矢高为弦长的
  0.10–0.30，向洋凸；Frank 1968 的岛弧曲率）。
- **离散边界**：分段洋脊加转换断层错列，而不是一条直线。`ridge_segment_length_km`
  默认 150 km，`ridge_en_echelon_offset_km` 默认 100 km；错列按随机游走累加并重新
  居中到运动学轴，形成 coherent 的阶梯而非逐段抖动。
- **转换边界**：沿绕欧拉极的小圆拉直。
- **带宽按类型分开**：`divergent_width_km` 默认 80 km，`transform_width_km` 默认
  51 km（受 200k 网格约 51 km 的格距下限约束）。汇聚带宽度不是常数，由累积缩短量
  推出：`orogen_width = min(orogen_width_max_km, orogen_width_base_km + k·S)`，
  碰撞 `k = orogen_width_collision_rate`（0.35），俯冲 `k = 0.15`，上限 1200 km
  （Davis, Suppe & Dahlen 1983 的临界楔；青藏约 0.4、安第斯约 0.1–0.2）。
- **渗漏转换**：转换断层斜交时，切向速度占比 `v_t/v_total` 低于
  `transform_leaky_threshold`（0.9）且存在伸展分量，就叠加拉分盆地沉降，深度随斜向度
  线性增加，最大 `transform_leaky_basin_depth_m`（400 m）。
- **海岸过渡**：排除海岸格后对陆地高程做图拉普拉斯平滑，海岸格目标取
  `mountain_coast_ratio`（0.15）倍内侧高程；钉扎只放大下压方向，保证海沟仍是海底。
- **分类判据**：先看切向占比 `v_t/v_total ≥ 0.86`，满足即判转换；否则按法向分量
  `v_n` 的符号和 ±1 cm/yr 阈值区分汇聚/离散，剩余低速边界仍归转换。沿走向还按局部
  `v_n` 子分段，避免段质心分类把弯曲边界整段归为一类。

### 6.3 板块形状与裂解

网格分区需要检查连通性和被单一邻居包围的小板块，不能以种子数量代替最终板块数量。
`_merge_enclosed_plates` 处理包围关系。演化中的 `_rift_plates` 按面积与裂解概率选择供体，详见第 5.3 节。
