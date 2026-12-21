# 性能优化

> 本文记录性能优化的**当前状态与 backlog**：已完成项只留一行「结论 + 效果」，
> 详细的设计与实验过程在 git 历史与 CHANGELOG。性能分析工作流见 [profiling.md](profiling.md)。

## 当前基线

2026-12-22，演示世界 200k、seed=42、`OPENBLAS_NUM_THREADS=4`、`OMP_NUM_THREADS=4`。构建基线
不计 truth 物化：truth 按退场路径处理，8K 图由浏览器统一算法在地质层直接生成。

- 全量强制构建（`build demo --force`）两次实测 202–212 s（不含 truth 物化）；其中一次
  202.4 s = 地质 135.5 s、气候 34.1 s、文明 20.6 s、生态 11.9 s、天文 0.1 s。地质内
  板块与导出各约 26–28 s，地形与网格各约 24 s。
- 地质层强制重建（`build demo --force --only geological`）约 142 s（不含 truth 物化）。
- 构建耗时以每次构建的 `build_profile.json` 为准（统计基线时排除 truth 物化）；前端加载基线见
  [profiling.md](profiling.md) §5.1。

## 已完成优化（按主题）

> 下列前后对照数字是各次改动实施时的实测结果；当前完整基线以上节为准。

- **地质层子阶段缓存**（`terrain_cache.py`）：5 个阶段中间产物 + 指纹
  （seed | config | geography_hash | upstream）；二次构建地质 244 s → 16 s（15×），
  `--force` 禁用。
- **构建跳过上游传播**（`engine/pipeline.py`）：`upstream_ran` 标志 + Climate
  `outputs_exist()`，未改动层全部跳过。
- **Ocean GMRES Jacobi 预条件子**（`ocean_circulation.py`）：ocean 60.2 → 55.6 s。
- **Terrain 合成向量化**（`terrain_synthesizer.py`）：边界效应批量 falloff、
  interior landforms 大圆面预过滤（O(n) dot 预筛掉 >95% 远离 cell）、
  `CVTMesh.cell_xyz/lon/lat` 坐标缓存、海平面校准排序+前缀和——terrain
  114 → 59.8 s（-47.7%）。
- **前端代码分割**（`App.tsx`/`vite.config.ts`）：React.lazy 拆 8 页 + vendor
  chunks + `gcTime: 1min`——首页 JS -60%。
- **MessagePack + Web Worker**（`client.ts`）：cvt_mesh 传输 -50%，解析不阻塞主线程。
- **Tectonic BFS → scipy 稀疏图**（`tectonic_simulator.py`）：预建 CSR 邻接。
- **构造演化提速**（`_partition_kernels.py`、`tectonic_simulator.py`、`plate_generator.py`）：带权重剖分的
  多源最短路搬进 numba（同一个堆、同样的出堆顺序）；圆弧松弛里按板块对分组边界格与找飞地改用数组和 scipy
  连通分量，翻转判定向量化；只写有变化的格子板块编号；大陆减速用一次算好的布尔掩膜。结果逐格不变，构造演化
  203 s → 88 s。
- **跨世界共享网格缓存**（`terrain_cache.shared_mesh_cache_dir`）：网格只取决于格点数、抖动、Lloyd 迭代、
  半径与种子，同设置的世界复用同一份（默认 `~/.cache/dreamulator/meshes`，`DREAMULATOR_MESH_CACHE`
  覆盖，置空关闭），新世界省去约 22 s。
- **Numba JIT 噪声内核**（`noise_kernels.py`，`numba>=0.61`）：逐 cell
  `opensimplex.noise3`（~44 µs）→ 编译 3D Perlin（~0.1 µs），确定性保持
  （显式种子排列表、逐点独立求值；换后端不逐位一致是已记录口径）。
- **画布水文 numba 内核 + 分带 D8**（`_hydrology_kernels.py`、`canvas_hydrology_tiled.py`、
  `canvas_pipeline.py`，2026-10-30）：S2 逐块填洼的带标签 Priority-Flood 与 PF+ε 平地
  整平从纯 Python 堆搬进 numba（平坦数组二叉堆，(水位, 格号) 字典序，float64 计算、
  存回原生 dtype 后再入堆），纯 Python 版保留为参照实现并由测试逐位断言等价；单块
  2048² float32 填洼约 3.6 s（纯 Python 每块 30 分钟以上且在海洋主导画布上元组堆
  OOM）。河段提取的拼装路径 D8 改分带（带内局部 best/接收格 + 上下文切片复用
  `_shift`），去掉全图 `mgrid`/`np.where` 链（20480×18432 画布上单发 2.81 GiB 的
  int64 临时多份，峰值 >20 GiB）；径流权重按粗格行分块平铺替代 `np.kron`，排序直接
  用 argsort 的 NaN-排后语义替代 `nan_to_num` 全图拷贝，累积排序由上游返回复用。
  接收格与权重相对旧实现逐位一致（含海、平地与缺角的合成地形验证）。

## Backlog（未完成）

| 优先级 | 目标 | 文件 | 预期 |
|--------|------|------|------|
| P1 | 布尔 mask listcomp → 向量化 | terrain_synthesizer.py | 1.5-2×（`[c.crust_type == ... for c in cells]` 族） |
| P1 | 网格保存去掉 JSON 中间层与正则截断小数 | map/export.py | 导出 25 s → 约 8 s；需保证小数截断语义不变 |
| P2 | 热管火山的逐时段回溯向量化 | island_catalog.py | 约 10 s → 数秒 |
| P2 | S2 河段提取去拼装化（分块 D8 + 跨块转移，接 `accumulate_canvas_tiled` 波次） | canvas_pipeline.py | 拼装路径内存与画布同阶（54 块画布约 15 GiB 地板），分块化后可跑大陆级画布不受单机内存限制 |
| P2 | useCellIdMap Web Worker | useCellIdMap.ts | KD-tree 构建不阻塞主线程 |
| P2 | Progressive cvt_mesh loading | 前端 | 首帧渲染提前 2-5 s |
