# 浏览器局地 3D 体素视图（G3，已被无缝探索器继任）

> 状态：屏上体素渲染已退役（2026-12-17，作者裁决）；继任者为无缝探索器
> （`/worlds/:w/explore/:planetId`，平滑高度场 + 客户端合成器影像 + 全球曲率裙边，
> 见 private 计划 seamless-explorer）。本文保留体素化契约的技术参考，供 MC 存档导出
> 与可选体素风格复用。
> 体素前端模块（mesher、textures、browserVoxelSource、voxelChunk worker、屏上 viewer）
> 已清除；`voxel-core`（TS 规范核心）保留，供 Python MC 导出 parity 与探索器天空噪声复用。
> MC 存档导出为 python 独立实现（voxel_numpy），以自有测试钉住，不依赖 TS 屏上模块。
> 验收 harness 以 CDP 探针 + vitest 量化（仓库无 Playwright 依赖）。

## 1. 一份体素化契约，两个生产者，一个渲染器

体素化的规范核心是 `frontend/src/voxel-core/`（纯 TypeScript，无 DOM/three 依赖）：
配方常量单源 `voxelRecipe.json`（palette 34 块、13 群系、海平面 62、噪声/分类/水文/
植被/矿石哈希/格式常量），类型化镜像 `voxelRecipe.ts` 由 vitest 与 Python parity
测试双向钉住。核心函数包括哈希 RNG（`hashDraw`，计数器整数哈希，块局部、顺序无关）、
`fbmValueNoise2D`（全局坐标哈希格）、`computeWindowScalars`（整窗标量）、
`chunkFields`（halo patch → 16×16 块字段）、`vegetationOverlays`、`columnStack`、
VXC1 编解码（`voxelFormat.ts`）。

服务器热路径保有一份 **parity 钉住的 numpy 对偶** `src/dreamulator/map/voxel_numpy.py`
（16M 列不能过 JSON 桥）；Node 桥 `node_voxel.mjs` + `map/voxel_core.py` 只传标量参考、
小 fixture 与跨解码，供 `tests/test_map/test_voxel_core_parity.py` 钉住两端逐位一致。
Minecraft 导出（`minecraft_export.py`）消费同一 numpy 对偶与哈希 RNG，因此存档与
浏览器画面在同输入下几何一致（植被位置在哈希 RNG 切换时变更过一次，已记录）。

两个生产者：API 生产者（numpy 对偶，端点见 §3）与浏览器生产者
（`frontend/src/viewers/voxel/browserVoxelSource.ts`，静态站/无瓦片回退时从 truth.png
采样选区窗，在 mesher worker 里调同一 TS 核心产 VXC1）。渲染器只有一个：
`frontend/src/viewers/voxel/VoxelViewer.tsx`（R3F Canvas）+ `voxelStream.ts` 调度器 +
`voxelMesher.ts` culled-face 网格化（worker 池）。

## 2. 流式与 LOD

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

屏上显示（期 0 终版，作者裁决放弃屏上体素）：局地 3D 一律渲染**平滑高度场 + 客户端合成器
的 Whittaker/卫星反射色纹理**（`RegionPreview.tsx`，细化与未细化同一路径），不再用体素
mesher 作屏上画面——体素在中远距离的最近邻最小化摩尔纹与 LOD 环带跳变由此消除。体素
mesher / 浏览器体素源保留给 MC 导出与可选风格；`VoxelViewer.tsx` 与 `voxelStream.ts` 已删除。
高度优先采**细化仓库自身的 surfY/waterTop**（`voxel-overview` lod0 解码，与区域地图/原体素
同一份产物；store-tile 的 window npy 是另一份 conditioning 期产物、与区域地图不一致，弃用），
无细化/静态回退 truth-window 裁剪；水面钳海平面；**垂直不做夸张，按真实比例尺**（局地视角
起伏必须符合事实）；步行模式把眼睛钳制在平滑高度场上。窗 albedo 烘成单张 CanvasTexture：
合成器表面色逐格采样 + 水掩膜override 海色（合成器色是 truth 基，会在细化海盆上盖陆色），
标准 mip 抗锯齿。相机 `far` 必须大于最大相机距离 + 天空穹顶半径，否则穹顶远帽被远平面裁剪、
露出黑色背景形成「黑色半圆」（曾误判为高度场/裙边问题）。

地面感：窗外地形由 `TerrainSkirt.tsx` + `skirtGeometry.ts` 补一圈**圆形**环（内缘内接并
tucked 到窗缘之下、环宽为窗跨度的数倍、环网格约 128×128 预算）。高度采样 8K 高程 truth
（未细化地面应有约 5 km 细节，而非 4K exchange 的约 10 km；无 truth 时回退 exchange 并按其
自身量程解码），按顶点足迹选 mip 面积平均；水面钳到海平面；远地按行星曲率相对内缘下垂，
使地平线圆滑而非矩形角。着色直接贴**与细化地表同一张合成器全球表面纹理**（等距圆柱 UV），
GPU 三线性 mip 自动面积平均消除点采样的径向扇形摩尔纹，且保证细化与未细化完全同色；平直
向上法线由场景光照亮。`GroundSky.tsx` 提供恒白昼天空渐变穹顶与云面（云只在相机低于云层时
显示，overview 不遮地面），雾色与地平线色接行星大气压（`atmosphereSky.ts` 的 Rayleigh 光学
厚度代理：1 atm 呈白昼蓝、稀薄大气趋近太空黑）。相机初始压低带地平线。遗留：群系格状海岸
边界→质感项（L1 粗糙度）；邻接已细化窗的加载→期 1 可选。

## 3. API 端点与缓存

`src/dreamulator/api_routes/voxel.py`（注册同 refinement-repo 前缀）：

- `GET …/refinement-repo/voxel-manifest?lat&lon&span_km&span_km_y&tier&profile&seed&trees&tall`
  → manifest（标量、几何、lodGrids、flags、window）。无持久瓦片 → **204**（客户端回退
  浏览器引擎）。暖缓存命中（窗参数+条件指纹+瓦片数匹配）直接返回缓存 manifest。
- `GET …/refinement-repo/voxel-overview/{lod}?fingerprint&tier` → 整 LOD bundle（gzip）。
- `GET …/refinement-repo/voxel-chunk/{lod}/{cz}/{cx}?fingerprint&tier` → 单 VXC1（gzip，
  ETag/304）。指纹不符 → 409（客户端重取 manifest）。

缓存目录 `planet_dir/refinement/voxel/<tier>/<key>/`：key = sha256(window_fingerprint +
recipe sha + 模块 digest + seed/trees/tall)[:16]，复用 `region_hydrology.window_fingerprint`
（水文/体素同步失效）。窗输入 npz（**uncompressed**，17M 列窗约 480 MB，zlib 会加几十秒）、
meta.json、manifest.json、逐 chunk 磁盘缓存 `chunks/l{lod}_{cz}_{cx}.gz`；窗数组进程内
LRU（maxsize 2）避免逐 chunk 重读 npz。服务端窗上限 8192 列/边（内存规则注释在案）。

## 4. 相机与入口

轨道（默认，drei OrbitControls）/ 步行（PointerLock + WASD，地面钳制于最细驻留块量化
surfY，眼高 1.62 块；水面可行走为声明语义）/ drag-look（无指针锁回退，触屏与 headless
捕获一等模式）。**屏上入口已继任为探索器**：侧栏世界导航「探索器」（尺度序组）、packs
工具栏按钮、滚轮链 region↔explore（cross-scale 旗标 + overshoot 提示）。路由
`/worlds/:w/explore/:planetId`，URL 携带连续相机状态 world/planet/branch/radius/lat/lon/
height/tier/walk/clean；旧 `/local3d` 深链自动换算重定向。纯净模式 `clean=1` 零叠层供出片。

## 5. 静态路径与显式降级

静态站（无后端）走浏览器生产者：truth.png 已在静态导出中（**无需新导出产物**），
选区窗采样上限 `browserVoxel.maxSide` = 2048 列（有效分辨率 chip/横幅明示，粗于 API
原生档）。**水文缺席**（仅海平面水面）与**气候缺席**（高程带群系）均为显式横幅声明：
浏览器条件场网格携带 surface 基温度，而体素核心消费服务器 sea-level 通道，直接喂会
静默偏离 API；两通道并入服务器多端待办，完成后浏览器复用（见提案待办与执行台）。
能力矩阵行见 [static-capability-matrix](../frontend/static-capability-matrix.md)。

## 6. 验收状态

headless Chrome CDP 探针实测：轨道/步行/clean/packs 入口/大窗冷暖首屏全 PASS
（0 控制台错误、0 失败请求）；暖首屏 0.63 s。Playwright 量化 harness（首屏 ≤2 s
暖瓦片、步行 ≥30 fps、海陆 checksum、不穿地）待落地（提案待办）。