# 地表核心（高程 truth 与卫星配色）

> 状态：已实现。对应源码：`src/dreamulator/map/display_raster.py`（连续通道场与块状高程
> 求值、卫星配色参考公式）、`src/dreamulator/map/terrain_truth.py`（高程 truth 物化）、
> `src/dreamulator/map/surface_core.py` 与 `frontend/src/viewers/map/surfaceComposer.ts`
> （浏览器合成器与服务端参考的 Node 桥）、`frontend/src/viewers/map/useSurfacePicture.ts`
> （查看器接线）。

## 1 定位与不变式

这个模块提供两样共享件：一是把 CVT 网格整理成连续通道场并按块求值高程的机器，二是卫星
风格地表配色的逐像素公式。高程 truth 物化消费第一样，浏览器表面合成器消费第二样的同款
公式。模块本身不写任何观看产物，也不进入引擎 DAG。

观看用的卫星图由浏览器就地合成：查看器解码高程 truth，按格 rasterize 群系类别，用配色
公式着色，结果按几何指纹加调色板版本缓存进 OPFS。服务端不渲染彩色图，构建也不预渲染预览。

以下契约保持不变：

- `elevation.png` 仍是 4096×2048、16 位的交换高程图，`map.yaml` 的 `width` 与 `height` 仍是
  4096×2048。交换栅格是数据交换预算，不是观看预算。
- 高程 truth（`terrain/truth.tif`，生成世界默认 8192×4096）是地形权威。交换栅格、网格格均
  值与卫星配色都从它派生；引擎只通过显式重建写回它。
- 导入高程的世界以那张导入图为权威地形，不物化生成式 truth，也不合成会与原图冲突的细节。
- 配色是单一客户端源：默认表来自 bundled `palettes.json`，用户改动存浏览器 localStorage，
  所有视图读同一份。服务端参考公式按调用读取 `palettes.json` 的 `satellite_reflectance`，
  只用于 parity 对照，不接受前端写回。

## 2 输入通道

`collect_channels` 把网格整理成十个连续通道，供球面 C1 场插值。缺值按语义补默认，插值前
不留非有限数。盘上网格坐标被截断到四位小数，进入球面外壳前先归一化为单位向量。

| 字段 | 用途 | 缺值时 |
|------|------|--------|
| `elevation` | 基础高程，决定海岸线、海深与陆地色带 | 没有这个字段就无法求值，直接报错 |
| `relief_std_m` | 格内高程标准差，决定细节幅度 | 按 0 处理，该格不生成山脊细节 |
| `ice_thickness_m` | 冰盖，混向近白色 | 按 0 处理 |
| `crust_type` | 陆壳、过渡壳或洋壳，决定细节幅度权重 | 按洋壳的 0.1 处理 |
| `is_lake` | 湖泊，混向水色 | 按否处理 |
| `distance_to_coast_km` | 离岸距离，让细节在海岸附近收束 | 取一个很大的常数，只在真正的海岸收束 |
| `biome` | Whittaker 群系名，取群系反射色的三个分量 | 用固定的中性土色；没有气候时整组通道置零 |
| `water_class` | 权威海陆判据，决定 `land_fraction` | 没有该字段时退回高程符号判据 |
| `temperature_C` | 只用来判断「有没有气候」 | 全部缺失时按无气候处理 |

群系反射色来自 `palettes.json` 的 `categorical.satellite_reflectance`（Blue Marble 式低饱和），
没有该名的群系退回 Whittaker 色表，再退回中性土色。陆壳程度按 `continental`、`transitional`
与洋壳分别取 1、0.5 与 0.1。低于海平面的封闭陆地湖泊保持 `land_fraction` 为 1，用湖色
而不是洋色。

高程 truth 物化只需要其中四个通道（`elevation_m`、`relief_std_m`、`continental`、`coast_km`），
只建这四个通道的 C1 场约把求值成本减半；冰、湖、群系等着色通道不参与高程。

## 3 连续场与细节

### 3.1 插值

十个通道共用一个 `SphericalC1Field`：先把球面网格点连成三角网，再在每个三角形里做
Clough–Tocher 三次插值。它在三角形边界上值连续、斜率也连续，放大后看不到格子边缘。代价是
陡峭三角形里会过冲，所以每个像素的通道值还要夹到所在三角形三个顶点的范围内（`bounded_c1`）。
没有这一步，海岸三角形会把陆地像素插到海平面以下、把陆架插到海面以上，海岸线位置和 16 位
编码范围都会变。

### 3.2 山带走向与相干度

细节不是各向均匀噪声，而是沿山带拉长的脊。父进程先在 1024×512 粗栅格上求一次起伏，按物理
公里计算坡度（东西向格距乘纬度余弦），对坡度方向做约 300 km 平滑，用主方向判断山带延伸
方向，用方向集中程度判断山带整齐度。走向存成倍角的余弦与正弦，相邻格子方向相反时不会在
插值时互相抵消。

### 3.3 细节合成

每个像素的细节幅度由四件事相乘：起伏标准差（上限 500 米）、陆壳程度、离岸距离的平滑过渡
（过渡宽度 40 km）、全局细节强度。因此水面细节为零，海岸线附近自然收束，洋壳上不长山脉。
噪声用多八度 fBm，波长带 25–150 km，按走向做约 35 km 域扭曲，再混入约 55% 的脊状整形。
归一化常数与脊偏移来自一次全局粗采样，所有块共用，块边界不出现幅度跳变。

最终高程在陆地等于「插值高程加细节」，并至少抬到海平面以上 1 米；水面直接保留插值高程。
有 truth 时块内不再重复合成细节，而是从 truth 采样地表高程，C1 只提供着色通道，这样 truth
与合成画面逐像素一致，不会各长一层山脊。

## 4 分块求值与内存

全图切成 2048×2048 的块，每块带 2 像素光环。块内按 128 行条带推进：C1 求值、细节与高程
编码都在条带内完成。一次对整块求值会留下数百 MB 中间数组，几个 worker 同时这样做会吃光
内存；条带各自带光环，噪声在条带之间仍然连续。`elevation_block` 返回该块的 uint16 高程，
编码范围取 `DisplayFields` 的高程最小值与最大值。

进程数不是固定的。`_plan_pool` 读取当前可用内存，先预留父进程缓冲，再按每个 worker 约
1.1 GB 估算能放几个，并且最多只用可用内存的一半。浏览器或其他构建占着内存时进程数自动
减少。worker 通过临时 npz 文件重建自己的 C1 场（`_write_worker_inputs` / `_init_worker`），
不从父进程接收整份字段对象；运行中内存不足时整批任务把进程数减半后重跑，结果不变。

## 5 卫星配色参考公式

`satellite_surface_colour` 是卫星风格地表的逐像素反射色公式，输入基础高程、最终高程、
陆地掩膜、湖泊掩膜、冰厚与逐像素群系反射色，输出 [0,1] 浮点 RGB：

- 海洋按深度取色：深海 navy 经中洋蓝到近岸 teal 的自然深度 ramp。
- 陆地以群系反射色为主，叠高山裸岩（约 2200 m 以上渐混）与高海拔雪（约 4200 m 以上渐混）。
- 湖泊最后盖色，陆地掩膜内的湖混向固定水色，不被群系或海洋色带稀释。
- 冰按冰厚混向近白，权重 `ice_blend`（默认 0.90）。

浏览器合成器 `surfaceComposer.ts` 实现同一公式，服务端这份是 parity 参考。
`tests/test_map/test_surface_composer_parity.py` 经 Node 桥（`surface_core.py` /
`node_surface.mjs`）逐像素对照，容差至多一个 8 位步（1/255）。山体阴影由消费方在公式之后
自行叠加，不属于这份纯配色公式。

## 6 消费方

- **高程 truth**：`terrain_truth.materialize_truth` 用 `build_display_fields` 建场、
  `elevation_block` 按块求值，写 `terrain/truth.tif` 与 uint16 线性编码清单，并派生
  `truth.png` 供浏览器读取。
- **浏览器卫星图**：`useSurfacePicture` 解码 truth、按格 rasterize 群系、调合成器 worker
  出 RGBA，按几何指纹加调色板版本缓存进 OPFS；卫星档、球面档与未细化预览档共用这台合成器。
- **静态站**：truth 与网格类别已静态导出，静态页走同一台浏览器合成器，不依赖服务端彩色图。

## 7 已知限制

- 细节带目前是 25–150 km，幅度由格内起伏标准差决定。低地和缓丘的格内纹理因此偏平，方差
  集中在格边界；更细的 5–25 km 粗糙度与沟谷纹理、类别边界软过渡尚未实现，与路线图 L1
  粗糙度待办合流。
- 导入高程世界不物化生成式 truth，卫星合成以导入图为高程权威。

## 8 测试

`tests/test_map/test_surface_core.py` 覆盖通道收集的海陆判据（`water_class` 而非高程符号）
与 `bounded_c1` 的面内夹取边界。`tests/test_map/test_surface_composer_parity.py` 钉住浏览器
合成器与服务端配色公式的逐像素一致。`tests/test_map/test_terrain_truth.py` 覆盖 truth 编码、
降采样与网格重采样。`tests/test_export_static.py` 验证静态导出不带任何服务端 display 产物。
