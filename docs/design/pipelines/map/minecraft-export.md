# Minecraft 存档导出（region minecraft）

> 状态：已实现（v2 通道版，2026-12-14）；现行实现 `src/dreamulator/map/minecraft_export.py`
> 与 `src/dreamulator/map/mc_world_channels.py`，CLI `cli_region_grid.py::region_minecraft`。
> 未实现：城市/道路结构（见 [城市生成提案](../../proposals/civilization/city-generation.md)）、
> 异星自定义 biome datapack、增量重导与流式写盘、golden-file 对照测试。

## 1. 定位

`dreamulator region minecraft` 是当前 Minecraft 存档导出的唯一入口，静态站与本机 API 不提供对应端点。存档是**统一细化仓库的下游消费者**，不是独立生成器：CLI 先按指纹校验/重建全局条件场，
再 `RefinementStore.query_window` 取选定档位（truth/90m/30m）的高程瓦片，喂给导出器。
同一窗口还采样条件场的气温/降水通道（`make_conditioning_tile_provider`），并计算
[区域水文通道](region-hydrology.md)（画布 S2 族 + Turc–Pike 径流权重），
使存档成为世界数据的投影而非高程玩具。

## 2. 通道与物理口径

- **高程**：仓库瓦片（truth 兜底），米制；垂直比例 `vertical_scale_m_per_block`
  （默认 auto-fit 把高程量程装入 Y=62..285，但**垂直夸张倍数上限默认 2×**
  （`--max-exaggeration`，作者 2026-12-15 裁决）——auto-fit 单独可达 ~15×，
  会把真实 20° 坡变成近垂直 cliff；`--vert-scale` 显式覆盖；`--real-scale` 为 1:1
  并按需启用 tall datapack Y=-64..1967）。
- **水文**：来自[区域水文通道](region-hydrology.md)（仓库派生，画布 S2 族）。
  海洋填到 `SEA_LEVEL_Y=62`；封闭盆地湖按湖面水位抬升水面
  （`SEA_LEVEL_Y + lake_level_m / vertical_scale`）。河道按汇流量下切 1–4 格
  （随汇流量对数增长），河床铺沙砾：常年河与湿润区（年降水 ≥250 mm）的季节河
  充水到床面上一格，干旱区的季节性河道只留干河床。
- **群系**（`climate_biome_ids`）：有气温/降水通道时按 Köppen-lite 映射
  （desert/badlands/savanna/jungle/taiga/snowy_plains/forest/plains），海岸/山峰/雪线类仍由
  高程保留；雪线改用引擎温度 ≤0 °C 的最低海拔。映射阈值为声明经验值，非物理推导。
  海滩沙是距水约 300 m 的海岸带（海底仍铺沙），不是高程片——湿润低平原保留气候地表。
- **植被**：树种随群系（jungle/acacia/cactus/spruce/oak-birch），密度以降水作 NPP 代理调制；
  全部 seed 化，同种子逐位一致。
- **矿石**：空间哈希混入 seed，不同世界矿脉不同。

## 3. 格式与兼容

零依赖手写 Anvil：大端 NBT、1.16+ non-spanning 64-bit 打包、4×4×4 群系调色板、
4 KiB 扇区 `.mca`、zlib。默认写 1.20.4（DataVersion 3700）靠原版 DataFixer 升级；
另支持 26.3（5023，dimensions 布局）。单 chunk 超过 255 扇区（>1 MiB）**报错**而非静默截断。
每 chunk 写 Heightmaps（MOTION_BLOCKING / WORLD_SURFACE / OCEAN_FLOOR，按世界高度
9/11 位打包列）；`isLightOn=0` 声明未存光照，由原版光照引擎在加载时传播天空光与方块光——
不存光照却声明 `isLightOn=1` 会让整片 chunk 因缺失天空光渲染成纯黑。
tall 世界用原版 `dimension_type` datapack 突破高度；real-scale 下超过 1967 m 的地形仍会在
`max_y-12` 截断，需要压缩档（待做）。

## 4. 溯源护照

`dreamulator_mc.json` 记录机器可读字段：world/branch/lat/lon/span_km/span_km_y/tier/profile/
conditioning_sha256/seed/horizontal_m_per_block/vertical_scale_m_per_block/sea_level_y/
max_y/tall_world/climate_driven_biomes/rivers_cells/lake_cells/spawn/preview 路径。
导出栅格本就是矩形（blocks_x 与 blocks_z 各自由数组宽高推出），矩形窗口另记 span_km_y。
像素间距各向同性，水平比例 = span_km×1000/blocks_x；F3 坐标与经纬度可逆换算依赖水平+垂直
比例与窗口中心。`preview.png` 为水体深度染色 + NW 晕渲 + 树冠叠加的俯视图。

## 5. 已知限制

- 水文在窗口边缘截断（路由以裁切边界为出口），跨境大河下游不连续；全球水文通道待接。
- 河流只有单格宽河床与静态水面，无流向/流速方块状态；河道形态学（曲流、河漫滩）待做。
- 群系映射为 Köppen-lite 经验阈值，异星非水溶剂世界不适用（待自定义 biome datapack）。
- 全 chunk 字节先驻内存再写盘；大 real-scale 世界需逐 region 流式+并行（待做）。
- 光照靠原版加载时重算（`isLightOn=0`），大世界首次进图有可见的重光照耗时；
  structures/block_entities 仍为空；真实 MC 进图冒烟（光照、出生与渲染）已由作者验收通过；
  golden-file 对照测试待补。