# OurWebEPS 源码导航

OurWebEPS 是 Dreamulator 的独立浏览器通用环流模型（GCM）。它的 TypeScript 实现在 `frontend/src/eps/`。本文从实际入口说明一个时间步如何在 TypeScript 与 WebGPU 之间流转。模型的物理背景见[GCM 机制](../../../knowledge/climatology/gcm_mechanisms.md)，舍入如何影响积分见[精度敏感点](ourwebeps-precision.md)，具体验收口径见[核心规格](../../proposals/climate/eps-core.md)。

## 先选对入口

| 要找什么 | 从哪里读 |
| --- | --- |
| 核对独立 EPS 与原版的组合积分 | 命令行 `node frontend/eps-dry-webgpu.mjs --stock-step <请求文件> --require-hardware` 驱动浏览器。[组合 Worker](../../../../frontend/src/eps/stockCoupledProbe.worker.ts)申请实卡，运行单步或多日积分，并把日报和断点交给宿主。 |
| 检查某个算子或跑湿全海洋基准 | [算子验证 Worker](../../../../frontend/src/eps/dryWebGpuProbe.worker.ts)承载球谐变换、干动力和湿基准等探针。它的 `--stock-alignment` 不是组合积分的入口。 |
| 查看独立干核的实时帧 | [干核实时 Worker](../../../../frontend/src/eps/dryLive.worker.ts)按 Held–Suarez 理想化配置推进，并传回可显示的格点帧。[实时帧探针](../../../../frontend/src/eps/dryLiveProbe.ts)用来核对这个接口。 |
| 在全球地图里运行 EPS | 本机版与静态版默认包含实验性 EPS。打开全球地图的「实验台」，在气候层选择 EPS 后启动。求解器按需加载，运行需要硬件 WebGPU。如需设置分辨率，在 EPS 的运行区下展开「本次试算参数」。[地图地表输入](../../../../frontend/src/viewers/map/useEpsMapSource.ts)读取当前世界和分支的地图数据。[实时 Worker](../../../../frontend/src/eps/stockMapClimate.worker.ts)选择网格并加载[地图运行入口](../../../../frontend/src/eps/stockMapClimateRuntime.ts)。 |
| 查看外部 WebEPS 对照预览 | [`/dev/eps` 所用的预览适配器](../../../../frontend/src/playground/epsPreview.ts)启动外部 WebEPS Worker，供对照使用。 |

EPS 试算沿用地图当前选择的地形来源。默认是 T21（64 × 32），可以为新运行选择 T42（128 × 64）。地表转换在所选高斯网格中心读取海陆类别，并在每个格框内按面积计算陆地平均高程。原始高程图依据地图海平面判定海陆，球面网格沿用已有的海陆分类。陆地高度以海平面为参考，海洋位势为零。Worker 用天体重力把海拔换算成地表位势。河流路由使用重采样后的地表，动力核心将地形截断到当前模式的最高波数。 [地表转换](../../../../frontend/src/eps/mapSurface.ts)

两档预览都使用十层大气。新试算默认每步推进 45 个模式分钟，也可在「模式」组选择 5、10、15、20 或 30 分钟。每次新运行先在独立 Worker 中固定网格，再加载分配谱数组和 WebGPU 缓冲区的数值模块。T21 沿用 64 点的 GPU 经度变换，T42 沿用研究配置的 GPU 经度直接求和。两档共用纬度投影与批推进。暂停或切换地图投影会保留已选网格。[网格选择](../../../../frontend/src/eps/stockSpectralGrid.ts) · [WebGPU 谱变换](../../../../frontend/src/eps/spectralWebGpu.ts)

EPS 地图试算和诊断探针共用浏览器的 WebGPU 适配器选择逻辑。适配器对象归申请它的线程所有，地图 Worker 在启动时探测，暂停和继续沿用运行中的设备。地图只在浏览器确认适配器为硬件时启动。适配器缺失、只提供软件实现或类别不明时，实验台给出对应提示。干核探针仍可显式申请软件适配器。 [设备探测](../../../../frontend/src/compute/webGpuDevice.ts)

试算的默认自转、倾角、海平面气压和 CO₂ 取自目标天体，入射通量、公转期和离心率取自绕恒星的轨道。卫星沿宿主链查找这条决定季节的轨道。给定自转轴方位时按轨道角度计算近日点季节。同步卫星缺少方位时用其轨道法线近似。缺少相应角度时，采用近日点与春分重合的初始季节约定。CO₂ 浓度按固定的干空气背景换算为质量分数，地表光学和混合层沿用标准预览设置。 [世界强迫解析](../../../../frontend/src/eps/mapForcing.ts)

实验台按模式、行星、恒星、轨道与自转、大气分组。用户在启动前选择分辨率，并可覆盖半径、重力、恒星入射通量、轨道与自转以及大气参数。启动或恢复断点后，实验台锁定模型选择，并以只读方式显示该次运行的参数。世界参数编辑器也进入只读状态，并保留草稿。暂停保留锁定，停止或清除后可编辑。 [试算参数转换与校验](../../../../frontend/src/eps/mapTrialParameters.ts)

地图新运行默认从快速气候取得起始温度。运行器用已生成的高斯海陆和高程边界按面积聚合到 32 × 16 网格，调用快速气候的首轮温度计算，取十二个月的面积加权近地面均温。这个标量用来初始化陆地、大气垂直温度剖面和海洋混合层。液态海洋从不低于海水冰点的温度起步。新运行可以选用固定 288 K，也可以在实验台指定 220 至 330 K 的初温。只有快速估算遇到显式零 CO₂ 时会改用固定值并提示。续跑用断点记录的策略和温度恢复请求校验和，缺少该字段的旧断点使用原来的 288 K。 [初温估算](../../../../frontend/src/eps/epsQuickTemperature.ts)

[运行控制](../../../../frontend/src/eps/runControl.ts)按模式年的绝对编号判定自动暂停。求解线程在完成年度统计和能量诊断后、进入下一年积分前检查条件。能量平衡判据和年份上限同时满足时，界面优先显示平衡。断点保存运行计划，缺少计划时允许连续运行。完整年归档的 `source.initialization` 记录实际初温和策略，运行计划只用于续跑。

全球地图在开发结果中默认显示当前步的 2 米气温，也可以查看地表温度、最低大气层气温和风场。Worker 完成参考冷启动后，根据近期批次的实际耗时在 4 至 16 步间调整批长，月底可用更短的一批结束统计。快照以每秒约 30 张为目标，积分更快时跳过来不及显示的帧。模式时间上的发图间隔随步长和设备性能变化。发帧时，GPU 用末步的最低大气层谱系数重建气温和风，并将重建场、2 米气温和其他即时诊断写入读回缓冲。地表温度直接取自同一步的已提交地表交换状态。启动和暂停时也会在当前步取一张快照。页面在绘制时读取最新帧。工作台在切换平面与球面时保留模型实例。切到正式模式可查看已保存的世界图层，再切回开发结果可查看实时图层。暂停等当前批次结束并保留模型状态，停止终止 Worker 并保留最后一帧。选择 EBM、刷新或离开当前世界、分支或天体会结束 EPS 会话。即时结果在会话内可查看。 [地图 Worker](../../../../frontend/src/eps/stockMapClimate.worker.ts) · [工作台会话](../../../../frontend/src/pages/MapWorkbenchRoute.tsx)

在地图试算中，积分状态保留在 GPU 上。每批都在设备上检查两套大气时间层、云、地表和预算，只将异常标记交回 Worker。完整的大气、云和地表状态在需要写入续跑断点时读取。月底另读取气候累计量，参考对照探针仍可按积分窗口读取完整状态与收支。 [批推进与读回](../../../../frontend/src/eps/stockCoupledWebGpu.ts)

观测参照世界的主干只展示参照数据。实验台在该范围显示切换分支的说明，模型分支才可作为 EBM 或 EPS 试算的入口。地图和球面在桌面共用一个右栏位置，参数实验台打开后接替指标面板。窄屏在地图下方为实验台保留空间。 [试算入口](../../../../frontend/src/pages/MapWorkbenchRoute.tsx) · [共用侧栏](../../../../frontend/src/components/map/MapInspectorFields.tsx)

已构建的浏览器世界（高度图或模板）直接从构建产物读取 `maps/<planet>/climate_trial.json` 中的物理输入与地质网格，与 API 的解析路径一致。未构建的高度图世界可以在快速试算中由创建快照组装输入，静态客户端从创建快照读取恒星轨道、已保存的天体输入和大气组成，地图将导入的高程交给运行器；该路径的 CO₂ 取自大气组成，缺项按零处理。EPS 在已构建世界优先使用构建清单的物理输入，缺少清单时退回恒星系目录来源。 [浏览器试算来源](../../../../frontend/src/projects/browserTrialSource.ts) · [浏览器世界输入](../../../../frontend/src/projects/browserWorldOverview.ts)

## 一个组合时间步

1. [输入组装](../../../../frontend/src/eps/stockCoupledProbe.ts)核对日历、表面边界与参数摘要，构建各算子。[组合时钟](../../../../frontend/src/eps/stockCoupledClock.ts)区分名义步长、谱推进间隔和物理计算间隔。[冷启动](../../../../frontend/src/eps/stockColdStart.ts)生成初始谱场；[断点编码](../../../../frontend/src/eps/stockCoupledCheckpoint.ts)保存大气的两个时间层、前步云和地表库存，供续跑使用。
2. [组合步](../../../../frontend/src/eps/stockCoupledStep.ts)先调用[大气预报](../../../../frontend/src/eps/stockAtmosphereStep.ts)。[干动力](../../../../frontend/src/eps/stockDryStep.ts)推进风、温度和表压，[谱水汽](../../../../frontend/src/eps/spectralVaporStep.ts)用同一步的风、垂直速度和压力推进水汽，并向对流提供动力输运贡献。
3. [辐射和柱过程的调度](../../../../frontend/src/eps/radiativeAquaplanet.ts)先计算[地表交换和边界层混合](../../../../frontend/src/eps/stockBoundaryLayer.ts)。[短波](../../../../frontend/src/eps/stockShortwave.ts)和[长波](../../../../frontend/src/eps/stockLongwave.ts)读取绝热预报及前步云；辐射加热随后与混合倾向一起进入[柱过程交接](../../../../frontend/src/eps/stockColumnStep.ts)，再计算[对流](../../../../frontend/src/eps/stockConvection.ts)、[凝结和降水](../../../../frontend/src/eps/stockRainPhysics.ts)及[分层云](../../../../frontend/src/eps/stratiformCloud.ts)。本步诊断出的云供下一步辐射使用。
4. [地表步](../../../../frontend/src/eps/stockSurfaceStep.ts)把本步热量和降水交给[陆面](../../../../frontend/src/eps/stockLandColumn.ts)及[海冰和混合层](../../../../frontend/src/eps/stockOceanIce.ts)。[海面交换](../../../../frontend/src/eps/stockSurfaceExchange.ts)用更新后的冰盖和海温设置下步所需的反照率、粗糙度和湿度。组合步把柱过程产生的倾向写回大气谱状态。
5. [日报](../../../../frontend/src/eps/stockCoupledDiagnostics.ts)和[大气能量账本](../../../../frontend/src/eps/stockAtmosphereEnergy.ts)按同一时钟记录状态与通量。它们不推进求解器；Worker 保存断点后，宿主用[断点存储器](../../../../frontend/eps-aquaplanet-checkpoint.mjs)核对日报链。

## WebGPU 算到哪里

[CPU 球谐变换](../../../../frontend/src/eps/spectralTransform.ts)管理高斯网格、谱系数及双精度参考变换。组合积分的 WebGPU 路径由 [WebGPU 谱变换](../../../../frontend/src/eps/spectralWebGpu.ts)分配缓冲、提交计算并批量读回；原版交接所用的经度和纬度计算阶段在 [`stockSpectralWebGpuStages.ts`](../../../../frontend/src/eps/stockSpectralWebGpuStages.ts)。着色器用 WGSL 编写，作为字符串由 TypeScript 生成，而不是一个另行下载的求解器文件。

CPU 经度变换在 T21 参考网格上直接求和。高分辨率研究配置使用双精度快速傅里叶变换。T42 的 128 个经度点按基 2 分解，T63 的 192 个经度点分成三个 64 点变换后再合成。两档使用相同的纬度积分和频谱归一化。快速傅里叶变换改变了经向求和顺序，舍入后的谱量可能影响湿过程的分支选择，长期气候仍需在相同轨道相位复核。

CPU 谱分析将高斯求积权重预乘到基函数表中，并把同一模态的纬度项放在连续位置。高分辨率的谱合成按经向波数分组，连续读取同组球谐项。两种重排保留各自的纬度和球谐次数累加顺序，继续使用双精度。标量分析、合成、梯度和风场重建使用同一组表。[CPU 球谐变换](../../../../frontend/src/eps/spectralTransform.ts)

默认路径的 GPU 谱变换使用单精度中间量。组合步在 CPU 双精度上重建水汽、计算输运投影，并在湿过程之后完成水汽谱写回。动力入口和柱物理入口都以双精度重建绝对表压，柱物理入口也以双精度重建气温。绝热阶段的格点重建、倾向计算和谱投影也使用 CPU 双精度。柱物理后的温度与动量倾向用 CPU 双精度投影。WebGPU 计算柱物理所用的预报后风场和耗散所需的谱变换，每个正式步有三次 GPU 读回。默认路径的柱物理、海陆边界、时间调度及统计在 Worker 的 CPU 侧运行。查数值偏差时，先对比同一份输入在 CPU 和 WebGPU 的第一个不同阶段，再看后续物理过程是否放大该差异。[谱水汽](../../../../frontend/src/eps/spectralVaporStep.ts) · [干动力 WebGPU 步进](../../../../frontend/src/eps/dryWebGpu.ts)

组合探针可通过请求中的 `radiationBackend` 试用 WebGPU 辐射。设为 `webgpu` 时，长波和短波共用气压、比湿、臭氧及同一份输入缓冲区。两套内核分别计算整张网格的上下行通量，再合并为一次读回。设为 `compare` 时，探针也在 CPU 上计算相同气柱并报告两种辐射的差异。`longwaveBackend` 提供仅切换长波的对照。默认探针和地图实验台在 CPU 上计算辐射。辐射加热和地表热通量经同一接口交给湿过程与海陆储库。[共享辐射缓冲区](../../../../frontend/src/eps/stockLongwaveWebGpu.ts) · [短波内核](../../../../frontend/src/eps/stockShortwaveWebGpu.ts) · [组合探针](../../../../frontend/src/eps/stockCoupledProbe.worker.ts)

设置 `columnBackend` 为 `webgpu` 可在同一条 GPU 链上推进辐射、地表交换、边界层混合、对流、降水与成云。内核按阶段提交，湿过程直接读取缓冲区里的辐射加热。干调整为每个气柱保存候选结果，降水阶段读取全局失败标记，决定本步是否采用这些结果。阶段之间保留气柱数据，仅在结束时读回更新后的气柱、地表交换和诊断通量。谱写回、动力和海陆储库沿用原接口。设为 `compare` 时，探针用相同的入步气柱和 GPU 辐射通量回放 CPU 柱物理。[气柱布局](../../../../frontend/src/eps/stockColumnWebGpuLayout.ts) · [边界层内核](../../../../frontend/src/eps/stockColumnBoundaryWgsl.ts) · [对流内核](../../../../frontend/src/eps/stockColumnConvectionWgsl.ts) · [降水内核](../../../../frontend/src/eps/stockColumnFalloutWgsl.ts)

### 高分辨率大气试验路径

设置 `adiabaticBackend` 为 `webgpu` 时，高斯网格重建、绝热倾向、隐式重力波推进、水汽输运、湿过程后的谱投影以及耗散加热在 GPU 上计算。`compare` 路径逐阶段回放相同的入步场，并记录 CPU 双精度与 GPU 单精度的差异。GPU 绝热预报保留各层之间共用的水汽通量，CPU 根据其面积积分校正各层平均输运。水汽非负修复和水量账使用 CPU 双精度。[GPU 大气步进](../../../../frontend/src/eps/stockAdiabaticWebGpu.ts) · [双精度水汽修复](../../../../frontend/src/eps/spectralVaporStep.ts)

同时开启 `columnBackend` 的 `webgpu` 路径时，预报后的风和可直接还原的温度距平由 GPU 缓冲传给气柱。GPU 从等距 σ 层重建辐射的压力界面、黑体发射和云液水路径。气柱输出的风和温度增量连同耗散所需的表压和比湿，在 GPU 缓冲区之间传递。写回内核完成当前步的耗散与滤波，固定步长时同次提交下一步预报。每个正式步仍需读回气柱结果供海陆储库更新，并读回大气谱和下一步预报供水汽修复及诊断。[气柱输入和辐射准备](../../../../frontend/src/eps/stockLongwaveWebGpu.ts) · [谱写回](../../../../frontend/src/eps/stockSpectralWritebackWgsl.ts) · [组合步](../../../../frontend/src/eps/stockCoupledStep.ts)

设置 `vaporRepairBackend` 为 `webgpu` 时，水汽修复按气柱、纬度圈、全球三个尺度分配供水。比湿、对流输运量、气柱更新后的比湿以及上一时间步的云场通过 GPU 缓冲区传递。组合探针仍逐步读回一份场用于主机上的海陆储库与双精度水量诊断。设为 `compare` 时供水与修复量由 GPU 和 CPU 分别从同一份预报场计算，以 CPU 的值推进积分。[修复与湿倾向内核](../../../../frontend/src/eps/stockVaporRepairWgsl.ts) · [GPU 大气缓冲区](../../../../frontend/src/eps/stockAdiabaticWebGpu.ts) · [GPU 气柱缓冲区](../../../../frontend/src/eps/stockLongwaveWebGpu.ts)

组合探针可用 `oceanIceBackend` 的 `compare` 模式回放相同地表热通量下的海冰与混合层。GPU 先计算单格冰雪交换，再归并超过冰厚上限的热量并返还给海洋，最后更新混合层。混合层将相对冰点的温度距平存成粗量和小数两部分。每次升降温先累加到小数部分，从而保留微弱热通量带来的变化。回放输出与 CPU 海洋的同输入结果比较。回放模式以 CPU 的海洋储库状态推进积分。[海冰与混合层的 GPU 回放](../../../../frontend/src/eps/stockOceanIceWebGpu.ts) · [海冰与混合层内核](../../../../frontend/src/eps/stockOceanIceWgsl.ts)

设置 `surfaceBackend` 为 `webgpu` 时，GPU 从辐射、蒸发、降水和应力更新陆面温度、五层土壤、雪水、河流、海冰和混合层。河流按已有的东西和南北边率输送水，两端采用同一条边的供水深度并按高斯面积换算。新的比湿边界、粗糙度和双波段反照率供下一步气柱使用。`compare` 模式用同一输入核对 GPU 与 CPU 地表输出。[GPU 地表步进](../../../../frontend/src/eps/stockSurfaceWebGpu.ts) · [陆地与径流内核](../../../../frontend/src/eps/stockLandSurfaceWgsl.ts)

### 整步批量推进

在组合探针同时启用大气、气柱、水汽修复和地表的 GPU 路径，再用 `batchSteps` 设定一次提交的正式步数，范围为 1 至 32。宿主先上传这一批的逐步辐照。每个时间步依次推进大气预报、气柱、谱写回和海陆储库。两层大气谱、云场、陆地、海冰、海洋和热量小数保留在设备上。批次内累加气柱和地表通量，并记录水热收支。冷启动的三个预热小步和使用其海洋平均通量的首个正式步沿用组合步接口。[批量积分调度](../../../../frontend/src/eps/stockCoupledWebGpu.ts) · [组合探针](../../../../frontend/src/eps/stockCoupledProbe.worker.ts)

步数探针在各批末读回。按日运行时，一个输出窗口可依次提交多批命令，只在该窗口末读回。按日文件使用 `stock-gpu-batch-daily-v1` 格式，保存窗口范围、大气水热收支、全球辐射和地表热通量、储库闭合残差，以及日末海温与覆冰率。大气能量库存使用批次末已有的谱状态重建。断点保留温度储库的小数部分，可在同精度路径续跑。逐格气候统计与逐步大气能量拆分使用参考日报。[断点](../../../../frontend/src/eps/stockCoupledCheckpoint.ts) · [GPU 地表预算](../../../../frontend/src/eps/stockLandSurfaceWgsl.ts) · [水汽预算](../../../../frontend/src/eps/stockVaporRepairWgsl.ts)

日报用经向波数为零的球谐直接求各纬度的平均温度和东向风。长积分探针可以在日报请求设定 `dailyEnergy` 为 `window`，只在窗口首末重建两时间层的能量，仍逐步累计边界通量、水量和气候场。该模式报告全天能量变化扣除外部通量和水汽修复后的差额，其中包含时间滤波。逐步能量拆分使用默认日报。[纬向平均算子](../../../../frontend/src/eps/spectralTransform.ts) · [日报](../../../../frontend/src/eps/stockCoupledDiagnostics.ts) · [大气能量账本](../../../../frontend/src/eps/stockAtmosphereEnergy.ts)

平面和球面查看器共用 [EPS 地图纹理](../../../../frontend/src/viewers/map/useEpsDemoMap.ts)。模型网格按最近格点着色。平滑视图每帧只上传高斯网格上的标量值，由[地图合成着色器](../../../../frontend/src/viewers/map/useGPUTerrain.ts)在 2048 × 1024 的画面上插值后取色。纬度按高斯格点的实际间距插值，经度在地图的 ±180° 接缝处连续。平滑档对陆地的 2 米气温和地表温度加上地形订正，点位读数沿用同一计算。浏览器缓存细地形与插值后的模式高程差，从邻近的 3 × 3 格拟合温度递减率。邻域高差小于 100 米时采用 6.5 K/km，拟合值限制在 0 至 9.8 K/km。温度、递减率一同上传，着色器在插值后按高差订正。 [温度订正](../../../../frontend/src/viewers/map/epsElevation.ts)

模式年末，模拟 Worker 向地图提供完整年的十二份月度诊断。独立的地图 Worker 默认按每月实际模拟时长将降水换算为等长参考月的雨量，每个参考月为 365.25 个地球日的十二分之一。选择当地年时直接使用各月的实际累计降水。两种口径各自保留最近一次请求的完整年分类，切换不重启求解器。模型网格和平滑图共用这组换算系数，原始月累计量保持不变。平滑图在每个像素上用订正后的月均 2 米气温和插值后的月降水判类，海域按最冷月地表温度与海冰覆盖率分带。完整年数据附带各月实际时长和最低大气层温度，供单元格的全年极值及实验性 UCC 气候描述使用。UCC 采用原生模式格点的 2 米气温与降水。 [地图 Worker](../../../../frontend/src/viewers/map/epsMapRaster.worker.ts)

### 地图月均

地图 Worker 按公转周期等分十二个模式月，在整步边界结束每个窗口。每个正式步完成谱写回后，GPU 累加最低大气层的温度距平、涡度和辐散谱。首个正式步也参与累计。月底将谱和重建为气温与东西、南北风分量，再除以窗口内的步数。球谐合成与风场重建都是线性变换，因此可以把重建和读回集中到月底。实时画面的取样频率独立于月均统计。[模式时钟](../../../../frontend/src/eps/stockMapCalendar.ts) · [月均累计](../../../../frontend/src/eps/stockMapMonthlyWebGpu.ts) · [地图运行器](../../../../frontend/src/eps/stockMapClimateRuntime.ts)

同一次采样读取边界层计算的 2 米气温，以及对流和大尺度降水的总水当量通量。实时快照把降水通量转成每日速率，并用列物理输出的地表气压和最低层气温折算当前海平面气压。平滑图先插值标量，再根据图例映射颜色。月底将 2 米气温距平的累计值除以步数，再加回累计时减去的 273.15 K。将降水通量的累计值乘以本次试算的实际步长，得到模式月的累计毫米数。冷启动使用首个正式步的列诊断初始化累计。[列诊断布局](../../../../frontend/src/eps/stockLongwaveWebGpu.ts) · [月度帧](../../../../frontend/src/playground/epsLiveClimate.ts)

Worker 为十二个模式月和一个年均视图各保留一份累计量。每个完整月更新对应的月均，年均在完整轨道结束后更新。温度、风和气压按采样步数加权，降水以每个完整月或年的累计量取平均。月度气候诊断还保存地表温度和海冰覆盖率。断点保存累计量，旧断点用其中保留的完整年和最近月份初始化，并按结束步去重。[地图气候统计](../../../../frontend/src/eps/stockMapClimateMeans.ts)

气候诊断图从每个正式步的列物理和海陆更新缓冲读取逐格结果。分层气温、风速、比湿和云量使用十个固定模式层，急流风速显示最接近 σ = 0.25 的风速。总云量按各层晴空比例的乘积计算晴空量，整层水汽按各层压力厚度换算柱水量。水循环图使用日均水当量率，辐射及地表能量图使用单位面积的通量。GPU 每步累计诊断，在快照及月末读回。旧断点续跑后从新的完整窗口累计，图上显示实际纳入诊断的步数和期间数量。正式采用的气候归档仍使用完整年的标准成果字段。[诊断采样](../../../../frontend/src/eps/stockMapDiagnosticShader.ts) · [图层字段](../../../../frontend/src/eps/mapDiagnostics.ts)

EPS 指标面板与正式地图共用月度柱形图。月均帧附带气温和风速的高斯面积加权均值。选中点位后，平滑气温按地图同一套格点插值和高程订正取值，风速使用所在模式格的月均风速。柱形只显示已有的月份，点击会切换地图的时段。 [月均发布](../../../../frontend/src/eps/stockMapClimateMeans.ts) · [共用柱形图](../../../../frontend/src/components/map/MonthlyBarChart.tsx)

风速色层读取最低大气层风矢量的模，平均时先对各步求模，再按时间累计。GPU 在预报覆盖风缓冲区前读取已完成步的风，将窗内中间步的风速累加到格点上。月底使用同一步的实时快照补上窗口的最后一步。风向箭头使用原生模式网格和平均风矢量，长度按固定的 20 m/s 限值缩放。缺少逐步风速记录的断点从新的完整统计窗口开始累计风速。[风速累计](../../../../frontend/src/eps/stockMapMonthlyWebGpu.ts) · [风向箭头](../../../../frontend/src/components/map/MapWindArrows.tsx)

实验台按高斯格点面积加权显示全球平均 2 米气温和降水率。实时读数随地图快照更新，月均和年均显示对应的统计，降水率使用实际采样时长换算为毫米每天。平衡态使用 ExoPlaSim 的判据。Worker 将每步的大气顶净辐射和地表净热通量累加到模式月，再按月内步数合成完整模式年的全球均值。对两个通量分别计算 10 年滑动均值的绝对值，用连续 5 个滑动均值拟合斜率。取最近最多 30 条斜率的平均值的绝对值。两项均低于 0.5 mW/m²/年时达到判据，首次判断需要 14 个完整模式年。 [全球均值与月度通量](../../../../frontend/src/eps/stockMapClimateRuntime.ts) · [年度漂移判据](../../../../frontend/src/eps/stockMapBalance.ts)

压力统计累计正式步的地表对数气压谱，在月底用平均谱和最低层平均温度谱调用海平面订正。固定成果的风使用最低模式层，并记录其 σ 为 0.95。归档使用同一次运行的 12 个连续完整月，保存原始高斯格点、有效强迫和源网格校验和。导入时按北半球春分重排月度时段，复用固定 GCM 的网格投影和柯本分类。[海平面气压订正](../../../../frontend/src/eps/stockSeaLevelPressure.ts) · [成果生成](../../../../frontend/src/eps/stockMapClimateArchive.ts) · [固定成果导入](../../../../src/dreamulator/gcm/eps_archive.py)

新试算根据分支的地形数据选取输入。导入高程图的世界优先使用正式高程图，生成地形的世界优先使用模型网格。地图显示切换时，正在运行的 EPS 继续使用启动时的输入。高程图结果和断点记录原始 PNG 的 SHA-256、像素尺寸和高程换算参数。API 版采用时，服务端核对有效输入和来源。缺少高程版本记录的旧结果用当前高程图重建 EPS 边界，比较海陆掩膜和经球谐截断的高程。通过校验后，后台把完整模式年的气候投影到当前分支的世界网格。气候保存后，后台从生态层接续构建到文明层。下游失败时保留已发布的气候，可在目标分支继续构建。[采用流程](../../../usage/exoplasim-gcm.md#采用-ourwebeps-的气候成果)

### 地图断点

Worker 在每个模式年结束时自动保存断点，并在写入后继续推进。IndexedDB 按世界、天体和分支替换最近一份断点。断点沿用组合求解器的状态格式，记录运行标识、分辨率、步长、步数、有效输入、输入指纹和气候场，并保留未完成月份的谱和、地表与能量通量累计、最近十二个完整模式月、最近可导出的完整年和最多 43 个完整模式年的能量收支。进入 EPS 试算时自动读取断点，核对当前地表的指纹与运行时钟，再以保存的步长和步数建好暂停的 Worker。缺少步长字段的断点按 15 分钟恢复。下载的断点文件可上传续跑，输入校验通过后才写入浏览器。缺少有效输入快照的断点用当前分支参数和断点记录的倾角与自转周期恢复。若断点位于月中且缺少某项诊断累计，下一完整月才提供该项统计。缺少能量收支记录时，从新的完整模式年开始积累平衡态所需的样本。[地图断点](../../../../frontend/src/eps/stockMapCheckpoint.ts) · [断点文件](../../../../frontend/src/eps/stockMapCheckpointFile.ts) · [组合状态格式](../../../../frontend/src/eps/stockCoupledCheckpoint.ts) · [月均累计](../../../../frontend/src/eps/stockMapMonthlyWebGpu.ts)

## 验证与分发

- `.test.ts` 单元测试放在对应算子附近。逐步对照和长期统计使用 [`scripts/climate/gcm/`](../../../../scripts/climate/gcm) 的 Python 工具，负责配对原版输入、检查原版归档、对齐日报和评分。工具用法见[原版对照指南](../../../usage/exoplasim-gcm.md)，局地物理通过不代替长期气候验收。
- [`eps-worker-bundle-audit.mjs`](../../../../frontend/eps-worker-bundle-audit.mjs)验证三个回归与探针 Worker 的实际打包边界。[`eps-runtime-origins-audit.mjs`](../../../../frontend/eps-runtime-origins-audit.mjs)核对这些入口的可达模块是否全部登记了来源。地图演示另有构建开关，其交付成品需要单独核验。[来源与分发边界](ourwebeps-validation.md#独立-eps-的来源与分发边界)
