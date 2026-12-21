# 体素化契约（Minecraft 导出与可选体素复用）

> 当前参考。浏览器屏上体素视图已退役，三维浏览由[无缝探索器](seamless-explorer.md)承担。
> 本文件保留体素化规范核心（`frontend/src/voxel-core/`）、Python numpy 对偶、VXC1 端点与
> Minecraft 存档导出的契约。屏上体素前端模块已清除；`voxel-core` 继续供诊断 fixture 与
> Python parity 消费，探索器天空噪声使用独立的 `viewers/voxel/atmosphereSky.ts`。MC 存档导出
> 为 Python 独立实现（`voxel_numpy`），以自有测试钉住，不依赖 TS 屏上模块。验收 harness 以
> CDP 探针 + vitest 量化（仓库无 Playwright 依赖）。

## 1. 一份体素化契约与双实现

体素化的规范核心是 `frontend/src/voxel-core/`（纯 TypeScript，无 DOM/three 依赖）：
配方常量单源 `voxelRecipe.json`（palette 34 块、13 群系、海平面 62、噪声/分类/水文/
植被/矿石哈希/格式常量），类型化镜像 `voxelRecipe.ts` 由 vitest 与 Python parity
测试双向钉住。核心函数包括哈希 RNG（`hashDraw`，计数器整数哈希，块局部、顺序无关）、
`fbmValueNoise2D`（全局坐标哈希格）、`computeWindowScalars`（整窗标量）、
`chunkFields`（halo patch → 16×16 块字段）、`vegetationOverlays`、`columnStack`、
VXC1 编解码（`voxelFormat.ts`）。

后端热路径保有一份 **parity 钉住的 numpy 对偶** `src/dreamulator/map/voxel_numpy.py`
（16M 列不能过 JSON 桥）；Node 桥 `node_voxel.mjs` + `map/voxel_core.py` 只传标量参考、
小 fixture 与跨解码，供 `tests/test_map/test_voxel_core_parity.py` 钉住两端逐位一致。
Minecraft 导出（`minecraft_export.py`）消费同一 numpy 对偶与哈希 RNG，因此存档与
浏览器产物在同输入下几何一致（植被位置在哈希 RNG 切换时变更过一次，已记录）。

体素化产物由 API 侧 numpy 对偶生成（端点见 §3）；浏览器端的 VXC1 生产者与屏上渲染已随
屏上体素引擎退役，前端 `voxel-core` 仅保留格式/配方与 parity、诊断 fixture 用途。VXC1
契约保留供 Minecraft 存档导出、可选体素风格复用与契约测试使用。

## 2. 体素网格、流式与 LOD 契约

窗局部均匀 chunk 网格（16 列/chunk），LOD 0–3 stride 2^k，**非四叉树**（与 L1 展示
栅格的均匀逐层约定一致）。调度器复用 td-core 的 `coveringTiles`/`tileKey` 原语，
与 TD 瓦片共用一个调度家族。最粗 LOD 恒覆盖全窗作背景；细 LOD 按相机距离带
（8/24/64 chunk）与距离门控（200/600/1600 列）流式；并发 6 fetch、LRU 1500 驻留、
非 desired 驻留隐藏防重叠 z-fight；LOD 偏置 + 对数深度缓冲保证细块顶面赢深度测试。
首屏为渐进式：粗块中心向外逐块到达（暖缓存实测 <1 s），不等整窗 overview 编码。

网格化为 culled faces：顶面 + 邻接侧面（1-ring border，无需邻块 fetch）+ 边界 skirt
遮 T-junction 缝；水面独立透明几何；植被为内面剔除的单位立方 + alpha-cutout 交叉
quad。纹理为程序化 16×16 pixel-art atlas（`voxelTextures.ts`，原创像素噪点，非
Mojang 素材），面 UV + MC 式方向面 shading；开销仅一张 256² 纹理与 UV 属性。

## 3. API 端点与缓存

`src/dreamulator/api_routes/voxel.py`（注册同 refinement-repo 前缀）：

- `GET …/refinement-repo/voxel-manifest?lat&lon&span_km&span_km_y&tier&profile&seed&trees&tall`
  → manifest（标量、几何、lodGrids、flags、window）。无持久瓦片 → **204**（由客户端按其数据路径
  处理）。暖缓存命中（窗参数+条件指纹+瓦片数匹配）直接返回缓存 manifest。
- `GET …/refinement-repo/voxel-overview/{lod}?fingerprint&tier` → 整 LOD bundle（gzip）。
- `GET …/refinement-repo/voxel-chunk/{lod}/{cz}/{cx}?fingerprint&tier` → 单 VXC1（gzip，
  ETag/304）。指纹不符 → 409（客户端重取 manifest）。

缓存目录 `planet_dir/refinement/voxel/<tier>/<key>/`：key = sha256(window_fingerprint +
recipe sha + 模块 digest + seed/trees/tall)[:16]，复用 `region_hydrology.window_fingerprint`
（水文/体素同步失效）。窗输入 npz（**uncompressed**，17M 列窗约 480 MB，zlib 会加几十秒）、
meta.json、manifest.json、逐 chunk 磁盘缓存 `chunks/l{lod}_{cz}_{cx}.gz`；窗数组进程内
LRU（maxsize 2）避免逐 chunk 重读 npz。服务端窗上限 8192 列/边（内存规则注释在案）。

## 4. 静态路径与显式降级

静态站（无后端）不提供体素导出或 VXC1 端点：浏览器端生产者已随屏上体素引擎退役，
Minecraft 导出作为命令行功能保留。能力矩阵行见
[能力矩阵](../frontend/static-capability-matrix.md)。

## 5. 验收状态

体素化契约由 `voxel-core` 的 vitest 与 Python numpy 对偶的 parity 测试钉住，Minecraft
导出以自有测试验证。屏上体素渲染前端移除后，原浏览器的首屏与帧率验收不再适用；
Playwright 量化 harness 仍属于未实现项。
