# 板块边界推断（map plates）

> 状态：已实现（2026-12-05）。使用说明见 [CLI 参考](../../../usage/cli.md#板块边界推断map-plates)。
> 对应源码：`src/dreamulator/map/plate_inference/`、`src/dreamulator/cli_plate.py`、
> `src/dreamulator/map/importer.py`、`src/dreamulator/map/models.py`。

## 1 定位与边界

这条管线回答一个独立问题：给一张全球 2:1 高程图，哪里像板块边界，按这些边界能把
地表分成哪些板块。它不是世界构建的默认步骤，也不输出板块运动、地壳类型或欧拉极；
它只给出边界概率场、板块标签和边界几何。

模型是在地球高程和 PB2002 板块边界标签上训练的。对架空世界，输出的含义是
“与地球训练域最相似的边界候选”，不是物理反演；CLI 会把这个限制写进 `run.json`
和警告。海洋部分尤其只能给出洋盆尺度的粗略结果。

## 2 输入与高程映射

输入必须是 2:1 等距圆柱图（例如 4096×2048）。`map plates` 调用
`import_heightmap_metres`，由 `ElevationMapping` 决定图像值如何变成米：

- `range`：图像同时包含陆地和海底，`min_m + value·(max_m − min_m)`；
- `threshold`：land-only 图，阈值以下为海，海底没有数据；
- `metres`：浮点 TIFF 的值已经是米。

`--mapping-file` 可读入完整映射；否则用 `--min-m/--max-m/--sea-level/--sea-level-m/
--curve/--gamma/--seafloor-m` 构造。高程范围对结果非常重要：同一张 PNG 用不同的
`min_m/max_m` 会改变陆地掩膜和特征尺度，尤其是海岸和深海距离。

默认 `--ocean-mode auto`：`threshold`/`seafloor_assumed`、几乎全陆、或海洋深度近似常数
（标准差小于 50 m）时使用回填模型；其余使用完整海底模型。

## 3 特征

先把导入的高程和陆地掩膜最近邻采样到网格单元，再把单元值按 `grid_index` 栅格化回
4096×2048。训练时的特征就是这个“单元栅格化”口径；直接把原始 4096 DEM 送入模型会
改变分布，不能复现标定结果。

在栅格上依次计算：

| 特征 | 计算 |
|---|---|
| `elev` | 米制高程 |
| `anom_s` | 高程减 σ=8 像元高斯模糊 |
| `anom_m` | 高程减 σ=28 像元高斯模糊 |
| `relief` | 35 像元窗口的极大值减极小值 |
| `relief_200` | `relief` 再做 35 像元极大值 |
| `slope` | Sobel 梯度，经度方向乘 cos(lat) |
| `coh` | σ=10 的结构张量相干性 |
| `rough` | 陆地掩膜的 Sobel 边缘再做 σ=6 高斯模糊 |
| `log_dist_coast` | 陆地到海洋的欧氏距离；海洋用陆地的对应列 |
| `log_dist_deep` | 到 ≤−200 m 深水区的距离 |
| `log_dist_trench` | 到 ≤−7000 m 海沟的距离 |

每个值都只保留网格单元位置的采样，特征矩阵形状为 `(n_cells, 11)`。

## 4 模型

`model_data/` 有两个 checksum 固定的模型文件：

- `earth_full_trees.npz`：用真实海底训练的完整模型（约 0.81 MB）；
- `earth_backfill_trees.npz`：把海洋替换为中轴脊 + 3 cm/yr 年龄–深度 +
  84 km 陆架回填后训练的 land-only 模型（约 0.82 MB）。

两者都包含 `land`、`ocean`、`coastal`、`inland` 四个梯度提升树集合（300 iter、depth 6、
lr 0.08、L2 1.0，原训练使用 scikit-learn 1.9.1）。模型已导出为扁平的树节点数组，
运行时用 NumPy + Numba 遍历，不需要 scikit-learn。推断时按“海洋 / 海岸 300 km 内 /
内陆”分别调用 `ocean`、`coastal`、`inland`，得到每个单元的边界概率。完整地球场的
交叉验证结果：陆地 AUC 0.786/AP 0.092，海洋 AUC 0.850/AP 0.372；回填场的陆地
AUC 0.783/AP 0.107，海洋 AUC 0.589/AP 0.094。

加载时校验 manifest 的 SHA-256、字节数、特征顺序和格式版本；不通过就拒绝加载。模型
文件不是用户输入，不提供任意模型目录。

## 5 分割

1. 在网格单元上计算局部场复杂度（自身和邻居均值，按 5/95 分位归一），种子间距为
   `40 + 360·(1−complexity)` km，取 2500 个盆地种子。
2. 以 `p ≥ 0.50` 为硬障碍，用多源 Dijkstra（`warped_voronoi`）得到初始分水岭。
3. 对区域邻接图按长度加权平均置信度优先合并；合并后面积超过 40% 时跳过；面积超过
   10% 且共享边至少 20% 长度满足 `max(p) ≥ 0.80` 时禁止合并。
4. 所有保留边置信度达到 0.58 时停止，不再强制指定板块数。
5. 做单邻居合并、单连通分量/单边界环清理、6 轮边界平滑和再次清理；标签按面积降序
   重编码为 `P01`、`P02`……

这些常数来自地球原型；换数据集或改变特征分辨率需要重新标定。

## 6 输出

`write_artifacts` 写出：

| 文件 | 内容 |
|---|---|
| `plates.png` | 4096×2048 RGBA 板块颜色与黑色边界 |
| `plate-ids.png` | 16 位灰度，值 = 板块序号 + 1 |
| `plate-boundaries.png` | 透明背景边界叠图 |
| `boundary-field.png` | 16 位边界概率 |
| `plate-candidates.json` | `dreamulator.plates.v1` 记录各候选板块的面积、质心、颜色和边界长度。 |
| `run.json` | `plate-inference-run/v1`：输入 SHA、mapping、模型、网格、参数、耗时、警告 |
| `plate-boundaries.geojson` | 可选，按板块对分组的 MultiLineString |

`plate-candidates.json` 与 `run.json` 供后续接入浏览器和 API。候选分区不含欧拉极，不写入世界的 `geology/plates.json`。PNG 供直接查看和叠图。

## 7 网格与性能

默认生成 200k 单元、jitter 0.3、Lloyd 8、seed 42 的基础 CVT 网格，并缓存为紧凑
npz 到 `~/.cache/dreamulator/meshes/`（`DREAMULATOR_MESH_CACHE` 可覆盖或禁用）。
`--mesh` 可以直接复用已有的 `cvt_mesh.msgpack.gz`。首次运行需要构建网格，之后
单次推断约 1–2 分钟；`run.json` 把 mesh 阶段和推断阶段分开记录。

4096 特征在内存里逐个计算、采样、释放；峰值约 0.5–1 GB。不要同时跑多个 200k 推断。

## 8 限制

- 模型是地球标定的；架空世界的高程尺度、海岸形态和洋壳特征可能偏离训练分布。
- 回填海底只有中轴脊 + 年龄–深度 + 陆架，不包含洋内多脊、转换断层和微板块，
  海洋板块只能视为粗略分区。
- 输出没有板块运动、边界类型、欧拉极或时间演化；这些留给后续的构造反演。
- 模型以扁平树数组发布，运行时只依赖 NumPy + Numba；重新训练仍可在离线环境使用
  scikit-learn，但发布包不依赖它。
