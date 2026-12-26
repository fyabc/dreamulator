# TD 细化核心（几何与条件装配单源）

> 状态：已实现；立项日期：2026-12-15。
> 现行实现：`frontend/src/td-core/`、`src/dreamulator/map/td_core.py`、`src/dreamulator/node_td.mjs`。
> 原则正文在根 `AGENTS.md`「多端一致性」节；本文是 TD 细化几何与条件装配的单核心参考。

## 与原生金字塔的关系

模型格网为推理提供局部近似等距的采样位置，不定义正式地形的父子关系。`nativeScale.ts` 负责
[原生档位的整分倍率](terrain-pyramid.md#原生坐标和档位)。`native_td.py` 按模型纬带取得固定位置的起伏，
将其采样到原生格上，由[细化算法](terrain-refinement.md)限制细节强度并恢复父格均高。
推理块数、根瓦片数和细化选区覆盖的父格数是三种计数，不能据此互相推算。

## 为什么需要单核心

地形细化（Terrain Diffusion，简称 TD）的窗口几何与条件装配曾在三处各写一份：全球画布链
（`td_canvas_build.py` / `td_canvas_worker.py`）、仓库瓦片 worker（`refinement_tiers.py`）、
浏览器 ONNX 路径（`packs/terrainConditions.ts` / `terrainTiles.ts` / `terrainRefinement.ts`）。
三份实现已经漂移：海平面温度的参考高度各不相同（画布用 mesh 块均值、仓库用 truth 格心、
浏览器用最近 mesh 格），降水变率（p_cv）的近零保护阈值有 1e-9 与 1e-3 两种，浏览器的
latent 归一化均值/标准差与 decoder 低频仿射常量直接硬编码在 TypeScript 里。矩形选区支持
若继续在三处各补一遍，只会加重漂移。因此把几何与配方收成一个核心，矩形支持在核心里落一次。

## 核心的权属

核心住在 `frontend/src/td-core/`，自包含、不 import 目录外的模块，因此可以原样打进 wheel。
它拥有三层：

- **几何**（`tdGeometry.ts`）：方位等距（azimuthal equidistant）切平面投影的逆与正、五图全局
  网格（赤道带、南北中纬带、两极冠）、chart 选择、经纬度与连续 cell 坐标互转、边界纬度混合
  权重（smoothstep ramp 加 L2 归一）、逐像素切线网格的标量参考 `tangentGridPoint`。
- **窗口计划**（`tdWindow.ts`）：条件场粗格边长 `conditionSide`（half-to-even 舍入、下限 2）、
  瓦片覆盖 `coveringTiles`、浏览器三阶段瓦片计划 `makeStagePlan`、仓库窗口计划 `windowPlan`。
- **条件装配配方**（`tdConditioning.ts` + `tdRecipe.json`）：温度递减率、海平面温度参考、
  降水变率，以及机器可读的配方描述子。常量单源是 `tdRecipe.json`：通道序与内标度、lapse
  系数、p_cv epsilon、edge padding、cond 默认值、cond_snr、seed 界、coarse km、band edges、
  overlap、tile stride、海平面参考策略。

`tdRecipe.ts` 是 `tdRecipe.json` 的类型化镜像。Node 原生 TypeScript 加载 JSON 需要 import
attribute，Vite 用 plain import，同一语法无法两端通用，所以浏览器与 Node 桥 import 这个镜像，
Python 直接读 JSON。parity 测试（`tdCore.test.ts` 与 `test_td_core_parity.py`）断言镜像与
JSON 逐字段相等，两边永不漂移。

## 矩形原生与各向同性不变量

矩形窗口就是覆盖该区域的 M×N 个方形瓦片：单个瓦片的 TD 渲染过程完全不变，变的只是瓦片的
选择与排列。模型只要求单瓦片方形（coarse 64²、latent 64²、decoder 512²），矩形窗口是方形
瓦片的矩形排列，模型兼容。

核心保持**像素间距各向同性**：span_x/n_x == span_y/n_y。x 轴定义间距，y 轴像素数由
`round(span_y / pitch)` 推出，y 跨度吸附到整像素（半像素容差）。这样方形瓦片无缝铺满矩形，
水文阈值、MC 水平比例、TD 条件数学继续用标量 pitch，不需要把面积公式泛化到各向异性像素。
`validateWindow` 与 `tangent_plane_latlon` 都拒绝真正各向异性的请求。

## 三端消费方式

- **浏览器**直接 import 核心模块。`packCoords` 的 AEQ 分支、`refinementGrid` 的 chart 几何、
  `terrainConditions` 的 lapse/side、`terrainTiles` 的 coveringTiles/stage 计划都委托核心。
- **Python** 经 `map/td_core.py` 消费。配方常量直读 `tdRecipe.json`（运行时不需要 Node）；
  窗口计划、chart spec、标量参考经 `node_td.mjs` 这个小 JSON 桥（镜像 `node_climate.mjs`，
  Node ≥ 22.18 原生 TS）。仓库的热路径 `query_window` 直接用 numpy，不依赖 Node；只有计划
  校验与 parity 用桥。Node 缺失时计划回退到 parity 钉住的 numpy 计算并记日志。
- **逐像素切线网格留 numpy**（`refinement_store.tangent_plane_latlon`），镜像核心的标量
  `tangentGridPoint`，由 `test_td_core_parity.py` 钉住一致。把逐像素网格搬过 IPC 会为 1024²
  窗口搬运上百 MB 经纬度去替代几毫秒的 numpy 计算，主导交互预览，违反 IO 与物理分账；拼接层
  本就矩形原生，搬它无收益。这与快速气候核心「重核 TS、numpy 投影 glue 留 Python」一致。

模型运行时本身保持双实现（服务器 torch WorldPipeline、浏览器 ONNX 手写采样器），这是原则 2
允许的「权重 pin 加 parity」双实现，不收成一个。

## 标定决定

- **海平面温度以条件格心的权威高程为参考。** 服务端和浏览器分别从同一份权威高程的 TIFF
  与无损 PNG 在格心插值。浏览器用数据包声明的量程和像素校验值验证 PNG，最多读取 33,554,432
  个像素。缺少适用的权威高程时，既有浏览器数据仍可使用保留的导入高程或网格高程。
  画布链使用计算网格块的平均高程。
- **月度气候汇总使用同一函数。** 服务端的条件场和浏览器数据包都调用
  `region_inputs.conditioning_fields`。它按配方计算年平均气温、月温标准差、年降水与月降水
  变率。月均降水不超过 0.001 毫米时，月降水变率为零。两个运行端从格心的最近计算网格点
  取气候统计，再用共享配方把温度归算到海平面。
- **`region prepare` 默认把 23 千米粗格写入 90 米档目录。** 读取端也识别粗格间距相同的旧版
  条件场目录，并支持只为当前选区持久化的条件场块。
- **浏览器 latent 归一化与 decoder low affine 由导出 manifest 单源**。`export_td_web_models.py`
  把 `latentMeans`/`latentStds`/`decoderLowScale`/`decoderLowOffset` 写进 manifest（值取自 TD
  推理代码的 `COND_INPUT_MEAN/STD` 与 `LOWFREQ_STD/MEAN`）；`terrainRefinement.ts` 直读这些
  字段，不再硬编码。90m/30m bundle 已重导出并重发布，pinned digest 同步更新。

## 浏览器推理与性能

区域地图的静态页和 API 页共用浏览器推理入口。浏览器运行固定档位、图幅和行列所确定的
瓦片，只计算当前选区尚缺的瓦片，并在没有细化覆盖的位置读取原始高程。三个推理阶段使用
按种子、绝对坐标、方块尺寸和通道数索引的噪声缓存，最多占用 32 MiB。完成粗级阶段、每轮
潜场和解码阶段时，工作线程清空各自用过的噪声。[固定瓦片入口](../../../../frontend/src/viewers/packs/runBrowserRepository.ts) ·
[噪声缓存](../../../../frontend/src/viewers/packs/terrainTiles.ts)

潜场自动调优从用户发起的正常任务取样。浏览器依次在有实际推理的任务中尝试批量 1、2、4、
8。每次潜场推理用固定批量，两轮之间先完成拼接再进入下一轮。尾批不足时重复最后一个输入，
并丢弃填充项的输出。测速跳过首次潜场调用和所有填充过的尾批，按参与测速的完整批次计算平均
单瓦片耗时。收齐样本后使用最快的成功配置。测量结果按应用版本、浏览器、模型清单和显卡身份
保存在本站，同一组合在后续任务中复用测量。无法识别设备时使用批量 1。[批量选择](../../../../frontend/src/viewers/packs/terrainBatch.ts) ·
[潜场推理](../../../../frontend/src/viewers/packs/terrainRefinement.ts)

90 米浏览器模型的管线清单绑定模型清单指纹和 ONNX Runtime Web 版本，覆盖粗级、四种潜场批量
和解码。匹配时，浏览器在每阶段首次提交前异步准备 GPU 计算管线，并在推理时复用编译结果。
计算预算以热态模型调用为口径，下载、模型读取和首次编译单独计时。[GPU 管线缓存](../../../../frontend/src/viewers/packs/terrainPipelineCache.ts) ·
[预算口径](../../../../frontend/src/viewers/packs/terrainEstimate.ts)

发布工具可以把 90 米解码器中沿新轴堆叠两个残差分支再求和的子图改成逐元素相加。生成的新包
沿用粗级和潜场文件，解码器有自己的校验值。新包发布到独立版本目录，同时更新模型地址、清单指纹和解码器的
GPU 管线清单。[解码器发布工具](../../../../scripts/release/optimize_td_web_decoder.py)

## 仓库瓦片的输入指纹与失效判定

持久化瓦片的 provenance 记录输入指纹：真值哈希、月气候摘要、半径与网格几何（`conditioning_fingerprint`）；
只依赖真值的 `truth-resample` 瓦片记录 `truth_sha256`。状态端点按当前输入的精确指纹判定失效，
不使用文件修改时间，因此仅拷贝或触碰文件不会误报；瓦片文件缺失或元数据损坏单独标为无法读取。
读取窗口与细化时，指纹不匹配的瓦片按缓存未命中处理，不把过期数据静默提供给地图；重新细化会
覆盖为新瓦片，删除失效瓦片后回退到上一级真值。状态响应为条件场、图表与每个瓦片分别返回失效
标记和原因（`input_fingerprint_mismatch` / `conditioning_stale` / `fingerprint_missing` /
`inputs_unavailable` / `unreadable`）。

## 验收

parity 测试覆盖切线网格（方形与矩形）、cell 映射、边界权重、conditionSide 舍入、lapse、
海平面温度、窗口计划 Node 与 numpy 一致、矩形 stage 瓦片仍方形；浏览器构建产物组装的 TD
条件场与 Python `conditioning_fields` / `terrain_packet` 由 `test_browser_build_td_parity.py`
逐字段对照。前端 `tdCore.test.ts` 覆盖镜像与 JSON 相等、几何往返、矩形计划与配方。矩形选区的
静态页走查见执行台与能力矩阵。
