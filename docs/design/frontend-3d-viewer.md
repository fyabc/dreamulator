# 3D 恒星系可视化器（架构）

> 本文是 `frontend/src/viewers/` 恒星系查看器的**架构与设计说明**（文件结构、数据流、
> 真实比例设计、标签去重叠）。操作指南见
> [usage/frontend-3d-viewer.md](../usage/frontend-3d-viewer.md)；球面地球查看器
> （GlobeViewer）的架构在 [pipelines/map-system.md](pipelines/map/map-system.md)
> 「3D 球面渲染」节。

## 恒星输入和预览

面板以世界、分支和恒星 ID 区分草稿。正式输入来自天文层的 `stellar.yaml`。本机使用 `GET` 和 `PUT /api/worlds/{world_name}/stellar-parameters` 读取和保存单颗恒星或单条轨道。浏览器自建世界读写同一文件的工程快照，已发布世界只读静态导出的 `stellar.json`，其中推演结果单独放在 `derived` 中。保存时检查输入版本、分支权限和构建锁。质量和光度至少提供一个，同时提供表示手动约束。编辑器保存时移除解除约束的字段和依赖输入的半径。

`frontend/src/stellar/stellar.worker.ts` 按需加载 Pyodide，在独立线程中使用构建引擎的 `stellar_physics.py`。反推时才加载 SciPy。每次请求带有序号，面板只接收当前草稿的结果。三维视图用选中恒星的计算值临时替换目录中的显示值，并更新其宜居带、凝结线和直接绕行天体的周期与辐照。关闭编辑器后恢复已构建的目录。多星系统展示单颗恒星的宜居带，不叠加伴星通量。

## 轨道输入和预览

输入文件的每条轨道以 `body_id` 和 `parent_id` 标识绕行天体和母体。编辑器保持母体和历元不变。构建和星历仍直接读取六根数。未提供 `orbit_constraint` 时固定半长轴。可选记录以 `basis` 指定周期、辐照或远近点，同时保存以天数、地球辐照倍数或天文单位表示的目标值。编辑器写入约束时一并写入解出的半长轴与偏心率。手工修改 YAML 时须同步维护这些值或移除约束。

本机保存与浏览器预览都运行 `engine/orbit_preview.py`。周期使用母体和绕行天体的质量之和，卫星辐照取母行星绕恒星的半长轴。输入版本包含行星质量和半径。保存恒星时同步求解受约束的直属轨道。静态站从 `stellar.json` 的 `orbit_bodies` 读取所需的物理输入，浏览器自建世界则直接读取工程中的天文和地质输入。

预览在已构建目录的副本上更新轨道、位置与周期。径向范围重叠只提示可能交叉，潮汐风险按流体小天体的洛希极限估计。卫星最远距离与母行星在近星点的希尔半径比较。这些检查都不代替长期轨道积分。


## 架构

### 文件结构

```
frontend/src/viewers/
├── StellarSystemViewer.tsx    # 主容器：Canvas + 场景组装 + HUD
├── StarMesh.tsx               # 恒星渲染（黑体颜色 + 点光源 + glow）
├── PlanetMesh.tsx             # 行星渲染（类型着色 + 大气层 + glow）
├── OrbitLine.tsx              # 轨道路径（开普勒椭圆）
├── HabitableZoneRing.tsx      # 宜居带环 + 凝结线
├── Label.tsx                  # 标注系统（dot + 引线 + 文字）
├── InfoPanel.tsx              # 选中天体的详情面板
└── utils/
    ├── starColor.ts           # 黑体温度 → RGB 转换
    └── scale.ts               # 单位换算 + 开普勒方程求解
```

### 数据流

```
API / 静态 JSON
    ↓
StellarSystemViewerPage.tsx  ──useQuery──→  systemCatalog（恒星/轨道/天体单一合并源）
    ↓
StellarSystemViewer
    ├── allBodies = planets[] + stellar.bodies[]   ← 合并行星 + 卫星/小行星（按 id 去重，planets 优先）
    ├── positionMap = resolvePositions(stars, allBodies, orbits, atDays)
    ├── StarMesh[]        ← stellar.stars[]
    ├── OrbitLine[]       ← stellar.orbits[] + parentPosition
    ├── PlanetMesh[]      ← allBodies + positionMap + declutter
    ├── HabitableZoneRing ← habitableZones
    └── InfoPanel         ← selected body state + catalog 查表（富字段分组）
```

### 组件职责

#### StellarSystemViewer

主容器组件，负责：
- `<Canvas>` 设置（`logarithmicDepthBuffer`、相机参数、色调映射）
- 容器 `h-full` 填满页面 flex 布局的剩余高度（`minHeight: calc(100vh - 140px)`
  兜底——固定 `70vh` 会在高窗口下留出底部空白条）
- 场景灯光和背景星场（drei `<Stars>`）
- `<OrbitControls>` 将最大视距限制在 200 AU。最小视距是当前相机支点所对应天体半径的 1.5 倍；半径未知时采用默认限值。
- `useFrame` 平滑移动相机支点，并按距离的对数插值完成跨尺度缩放。居中时保留视距；查看轨道时以母天体为支点，近看时以选中的天体为支点。
- 组装所有子组件
- HUD 覆盖层（视距显示、图例）

#### StarMesh

渲染单颗恒星：
- **真实半径几何体**：`solarRadiiToAU(radius)` → AU
- **黑体颜色**：从有效温度通过 Tanner Helland 算法计算 RGB
- **三层渲染**：真实球体（emissive）+ 最小 glow 壳（additive）+ 外层软光晕
- **点光源**：照亮行星，强度正比于光度

#### PlanetMesh

渲染行星、卫星、小行星等所有非恒星天体：
- **真实半径几何体**：`earthRadiiToAU(radius)` → AU
- **类型着色**：terrestrial（蓝绿）、gas_giant（橙棕）、ice_giant（青蓝）等
- **大气层光晕**：有大气层的行星显示半透明外壳
- **预计算位置**：接收 `position` 属性（由 `resolvePositions` 计算），不自行求解轨道
- **标签可见性**：接收 `labelVisible` 属性（由去重叠算法控制）
- **卫星计数**：接收 `satelliteCount` 属性，在 subtitle 中显示 "· N satellite(s)"

#### Label

`Label` 通过 drei 的 `Html` 将天体投影到屏幕上，准星保持在天体中心，引线从边缘指向名称。天体足够大时隐藏准星。宽视图同时显示副标题，窄视图只为选中天体显示副标题。单击选择，双击聚焦。标注的排布规则见下文。

#### InfoPanel

选中天体的详情面板（右下角 HTML overlay，`w-80` + `max-h-[70vh]` 滚动）。
字段分组参照业界惯例（2026-09-23 调研：NASA Eyes "vital statistics" 的
物理分组与 day/year/moons/atmosphere、Stellarium 天体信息窗的轨道根数 +
物理星历、Celestia HUD 的半径/质量/恒星日/温度/光度读出）：

| 分组 | 字段（有则显示） | 来源 |
|------|-----------------|------|
| 概览 | 类型、质量、半径（R⊕ + km）、反照率、卫星数 | PlanetData + catalog |
| 轨道 | 绕行天体、半长轴（AU + Mkm/km）、偏心率、倾角、公转周期 | catalog `orbit` |
| 物理 | 表面重力（m/s² + g）、磁场（µT） | catalog `physical` |
| 自转与季节 | 自转周期、潮汐锁定、太阳日、轴倾角、年长度、季节长度、极圈纬度 | catalog `derived` |
| 大气与水文 | 气压、温室增温、成分 top-3、水覆盖率、盐度、平均海深 | catalog `atmosphere`/`hydrosphere` |
| 辐照与温度 | 恒星辐照（W/m² + ×Earth）、平衡温度、宜居带归属 | catalog `derived` |
| 岩石圈 | 板块构造、板块数、火山活动 | catalog `lithosphere` |
| 🌍 地形数据 | 海陆比、面积、高程范围、板块/网格数（折叠） | CVT mesh |

恒星面板：光谱型、温度、半径、光度、质量 + 演化分组（年龄、主序寿命、
演化进度）+ 宜居带分组（范围、中心）。

#### 工具模块

**`utils/starColor.ts`**：
- `temperatureToColor(K)` — Tanner Helland 黑体辐射算法，~30 行
- `luminosityToGlowIntensity(L)` — 对数映射到 [0.5, 3.0]

**`utils/scale.ts`**：
- `solarRadiiToAU(R☉)` — 太阳半径 → AU（× 696340 / 149597870.7）
- `earthRadiiToAU(R⊕)` — 地球半径 → AU（× 6371 / 149597870.7）
- `MIN_VISUAL_RADIUS_AU` — 0.008 AU 最小可见半径
- `computeOrbitalPosition(elements)` — Newton-Raphson 求解开普勒方程
- `computeOrbitPath(elements, segments)` — 生成轨道路径点

## 真实比例设计说明

### 为什么选择真实比例

早期版本使用对数距离缩放（`log10(1 + au × 10) × 8`）和平方根半径缩放。这虽然让所有天体在同一视图中可见，但严重扭曲了相对关系：
- 0.28 AU 的轨道和 1.0 AU 的轨道看起来差距不大
- 气态巨行星和类地行星的大小关系失真

改为真实比例后，用户可以通过缩放自由探索真实的尺度关系。

### 尺度参考

| 对象 | 半径 (AU) | 说明 |
|------|----------|------|
| Sol | 0.00465 | 696,340 km |
| Earth | 0.0000426 | 6,371 km |
| Jupiter | 0.000477 | 71,492 km |
| Earth 轨道 | 1.0 | 149,597,871 km |
| 红矮星 | 0.00197 | M 型 |
| 气态巨行星轨道 | 0.2795 | 宜居带内 |

在 1 AU 距离观察 Sol，视角约 0.53° — 仅约 1 像素。这是物理正确的，Space Engine 和 Universe Sandbox 行为一致。

### 可见性策略

| 技术 | 参考来源 | 作用 |
|------|---------|------|
| 屏幕标注 | Celestia、SpaceEngine | 准星、引线和文字可定位亚像素天体。所选天体不受普通标签去重叠规则限制。 |
| 最小 glow 壳（仅恒星） | Universe Sandbox | 0.008 AU 的 additive blending 球体 |
| 外层软光晕 | Space Engine | 2.5× 最小半径的 BackSide 渲染 |
| 对数深度缓冲 | Three.js | 对数深度缓冲改善大尺度场景的深度精度；相机仍需单独调整近裁剪面。 |
| 动态近裁剪面 | 透视相机的视锥几何 | 近裁剪面通常取视距的 5%，且不超过 0.00001 AU，使微小天体的表面不会在近观时被裁掉。 |
| 视距 HUD | Space Engine | 实时显示当前观察距离（AU/km 自适应） |
| 标签去重叠 | Space Engine, Universe Sandbox | 角大小阈值隐藏子天体标签，父天体显示聚合计数 |

## 卫星与层级轨道

### 数据模型

卫星（月球、小行星等）定义在天文学层的 `stellar.yaml` 中，与行星的地质层分离：

- **`StellarSystem.orbits[]`**：所有轨道力学数据（行星绕恒星、卫星绕行星），通过 `parent_id` 建立层级关系
- **`StellarSystem.bodies[]`**：非恒星天体的物理属性（`OrbitingBody` 模型）
- **`Planet.satellite_ids`**：地质层中的引用列表，指向天文学层的卫星 ID

### 单位归一化

`OrbitingBody` 使用适合小球体的单位（`mass_earth`、`radius_km`），而前端 `PlanetMesh` 期望地球单位（`mass` M⊕、`radius` R⊕）。API 端点和静态导出脚本在返回数据前进行归一化：

| 原始字段 | 归一化字段 | 换算 |
|----------|-----------|------|
| `mass_earth` | `mass` | 直接使用（已是 M⊕） |
| `radius_km` | `radius` | ÷ 6371.0 km → R⊕ |
| `body_type` | `planet_type` | 字段重命名 |
| orbit `parent_id` | `orbits` | 从轨道表查找 |

### 层级位置解算

`resolvePositions()` 使用递归算法计算所有天体的绝对 3D 位置：

1. **种子**：恒星位置（来自 `star.position`，通常为 `[0, 0, 0]`）
2. **递归**：对每个天体，先递归解算父天体位置，再叠加 `computeOrbitalPosition()` 的相对偏移
3. **记忆化**：`positions: Map<string, Vec3>` 缓存已解算的位置，避免重复计算
4. **循环检测**：`visited: Set<string>` 防止循环引用

```
star_sol [0, 0, 0]
  └── planet_earth = star_pos + earth_orbit ≈ [−0.18, 0, 0.97] AU
        └── satellite_moon = earth_pos + moon_orbit ≈ [−0.18, 0.0002, 0.97] AU
```

### OrbitLine 父天体平移

轨道线路径由 `computeOrbitPath()` 在原点周围生成。对于绕行星运行的卫星，整个路径需要平移到父天体的绝对位置：

```tsx
// OrbitLine.tsx
const path = computeOrbitPath(orbit, 128)
if (parentPosition) {
  return path.map(([x, y, z]) => [
    x + parentPosition[0], y + parentPosition[1], z + parentPosition[2],
  ])
}
```

## 标签去重叠（Label Decluttering）

### 问题

真实比例下，地月距离（0.00257 AU）远小于日地距离（1.0 AU）。在系统尺度观察时，月球标签与地球标签在屏幕上几乎重合，难以点击。

### 方案

第一步按轨道角大小筛选候选天体，第二步在屏幕上为候选名称分配位置。

每帧按子天体轨道半长轴和相机到母体的距离估计视角。小于阈值时隐藏未选中的子天体标注。选中的天体仍参与屏幕排布。

```
angularSize = orbit.semi_major_axis_au / cameraDistanceToParent
```

| 缩放级别 | 地月角大小 | 行为 |
|---------|-----------|------|
| 系统全景（~2 AU） | ~0.001 rad | 月球标签隐藏，地球显示 "· 1 satellite" |
| 中等距离（~0.1 AU） | ~0.026 rad | 月球标签仍隐藏 |
| 近距离（~0.05 AU） | ~0.051 rad | 月球标签显示（超过阈值 0.04） |

### 实现细节

- **阈值**：`DECLUTTER_THRESHOLD = 0.04` rad（约 2.3°，50° FOV 的 ~4.6%）
- **位置**：Scene 组件内的 `useFrame` 钩子，每帧计算
- **性能**：使用 ref 比较（`prevVisRef`），仅在可见性状态实际变化时调用 `setState`，避免不必要的重渲染
- 父天体副标题汇总卫星数，不受子标签可见性影响。
- `StellarLabels` 收集各标注投影，`ResizeObserver` 记录文字尺寸。`stellarLabelLayout.ts` 优先放置选中天体和恒星，先尝试短引线，再尝试横向错开与上下分层。放不下的文字暂时隐藏，小天体仍保留准星。
- 画布宽度小于 560 像素时，未选中的天体只显示名称。

### 各引擎对比

| 引擎 | 去重叠方案 |
|------|-----------|
| Space Engine | 层级 LOD + 信息面板卫星列表 |
| Universe Sandbox | 像素距离裁剪 |
| Celestia | 视星等过滤 |
| Dreamulator | 按轨道视角筛选候选项，再按文字尺寸避让。 |

## 天体表面纹理（Route C）

有地图数据的天体在球面上显示真实地形着色（取代 `PlanetMesh` 的程序色）：

`StellarSystemViewerPage` 批量加载各天体的 `elevation.png`（16 位归一化高程）→
`generatePlanetTexture`（`imageCodec.ts`）按自适应高程 LUT 降采样烘焙为
equirectangular DataTexture → `PlanetMesh.terrainTexture`。

配色由 `palettes.json` 单一事实源给出，**按天体有无水面分两套**（判别 =
catalog body 的 `hydrosphere.water_coverage`，缺省或 <0.5% = 无水）：

- `adaptive_terrain` — NOAA ETOPO1 海洋 + ESRI Natural Earth 陆地混合板
  （水面世界：Earth、演示世界各行星）；
- `adaptive_terrain_land` — 无水高程板（干旱色调，基准面以下为深盆地而非
  海洋蓝；Mars / Moon / Venus / Titan——2026-09-23 修复：此前全部天体共用
  ETOPO 板，Hellas 盆地/月海等低地被染成海洋蓝）。

恒星系中的行星纹理同样开启 16× 各向异性过滤（`textureQuality.ts`），避免等距圆柱纹理
在球面极区因各向同性 mipmap 选择偏粗而变糊。恒星系视图的粗贴图（512×256 表面合成图）
在放大显示时改用 Catmull-Rom 双三次采样（`bicubicTexture.ts`），缩小时仍走 mipmap 双线性
采样，以减轻近距离观察的像素网格感；贴图分辨率、显存占用与数据源保持不变。

恒星表面与探索器共享粒状纹理、临边着色与光晕。恒星的几何半径仍取自星表。远景按像素覆盖范围模拟曝光，拉近时恢复表面纹理。细颗粒随显示时间变化，较大的暗区保持在星体坐标中。这里的变化仅用于表现光球活动，不改变星历或恒星光度。

## 星系渲染与拍摄

[共享渲染器](../../frontend/src/viewers/galaxy/galaxy.ts)以主星为原点。旋臂和弥散星盘取自同一批带种子的三维样本。渲染器从样本在盘面上的分布估算密度，用它控制星光与尘带的明暗。尘带细节在盘面坐标中取样，旋臂密度控制其分布。旋臂分叉、尘带和星团颜色是美术表现，不能用来推断星际物质分布。椭圆星系只绘制三维恒星分布。

恒星系视图缩放到星系附近才创建交互档。交互档使用 2.8 万个粒子、边长 256 像素的密度图和四层噪声。视频档使用 28 万个粒子、边长 1024 像素的密度图和七层噪声。两档共用主星位置、旋臂几何和着色器。交互视图按星盘半径调整显示比例，距离栏按相同比例换算为千秒差距。

在 Vite 拍摄页中，先设置 Three.js 渲染器的输出尺寸，再将星系邻域数据与渲染器传给[拍摄入口](../../frontend/src/viewers/galaxy/flight.ts)的 `createGalaxyFlight(data, renderer)`。每次调用返回对象的 `render(seconds)` 后立即读取画布。第 12 秒起，主星在半秒内淡出，背景星光保留到第 16.5 秒，方便叠加恒星系镜头。拍摄结束时调用返回对象的 `dispose()`，渲染器由调用方释放。

## 后端 API 端点

3D 视图需要以下 API 端点（均已实现）：

| 端点 | 用途 | 支持分支 |
|------|------|---------|
| `GET /api/worlds/{name}/stellar` | 恒星系数据（input + derived 合并） | ✅ `?branch=` |
| `GET /api/worlds/{name}/planets` | 行星定义列表（含拥有地图数据的天体） | ✅ `?branch=` |
| `GET /api/worlds/{name}/habitable-zones` | 宜居带 + 凝结线数据 | ✅ `?branch=` |

在静态模式下，这些端点由 `frontend/public/data/` 中预导出的 JSON 文件提供（通过 `scripts/release/export_static.py` 生成）。

## 相机取景与选中状态

点击场景中的天体或标签会选中天体、居中并打开详情。下拉菜单只选中并居中，不强制拉近。选中状态写入 URL 的 `?focus=<body_id>`，取景方式和相机距离不写入 URL。

- **查看轨道**以母天体为中心，用轨道远点距离加上选中天体半径，与母天体半径一同确定包围球。相机按横向和纵向视场角中较窄的一侧留出边距，并从接近轨道面法线的方向观察，避免轨道在画面中挤成一条线。选中轨道加亮，准星标记天体在轨道上的位置。
- **近看天体**按真实半径取景。相机通常停在约四倍天体半径处；如果画布较窄，相机会退到足以容纳整个本体的位置。在近观距离内，隐藏所选天体的轨道线，避免它横穿本体画面。

### 导航设计参考

| 参考 | 可借鉴的做法 |
|---|---|
| [SpaceEngine 手册的 Autopilot 小节](https://spaceengine.org/manual/user-manual-0980/)与 [Celestia 的按键说明](https://github.com/CelestiaProject/Celestia/blob/master/controls.txt) | 两者都把居中和飞近分成两个动作。Celestia 还可以独立控制轨道线显示。选中天体不必立即改变观察尺度。 |
| [OpenSpace 的 Anchor & Aim 导航](https://docs.openspaceproject.com/latest/getting-started/orientation/index.html) | 相机围绕运动的锚点与镜头朝向的目标可以是不同天体。这说明选中的卫星不必同时充当相机支点。 |
| [CesiumJS 的 `flyToBoundingSphere`](https://cesium.com/learn/cesiumjs/ref-doc/Camera.html#flyToBoundingSphere) | 可以按对象集合的包围球自动计算视距。恒星系的轨道视图也按要展示的范围取景，而不按小天体的本体半径取景。 |

## 角落控件候选清单（设计盘点，未实现）

参照 Celestia / Stellarium / NASA Eyes / Space Engine 的常用角落控件盘点，
实现优先级待议（与「时间动画」扩展方向强相关者依赖时间系统）：

| 候选控件 | 参照 | 依赖 | 备注 |
|---------|------|------|------|
| 时间控制条（播放/暂停/倍速/日期） | NASA Eyes、Celestia | 无（已实现页首「时间」面板与共享 `at`） | 天体轨道运动按目录 `period_days` 与时刻 T 解算 |
| 回全景 / 回主星按钮 | Celestia（GoTo）、NASA Eyes | 无 | 一键回到系统概览或恒星 |
| 轨道线开关 | Celestia、Stellarium | 无 | 密集系统（卫星/小行星）降噪 |
| 标签开关 / 阈值滑杆 | Space Engine、Stellarium | 无 | 标签全隐藏或调整去重叠阈值 |
| 宜居带/凝结线开关 | — | 无 | 现仅图例，无开关 |
| 黄道网格 / 天球坐标网格 | Stellarium、Celestia | 无 | 轨道倾角的直观参照 |
| 天体目录/搜索面板 | Celestia Solar Browser、Stellarium 搜索 | 无 | 大系统（太阳系 16+ 天体）导航 |
| 截图导出 | Stellarium、Celestia | 无 | Canvas `toDataURL` 即可 |
| 全屏切换 | 通用 | 无 | 浏览器 F11 之外的应用内按钮 |
| 视距标尺（AU 比例尺） | NASA Eyes | 无 | 现有视距 HUD 的图形化 |

## 扩展方向

- **多恒星系统**：当前已支持多星渲染（`stellar.stars[]`），但轨道力学仅处理行星绕单星
- **~~卫星~~**：✅ 已实现 — `StellarSystem.bodies[]` + 层级位置解算 + 标签去重叠
- **时间动画**：轨道位置已按共享时刻 T 解算（目录 `period_days` 与 `at`）；行星自转仍为显示用慢速旋转，后续可按自转周期与历元定向
- **大气光谱**：根据大气成分渲染行星大气层颜色
- **~~表面纹理~~**：✅ 已实现（Route C，见「天体表面纹理」节）——真实高程
  烘焙 + 水/无水双配色板；程序化水/陆/冰分布不再是方向
