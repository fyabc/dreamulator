# 体素化契约（共享配方与 Minecraft 导出）

> 当前参考。三维连续尺度浏览由[无缝探索器](seamless-explorer.md)承担，Minecraft 存档导出见
> [Minecraft 存档导出](minecraft-export.md)。当前没有屏上体素渲染或 HTTP 体素端点。
> 本文件说明共享配方常量、Python numpy 对偶与 VXC1 格式契约，以及 Java 版存档导出的多端边界。

## 1. 共享配方与双实现

体素化常量住在 `frontend/src/voxel-core/voxelRecipe.json`（纯数据，无 DOM 依赖）：
palette 34 块、13 群系、海平面 62、噪声、分类、水文、植被、矿石哈希与格式常量。
`voxelRecipe.ts` 是类型化镜像，vitest 与 Python parity 测试双向核对镜像与 JSON 一致。

前端 `frontend/src/voxel-core/` 当前服务两类用途：

- `frontend/src/viewers/packs/terrainDiagnosticFixtures.ts` 使用 `hashDraw` 生成地形诊断样例；
- `voxelExchange.ts` 通过 Node 桥为 Python parity 测试提供标量参考与 VXC1 交叉解码。

核心函数包括哈希 RNG（`hashDraw`，计数器整数哈希，块局部、顺序无关）、
`fbmValueNoise2D`（全局坐标哈希格）、`computeWindowScalars`（整窗标量）、
`chunkFields`（halo patch → 16×16 块字段）、`vegetationOverlays`、`columnStack` 与
VXC1 编解码（`voxelFormat.ts`）。

后端保留一份 parity 钉住的 numpy 对偶 `src/dreamulator/map/voxel_numpy.py`。
Minecraft 导出（`minecraft_export.py`）与 `mc_world_channels.py` 消费同一 numpy 对偶与
`voxelRecipe.json`（经 `map/voxel_core.py::recipe_constants()` 读取）。Node 桥
`node_voxel.mjs` 与 `map/voxel_core.py` 只传标量参考、小 fixture 与 VXC1 交叉解码，
由 `tests/test_map/test_voxel_core_parity.py` 钉住两端逐位一致。VXC1 编解码函数保留作为
格式契约与可选体素风格复用的基础。

## 2. VXC1 格式契约

窗局部均匀 chunk 网格按 16 列分块，LOD 0–3 使用 stride 2^k，**非四叉树**。
VXC1 头部记录魔数、版本、lod、flags、chunk 坐标与 overlay 数，后接调色板和分列字段；
`voxelFormat.ts` 与 `voxel_numpy.py::encode_vxc1` / `decode_vxc1` 互为镜像。
flags 区分气候群系、水文与植被内容；窗口水文与气候通道由共享的
[区域水文](region-hydrology.md)与条件场提供，导出器不自行发明简化替代。

## 3. 存档导出

命令行和区域地图共用 `minecraft_export.py` 写入 Minecraft Java 存档。输入范围、群系、水文、来源记录和输出格式见 [Minecraft 存档导出](minecraft-export.md)。

## 4. 多端边界与显式降级

- [命令行](../../../usage/cli.md)的 `dreamulator region minecraft` 从细化仓库读取地形、水文与气候，可指定写入目录和高世界参数。
- [区域地图](../../../usage/map-workflow.md#minecraft-存档)在静态站和本机网页中均可生成存档。浏览器以当前选框的数值高程为基础，可选用配套河湖与气候，并在缺少输入时说明限制。它在独立工作线程里生成 ZIP，不依赖服务器的存档下载接口。跨端支持范围见[静态能力矩阵](../frontend/static-capability-matrix.md)。

## 5. 验收状态

共享配方、NumPy 实现与格式契约由 `frontend/src/voxel-core/voxelCore.test.ts` 与
`tests/test_map/test_voxel_core_parity.py` 核对。存档结构、窗口水文与压缩包由
`tests/test_map/test_minecraft_export.py` 覆盖。网页的区块对齐、气候取样与湖面裁剪由
`frontend/src/viewers/packs/minecraftExport.test.ts` 和 `frontend/src/viewers/packs/regionSheet.test.ts` 覆盖。
