# 行星地形生成管线技术参考

地质引擎根据世界输入建立模拟网格、板块、地表和冰盖。标准生成世界在等角立方球的六个面上直接采样地质场，
以 `terrain/truth.cube.npy` 为全球地面。`terrain/truth.tif` 是供气候、网格回采和显示使用的经纬度投影。
没有 `cube` 记录的经纬度版本仍以 TIFF 为准。操作见[地图工作流](../../../usage/map-workflow.md)。

## 1. 架构总览

`GeologicalEngine` 通过 `terrain_pipeline.py` 中的 `run_terrain_pipeline` 组织生成。先根据输入选择路径：

| 输入 | 构造来源 | 后续处理 |
| --- | --- | --- |
| 至少四块板块的 `material` 快速世界 | [连续构造地貌](tectonic-landforms.md)分别求出板块与地体归属，可按作者指定的轮廓分配陆壳。 | 标准自动构建先用独立六面工作网格求地表，再向气候模拟网格投影。 |
| 正向演化、少于四块板块或网格板块算法 | [网格构造](grid-tectonics.md)使用格邻接、相对运动和可用的历史记录。 | 第 7 节说明网格地形合成与参数。 |
| 外部高程 | [地图导入](../map/map-system.md)保留高程来源。 | 导入不运行随机构造地貌生成器。由高程推断板块是[独立流程](../map/plate-inference.md)。 |

`earthlike` 模板和内置 `demo` 使用构造模式 `quick`，默认用 `material` 联合生成板块和陆壳分布，模拟网格为 20 万格。创建类地世界时可选择更快的 `cortial2019` 网格剖分。已有世界沿用各自的输入。
`material` 的独立地表路径要求自动生成高程、使用 `cortial2019_asymmetric`、启用标准六面高程并完整执行地质阶段。
非标准尺寸、部分阶段和指定构造快照不经过这条路径。其他模式的范围见[网格解耦提案](../../proposals/geology/terrain-grid-independence.md)。

在独立副本中，可给 `run_terrain_pipeline` 传入 `simulation_face_size` 来生成等角立方体模拟网格。此选项要求完整的 Material 自动构建和独立输出目录，不能与 `root_only` 同用。常规世界构建仍使用 CVT。气候、生态与文明的正式构建尚未接入这条试验路径。

构造工作网格每面边长为 192 格。模拟网格在自己的格心查询构造图集，重新确定板块、地壳、边界与岛屿归属。冰厚和沉积物厚度按球面重叠面积折算。高程取自 `truth.cube.npy`，各格按球面面积计算平均高程、标准差和不高于海平面的比例，并记录相交像素的最高点。每面边长为 160 格时，每格覆盖 16 × 16 个原生像素。边长为 192 格时，跨格像素按实际相交面积拆分。海平面以下可能包含内陆盆地，海陆判定仍需检查连通性。

抽样前校验原生六面数据的摘要。变更模拟格边长时可复用同一份原生地形与构造缓存。等经纬度交换图用于显示与导出，不参与六面模拟格聚合。地形源字段保留工作网格的编号，构造档案的 `cell_grid` 标记对应的模拟网格。

需要查找细节时，可直接阅读[执行顺序](#2-执行顺序)、[网格生成](#3-cvt-网格生成)、[地形合成](#7-地形合成)、
[海平面与冰盖](#8-海平面与水系统)、[湖盆](#9-封闭盆地湖泊)和[导出](#10-导出与可视化)。

## 2. 执行顺序

`run_terrain_pipeline` 默认执行 `TERRAIN_STAGES` 定义的七个地质阶段。指定 `stages` 时，
`resolve_terrain_stages` 校验名称并按同一顺序返回所选阶段，供执行器和构建时间线使用。
调用方提供所需的前置状态。气候由独立的气候层构建，选择 `climate` 会报错并提示改用 `--only climate`。

| 阶段 | 计算和产物 |
|---|---|
| 1/7 `mesh` | 独立路径用 `material_grid` 建立六面工作网格。其他路径用 `generate_cvt_mesh` 建立模拟网格，地理锚定路径还会采样栅格偏置。 |
| 2/7 `plates` | `generate_plate_state` 生成板块、地壳和运动参数。连续路径还保留独立的地体来源。 |
| 3/7 `tectonics` | 管线按构造模式取得当前快照和可用的构造历史。 |
| 4/7 `boundaries` | `detect_boundaries` 计算网格边界属性。连续路径另行登记接触段和扩张轴错列。 |
| 5/7 `terrain` | `synthesize_terrain` 合成原生地形，随后管线计算海陆分类。 |
| 6/7 `ice` | `apply_polar_ice_sheets` 计算冰厚和含冰地面。 |
| 7/7 `export` | 管线升级大内流湖的分类，并导出网格、板块、构造档案、交换图和地图元数据。 |

选中冰盖或导出时，管线在冰盖计算前调用 `mark_closed_basin_lakes`，把与全球海洋不连通的低于海平面盆地标为湖泊（§9）。
对于完成地形和冰盖计算且指定输出目录的生成世界，若 `truth_enabled` 开启且格数达到 `truth_min_nodes`，
管线在导出前运行 `truth` 子阶段。标准尺寸先生成六面地面，再投影为经纬度 TIFF，按面积回采并生成交换图。
在独立路径中，`simulation_grid` 这一步才建立球面质心沃罗诺伊网格（CVT）。改动其格数、扰动或松弛次数不改变地面，
但会改变供下游使用的采样。导入高程不走这条生成路径。
未生成高分辨率地面的世界直接从网格生成交换图。第 8 节的海平面与水系统横跨这些阶段。

从 Python 调用 `run_terrain_pipeline(config, output_dir, root_only=True)` 可以在独立目录生成地面和来源档案，
不受模拟格数门槛限制。此模式不生成或读取 CVT，也不写 `map.yaml`，不能直接当作已完成气候和水文的世界。
若输出目录已有世界地图清单或配置不符合独立路径，调用会报错。

**增量缓存**（`terrain_cache.py`）：每个阶段的输入做内容指纹（config 字段 + 阶段
schema 版本 + 上游阶段指纹 + geography 哈希，`build_stage_fingerprint`），指纹命中则
整阶段跳过——改 geography.yaml 只失效受影响的阶段，不需要 `--force`（`--force` 仅用于
强制全量重建）。

**固定构造状态续算**：`run_terrain_pipeline(..., tectonic_state=...)` 接受明确选定的
地形处理前网格、板块、边界及历史契约，复制状态后执行显式指定的下游阶段。
入口核对格子数、编号顺序、板块归属及球面面积对应的半径，来源状态的内容哈希进入地形指纹。
调用方保存原状态及其文件哈希、配置和代码版本；续算采用关闭阶段缓存的独立目录。
若提供历史契约，地形与后续导出共同消费该契约；采用范围变化时另行建立并核验来源。
这种续算保留已选定的构造格局，地形重算的海陆与高程变化仍需独立检查。

缓存必须包含阶段写入的格子字段。只恢复板块或高程数组会使距离、汇聚速率等图层与新算结果不同。
`terrain_pipeline.py` 保存并回放阶段字段，`terrain_cache.py` 管理阶段格式版本。
`tests/test_map/test_cell_field_cache_replay.py` 比较新建和回放结果。历史契约在众数并列时按编号决断，
避免字符串哈希和进程遍历顺序改变结果。

**ice 阶段不缓存**：极地冰盖是幂等的追加后处理（先从 `elevation − ice_thickness_m`
加回冰载荷下沉量重建无冰基岩再重算，`ice_sheets.py`），秒级完成，每次重建从头执行，也不进入
`_STAGE_SCHEMA_VERSIONS`。

---

## 3. CVT 网格生成

### 3.1 Fibonacci 球面螺旋

初始点集使用 Fibonacci 螺旋（又称 "sunflower pattern"），在球面上产生近乎均匀分布的点集。

**公式**：

```
φ_k = arccos(1 - 2(k + 0.5) / N)        # 极角（余纬度），k = 0, 1, ..., N-1
θ_k = 2π · k / Φ                           # 方位角，Φ = (1+√5)/2 ≈ 1.6180339887
```

其中 `φ` 是从北极量起的极角，`θ` 是经度。

`cvt_mesh.fibonacci_sphere` 用上述角度生成单位向量，北极沿 Y 轴。初始布点不消耗随机数，计算量与点数成正比。

### 3.2 可选随机扰动

`jitter_points` 先给三个直角坐标分量分别加上高斯扰动，再把点投影回单位球面。
每个分量的标准差为 `jitter_sigma × √(4π/N)`。参数为零时保留原始布点。

### 3.3 Lloyd 松弛

Lloyd 松弛（Lloyd's algorithm）迭代地将每个点移动到其 Voronoi cell 的质心，从而获得
**质心 Voronoi 镶嵌（CVT）**。在球面上，质心需要投影回球面。

每轮使用凸包面片的外法向得到对应的 Voronoi 顶点，再把每个顶点累加给关联的三个生成点。管线取各点的平均顶点并投影回单位球面。均值计算只需要关联关系，完整区域及顶点顺序在最后构建邻接与面积时生成。

`lloyd_iterations` 指定迭代次数，默认执行 8 次。

### 3.4 SphericalVoronoi 构建

管线使用 `scipy.spatial.SphericalVoronoi` 计算球面 Voronoi 区域，并将每个区域的顶点排成环。
稀疏矩阵记录各个格子包含哪些顶点。将矩阵与其转置相乘，就能找到共享顶点的格子，并按格号记录三角化对偶网格的邻居。
管线沿有序顶点将每个多边形划成三角形，批量累加三角形的球面立体角，再乘以行星半径的平方得到格子的面积。
格点经纬度也以数组批量换算。

### 3.5 分辨率与性能

若球半径为 R，格数为 N，则等面积格的等效边长是 `R × √(4π/N)`。在半径 6,371 千米的球面上，
10 万格约为 71 千米，20 万格约为 51 千米。这不是交换图的像素间距，也不能据此估计原生图像的分辨率。

`distance.geodesic_bfs` 沿相邻格心之间的大圆弧累加距离。构造演化的部分中间步骤以平均间距近似每一步长度。
即使物理参数以千米计，换网格仍会改变归属、路径和地形。运行成本要按[实际构建](#12-性能与复算)测量。

### 参数表

| 参数 | 默认值 | 范围 | 物理含义 |
|------|--------|------|----------|
| `num_nodes` | 100,000 | 10K – 1M | CVT 节点数（分辨率；演示世界主力用 200,000） |
| `jitter_sigma` | 0.3 | 0.0 – 0.5 | 随机扰动强度（× d_mean） |
| `lloyd_iterations` | 8 | 0 – 20 | Lloyd 松弛迭代次数 |
| `seed` | (world seed) | 任意 int | RNG 种子 |
| `radius_km` | 6371.0 | 100 – 100,000 | 行星半径 |


---

## 4. 构造板块剖分

`generate_plate_state` 先判断是否满足连续路径条件。板块描述共同运动的区域，地体描述地壳材料，两者边缘不必重合。
[球面几何与材料](tectonic-landforms.md#板块地体和运动)和[网格分区及作者锚定](grid-tectonics.md#4-构造板块剖分)分别说明生成过程。

## 5. 构造时间演化

快速模式使用现状与合成先验，不把假定的活动时长记成正向演化。演化模式在网格上追踪旋转、重分区和累积形变，
其状态与限制见[时间步进](grid-tectonics.md#5-构造时间演化)。

## 6. 边界检测与分类

`detect_boundaries` 写入网格属性。连续路径另行[登记有方向的接触段](tectonic-landforms.md#接触段如何分类)，
同一对板块可以有不同类型的接触。网格上的[边界分类与历史契约](grid-tectonics.md#6-边界检测与分类)仍供地形合成使用。

## 7. 地形合成

本节详述网格上的基底和地表过程。连续路径在根图上按来源重建有限长度的山带、洋脊、断层与俯冲地貌，
不是把一份完整板界效应再叠加到成品高程上。两者的分工见[构造地貌](tectonic-landforms.md)。

> 地球物理依据与公式已上浮至
> [knowledge/geology/terrain_synthesis.md](../../../knowledge/geology/terrain_synthesis.md)：
> 双峰高程分布依据（§1）、三类边界剖面公式与速率因子汇总表（§2）、
> 距边界粗糙度调制（§2）、fBm octave 物理尺度表（§3）、热点/地幔柱高斯隆起
> 与高程合成叠加式（§6），以及老造山带的地貌学依据（§4.3）。

### 7.1 合成流程（6 步）

**实现**：`terrain_synthesizer.py:_synthesize_asymmetric`（默认算法，
策略由 `terrain_algorithm` 选择；`cortial2019_gaussian` 为对称版）：

1. **基准高程**：按地壳类型双峰分配——continental `continental_elevation_m`
   （默认 850 m）、oceanic `oceanic_elevation_m`（默认 −3800 m）两个常量；若 `ocean_age_depth_enabled`，
   已知年龄的洋壳替换为年龄-深度剖面（见 §7.4）。陆壳再叠加厚度驱动的 Airy 异常（默认开启）：
   `(ρm−ρc)/ρm · (t−t_ref) · gain`，`gain` 默认 1.0，密度取每格 `crust_density_kg_m3`、
   地幔 3300 kg/m³。`t` 取构造等静厚度场 `_tectonic_thickness_km`，不复用陆核面积场的
   `crust_thickness_km`：面积场中心厚、边缘薄，直接进入 Airy 会把每个克拉通抬成穹窿。构造场在
   克拉通内部是 `tectonic_base_thickness_km`（默认 32 km）的平场，向海岸在
   `tectonic_margin_width_km`（默认 200 km）内平滑减薄到 `tectonic_margin_thickness_km`
   （默认 30 km）；更强的陆缘减薄发生在海面以下，由陆架剖面负责。`t_ref` 取构造场基准厚度，
   所以平坦克拉通落在 `continental_elevation_m` 上。克拉通核心的异常再按
   `continental_airy_craton_damping`（默认 0）压平：厚而冷的岩石圈根和长期剥蚀补偿了核内厚度差。
   **汇聚增厚**：`_convergence_thickening_km` 把造山契约的留存缩短量 `L` 换算成地壳增厚，
   在接触格周围按测地高斯铺开：峰值 `L·t_base/(√(2π)σ)`，宽度
   `convergence_thickening_width_km`（默认 300 km），上限
   `convergence_thickening_max_km`（默认 35 km，代表临界楔强度上限之后的侧向逃逸）。
   Airy 根抬升在合并阶段从直接造山带高程中扣除，所以同一座山不会被计算两次；根核比
   直接山带更宽，结果是山带基部加宽、峰高基本不变。
   **裂谷减薄**：`_rift_root_from_valley` 取大陆离散边界直接裂谷剖面的负部，用更宽的
   测地高斯重铺，并按面积归一化到与原谷底相同的异常体积；Airy 根替代直接谷底，肩部
   正剖面保留。裂谷因此加宽而总体积不变，海平面校准不会因新增负体积把内陆整体抬高。
   每板块叠加均匀偏移 ±`plate_elevation_spread_m`（陆地取
   `plate_offset_land_fraction`，默认 0.1×），已知年龄的洋底不加（深度由年龄决定）；陆地叠加多尺度起伏 `_continental_undulation`
   （`continental_undulation_m`，默认 600 m），它代表地幔流场之外的岩石圈厚度差与小尺度对流造成的
   1000–5000 km 起伏（地球大陆残余地形 ±1–2 km，Stephenson et al. 2024），属启发式。
   **动力地形**（`dynamic_topography.py`）：引擎地幔流场的径向分量只有绕极向轴
   （潮汐锁定为潮汐轴，否则为自转轴）的二阶极向环流，所以动力地形为 h = A·P₂(cos θ)，两个上涌点抬升 A、
   下沉环带下沉 A/2；A 在洋壳上取 800 m（地球残余地形二阶分量的水负载峰值，Davies et al. 2019），陆壳上按
   (ρm − ρw)/ρm 取约 550 m。浮力与偏转都正比于 g，幅度在各世界间不变。叠加在基准高程上，先于海沟、弧前与
   海平面校准。
2. **非对称边界效应**：`_asymmetric_boundary_effects` 按边界类型叠加高斯剖面
   （σ 由 `boundary_influence_km`，振幅 × 速率因子 `min(|v_n|/10, 1)`，
   `mountain_asymmetry` 控制迎/背风坡不对称），叠加 **沿弧分段 fBm 调制**
   （~800 km 波长，隆起幅度 ∈ [−0.25, 1.35]）：高值段成主岛/山结，负值段沉降为
   弧间断陷海——汇聚带不再均匀缎带；`boundary_uplift_noise` 调制岛弧/洋脊。
   **沿线形态**：(a) 大陆裂谷宽度叠加沿线相位调制
   `σ × (1−m + 2m·u)`（`rift_axis_modulation`，u 为 ~800 km 平滑 fBm ∈ [0,1]），
   入海深度同步渐变 `×(0.55+0.45u)`——低 u 段回退为东非式高出海面地堑，一条边界
   上呈现红海↔东非裂谷相变镶嵌（Vink 1982 传播裂谷沿线伸展梯度）；(b) 剖面中心
   **侧向蜿蜒**：裂谷轴线 `ds_side = d·side − rift_meander_km·δ_div(x)`、汇聚带
   山体/山间盆地/海沟整体 `d − orogen_meander_km·δ_conv(x)`（δ 为 ~650 km fBm
   ±1，`_divergent_side_sign` 提供裂谷的稳定带符号侧向坐标）——水体与山带不再
   精确贴板块边界，而是随先存弱带蜿蜒（Danakil en-echelon 错列 / 阿巴拉契亚
   salient-recess ~100 km 量级）。
   **大陆汇聚带不在这一步**：碰撞与安第斯型边缘上覆侧的大陆格子不再取幅度剖面与山间盆地，
   改由下一步的造山带格子平均高程给出，海沟改由第 2c 步的挠曲剖面给出；洋—洋岛弧改由第 3 步的岛屿目录给出
   （`island_catalog_enabled` 关闭时才回到这里的岛弧幅度与后处理 `_apply_island_arcs`）；这里只保留裂谷与转换边界。
2b. **造山带格子平均高程** `orogen_profile.py::orogen_relief`（技术债 43 阶段 A，设计见
   `docs/knowledge/geology/orogen_topography.md` §2–4）：读取历史契约（[汇聚边界段](grid-tectonics.md#61-历史契约汇聚边界段orogen_contractpy)）每个接触格的留存缩短量，
   沿走向 300 km 平均后得到地壳截面积 A = 留存缩短量 × 35 km；Airy 均衡（ρc 2800、ρm 3300 kg/m³）下
   高程截面积为 A / 6.6。剖面两翼坡度都取 0.6°（地球格子平均翼部坡度的中位数，观测拟合；喜马拉雅前缘
   约 2.8° 的陡前缘类别留待以后）；顶部平均高程不超过
   上限再减去大陆基准高程：碰撞型上限由力平衡推出（`collision_cap_m`：Airy 补偿高原的浮力
   ρc·g·h·(H0 + h·ρm/(2Δρ)) 等于以青藏 5.0 km 标定的可传递力，强度系数暂取 1；演示世界约 4.82 km），
   安第斯型取阿尔蒂普拉诺 3.8 km 按 9.81/g 缩放（`andean_cap_m`）；截面积超过楔形容量时，
   多出的部分在上覆板块一侧铺成高原。每个非洋壳格子在所有边界段中取最高的剖面：前楔一侧是该段的俯冲板块，
   后楔一侧是边界以外的全部非洋壳格子（上覆高原可以跨越几块板块），距离沿该侧格子的图距离量；每段的搜索
   范围覆盖它完整的剖面；离边界越远，留存缩短量越从最近接触格的值过渡到全段平均（混合距离取边界段长度），
   以免相邻格子取到不同接触格而切出悬崖。地形合成在海平面校准之后，用 `apply_orogen_cap` 把造山带格子的
   最终平均高程软压在各自的上限附近（超出部分按 300 m·tanh 压缩，青藏高原面格子平均的离散约 ±0.3 km），
   纹理噪声不能把高原推过上限。
   **造山带中尺度起伏**（`orogen_mesoscale_relief.py`）：上限之后、内陆低地之前，带造山带起伏的陆地格子叠加
   零均值的中尺度起伏 δ = k·(h_orogen / 1 km)·f。h_orogen 是活动与老造山带组合后的起伏，f 是带种子（`seed + 800`）
   的白噪声经差分高斯带通（σ 40 km 与 120 km，约 100–400 km 波长）并在支撑格上归一到单位标准差的场。
   场为零均值，所以上限给出的高原平均高程不变；陆地格不会被压到海面以下。k 由
   `orogen_mesoscale_relief_m_per_km` 给出，缺省 75（观测拟合，范围 50–100），使高原内部 150 km 尺度起伏达到
   青藏 240 m、阿尔蒂普拉诺 304 m 的水平；在网格尺度上青藏内部山脉遍布高原面、并不集中在古缝合带，所以场是
   分布式的。带通核沿造山带走向拉长。`orogen_strike_frame` 先以 150 km 为标准差平滑地形起伏，再从局部梯度估计等高线方向。
   结构张量以 300 km 为标准差进行加权平均，所以高原内部能继承翼部的走向。管线用分批稀疏矩阵计算两次高斯加权，
   并按邻居数量分批拟合梯度。奇异值分解能够处理局部退化的切平面拟合。沿走向核宽为横向的 1 到 `orogen_mesoscale_anisotropy`
   倍（缺省 3，数值闭合），按一致度过渡，走向不明确处退回各向同性。类地模板使用各向同性核，保留起伏的尺度和强度，
   并省去高原与造山带的方向估计。拉长后演示世界两块高原内部 150 km 尺度起伏为 265 m 与
   257 m。演示世界的现装地形不含此阶段，在其 `terrain_config.yaml` 中设为 0，全层重生成时切换。
   **亚格子起伏与峰顶**（阶段 C，`subgrid_relief.py`）：地形阶段之后，陆地格子写入 `relief_std_m`（格内
   高程标准差）与 `peak_elevation_m`（格内最高点）。μ = c·Δx·S / (1 + c·Δx·S / μ_sat)，S 为与陆地邻格平均
   高程差的平均坡度，Δx 为格距，c ≈ 0.97、μ_sat ≈ 2.9 km；峰顶 = 平均 + 3.5μ。标定用地球 2722 个被 Copernicus
   90 m 高程完全覆盖的陆地格（观测拟合，对数残差标准差 0.69），按它推算的地球最高峰 8190 m 落在珠峰所在格。
   洋格写 None，沟轴最深点见第 2c 步。
2c. **海沟** `trench_flexure.py::trench_relief`（技术债 43 阶段 D，物理与标定见 `docs/knowledge/geology/orogen_topography.md` §5–6）：
   只在俯冲板块的洋壳格子上加挠曲下弯 w(x) = −W0·e^(−x/α)·cos(x/α)，叠加在年龄深度海底上。沟轴格是俯冲侧的
   汇聚接触格：洋陆边界取历史契约安第斯段的俯冲板块，洋洋边界取共同极性快照的下插板块（`contract_contact_polarity`）。x 沿该板块
   洋壳格子的图距离量，每格取 w 在 [d, d + Δx] 上的解析平均，剖面在 3π/2·α 处归零。Te 取 25 km（地球
   α ≈ 65 km，随 g 按 g^(−¼) 变化），W0 取 2.0 km（ETOPO 沟轴格相对外侧海底的中位数反推，观测拟合）。
   地形阶段之后，俯冲侧沟轴格写入 `trench_axis_elevation_m`（沟轴格的最终平均高程减去 0.38·W0，即 W0 与沟轴格平均下弯 0.62·W0 之差），
   其余格子写 None。
   **弧前带**（`trench_flexure.py::forearc`，物理见 `docs/knowledge/geology/orogen_topography.md` §6）：洋陆边缘上覆一侧的格子平均高程不高于楔面
   s(x) = z_axis + tan 1.55° · x（z_axis 为沟轴格平均高程，x 为沿上覆一侧到最近沟轴格的图距离），楔面一直跟到
   海平面以上 6 km：海平面以下是淹没的弧前带，以上是一道斜坡，使相邻的碰撞高原等上覆板块起伏不会在弧前带上方
   立成悬崖。楔面在陆架之后施加，它淹没的陆地由后处理第 7 步的海平面末次微调补回。安第斯型
   剖面的前翼从弧前带内缘（海岸，弧前带宽度 −z_axis / tan α）起抬升，峰脊在其内侧一个翼长（峰高 / tan 0.6°）处
   （`orogen_relief` 的 `forearc_km`），截面积不变。
3. **热点链、岛弧与热管火山省（亚格子岛屿目录）**：`island_catalog.build_island_catalog`（技术债 44 阶段 A–C，设计见
   `docs/design/proposals/geology/island-catalog.md`）。热点数按地球面积比例（每地球面积 49 个，Courtillot et al. 2003），
   带种子的 Poisson-disc 撒在全球，只有落在洋壳上的建岛。每个热点固定在地幔里，沿所在板块的现今欧拉极回溯
   2000 万年，每隔 λ = 0.70·α 开一座新火山（α 为洋壳挠曲参数，Te 25 km；0.70 用夏威夷约 45 km 的间距标定），
   λ 与板块速度无关，喷发间隔 = λ ÷ 板块速度。火山高出原海底的体积 = 热点岩浆通量 × 喷发间隔 × 0.5（另一半
   在自身挠曲山根里，Robinson & Eakins 2006）；通量按对数正态分布抽取，中位数 0.017 km³/yr、σ_ln 1.0（夏威夷约为
   中位数的六倍）。火山体为 5° 锥体，高度上限 9 km × 9.81/g，超过上限时变宽而不变高。格子平均高程吸收火山体
   体积（按锥高分摊到覆盖的格子，`volcano_cell_mean`），老火山按 S(t) = 2 km × (1 − e^(−t/0.8 My)) 相对周围海底
   下沉，一个格子的抬升不超过覆盖它的最高火山。海山按每地球大洋 3.9 万座高于 1 km（Hillier & Watts 2007）撒在
   深于 2 km 的洋底上，只进目录。
   岛弧取洋—洋俯冲接触格（`contact_polarity`）上覆板块一侧，弧轴离海沟 240 km（弧沟距离均值，Perrin et al. 2018；
   板片深约 105 km，Syracuse & Abers 2006），距离沿同一板块的洋壳格求最短路（`_arc_geometry`）。弧的岩浆供给取
   每公里弧长 40 km³/Myr（Dimalanta et al. 2002 为 30–95，Reymer & Schubert 1984 为 20–40），侵入与喷出约 5 : 1
   （White et al. 2006）。侵入部分按弧龄累积，分布在弧轴两侧各 125 km 的三角形截面上（伊豆—小笠原—马里亚纳弧的
   地震剖面，Takahashi et al. 2007），按水下 Airy 系数 (ρm − ρc)/(ρm − ρw) ≈ 0.22 抬升成弧地壳平台
   （`arc_platform`）；弧龄取 400 km 内最近的演化汇聚格的连续汇聚时长。喷出部分建弧火山：沿弧轴按平均间距
   50 km 的一维泊松过程放置（弧上火山没有特征间距，de Bremond d'Ars et al. 1995），每座体积 = 40 × 0.2 × 50 ×
   1 Myr = 400 km³，年龄在最近 100 万年内均匀抽取，和热点火山一样进入格子平均。
   热管火山省只在世界提供潮汐热流史（`tidal_heat_history.yaml`，由引擎读入 `tidal_heat_history`）时生成，纯函数在
   `map/heat_pipe.py`。加热图样取倾角潮在软流圈薄层的 Beuthe 图样 B（`heating_pattern`，Ĥ = 2.5(x² + y²) − 10x²y²，
   全球均值 1），极大在向星点、背星点与两极，四个火山省按最近的极大划分（`province_index`）。当地热管热流 =
   max(q(t)·a·Ĥ − q_plate, 0)，q_plate 为板块按半空间冷却排出的热流（`tidal_physics.plate_heat_flux_w_m2`），
   每 W/m² 合每百万年 5.26 km 岩层（`heat_pipe_rate_km_my`）。`heat_segments` 把时间线分成静息段与潮汐期（阈值
   `active_threshold_w_m2`）：最近 200 万年用世界给定的基准热流，更早到 2000 万年按集合统计带种子抽取；潮汐期各火山省
   的活跃度按 `province_activity_sigma_ln` 随机抽取，最近一期取 `latest_phase_activity`。每块地壳沿板块欧拉极回溯，
   离开所在板块即停止；每段内喷口密度 = 当地热管热流 ÷ 单口功率 2.4×10¹¹ W（木卫一 1.0×10¹⁴ W ÷ 417 个火山口），
   每口建一座 0.4° 的宽缓盾（木卫一盾的坡度 0.2–0.6°），体积 = 单口岩浆量 × min(火山间距 ÷ 板块速度, 段长) ×
   0.2 × 0.5；其余岩浆铺成熔岩流，掩埋更早时段的火山。每块地壳保留现存最高的一座。热管盾生长时已均衡补偿，不加
   建成后的沉降；地壳取稳态，不加高原。地形阶段之后 `summarise_islands` 在最终地表上算峰顶（出水部分按 500 万年的
   e 折时间降低，考艾岛标定）、出水面积与状态（立在陆地上的记为 land volcano），出水部分比格子还宽的火山由网格分辨、
   不计入汇总，写入格子字段 `island_count`、`island_area_frac`、`island_peak_m`
   与 `hotspot_id`，火山格的 `peak_elevation_m` 取目录峰顶；地图目录输出 `island_catalog.json`。

   目录同时输出 `built_relief_m`、`floor_elevation_m` 和 `present_relief_m`。
   建成起伏相对于建成背景海底，当前背景高程为最终格平均减去目录自身格内贡献后相对于海平面的高程，
   当前峰顶高差为 `summit_m` 减去该背景。新增字段便于细剖面与格内贡献使用同一参考态。
   格内体积的沉降近似和出水轮廓的演化近似分别登记，连续剖面接入先核对二者的体积与基底范围。
4. **区域噪声**：低频 fBm（`regional_noise_scale`，陆/海不同振幅
   `regional_noise_amplitude_land_m` / `regional_noise_amplitude_ocean_m`）。
5. **细节噪声。** 在非对称合成中，有走向数据时使用 `_anisotropic_fbm`，否则使用网格上的分形噪声。
   陆地的 `interior_factor` 从边界处的 `interior_noise_floor` 随距离线性过渡到一，陆核处另乘 0.7。
   海洋不使用这项陆地衰减。走滑带的局部增益单独计算。
6. **合成。** 非对称路径把基准地面、边界效应、造山、海沟、热点、区域起伏和细节噪声相加，再执行高程校准与地表处理。

> **边界平滑**（作用于分区，非高程）：最终分区多数投票 `_smooth_partition`
> （4 轮）+ 飞地合并 `_merge_plate_enclaves`，消除锯齿边界。per-plate 地壳下限
> `crust_plate_floor`（默认 0.10）避免整板近零陆壳；泄漏陆壳 `_relabel_leaked_crust`
> 在 base 前重标为洋壳（洒点岛屿只由岛弧/热点/钉扎涌现）。

#### 大陆裂谷的半地堑形态

真实大陆裂谷（东非、贝加尔、盆岭）的主体是半地堑，不是对称地堑：盆地由单一陡倾
边界断层界定，一侧抬升成裂谷肩（footwall），另一侧下沉成盆地（hanging wall）；裂谷
沿走向分段成约 70×130 km 的倾角域，相邻段极性交替（Scholz et al. 1998）。地形合成在地形
阶段的离散边界分支实现四件事：

- **加深裂谷海与速率门控**：大陆裂谷海深度取 0.8 倍，肩部抬升不作用于谷底。扩张速率
  达到 `continental_rift_sea_rate_cm_yr`（默认 6 cm/yr，红海型）时裂谷降到海面以下；
  慢速裂谷（东非型）保持为高出海面的浅地堑。
- **半地堑不对称**：有符号距离 `ds = d · side · polarity`。`side` 由
  `_divergent_side_sign` 按板块归属的规范顺序给出格在边界哪一侧；`polarity` 来自约
  400 km 波长的平滑 fBm，取 ±1，相邻段极性交替。裂谷肩只在 `ds > 0` 的 footwall
  一侧叠加，另一侧是 hanging-wall 盆地。
- **断块**：裂谷带内叠加走向对齐的高频各向异性 fBm，只作用于 `|d| < σ_div`；振幅
  `rift_fault_block_amp_m`（默认 1200 m，需高于区域噪声才能看见），产出沿走向拉长的
  地垒与地堑。
- **裂谷宽度**：由累积伸展量决定，`rift_valley_base_km`（40 km）+
  `rift_valley_rate`（0.06 km/km）× 累积伸展量，上限 `rift_valley_max_km`（150 km）。

洋中脊按全扩张速率分三档（快 > 9 cm/yr 单一轴部高地，慢 < 5 cm/yr 中央裂谷加两侧
裂谷山，中间为过渡剖面），见 §7.5 末段；这些是经验剖面，未等同于 Small（1994）的
全球剖面标定。

### 7.2 老造山带：沿古缝合带的残留山脊

> 实施：`paleo_orogens.py::paleo_orogen_relief`（技术债 43 阶段 E 第 1 步，设计见
> `docs/design/proposals/geology/orogen-topography.md`）；地貌学依据见
> [knowledge/geology/terrain_synthesis.md](../../../knowledge/geology/terrain_synthesis.md) §4.3。

老造山带只来自历史输入：`plate_history.yaml` 中带碰撞年龄的 `sutures`（引擎读入 `paleo_sutures`）。
没有缝合带的世界没有老造山带。每条缝合带沿折线立起一道山脊，脊线高出大陆基准

```
Δh(t) = h_r + (h₀ − h_r) · e^(−t/τ)        t = collision_age_myr
```

τ = 70 My（含均衡回弹的观测拟合，Pazzaglia & Brandon 1996），h_r = 400 m（地球约 300 My、未经再抬升的老带
脊线：阿巴拉契亚南段 587 m、北段 301 m、乌拉尔 359 m，20 万格格子平均高出相邻地台的第 90 百分位）。h₀ 是
本世界典型碰撞的脊线：各碰撞段中值留存缩短量对应的楔形峰高（不超过碰撞型平均高程上限）取中位数
（`orogen_profile.collision_crests_m`）；世界没有碰撞段时取碰撞型上限减大陆基准。横剖面是活动造山带的楔形，
半宽 W = h₀ / tan 0.6°（与 §7.1 第 2b 步的翼部坡度相同），按衰减后的脊线缩放：Δh(t)·(1 − d/W)，d 为到折线的
距离；衰减只降低、不收窄。只作用于非洋壳格子，与造山带剖面取较大者，作为 `orogen` 的一部分在海平面校准
之前叠加；有残留山脊的格子标记 `landform = "orogeny"`。缝合带的 `width_km` 只是古地理倒推的标记宽度。
地质时间轴从起伏倒推年龄时用同一公式的反函数（`paleo_orogens.collision_age_from_crest`）。

### 7.3 内部低地：大陆内部系统性下压

`terrain_synthesizer._apply_interior_lowlands` 按距隆起区的距离逐渐降低大陆内部。计算从距汇聚边界不超过 1 千米的汇聚格开始。
`interior_lowland_origin` 为 `boundary` 时只用这些格子；缺省的 `orogen` 还纳入调用方提供的 `orogen_support`。
这使宽高原的下压距离从造山带外缘起算，而不是从高原内部的板界起算。若没有来源则跳过。
地貌依据见[地形合成知识](../../../knowledge/geology/terrain_synthesis.md)。

```
lowering = depth × smoothstep(d / scale)
elev     = softmax(elev − lowering, sea_level + floor)   # 软钳制，只降陆壳 cell
```

`floor` 把下压**软钳制**在海平面之上（logsumexp 光滑最大值，非硬钳 `max`）——
**校准后的海岸线（目标陆面比）不变**，低地也不会全部堆在同一个高度。在 §7.5
后处理中排在海平面校准之后、岛弧之前；老造山带在校准之前已叠加，随大陆基准一起下压，相对高度不变，裂谷与
盆地则下切（部分低于海平面，成内流湖或内海）。

`interior_lowland_distance_scale_km` 表示距所选来源达到全部下压量的过渡距离，
`interior_lowland_depth_m` 与 `interior_lowland_floor_m` 分别约束下压量和高程下限。
作者给出的区域高程钉扎另在最终地表作用。山前和沿岸平原的宽度、存在范围与岸边高程采用各自的来源依据；
沿岸默认剖面和陆架的陆缘类型均值分别保留其数值重建与海底地形近似的适用范围。

| 参数 | 默认值 | 范围 | 含义 |
|------|--------|------|------|
| `interior_lowland_enabled` | true | — | 是否启用（false = 关闭） |
| `interior_lowland_depth_m` | 600 | 200–1200 | 深部最大下压量（m） |
| `interior_lowland_distance_scale_km` | 1500 | 500–3000 | 下压 0→满深的距离（km） |
| `interior_lowland_floor_m` | 0 | 0–200 | 下压后离海平面最低高度（m，0=海平面） |
| `interior_lowland_origin` | `orogen` | `orogen` / `boundary` | 下压坡度的起点：造山带覆盖范围并汇聚边界，或只用汇聚边界（旧行为） |

**沉积填充**（`_apply_deposition_fill`，紧接内部低地之后）：内部低地把深部压到海平面
以下后，`floor` 软钳制把它们钳到 ~0m（先保住海岸线），并返回**被钳制的 cell 掩码**。
沉积填充**只填这些被钳制的 cell**（内部低地的过冲），把它们填到**溢流点**（通往全球海洋
的最低出口），使其重新排水——参照 [Landlab SinkFiller](https://landlab.csdms.io/generated/api/landlab.components.sink_fill.fill_sinks.html)
（Tucker et al. 2001）；以海洋为源做 priority-flood 得每 cell 的溢流点高度，把被钳制、
且低于溢流点的 cell 填到溢流点。**天然的海/海峡没被钳制，不会被填**。留一小部分盆地
（`lake_fraction`，仅 ≥20 格的大盆地）填到 `spill − lake_depth_m`，标记 `is_lake` 为
外流湖。这样**只调整内陆海拔、不动海岸线**（陆地面积比保持 28%）。

| 参数 | 默认值 | 范围 | 含义 |
|------|--------|------|------|
| `deposition_enabled` | true | — | 是否启用 |
| `lake_fraction` | 0.2 | 0–1 | 留作外流湖的盆地比例 |
| `lake_depth_m` | 50 | 10–400 | 湖面低于溢流点深度（m） |

### 7.4 洋底年龄-深度沉降（板块冷却模型）

开启 `ocean_age_depth_enabled` 后，`terrain_synthesizer._compute_ocean_age_depth` 优先采用洋壳格已有的有限年龄
`crust_age_myr`。没有年龄时，沿洋壳分别求到扩张源和汇聚边界的最短路径距离 `d_div` 和 `d_conv`。
若两者均可达且距离之和大于零，则用两者的比值估算年龄；否则保留原背景。

```
age_myr = ocean_max_age_myr × d_div / (d_div + d_conv)
depth_m = min(ocean_max_age_depth_m, ocean_ridge_depth_m + ocean_subsidence_coeff × sqrt(age_myr))
```

第一式只用于估算，第二式也适用于已有年龄。`ocean_floor_m` 返回负的深度值。配置对象默认的轴部深度为 2,500 米，
沉降系数为每平方根百万年 350 米，估算年龄上限为 100 百万年，冷却水深上限为 5,500 米。
海沟挠曲和[连续扩张轴](tectonic-landforms.md#从接触段到高程)属于不同的地貌贡献。

### 7.5 后处理（顺序）

合成后按序执行（弧/造山带增加高程，架/平原必须最后，否则被覆盖）：

1. **海平面校准（倒水）**：在按高程排序的累计面积曲线上求海平面，使陆面比例 = `target_land_fraction`；曲线在相邻格子高程之间线性插值，解随高程连续变化，一个海岸格的浮点末位差异不会让全图平移一个高程空隙（§8；该值未在
   terrain_config 显式配置时，从 planets.yaml 的 `hydrosphere.water_coverage` 推导为
   1 − 水覆盖率，保证设定文档与生成地形不脱节）。
2. **内部低地** `_apply_interior_lowlands`（见 §7.3）：按所选隆起区计算测地距离，
   大陆内部按 `depth × smoothstep(d/scale)` 下压。
3. **坡面扩散** `_apply_hillslope_diffusion`（`mesh_surface_process.py`）在地质工作网格上做
   一次隐式有限体积线性扩散，松弛网格尺度的尖峰。相邻格通过共享边交换体积，
   后向欧拉法通过一次稀疏求解更新高程，海域固定在海平面作为基准面。
   有效扩散系数在网格尺度上标定：地球重力、20 Myr 历史窗口下取 50 m²/yr，衰减 200 km 以下
   的粗糙度而保留 300 km 以上的山带；系数随地表重力缩放。时间取世界声明的构造历史
   （quick 用 `initial_boundary_age_my`，evolving 用模拟时长）；未声明历史的世界不改变地形。
   降水因子需要 terrain → climate 两遍构建，当前不引入。该步只更新陆地，跨境输出体积记入
   下一步的陆架沉积供给。
4. **沉积填充** `_apply_deposition_fill`（见 §7.3）：先把内部低地钳过的盆地填到溢流点；
   随后 `_fill_closed_water_basins` 找出所有不与全球海洋连通的低于海平面盆地，按从全球
   海洋起算的溢口水位填充，只把盆地面积的 `closed_basin_lake_fraction`（默认 5%，取最深处）
   留作湖。这样宽阔构造低地不会变成一个巨型内流海。填充量计入 `sediment_thickness_m`。
5. **岛弧** `_apply_island_arcs`：只在 `island_catalog_enabled` 关闭时运行（岛弧高度加隆起调制）；缺省由岛屿目录
   给出岛弧（见地形合成第 3 步）。
6. **大陆架** `_apply_continental_shelf` 根据连岸的淹没陆壳和陆缘类型确定宽度。活动陆缘的平均宽度取
   `shelf_width_km` 的 45%，其他陆缘取全宽。六面工作网格采用[局部陆架宽度](tectonic-landforms.md#区域地貌)，
   其他网格按海岸来源取淹没范围和采样宽度中的较大值。平台从岸边线性降到坡折深度 `shelf_break_depth_m`，
   坡折以外沿约 4° 的陆坡降到原有海底。每格取剖面在本格范围内的平均。`shelf_width_km <= 0` 关闭此步。
   坡面扩散跨境输出的体积按岸段聚合，作为沉积供给抬升陆架平台：沉积楔在岸边最厚、到坡折减为零，
   因此坡折不产生台阶；每段陆架最多填到 80% 的容纳空间，其余按深海越层处理，计入
   `sediment_thickness_m`。物理依据见
   `docs/knowledge/geology/continental_margins.md`。
   常规非对称合成通过 `active_flexure` 传入同一次 `trench_relief` 计算的下沉板块挠曲作用域；
   这些格保留入沟海底与挠曲地形，陆架和陆坡用于其余陆缘基底。随机数消耗保持一致，
   弧前楔、海底限深与末次海平面校准继续消费实际地表。terrain 缓存版本为 50。
   高斯合成采用原有海沟表达，陆架调用沿用该算法的作用域。
   极性来源与共同接触快照见 6.1 节，连续来源的采用范围见
   [画布管线 2.5.2](../map/canvas-chain.md#252-连续地形来源)。
7. **沿海平原** `_apply_coastal_plain`（`coastal_plain_width_km`）：对所有陆上 cell
   （海拔高于海平面且有海洋邻居）施加海岸过渡，不论地壳类型——O-C 俯冲带下插侧
   （物理上是海沟）和大陆海岸山一起平滑（网格构造第 4.4 节的海岸过渡）。随后施加弧前楔（§7.1 第 2c 步）。
8. **海平面末次微调**（技术债 47）：弧前楔等后处理在第 1 步之后改变了陆地面积。在最终地表上按同一口径再解一次
   海平面，使陆面比例回到 `target_land_fraction`；此时淹没的陆壳已是陆架，海平面只需移动几十米（演示世界约
   −18 m），露出陆架内缘一圈浅滩。陆架不重铺：它随海平面而定，重铺会让校准沿铺陆架之前的陡坡一路追下去
   （演示世界需压低约 480 m）。
9. **地理钉扎** `_apply_geography_pins`：钉扎 authored 高程（最后覆盖）。`pin_exponent>1`
   （削峰）只放大「高于目标」的下压方向，低于目标（海沟）保持线性上拉——避免把
   feature 软边上的深沟 cell 对称指数化抬成山（网格构造第 4.4 节的高程钉扎）。拉动量不超过到目标的偏差
   （最多拉到目标）。分两遍：`pin_crosses_sea_level` 为假的地物（默认，大陆平均海拔一类）只作用于与
   目标同侧的格子——正目标只动陆地、负目标只动海洋——所以不改变海岸线；标为真的地物（陆桥、
   人工海峡）随后作用于所有格子。
10. **不做渐近压缩**：格子值是格子平均高程，海沟的格子平均深度由第 2c 步的挠曲剖面给出，海洋深度上限
    `isostasy_max_ocean_depth_m` 只是沟轴点深度的检验量。陆地上限
    `isostasy_max_continental_elevation_m`（峰顶高度，演示世界 8443 m）不再压缩格子平均高程，造山带的平均高程由
    §7.1 第 2b 步的剖面上限约束；为抹平压缩台阶而设的陆地拉普拉斯平滑一并取消（对称版
    `cortial2019_gaussian` 仍保留旧的海沟凹槽、压缩与平滑）。

常规非对称管线的洋中脊有两条路径。`ocean_age_depth_enabled` 开启时，年龄有效的洋壳格以
年龄—水深关系替换背景高程；边界阶段的 `age_depth_ridges` 对洋壳离散格停用额外脊顶剖面，
避免重复计算年龄为零的洋脊浅化。该停用条件由管线开关决定，没有按单格的 `age_valid` 回退；
不能同时到达离散与汇聚边界的洋底保留基底，也不会因此恢复速率分档的轴部剖面。

开关关闭时，轴部剖面使用 `max(-convergence_rate_cm_yr, 0)` 所给出的局部板块对全扩张速率。
速率不低于 9 cm/yr 时采用轴部高地，不高于 5 cm/yr 时采用中央裂谷与两侧裂谷山，
其间采用中速剖面（Frisch et al. 2011）。三档没有连续插值，振幅还乘平方根速率因子和空间调制。
这些是当前经验剖面，未等同于 Small（1994）的全球剖面标定；物理参照及格均口径见
[洋中脊知识文档](../../../knowledge/geology/mid_ocean_ridge_morphology.md)。

### 7.6 参数表

连续板界的默认非对称地形路径在 `geology/tectonics.npz` 中保存板块、地体和边界几何。
`contact_kind` 按 `tectonics.json` 的 `contact_kinds` 解码，`mountain_first` 和 `mountain_stop`
指定左闭右开的接触段范围。`ridge_edge_relay` 非负时，对应的三段圆弧替代原扩张轴。
生成高分辨率山带后，`fold_xyz` 保存短脊骨架的两个球面端点，`fold_plates` 依次列出下盘和上盘。
这些线是算法选中的缩短前缘，不是从最终高程提取的分水岭。

完整导出还在 `geology/terrain_sources.npz` 保存精简的原生格数据。文件包括冰前地面、冰厚、含冰地面、
沉积厚度及各类构造在格内的贡献。运行 `truth` 后，`writeback_m` 和 `writeback_water_fraction` 分别给出
回采高程与水面比例。`terrain_sources.json` 的 `source` 分别记录高程像元和构造文件的 SHA-256。
地表来源以 `source.grid` 标识工作网格，构造档案以 `cell_grid` 标识格点样本。两者不同时不能按格号关联。
原生格数据不是独立的 8K 冰厚图或水文图。

常规管线可通过 `run_terrain_pipeline(..., source_fields=...)` 按需导出原地质阶段的数值来源。
该选项保留有效的网格、板块、构造与边界缓存，重新计算地形以记录实际阶段值。
`terrain_sources.npz` 保存源网格坐标、各活动山带贡献、古山带包络、基底、边界地形、海沟及弧前表面，
同时保存陆架和平原前后高程、该次计算的低地目标和最终高程。
陆架捕获还保存原岸格编号、实际宽度、岸距、岸边深度及剖面调制；
`shelf_coast_drowned_width_m` 保存与岸相连的淹没陆壳所给出的几何范围，
`shelf_coast_type_width_m` 保存当前陆缘类型采用的观测平均宽度，
`shelf_coast_type_active_mask` 保存该岸格的活动陆缘分类。
三者沿用 `shelf_coast_cell_id` 的来源对应。复算剖面应读取每个接收格的 `shelf_coast_width_m`，不能用类型均值代替。
侧记文件的 `basis` 说明各项依据；类型平均值描述全球观测尺度，局部宽度由相应地质或作者来源补充。
`coastal_plain_blend_fraction` 保存原平原算子的实际混合系数，未参与混合的格子为 1。
这些字段由该次合成的原参数和随机实现取得，来源捕获保持正常数值路径和随机数消耗。
侧记文件 `terrain_sources.json` 采用
`terrain-source-fields-v1`，记录数组形状、单位、缺值语义、地形指纹、半径及源格距。
来源数组在捕获时复制并冻结，消费时校验文件哈希及所用地形指纹。
匹配指纹的缓存重放保留来源档案，地形来源改变后使旧档案失效。
这些数组保存现有计算的信息，解析几何精度仍由原网格及地物来源决定。
独立路径的地表来源按六面工作格排列。网格构造路径使用模拟格，地球半径下 20 万格的典型间距约为 50 千米。
山带解析剖面、挠曲曲线和岛屿目录可在亚格子位置求值，来源捕获保存这些已有信息。
连续查询的取样间距与构造几何的原始精度分别记录。

阶段档案同时保存与源点同序的 `cell_area_km2`、实际大陆地壳指示量
`shelf_continental_crust_mask` 和造山资格 `land_crust_mask`。
`combined_elevation_m` 与 `after_initial_sea_level_m` 给出初次海面校准前后的表面；
`orogen_cap_m`、`after_orogen_cap_m`、`after_interior_lowlands_m`、
`interior_lowland_clamped_mask` 和 `after_deposition_fill_m` 给出实际高程上限及低地响应。
岸坡之后的 `final_forearc_surface_m` 与初次校准采用同一海面基准，
`after_forearc_m`、`after_deep_ocean_clamp_m`、`after_final_sea_level_m` 和
`after_overlay_archipelago_m` 给出后续阶段端点。`final_elevation_m` 是作者约束后的表面。
消费者按这些阶段的实际顺序组合来源，并用相同球面面积核对原生重放及来源体积。
按需捕获也保存 `volcano_cell_mean_m` 和 `arc_platform_m`，分别记录火山体的原格内贡献与弧地壳平台。
侧记的 `source.island_geometry` 使用 `volcanic-cone-sources-v1`，以完整精度保存地物来源、年龄、建成几何和当前背景。
`island_source.catalogue_geometry` 根据当前峰顶与建成翼坡导出连续锥体，其体积与原格内载荷分别保存。
默认地形与目录汇总沿用当前算法，连续几何由来源试点显式消费。
连续来源替换使用实际撤回响应建立背景。原载荷经陆架覆盖、海面校准及作者钉扎后，
对最终高程的贡献随阶段组合而变；研究重放保存各阶段输入与输出，并使目录峰顶消费对应背景。
生产目录的背景估计与实际来源存活分别核对，新的背景定义通过全局验收后再接入汇总。

`geography.build_elevation_pins_at_xyz` 为连续球面查询提供同一作者高程约束，
`terrain_synthesizer.apply_elevation_pin_values` 共用于粗格和连续地表，保留两遍侧别、指数和目标约束。
`shelf_source.ShelfEnvelopeDifferenceSource` 按前陆架地表的海面交线计算连续岸距，
查询原宽度与调制场，将陆架—陆坡剖面与实际背景组成较浅表面包络。
它返回冻结陆架端点差，后续平原、前弧、海底限深、海面与作者约束由消费入口另行组合。
该连续查询用于单独研究，常规地形使用第 7 节的陆架剖面。

| 参数 | 默认值 | 范围 | 物理含义 |
|------|--------|------|----------|
| `continental_elevation_m` | 850 | 400 – 1500 | 大陆基准高程 |
| `oceanic_elevation_m` | -3800 | -5000 – -2000 | 海底基准高程 |
| `continental_airy_enabled` | true | — | 厚度/密度驱动的大陆 Airy 基准 |
| `continental_airy_reference_thickness_km` | 0 | 0 – 60 | Airy 参考厚度；0 = 面积加权平均 |
| `continental_airy_gain` | 1.0 | 0 – 1 | Airy 响应增益（1 = 全部密度差） |
| `continental_airy_craton_damping` | 0.0 | 0 – 1 | 克拉通核内异常缩放（0 = 完全补偿） |
| `tectonic_thickness_field_enabled` | true | — | 构造等静厚度场（替代面积场进入 Airy） |
| `tectonic_base_thickness_km` | 32 | 25 – 45 | 克拉通平场厚度 |
| `tectonic_margin_thickness_km` | 30 | 20 – 32 | 海岸侧裂谷肩厚度 |
| `tectonic_margin_width_km` | 200 | 50 – 500 | 平场到海岸的减薄宽度 |
| `convergence_thickening_enabled` | true | — | 汇聚缩短→地壳增厚开关 |
| `convergence_thickening_width_km` | 300 | 100 – 800 | 增厚高斯核宽度 σ |
| `convergence_thickening_max_km` | 35 | 10 – 50 | 增厚上限（临界楔侧向逃逸） |
| `rift_thinning_enabled` | true | — | 裂谷谷底→Airy 根重铺开关 |
| `rift_thinning_width_km` | 200 | 50 – 500 | 裂谷根高斯核宽度 σ |
| `convergent_uplift_m` | 4000 | 1000 – 5000 | 汇聚边界山脉振幅 |
| `divergent_depth_m` | 2000 | 500 – 2000 | 离散边界山脊振幅 |
| `boundary_influence_km` | 500 | 100 – 2000 | 边界效应影响半径 |
| `mountain_asymmetry` | 0.4 | 0 – 1 | 迎/背风坡不对称度 |
| `rift_axis_modulation` | 0.525 | 0 – 1 | 裂谷宽度沿线调制跨度（σ × [1−m, 1+m]） |
| `rift_meander_km` | 80 | 0 – 200 | 裂谷轴线侧向蜿蜒（±km，0=贴边界） |
| `orogen_meander_km` | 70 | 0 – 200 | 汇聚带剖面中心侧移（±km，0=贴边界） |
| `noise_amplitude_land_m` | 900 | 200 – 1500 | 细节噪声振幅（陆地） |
| `noise_amplitude_ocean_m` | 450 | 200 – 1000 | 细节噪声振幅（海洋） |
| `regional_noise_amplitude_land_m` | 1800 | 500 – 3000 | 区域噪声振幅（陆地） |
| `regional_noise_amplitude_ocean_m` | 1200 | 500 – 2000 | 区域噪声振幅（海洋） |
| `noise_scale` | 2.0 | 0.5 – 5.0 | 细节噪声基础频率 |
| `regional_noise_scale` | 0.5 | 0.5 – 5.0 | 区域噪声基础频率 |
| `noise_octaves` | 6 | 3 – 8 | fBm octave 数 |
| `noise_persistence` | 0.5 | 0.3 – 0.7 | fBm 振幅衰减率 |
| `noise_lacunarity` | 2.0 | 1.5 – 3.0 | fBm 频率增长率 |
| `noise_anisotropy` | 0.3 | 0 – 1 | 各向异性噪声强度 |
| `plate_elevation_spread_m` | 1500 | 500 – 3000 | per-plate 均匀偏移（已知年龄的洋底不加） |
| `continental_undulation_m` | 600 | 200 – 1500 | 地幔流场之外的大陆长波起伏 |
| `interior_lowland_enabled` | true | — | 内部低地开关 |
| `interior_lowland_depth_m` | 600 | 200 – 1200 | 内部低地下压量 |
| `interior_lowland_distance_scale_km` | 1500 | 500 – 3000 | 下压 0→满深距离 |
| `interior_lowland_floor_m` | 0 | 0 – 200 | 下压后离海平面最低高度 |
| `hillslope_diffusion_enabled` | true | — | 网格坡面扩散开关 |
| `hillslope_diffusivity_m2_yr` | 50 | 10 – 300 | 有效扩散系数（地球重力，网格尺度标定） |
| `surface_diffusion_time_myr` | 0 | 0 – 200 | 扩散时间；0 = 取世界构造历史 |
| `deposition_enabled` | true | — | 沉积填充开关 |
| `lake_fraction` | 0.2 | 0 – 1 | 留作外流湖的盆地比例 |
| `lake_depth_m` | 50 | 10 – 400 | 湖面低于溢流点深度 |
| `closed_basin_lake_fraction` | 0.05 | 0 – 0.5 | 所有封闭盆地填到溢口后留作湖的面积比例 |

> **noise_scale 与物理波长的换算**：OpenSimplex 在单位球面 (x,y,z) 上采样，
> 特征波长 ≈ **R / scale**（R = 行星半径，演示世界 = 6817 km）：
> scale 0.5 → ~13,600 km（全球级）；2.0 → ~3,400 km（大陆级）；
> 3.0 → ~2,300 km（板块级）；5.0 → ~1,400 km（区域级）。


---

## 8. 海平面与水系统

> 本章机制横跨多个阶段：海陆分类（`water_class`）在 5/7 地形合成末尾写入，封闭盆地湖泊
> 在冰盖之前标记（§9），极地冰盖在 6/7 独立阶段追加，大内流湖升级在 7/7 导出开头执行（见 §2）。

### 海平面设定

`sea_level_auto` 开启时，`_apply_sea_level_calibration` 按高程从高到低累加格子面积，
在累计面积达到 `target_land_fraction` 的相邻两点之间插值，再把这条水线平移到零米。
若提供地理微调掩膜且覆盖不超过四成格子，校准时排除掩膜内的格子，以免局部修改移动全球水线。
非对称合成还在弧前和陆架等处理后复核陆地面积。日志中的等效水量由地形反算，不是给定水量求解的第三种模式。
关闭自动校准时不做这项整体平移。后续海陆判定使用 `sea_level_offset_m`，默认零米。

### 陆地/海洋分类（water_class）

`water_bodies.compute_land_mask` 把高程不高于水线的网格按邻接关系分组，将格数最多的一组判作全球海洋。
其余格子先归陆地，包括低于海平面的内流盆地。`water_class` 供下游读取，封闭盆地标记和大内流湖的后续分类见第 9 节。
地球观测导入可以使用独立水掩膜。不要把网格分类等同于[全球水文](../map/region-hydrology.md)按栅格面积确定的外海。

### 大陆架检测

大陆架的合成不是用统一水深筛出一圈近岸格。`_apply_continental_shelf` 根据到海岸的距离、陆缘类型、
平台宽度和坡折深度计算陆架与陆坡剖面。`shelf_width_km` 不大于零时跳过。
有海沟挠曲范围时，下沉板块保留入沟前的海底与挠曲地形，不能再用普通陆架填平。

### 极区海陆配置

极区海陆沿用同一套水体分类。陆地冰盖对地面的改高和海上结冰是不同过程，不能用极点最近格的类型代替整个极区的状态。

### 极地冰盖（6/7 追加阶段，`ice_sheets.py`）

极地冰盖在海平面校准、地理钉扎、均衡压缩、平滑与封闭盆地湖泊标记全部完成**之后**追加
（`apply_polar_ice_sheets`，`ice_sheets.py:170`）：冰只堆叠在陆地 cell 上，海平面
维持校准值不动，**海岸线格局不受影响**。
每个 cell 的 `ice_thickness_m` 字段记录冰厚，受载基岩高程为 `elevation − ice_thickness_m`。冰载荷按局地 Airy
均衡压低基岩 `ICE_LOAD_DEPRESSION` = ρ_i/ρ_m ≈ 0.28 倍冰厚（技术债 45），冰面 = 无冰基岩 + 0.72·冰厚；重跑幂等
（先剥旧冰并补回下沉量，再重算，不会重复叠加或重复下压）。
参考地表、受载与未受载基岩、气候边界及高清冰面的阶段合同见
[画布管线第 2.5.13 节](../map/canvas-chain.md#2513-冰盖阶段与高程来源)。
机制分三段：

1. **日照门（无量纲）**：cell 的年平均大气顶（TOA）日照低于本世界赤道值的
   `ice_sheet_insolation_fraction`（0.50）即具备成冰资格——经典的米兰科维奇日照
   控制。年平均由逐日平均日照（Hartmann 2016 式 3.7，与气候层
   `climate_seasonality` 同一实现）对赤纬周期取样平均；太阳常数
   S₀ = 1361·L/d² 由恒星光度与轨道距离解析。门的穿越纬度因此跟随黄赤交角与
   恒星通量走（0.50 在地球 ≈67°；在 ε=14.9° 极区更暗的演示世界 ≈62°），
   换星无需调参。
2. **海陆分域（南北不对称的来源）**：地球上北极圈陆地是苔原而南极承大陆穹丘，
   差异是地理的（北冰洋加热沿岸）而非天文的。以到最近海洋的测地距离
   （多源 Dijkstra，`_distance_to_sea`）复现该机制：距海超过
   `ice_maritime_distance_km`（700 km）的大陆内部建完整穹丘；门内近海陆地只在
   雪线（`ice_cap_snowline_m`）以上长局部冰帽（加拿大北极 / 斯瓦尔巴式，上限
   `ice_cap_max_m`）。地球参照：苔原海岸距海 < ~500 km，Dome A 内陆 ~1200 km。
   邻接边的球面角距由 `_edge_angles` 计算，采用 `atan2(|a×b|, a·b)`。
   向量的长度与方向分别处理，导出坐标的小数截断保持同一角距定义；
   边长以弧度进入图，再乘行星半径得到物理距离。
3. **穹丘剖面（完美塑性）**：冰厚 h(x) = √(2·τ_d·x/(ρ_i·g))，x 为到冰缘
   的测地距离（穹丘子图内从边界 cell 多源 Dijkstra；子图隔离保证冰只在陆地上
   传播、绝不穿过海洋）。驱动应力 τ_d = 40 kPa（观测冰盖范围 50–100 kPa，
   Cuffey & Paterson 2010），世界重力直接进入——重力更大的世界冰更薄。演示世界
   北极核心（≥77°N）冰面均值 ~2320 m、峰值 ~4856 m（南极 Bedmap2 地面冰均值
   ~2048 m，Dome A 4093 m）；南半球晨昏侧大陆全境距海 < 700 km，只出冰帽
   （≤500 m，斯瓦尔巴式景观）。

| 参数 | 默认值 | 物理含义 |
|------|--------|----------|
| `ice_sheet_enabled` | true | 阶段开关 |
| `ice_sheet_insolation_fraction` | 0.50 | 日照门无量纲阈值 q̄(lat)/q̄(eq) |
| `ice_sheet_driving_stress_kpa` | 40 | 完美塑性驱动应力 τ_d |
| `ice_maritime_distance_km` | 700 | 穹丘 / 冰帽分域的距海阈值 |
| `ice_cap_snowline_m` | 1200 | 冰帽雪线（基岩高程门槛） |
| `ice_cap_max_m` | 500 | 冰帽厚度上限 |

**认识论分类与限制**：日照门 + 穹丘剖面 = 近似推导；雪线 / 冰帽上限 / 距海阈值 =
观测拟合（地球北极岸类比）。已知限制：门只看热量——假定极地积雪充足（寒冷极区
在 Myr 尺度即使低降水也持续积累，参照南极），海洋热量输送只通过距海代理进入，
极向热输送极端强的世界可能过冰；气候层交叉校验：冰 cell 年均温应 < 0 °C。
下游衔接：气候层的高程递减率直接吃含冰面的 `elevation`，冰原表面自然得到更冷的
气候（物理正确的反馈）。物理推导与文献全文见
[knowledge/geology/ice_sheets.md](../../../knowledge/geology/ice_sheets.md)。


---

## 9. 封闭盆地湖泊

模拟网格上的 `VoronoiCell.is_lake` 保存供气候、生态、文明与海陆划分读取的湖泊标记。
它不登记正式河道。全球制图读取[原生金字塔](../map/terrain-pyramid.md)的水文版本，
独立画布的局部水文见[画布链](../map/canvas-chain.md)。

### 9.1 沉积填充留下的湖

地形合成的沉积填充（`_apply_deposition_fill`，§7.3）用 `priority_flood_fill`
（`hydrology.py:25`，Barnes et al. 2014 的优先洪泛，O(N log N)）求每个 cell 的溢流
高程：从海洋 cell 出发按高程用最小堆向内扩张，把每个洼地抬到它通往海洋的最低出口。
被内部低地钳制过的盆地大多填到溢流高程；其中一部分大盆地（至少 20 格，比例由
`lake_fraction` 控制）只填到溢流高程以下 `lake_depth_m`，并被标记为 `is_lake`。

### 9.2 低于海平面的闭合盆地

地形阶段之后、冰盖阶段之前，管线调用 `mark_closed_basin_lakes(mesh, sea_level_m)`
（`hydrology.py:118`，调用点 `terrain_pipeline.py:827`）。它委托 `detect_closed_basins`
（`hydrology.py:66`）对低于海平面的 cell 做连通分量划分：最大的分量视为全球海洋，
其余低于海平面的分量是没有出海口的内陆海或盐湖，这些 cell 被标记为 `is_lake`。
沉积填充已经标记的湖泊保持不变。这一判据假设世界有一个占主导的全球海洋；在陆地
占绝对优势、没有全球海洋的世界上，最大分量本身可能是湖泊，函数不对此做特殊处理。

标记在地形表面上进行，因此先于冰盖堆叠。导出阶段开头的
`upgrade_large_endorheic_lakes` 读取这些标记，把面积不小于 6×10⁴ km² 且大部分由湖泊
cell 组成的封闭水体升级为 `water_class` 为 "ocean" 的类海水体（§8）。

### 9.3 流水侵蚀与河网

网格地质阶段只在粗尺度处理坡面输运、沉积与湖盆，不把一条河刻成一整格宽的沟槽。
全球高程与月气候齐备后，[全球水文](../map/region-hydrology.md)独立计算流向、流量和登记河段。
[720 米细化](../map/terrain-refinement.md)可用这些来水组织谷网和侵蚀，但谷线不是河流的指定路径。
细化后的水路必须从落盘高程重新求解。地质层的湖盆标记也不能代替逐月湖泊收支。

## 10. 导出与可视化

标准六面地面每面为 2,560 × 2,560 个像元，经纬度投影为 8,192 列、4,096 行。`truth_min_nodes` 默认是 10 万格。
生成真值时，管线把高程像元分给最近的网格站点，以像元纬度余弦加权统计均高、起伏和峰值。发布网格保存回采的高程，
交换图按块聚合。真值只存高程；不能仅根据含冰地面推断冰厚，也不能把低于海平面的封闭盆地一律视为外海。

| 需要的数据 | 读取位置与含义 |
| --- | --- |
| 高程和编码 | `terrain/truth.json` 的 `cube` 记录六面投影、面宽和像元摘要。六面数组与经纬度 TIFF 共用线性编码，摘要分别核验。`terrain/exchange.png` 是交换图。 |
| 构造来源 | 连续路径的 `geology/tectonics.npz` 和对应清单保存球面几何与接触来源，字段见[构造档案](tectonic-landforms.md#如何读取来源)。 |
| 地表来源 | 捕获阶段来源时，`geology/terrain_sources.npz` 与清单记录地表阶段的贡献，供诊断与下游条件装配使用。 |
| 网格和图层 | `mesh/cvt_mesh.msgpack.gz` 存储模拟网格；[地图系统](../map/map-system.md)负责图层、分支与兼容读取。 |

`elevation_codec.py` 处理交换图编码。图层颜色和卫星观看图由[地表核心](../map/display-raster.md)处理。
当前水文根版接受的输入范围比地质高程导出范围窄，见[原生金字塔](../map/terrain-pyramid.md#裁窗过期与降档)。

## 11. 数据模型

`models.py` 中的 `VoronoiCell` 记录格子位置、面积、地壳与运动属性。`SurfaceGrid` 统一组织邻接与球面区域，
`CubeWorkGrid` 和 `CVTMesh` 分别表示六面工作网格和模拟网格。
`TectonicPlate` 和 `EulerPole` 记录板块与旋转，`MapMetadata` 描述地图。采样后的格号不是独立地体标识。
文件职责与过期条件见[数据模型](../../data-model.md)，气候与后续层见[世界生成管线](../world-generation-pipeline.md)。

## 12. 性能与复算

用 `build_profile.json` 分别比较网格、板块、构造演化、地形、真值物化和导出的耗时。
对比时固定构造模式、格数、根图尺寸和缓存状态。快速模式不能用演化步数估时，浏览器显示耗时也不是地质构建时间。
测量方法见[性能剖析](../../profiling.md)，地貌与水文的验收口径见[地形验证](../map/terrain-validation.md)。
