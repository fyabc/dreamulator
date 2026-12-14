# Minecraft 存档导出（region minecraft）

> 状态：已实现（v2 通道版，2026-12-14）；现行实现 `src/dreamulator/map/minecraft_export.py`
> 与 `src/dreamulator/map/mc_world_channels.py`，CLI `cli_region_grid.py::region_minecraft`。
> 未实现：城市/道路结构（见 [城市生成提案](../../proposals/civilization/city-generation.md)）、
> 异星自定义 biome datapack、增量重导与流式写盘、golden-file 与真实 MC 冒烟测试。

## 1. 定位

存档是**统一细化仓库的下游消费者**，不是独立生成器：CLI 先按指纹校验/重建全局条件场，
再 `RefinementStore.query_window` 取选定档位（truth/90m/30m）的高程瓦片，喂给导出器。
v2 起同一窗口还采样条件场的气温/降水通道（`make_conditioning_tile_provider`），
并在窗口内自算水文，使存档成为世界数据的投影而非高程玩具。

## 2. 通道与物理口径

- **高程**：仓库瓦片（truth 兜底），米制；垂直比例 `vertical_scale_m_per_block`
  （默认 auto-fit，`--real-scale` 为 1:1 并按需启用 tall datapack Y=-64..1967）。
- **水文：暂不接入**（作者裁决 2026-12-14）。曾有的窗口级 D8/priority-flood 自算已退役删除；
  内陆河湖待**仓库水文通道**（区域水文待办）落地后接入，与画布 S2 路由同族，避免第二套轻量实现。
  当前水体只填海平面以下（`SEA_LEVEL_Y=62`）。
- **群系**（`climate_biome_ids`）：有气温/降水通道时按 Köppen-lite 映射
  （desert/badlands/savanna/jungle/taiga/snowy_plains/forest/plains），海岸/山峰/雪线类仍由
  高程保留；雪线改用引擎温度 ≤0 °C 的最低海拔。映射阈值为声明经验值，非物理推导。
- **植被**：树种随群系（jungle/acacia/cactus/spruce/oak-birch），密度以降水作 NPP 代理调制；
  全部 seed 化，同种子逐位一致。
- **矿石**：空间哈希混入 seed，不同世界矿脉不同。

## 3. 格式与兼容

零依赖手写 Anvil：大端 NBT、1.16+ non-spanning 64-bit 打包、4×4×4 群系调色板、
4 KiB 扇区 `.mca`、zlib。默认写 1.20.4（DataVersion 3700）靠原版 DataFixer 升级；
另支持 26.3（5023，dimensions 布局）。单 chunk 超过 255 扇区（>1 MiB）**报错**而非静默截断。
tall 世界用原版 `dimension_type` datapack 突破高度；real-scale 下超过 1967 m 的地形仍会在
`max_y-12` 截断，需要压缩档（待做）。

## 4. 溯源护照

`dreamulator_mc.json` 记录机器可读字段：world/branch/lat/lon/span_km/tier/profile/
conditioning_sha256/seed/horizontal_m_per_block/vertical_scale_m_per_block/sea_level_y/
max_y/tall_world/climate_driven_biomes/spawn/preview 路径。
水平比例 = span_km×1000/blocks_x；F3 坐标与经纬度可逆换算依赖水平+垂直比例与窗口中心。
`preview.png` 为水体深度染色 + NW 晕渲 + 树冠叠加的俯视图。

## 5. 已知限制

- 内陆河湖无水：水文待仓库水文通道（区域水文待办）；窗口自算 D8 已按作者裁决退役。
- 群系映射为 Köppen-lite 经验阈值，异星非水溶剂世界不适用（待自定义 biome datapack）。
- 全 chunk 字节先驻内存再写盘；大 real-scale 世界需逐 region 流式+并行（待做）。
- 缺 Heightmaps/structures/光照数组而 `isLightOn=1`、`Status=full`；真实 MC 光照/出生冒烟待测。