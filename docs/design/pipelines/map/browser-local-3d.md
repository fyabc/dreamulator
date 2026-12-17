# 浏览器局地 3D 体素视图（G3，已被无缝探索器继任）

> 状态：屏上体素渲染已退役（2026-12-17，作者裁决）；继任者为无缝探索器
> （`/worlds/:w/explore/:planetId`），其渲染器为 CesiumJS 自定义 provider（2026-12-18，
> 见 private 计划 seamless-explorer）；此前的 R3F 平滑高度场与曲率裙边一并退役。
> 本文保留体素化契约的技术参考，供 MC 存档导出与可选体素风格复用。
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

屏上显示（探索器，CesiumJS）：全球四叉树、屏幕空间误差驱动的 LOD、瓦片流式、交叉淡入、
裙边、大气与对数深度缓冲都由 Cesium 承担，世界数据只经两个自定义 provider 进入球面
（`frontend/src/viewers/explore/cesiumProviders.ts`）。高程 provider 是
`CustomHeightmapTerrainProvider`（65×65 采样，行 0 为北、边含端点），影像 provider 以
duck-typed 类实现 `ImageryProvider` 契约（Cesium 的基类构造即抛错，不能 extends），
每瓦片 256×256 由共享客户端合成器 `composeSurface` 现算。两者都向探索器瓦片 worker
（`src/workers/exploreTiles.worker.ts`）要数据：worker 常驻 exchange 与 truth 栅格
（truth 解成 16 位样本存储，内存减半）、网格细胞通道与细胞格平滑色场，并缓存细化窗。

海岸与海陆的唯一权威是 truth/细化面：影像的陆海掩膜与几何高度读同一个面，群系反射色
经细胞格色场双线性采样（水细胞存陆地兜底色，海色仍由合成器深度坡道给出），因此画出来的
海岸就是渲染出来的海岸，群系内部柔和过渡而非硬格块。高程按瓦片足迹面积平均且不小于一个
源像素，使父瓦片与子瓦片在同一点读数一致，LOD 边界不再出现 relief 色带或几何台阶。

细化以**仓库瓦片为缓存单元**加载：初始化时读一次仓库 status 的覆盖盒清单（每块已落盘
瓦片的经纬度范围），只有与覆盖盒相交的 Cesium 瓦片才取细化窗，每块仓库瓦片最多取一次
（并发 3、会话内缓存），之后所有层级、所有 Cesium 瓦片都采样同一份缓存窗。因此渲染出来
的细化内容在缩放中永不改变或消失，未细化区域完全不发仓库请求；取代了早期「相机视域单窗」
方案——视域窗随相机移动，每次重取都要替换 provider 整球重算，滚轮缩放时表现为反复刷新。
truth 解码完成仍替换一次 provider（交换栅格到 truth 的唯一一次整球重算）。

Cesium 的四叉树与仓库五图切面格网结构不同，且引擎的四叉树细分不可改；协调方式不是改引擎
格网，而是把**查询与缓存对齐到仓库瓦片**、把重采样留在 provider 内：Cesium 瓦片只负责渲染
与 LOD，仓库瓦片只负责数据与缓存，两者经覆盖盒相交关系连接。代价是瓦片边界处细化海岸与
truth 海岸存在约一个粗格细胞的固有漂移（双平面语义，计划已声明），表现为稳定的海岸折线而
非闪烁。

解码量程各有其源：交换栅格 PNG 用地图自身的 elevation_min_m/elevation_max_m，truth PNG 必须用
`meta.truth.encoding` 的 offset/scale（`truthPalette`），误用地图量程会把浅海抬到零上——区域地图
显示海的地方探索器显示陆，且起伏被夸张。探索器设色为卫星反射色（陆橄榄绿、海按深度坡道），
区域地图底图是高程色标（陆绿、海浅蓝），两者海陆语义一致而色风格不同，属声明差异。

一个必须记住的引擎约定：Cesium 把 provider 返回的 ImageBitmap 当作已经 flipY 取向的源，
因此北向上的合成结果必须用 `createImageBitmap(..., { imageOrientation: 'flipY' })` 补偿，
否则每瓦片内容上下颠倒、瓦片间海岸接不上（曾表现为横向色带与「坐标错乱」）。

调试模式与设置的开发者模式联动（`?debug=1` 强开、`?debug=0` 强关，纯净出片模式不显示）：
默认叠加瓦片坐标网格（L/x/y 标签），HUD 显示相机经纬高、航向俯仰、帧率、瓦片就绪、
setup/首瓦片/exchange/truth 计时、地形与影像瓦片数及均耗时、细化命中与仓库查询计数、
错误计数，并带一键复制全部读数与网格开关。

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

相机为四域换档（`exploreCamera.ts`，混搭戴森球计划与 MC 创造飞行的手感）：星球、轨道、地面、飞行。
星球模式（约 2000 km 以上）复用 Cesium 原生 ScreenSpaceCameraController（滚轮朝光标缩放、高空绕心
旋转）；其余三域完全自定义，原生控制只留在星球模式——原生 orbit/pan/zoom 在低空会把相机压进地形
（穿模）或压到 minimumZoomDistance（沉底）。轨道模式（约 25 m–2000 km）为自定义绕拾取地面点的球坐标
轨道（左键方位/俯仰、滚轮朝光标缩放并把枢轴向光标收敛、中键/Ctrl+左键/右键按相机当前水平右/前轴平移枢轴——旋转视角后仍随鼠标方向移动、双击设枢轴并
拉近），因为原生 rotate 在高空以椭球中心为枢轴，斜视时观感即「锁死地心」；轨道滚轮不直接步进半径而是
设目标半径/目标枢轴、由每帧缓动收敛（约 1/6 s 时间常数），以匹配星球模式原生缩放的惯性手感。
地面模式（眼高量级）左键拖拽为原地自由转向（只改航向/俯仰、不改位置，故点住地面拖拽不会穿模；
抓握式方向，与星球/轨道拖拽手感一致），WASD/方向键行走、Shift 加速、眼高 1.7 m 钳制；滚轮只缩放视野
（FOV）、位置不动——高度归空格所有，避免滚轮与抬升互相打架（此前滚轮抬升会被眼高钳制/落地拉回而
「alt 锁死」）：滚轮拉远先把视野放宽到 90°，再继续拉远则向上抬升相机做**鸟瞰**（放开视野角上限，不再把最广视野钉在 120°／鱼眼；地面模式下抬升到设置的高度即自动进入轨道；设置
值为**地平线俯角**（可见地表球冠的半角，cosθ = R/(R+h)，只取决于高径比，换聚焦天体不变；默认 ≈1.24°
相当于地球上方 1500 m，实际离地 h = R(1/cosθ − 1) 随半径缩放）；设置「探索器」节可调该角度或关闭，
关闭后只缩放视野到 160°、永不升轨）；空格轻点跳跃（重力落回）、双击开启飞行（自动抬到约 5 m 悬停）、按住抬升超过 5 m 开启
飞行（不足 5 m 松手视为一次跳跃、正常落回）；5 m 为双击抬升与长按开飞共用常量。
飞行模式为**持续悬停**（喷气开启，仿 MC 创造飞行）：操作同地面、移动更快且速度随离地高度增大
（`40 m/s × (1 + agl/200 m)`，上限 2000 m/s），左键转向、WASD 移动、空格按住沿大地方向向上上升、
Shift 按住下降（升降沿大地竖直方向而非相机 up，否则陡俯仰时几乎不爬升），双击空格或顶栏「降落」按钮
回到地面；离地超过 150 m 自动进入轨道、下降到离地 2 m 内自动降落；飞行中滚轮**只缩放视野、不改高度**
（高度归空格/Shift；旧逻辑的滚轮抬升会把离地推过 150 m 而意外进轨道）。飞行悬停**不因松手或高度单独
自动掉回地面**（旧的高度出域带会把长按抬升在阈值处压回眼高）。地面/飞行之间的眼高与地形锚点见下。
域切换：星球↔轨道按绝对高度滞回（进 2000 km / 出 1500 km）；轨道离地 <140 m 自动切入等高度飞行
（轨道不再直接落地）；飞行离地 >150 m 自动回轨道、≤2 m 自动降落；地面→飞行由空格双击/长按 >5 m
触发，低空进轨道（滚轮或飞行升过 150 m）由地面/飞行触发。地面、飞行与「低空进入轨道」一律保持或
抬升高度：低空进轨道时用一个固定的斜视角和半径，使竖直偏移 = max(当前离地, 160 m)，而不是从视角
俯仰反推仰角——否则平视/仰视时仰角被钳到下限，轨道眼高压到地面带内会在下一帧被打回地面（滚轮进轨道
与飞行升过 150 m 都会「跳回地面」的根因）；滚轮进轨道另加 0.6 s 命令锁覆盖 0.4 s 混合，防混合中途
离地仍低时触发轨道→飞行。地面带用「离地高度」（相机高度减当地地形）而非椭球绝对高度：
站在 4 km 山上时绝对高度仍是 4 km，用绝对高度会在进入地面的下一帧就判回轨道并重锚远处枢轴，表现为
「拉近到某高度后位置跳变、高度弹回」。轨道以轨道枢轴（滚轮朝光标收敛已把它贴在渲染地形上）为地面
参考；地面/飞行以固定地形锚点为参考，避免后续粗瓦片读数引起域振荡。换档时枢轴与朝向从当前相机重锚定；
轨道相机只在输入或缓动时写（脏标记），避免与引擎碰撞/惯性互相打架产生漂移。
地面眼高落点由 worker 的高度场（truth/细化）在目标点双线性采样决定，取其与飞行枢轴高度的较大者：
`globe.getHeight`/`globe.pick` 只认已驻留瓦片，眼高一旦低于细化地表就读不到任何面、Cesium 会剔除
全部瓦片使画面塌成天空盒，故不能靠它们放眼高；落地后每秒再采样一次只抬不降，保证细化继续加载
时眼高始终在地表之上。同一份 worker 采样另以约 2 Hz 缓存相机脚下地形，供飞行域低空眼高钳制
（`applyAir` 取 getHeight 与缓存的较大者），避免地面交回飞行后低空斜视眼高低于细化地表而再次塌成
天空盒。所有 `Cartesian3.fromDegrees/fromRadians` 一律传入行星自定义椭球（缺省 WGS84
会在非地球半径行星上把相机放到地下数百 km）。入场与仓库跳转为斜视 −60° 带地平线；星球模式高度
（≥2000 km）入场/跳转为垂直俯视使整球居中。
侧栏直接进入不带高度时默认 4 倍半径的高空（星球模式粗瓦片），避免低空首屏「部分瓦片未渲染、
已渲染瓦片占满画面」；带区域窗或显式高度仍尺度匹配。换档前 0.4 s 从当前相机位置/朝向平滑混合，
消除重锚定残差造成的角度跳变；航空域枢轴方位/俯仰直接取自当前相机航向/俯仰（由枢轴向量反推
会在近垂直时 atan2 退化导致自动旋转），星球模式重居中保留当前航向；混合航向差取短弧（防整圈旋转）；显式跳转后 0.7 s 内锁定
域判定，避免混合期按旧高度把命令取消。仓库瓦片跳转的枢轴取目标瓦片中心（而非旧相机屏幕拾取）。顶栏右侧实时显示当前模式徽标（悬停给出该域关键操作提示）与相机读数（经度、纬度、离地高度，宽屏另加航向/俯仰，约 4 Hz）；探索器的「全球细化仓库」面板与区域地图分开（同一组件 `mode="explore"`）：去掉条件场相关入口/状态与删除瓦片按钮，只保留只读清单、跳转，并在跳转旁新增「降落到地面」直接跳到该瓦片中心的地面（切入地面模式）；区域地图面板不变；仓库面板的窗采用 700 ms  trailing
 debounce，缩放/平移期间不逐帧重查询（消闪烁）。跳转瞬间即预取目标覆盖盒的细化窗（与相机飞行重叠，并发 6），落地时细层多已就绪；加载芯片只在
首屏首次 tilesLoaded 之前显示，之后的流送交给交叉淡入（粗层是合法画面而非「未加载」，业界 HLOD 共识）。
探索器 worker 按世界/行星/档位单例跨路由存活（pagehide 才清理），切走再切回复用已解码 truth、色场与
细化窗，不重下载不重解码；瓦片级 OPFS 持久缓存留 P2。操作说明入帮助页「探索器操作」章节。

顶栏只留「全球细化仓库」按钮（与区域地图同一面板；瓦片跳转在本界面内把相机飞到瓦片中心、
高度按跨度尺度匹配，细化视域窗随相机自动重取），
悬浮提示与档位/步行徽标已按作者裁决清除；Cesium 版权容器脱离视图（不使用 ion 底图）。
**屏上入口已继任为探索器**：侧栏世界导航「探索器」（尺度序组）、packs
工具栏按钮、滚轮链 region↔explore（cross-scale 旗标 + overshoot 提示）。路由
`/worlds/:w/explore/:planetId`，URL 只携带 world/planet/branch/radius/tier/walk/clean/debug；
相机状态不再逐帧写网址（参数多且无消费方），仍接受 lat/lon/height 与旧 window 深链作入口交接；
旧 `/local3d` 深链自动换算重定向。纯净模式 `clean=1` 零叠层供出片。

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