# 体素化契约（共享配方与 Minecraft 导出）

> 当前参考。三维连续尺度浏览由[无缝探索器](seamless-explorer.md)承担，Minecraft 存档导出见
> [Minecraft 存档导出](minecraft-export.md)。当前没有屏上体素渲染、静态体素导出或 HTTP 体素端点；
> 本文件说明共享配方常量、Python numpy 对偶与 VXC1 格式契约，以及命令行 MC 导出的多端边界。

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

## 3. 命令行 Minecraft 导出

`src/dreamulator/cli_region_grid.py::region_minecraft` 是当前唯一的用户入口，命令见
[命令行参考](../../../usage/cli.md)的 `region minecraft` 行。命令先校验或重建全球条件场，
再从统一细化仓库读取窗口高程、逐月气候与区域水文，并调用
`minecraft_export.py` 写成 Minecraft Java 存档；格式、群系、溯源护照与已知限制见
[Minecraft 存档导出](minecraft-export.md)。

## 4. 多端边界与显式降级

- **CLI**：提供 `dreamulator region minecraft`，是 Minecraft 存档导出的正式入口。
- **API**：不提供 voxel manifest/chunk/overview 端点，也不提供 MC 存档下载端点。
- **静态站**：没有前端 voxel 或 MC 导出界面；需要存档时显式使用命令行
  `dreamulator region minecraft`。能力矩阵见
  [静态能力矩阵](../frontend/static-capability-matrix.md)。

## 5. 验收状态

共享配方、numpy 对偶与格式契约由 `frontend/src/voxel-core/voxelCore.test.ts` 与
`tests/test_map/test_voxel_core_parity.py` 钉住；Minecraft 导出由
`tests/test_map/test_minecraft_export.py` 与 CLI 命令树测试覆盖。屏上体素渲染不在当前产品范围内，
原浏览器首屏与帧率验收不适用；Playwright 量化 harness 仍属于未实现项。
