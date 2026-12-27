# OurWebEPS 实现复验

OurWebEPS 的独立求解器与外部 WebEPS 的页面适配分别复验。独立求解器先过解析算例和单模块对照，再比较与原生 ExoPlaSim 使用相同输入时的组合积分。结果解释和已知精度边界见[精度敏感点](ourwebeps-precision.md)，现行求解入口见[源码导航](ourwebeps-code-map.md)，命令和请求文件格式见[原版对照指南](../../../usage/exoplasim-gcm.md#11-浏览器独立核心复验)。

## 干动力与 Held–Suarez

| 检查 | 现行方法 |
| --- | --- |
| 谱变换与风场 | CPU 通过高斯求积和勒让德递推生成基函数，按谱系数计算水平梯度和拉普拉斯，核对解析模态、截断、变换往返和风场反演。实卡复验标量、梯度和向量路径，使用同输入的 CPU 参照。[球谐变换](../../../../frontend/src/eps/spectralTransform.ts) · [谱变换测试](../../../../frontend/src/eps/spectralTransform.test.ts) · [WebGPU 探针](../../../../frontend/src/eps/dryWebGpuProbe.worker.ts) |
| 垂直质量和压力功 | 干核心使用十层随地面气压缩放的坐标。核对地面气压、界面质量通量、静力积分和垂直压力功。解析地形检查用相同谱地形核对温度、动量及地表位势的干能量账。[干核心](../../../../frontend/src/eps/dryCore.ts) · [垂直离散](../../../../frontend/src/eps/sigmaColumn.ts) · [干核心测试](../../../../frontend/src/eps/dryCore.test.ts) |
| 重力波半步与全步 | CPU 显式小步长用于检查半隐式结果的收敛。WebGPU 复验同一状态的隐式阶段、谱变换以及混合 CPU 与 WebGPU 的完整干动力步。[重力波](../../../../frontend/src/eps/gravityWaves.ts) · [WebGPU 干动力](../../../../frontend/src/eps/dryWebGpu.ts) |

[短程筛查](../../../../frontend/eps-dry-screen.mjs)从相同初态，以完整和减半步长检查质量漂移、能量诊断及状态场的收敛。长程 Held–Suarez 在独立的[干气候脚本](../../../../frontend/eps-dry-climate.mjs)运行，报告纬带风温和涡动输送，以子窗波动与两个步长的差别判断统计稳定性。续跑核对同样的采样窗和积分末态。[长程统计回归](../../../../frontend/src/eps/heldSuarezClimate.test.ts) · [基准规格](../../proposals/climate/eps-core.md#可复现的干基准)

Isca 的 Held–Suarez 积分用于核对同口径的平均风温与涡动统计。对照时记录谱截断、垂直坐标、时间步、强迫、耗散和取样窗。即使水平分辨率相同，垂直离散和积分设置仍可能不同，需逐项解释。[Held–Suarez 与 Isca](../../../knowledge/climatology/gcm_mechanisms.md#heldsuarez-基准介绍)

## 湿物理、辐射与边界

湿全海洋基准从已知下边界开始，逐日核对水汽和储热账。它和解析干核使用独立验证配置。面向原版的组合积分则使用双时间层谱水汽，保留原版对应物理过程的调用顺序和取值时间层。

| 环节 | 检查对象与边界 |
| --- | --- |
| 水汽与动力 | 理想化输运测试沿层间质量通量核对守恒。组合路径用风、垂直速度和表压驱动谱输运，再核对负值修复、虚温反馈和柱过程交接。[封闭输运](../../../../frontend/src/eps/moistTransport.test.ts) · [谱水汽](../../../../frontend/src/eps/spectralVaporStep.ts) |
| 轨道和辐射 | 先用解析日照和透明气柱，随后固定气体、海温和云的光学输入，核对长短波及其地表与大气加热。云反馈试验分开验证诊断云、云长波和云短波。[辐照强迫](../../../../frontend/src/eps/stellarForcing.test.ts) · [晴空辐射](../../../../frontend/src/eps/clearSkyRadiation.test.ts) · [云短波](../../../../frontend/src/eps/cloudShortwave.test.ts) |
| 边界层和湿过程 | 单列和匹配输入的实卡复算分别核对边界层混合、深浅对流、干调整、凝结、雨雪相变、再蒸发与分层云。保留辐射和微物理使用的实际入步状态，避免把取值时间层的差异算成算子误差。[边界层](../../../../frontend/src/eps/stockBoundaryLayer.test.ts) · [对流](../../../../frontend/src/eps/stockConvection.test.ts) · [降水](../../../../frontend/src/eps/stockRainPhysics.test.ts) |
| 地表收支 | 同一份地表辐射、蒸发和降水传给混合层、海冰、雪和土壤。海面交换分别核对感热、水汽、应力和摩擦热。地表水热预算按原生格面积积分，分别报告陆海储库、海冰厚度与覆盖率。[海冰](../../../../frontend/src/eps/stockOceanIce.test.ts) · [陆地](../../../../frontend/src/eps/stockLandColumn.test.ts) · [应力](../../../../frontend/src/eps/surfaceWindStress.test.ts) |

固定海温测试用于隔离大气过程。启用混合层后在相同通量下核对海温响应，再把海冰、降雪和融化纳入对应储库验收。规定云、规定热通量和单过程开关用于因果诊断。可复用的试验入口和运行方法见[湿物理与辐射时间层对照](../../../usage/exoplasim-gcm.md#湿物理与辐射时间层对照)。

## 组合积分、海陆与季节

[组合 Worker](../../../../frontend/src/eps/stockCoupledProbe.worker.ts)用请求文件启动独立求解器。原版配对声明同一网格、地形、海陆、轨道相位、辐照时间层和起始状态。海陆与强迫清单须按来源核验，再按相同统计窗比较月场和气候分布。[海陆输入准备](../../../usage/exoplasim-gcm.md#41-生成海陆掩膜和地形)

短程验收先对相同状态的算子复算和守恒账，包括大气水汽、陆海储热和海冰。长程验收比较同相位的均值、季节分布和漂移。断点保存两个大气时间层、地表储库、步号和采样统计，分段与连续运行核对完整的同一时间窗。[断点格式](../../../../frontend/src/eps/stockCoupledCheckpoint.ts) · [续算与暖启动](../../../usage/exoplasim-gcm.md#10-续算与暖启动) · [精度结论](ourwebeps-precision.md#t21-精度与季节验收结论)

## 外部 WebEPS 的接入复验

本项验证显式开启的外部 WebEPS 开发入口。脚本在同一个 Chromium 进程内分别直接运行外部 WebEPS 和通过页面适配器运行同一引擎，使用匹配的网格、种子和样例。比较五个共同模式步的原始快照及同一完整月统计，确认地图的刷新节奏与求解、统计解耦。[适配器](../../../../frontend/src/playground/epsPreview.ts) · [回归入口](../../../../frontend/eps-regression.mjs)

默认样例使用 T21、十层大气、360 日历年及 45 分钟步长，一个完整月累计 960 步。可提供同源地形和海陆边界。可用软件设备做功能回归，实卡结果单独确认。已有模型的算术差异与这项接入检查各自使用对应的测试口径。[独立积分精度](ourwebeps-precision.md)

在仓库根运行以下命令。用 `--require-hardware` 替换 `--swiftshader` 可显式要求实卡。可加 `--fixture DIR` 提供逐层原生样例参数、T21 海陆掩膜和地表位势。

```bash
EPS_PLAYWRIGHT_ROOT=/path/to/playwright-project \
  node frontend/eps-regression.mjs /path/to/pinned-web-exoplasim --swiftshader
```

## 独立 EPS 的来源与分发边界

固定参照为 [ExoPlaSim `5f8dff4`](https://github.com/alphaparrot/ExoPlaSim/tree/5f8dff4aaa8d6cd8813e6e0cf21c49883cbfb7ff) 和 [WebEPS `170ed28`](https://github.com/ryoung48/web-exoplasim/tree/170ed28611ed56ef994626be3ada1c843ba26405)。两份对照源码随附 GNU GPL 第 2 版许可文本。原版双精度用于独立数值参照，原版单精度重放用于估计算术精度影响。WebEPS 的 WebGPU 与 WASM 路径单独记录。源码对读用于核对离散、分支条件、有效参数与调用顺序。

独立入口由仓内 TypeScript 与 WGSL 实现。暖启动可以使用离线实验明确转换并提供的参照状态。科学与实现来源登记在[逐文件清单](../../../../frontend/eps-runtime-origins.json)，[Worker 打包检查](../../../../frontend/eps-worker-bundle-audit.mjs)分析三个独立验证入口的实际产物，[来源覆盖检查](../../../../frontend/eps-runtime-origins-audit.mjs)确认各可达模块已登记。实际发布成品还需核验地图入口的代码、许可与随站资产。[发布验收条件](../../proposals/frontend/browser-playground.md#实验性试算与稳定版验收)
