# 气候引擎实现架构

## 求解器与入口

| 场景 | 当前路径 |
| --- | --- |
| CLI 和本机 API 构建 | Node.js 22.18 或更新版本运行 TypeScript 快速核心。Python 负责构建顺序、世界输入、分支和产物。构建面板显示模型及阻止运行的原因。 |
| 浏览器世界构建 | 从高度图创建的浏览器世界使用同一 TypeScript 核心。Worker 通过 Pyodide 生成地质网格、转换数据和导出。兼容条件见[浏览器高度图世界构建](../frontend/browser-playground.md#浏览器高度图世界构建)。 |
| 气候试算 | 参数实验台使用 TypeScript 快速气候核心。API 通过 Node.js 调用，静态站在 Worker 中调用。 |
| 冻结 GCM 分支 | 气候层读取导入的全球环流模型（GCM）定版场，写回世界网格并导出气候层。 |
| 观测锚点 | Earth 主干保存真实地球数据。气候模型在分支运行。 |

正式气候由[气候层引擎](../../../../src/dreamulator/engine/climate.py)构建。只需更新气候时运行 `dreamulator build WORLD --only climate --force`，需要指定分支时加 `--branch NAME`。

快速核心会校验自转周期和绕恒星公转周期。两者相差不超过 0.1% 时，日平均辐照模型无法计算恒星同步旋转。明确设为零的 CO₂，以及专供旧模型使用的邦德反照率、等效温室增温覆盖和母行星增温，同样会阻止运行。检查适用于正式构建和试算。缺少 Node.js 时，本机构建会提示安装要求。冻结 GCM 分支按所导入的气候场构建。[模型能力检查](../frontend/browser-playground.md#模型能力检查)

保存的旧气候仍可在地图上打开，也可导出和评分。需要用快速核心重建时，先从气候覆盖文件移除旧反照率和等效增温，或在早期高度图世界将气候覆盖恢复到该创建模板的默认值。温室强迫使用大气 CO₂ 摩尔分数和总表压表达。地形配置里的 `sub_planet_warming_c` 必须为零。天文模块仍可读取行星资料里的邦德反照率。[旧模型技术归档](../../archive/python-ebm.md)

### 快速引擎的来源与改进

快速气候核心以 World Orogen 的气候算法为复现基线，对照提交 `47edc28` 的源码与运行结果。核心沿用季节温度、风、洋流和降水之间的耦合顺序。Dreamulator 加入了由世界参数驱动的轨道日照与 CO₂ 辐射强迫、考虑恒星光谱的冰雪反照率，以及球面 CVT 网格和气候图层的适配。[World Orogen 气候源码](https://github.com/raguilar011095/planet_heightmap_generation/tree/47edc28acc17719b6bed03e211d20eb87441c2be/v2/js/climate)

World Orogen 的该参考版本按 GNU GPL v3.0 发布。当前快速核心各模块的代码来源与分发许可尚待逐项核对。[上游许可证](https://github.com/raguilar011095/planet_heightmap_generation/blob/47edc28acc17719b6bed03e211d20eb87441c2be/LICENSE)

### 快速引擎的输入和网格

Python 解析世界与分支输入，得到轨道年长、倾角、偏心率、近日点相位、半长轴处辐照度、恒星有效温度、自转角速度、半径、重力、参考海平面气压和 CO₂ 分压。CO₂ 分压由大气中的摩尔分数和总表压得到。未给出 CO₂ 成分时，核心采用基线长波参数。[Python 适配器](../../../../src/dreamulator/map/fast_climate.py)

快核的 Node 和浏览器入口接收版本化的生效输入清单。清单用秒、米、帕、开尔文、瓦每平方米和度表达物理值，并保存 CO₂ 摩尔分数、北半球春分坐标下的近日点相位和可用的历元平近点角。浏览器和 Node 共用把清单转换为快核单位的函数。结果保留生效清单，并可独立读取旧结果的原有配置指纹。[清单](../../../../src/dreamulator/climate_input.py) · [快核适配](../../../../frontend/src/climate-core/orogenGridExchange.ts)

快速核心固定使用 360 × 180 的经纬网，即 64,800 个 1° 格。每个经纬格用 3 × 3 个球面面积加权采样点估算与 CVT 的交叠，按照地质层的海陆分类计算陆地比例、陆地平均高程和全格平均高程。温度与洋流在 1° 网格计算，气压、近地风和柱水汽主要在 3° 网格计算。CVT 格数和高程图的像素分辨率可独立于这两档求解网格调整。

Python 将行星强迫以 JSON、地表格点数组以二进制交给离线 Node 子进程。子进程输出月场和运行元数据，Python 再转换为世界数据。随 Python 安装包分发的核心可以直接运行。[Node 入口](../../../../src/dreamulator/node_climate.mjs)

### 快速求解顺序

1. **计算初始温度与冰雪。** 根据轨道位置与太阳赤纬计算各纬度的日平均辐照。二维能量平衡用年平均、一年一次和一年两次的周期分量求季节温度，陆地、开阔海面和覆冰海面使用不同的有效储热。线性长波描述温度越高、向外散热越多的响应。CO₂ 对长波的附加强迫为 `5.35 ln(x / 362 ppm)` W/m²，其中 `x` 是 CO₂ 摩尔分数。季节雪、常年冰雪和海冰按恒星光谱加权计算反照率，回馈吸收的短波。[温度实现](../../../../frontend/src/climate-core/orogenTemperature.ts) · [能量平衡与物理依据](../../../knowledge/climatology/energy_balance.md#二维季节能量平衡)
2. **由温差诊断气压、风和海洋输热。** 气压由温度场推算的纬向气压带、区域热力异常和海上副热带脊合成，全球均值对齐输入的参考气压。低层风按气压梯度、科里奥利力和线性摩擦的平衡求得。风应力驱动洋流诊断，平流、涌升等过程给出混合层净热通量。把风与海洋输热送回温度求解，再用更新后的温度重算风、气压和洋流。[气压与风](../../../../frontend/src/climate-core/orogenCirculation.ts) · [洋流与海洋输热](../../../../frontend/src/climate-core/orogenOcean.ts)
3. **由水汽输送计算降水。** 在六个季节时点用有限体积法计算柱水汽的水平输送和蒸发、降水收支。水汽求解后，将结果投回 1° 格网，应用地形和锋面降水参数化，再插值到十二个月。柱水汽预算与订正后的地图降水分开核对。[降水实现](../../../../frontend/src/climate-core/orogenRain.ts) · [水汽收支](../../../knowledge/climatology/precipitation.md#六个季节点的柱水汽预算)
4. **完成月温。** 降水诊断的陆面湿度和云反照率进入最后一轮温度求解，产出十二段代表性的近地面气温。CLI 日志与浏览器构建面板报告各计算阶段。两端共享球面网格投影与二进制字段打包。[核心调度](../../../../frontend/src/climate-core/orogenClimate.ts) · [球面网格适配](../../../../src/dreamulator/map/fast_climate.py) · [字段打包](../../../../frontend/src/climate-core/orogenGridExchange.ts)

模型求的是周期气候。日平均辐照、固定次数的水热反馈和诊断环流使它能快速给出月平均值。昼夜温差、瞬时天气、深海环流和逐年冰量变化需要更完整的气候模型。

## 11. 图层导出与输出格式

Python 按采样足迹将月场映回 CVT，并按地形高差修正温度。输出的第一个月段从北半球春分起算，此后按一个轨道年的十二等分排列。模式内部使用行星实际的年长，外发降水率则累积为 365.25 地球日参照年的等效月降水量，每个参考月为 365.25/12 地球日。柯本分类使用最终的月温和月降水，分类使用共用的柯本分类函数。[柯本分类](../../../knowledge/climatology/koppen_classification.md) · [时间基准约定](../../../ucc/specification.md)

| 产物 | 内容 |
| --- | --- |
| `mesh/cvt_mesh.msgpack.gz` | 格点年均气温、年降水、最冷与最热月温、绝对年均海平面气压、年均风与洋流以及柯本分类。 |
| `temperature.png`、`precipitation.png`、`koppen.json` | 年均气温与年降水的量化地图，以及逐格分类。量化范围见 `climate_metadata.json`。 |
| `climate_monthly.msgpack` | 按 CVT 格点顺序保存逐月气温、降水、风矢量及气压异常。每个字段以 int16 和各自的比例、偏移量编码。快速核心用海平面气压减去同纬带海洋均值，得到月气压异常。没有海洋的纬带使用整带均值。 |
| `climate_monthly.npz` | 保存同批月温、月降水的 float32 科学数组，以 SHA-256 绑定同批显示包。气候月场读取器优先使用这份文件，只有显示包的旧产物可以直接反量化。 |
| `climate_yearly.msgpack` | 由月场计算统一气候描述（UCC）、连续描述量和缺失状态，供分类及下游使用。引擎结果用参照年，观测导入可声明各自的统计窗口。 |
| `climate_metadata.json` 与 `climate_summary.yaml` | 分别保存地图编码与气候摘要。两者均通过 `climate_solver` 记录实际运行的求解器，新构建使用 `orogen` 或 `gcm`。旧结果可保留 `ebm` 标签。 |

模型气候图层写入 `maps/<planet>/climate/`。构建存在权威高程元数据时，气候元数据还保存 `derived_from_truth`。全球地图、生态层及区域细化沿用共用的地图和气候包格式。年度包的分类编码、数据来源及两种年长基准见 [UCC 规范](../../../ucc/specification.md)。[导出实现](../../../../src/dreamulator/map/export.py) · [地图结果契约](../../data-model.md#4-权威来源与过期) · [画布气候通道](../map/canvas-chain.md#25-条件场与气候通道)

## 验证口径

用 Earth 的同地形模型分支与真实观测比较月度气温、降水、气压和柯本分布。先对齐地形、时间窗和统计网格，再检查区域误差。Nacrea 使用 `gcm-t42-712` 做跨世界对照，GCM 输出作为模型参照。运行速度单独记录核心求解、网格转换和产物导出；同为 1° 求解网格时，20 万格世界的导出耗时可以超过核心计算。[气候验证方法](climate-validation.md) · [验证工作流](../../../usage/climate-validation-workflow.md)

## 14. GCM 与参数化管线的定位、后续开发

### 14.1 消费范围

参数化管线提供快速的世界构建与诊断；GCM 提供经独立协议验收的全球大气来源。
演示世界的公开气候、生态与文明使用 GCM 固定气候分支（`gcm-t42`），根世界的参数化结果作为快速参照。
原生大气场供天气包及模式比较使用，守恒重采样后的地表月气候供分类、水文和画布使用。
这些输出分别保存来源文件、地形指纹、时间口径与方法声明。

GCM 分辨率比较先统一统计。`gcm/diagnostics.py` 的 `summarize` 用高斯面积权重计算
近地面全球均温，赤道和极地也读取 `tas`，整层大气均温独立保存。
`scripts/climate/gcm/run_exoplasim.py` 从实际 namelist 读取步长，取末 120 条记录，
按十二个已覆盖的轨道相位箱等权平均，并记录相位覆盖。
`scripts/climate/gcm/compare_resolution.py` 比较共同物理时间窗口，读取模式打印的实际
扩散幂次、临界波数和扩散时间，并用球面交叠积分给出各纬度带对全球差异的贡献。
输入包含晴空辐射时，工具把短波变化分成晴空吸收变化和云辐射效应变化。
分辨率比较同时核对步长、数值扩散、地表取样和代码补丁，共同配置干预用于判断
这些变化对云与海冰的影响。短暖启动对照用于描述瞬态响应，平衡差异另按长积分验收。
统计定义及参数化来源见 [GCM 气候统计](../../../knowledge/climatology/gcm_climate_statistics.md)。

### 14.2 长期降水的有限面积输出

`gcm/native_partition.py` 的 `NativePrecipitationField` 保存完整高斯父格、球面面积
与十二个月的大尺度和对流降水。长期插值形状在每个父格内按分量月配额归一，
零配额保持零值；分区读取重新核对预算。原始总场与分量之和按源浮点精度核验，
输出总降水由两分量相加得到。

`gcm/area_remap.py` 用球面解析面积为经纬度矩形构建交叠权重，周期经度和两极
参与完整覆盖。`gcm/cvt_area.py` 从源格心重建球面 Voronoi 分区，细分大圆边界并裁切
原生积分单元。独立球面面积与相邻细分的交叠变化共同检查几何收敛，
通过后将权重列归一到原生面积。输出保存双精度目标积分面积、格心指纹及几何误差。
温度、风场与气压使用各自既有取样规则；气温递减率订正参照目标高程与 GCM 高程差。

投影画布用 `map/canvas_precipitation.py` 的实际球面足迹读取同一降水档案。
曲边在经度与纬度正弦构成的等面积坐标中裁切，以投影雅可比的独立求积检查面积，
相对几何容差为 2e-6。单张画布的覆盖水量与原生全球预算分别记录；
跨画布所有权按其独立分区计算。画布月温度和月降水先量化到导出精度，
蒸散与径流随后使用双精度计算，消费者可从实际月文件复现水文输入。

#### 14.2.1 地形暴露增量

`gcm/terrain_exposure.py` 实现 `terrain-exposure-increment-v1`。空间权重参照
Böhner 与 Antonic 的地形暴露指标及 SAGA wind effect 算法，父格分配参照 CHELSA
的配额归一框架。地形指标属于地球经验参数化，面积归一承担水量守恒。

算子在完整球面沿上游大圆取样，以 300 km 为搜索支持，初始步长取积分单元格距，
后续步长乘 1.5。高程和距离采用米制，角度变换、对数响应与四分之一次幂阻尼
沿用参考算法的数值约定。细地质地形与原生 GCM 地形计算相同指标，二者之比
给出原生模式未解析的地形增量。海洋地形使用海平面，陆地读取真实地球或生成世界的 CVT 高程。

高频 `prl` 按轨道相位和最低模式层风向累加，32 个风向箱提供降水加权求积。
每月仅用该增量改变大尺度降水 `prl` 的空间权重，对流降水 `prc` 保留长期分配。
两个分量分别按每个完整父格的面积月水量归一，全年干父格保持干燥。
地球验收检查山地父格内的对数误差、相关性和六处迎背风比值；
当前方法获得有限的空间增益，原生模式的区域偏差仍计入适用范围。

准备命令读取已有地质网格、长期降水底场及同源高频年，生成独立档案：

```bash
python scripts/climate/gcm/refine_precipitation.py \
    --world data/worlds/demo --planet satellite_demo \
    --baseline native-precipitation.npz --weather snapshots.nc \
    --out refined-precipitation.npz
```

`gcm_to_mesh.py --precipitation-field` 将档案映射到 CVT；
`--precipitation-coverage` 可复用已核验的球面交叠权重。
档案记录长期父数据、高频驱动、地质网格哈希和经验参数来源。
方法依据见 [地形暴露与降水分配](../../../knowledge/climatology/precipitation.md#地形暴露与守恒降水分配)。

### 14.3 高频状态与 TD 消费

频繁快照使用当前时点的谱湿度诊断缓存。`gcm/runner.py` 在隔离构建中提供
频繁输出时每步刷新的变换，补丁、二进制与重启输入共同记录。
比湿与派生相对湿度按相同缓存时点读取，原始重启字段保持其物理状态。
原生云水的辐射诊断与凝结倾向产生的降水分别定义，湿稳定度按对应气块近似核验。

画布附带月气候读取有限面积的地形暴露细化场，供分类、生态及水文消费。
新版本进入 TD 时，`refresh_canvas_climate` 在独立
未生成批次中设置 `refresh_conditioning=True`，更新海平面年均温、月温度标准差、
年降水及月降水变异系数，保留接受版高程条件。
`td_canvas_worker.prepare_coarse_statistics` 设置 `refresh_climate=True`，
由新查询提供均值和气候编码，均值减第五百分位之差沿用接受参照。
全部地形块使用这份共享场和新条件生成，两档高清图消费同一批块。
接口与来源约束见 [画布链 2.5 节](../map/canvas-chain.md#25-条件场与气候通道)。

已接受地形可以单独刷新附带气候。此时保留生成条件、共享场及地形块，
`canvas.json` 分别声明生成时的气候来源和新的消费气候来源，S2 水文按新月值重算。
原生天气包继续使用原大气来源。

线性动力地形雨和 ICAR 保留候选范围。算子不变性、边界收敛、
过程适用域、父格月预算与独立地球空间质量共同决定采用，设计依据见
[画布条件提案 4.1](../../proposals/map/canvas-conditioning-structure.md#41-第-4-步gcm-气候场的守恒重采样与地形雨候选)。
其他气候后端见 [GCM 方案](../../proposals/climate/climate-gcm-plan.md)，
参数化管线的稳态耦合见 [稳态耦合](../../proposals/climate/climate-steady-coupling.md)。

### 14.4 科学月字段与冻结契约

`map/export.py` 同时写出逐月显示文件 `climate_monthly.msgpack` 和科学文件
`climate_monthly.npz`。科学文件保留固定 GCM 字段的 float32 精度，温度单位为 °C，
降水单位为 mm/reference month，数组顺序为格、月。十二个相位月从北半球春分起算，
参考月为 365.25/12 地球日。文件以 SHA-256 绑定同批显示文件。
`load_climate_monthly` 优先读取科学文件；UCC 年描述符重生成和画布准备共用此入口。
显示端继续使用现有 MessagePack 接口。

定版科学数据另提供 `layers/climate/derived/surface_climate_200k.npz` 和
`surface_climate.json`，包含格 ID、位置、高程、海陆、面积、逐月温度与降水、
风、气压异常及 Köppen 分类。降水积分使用 `precipitation_area_km2`，
网格原面积保存在 `area_km2`；两个面积的数值口径分别声明。
完整父格与分量月预算保存在 `native_precipitation.npz`，23 km 画布通过球面足迹读取同一来源。

冻结说明记录方法版本、原生大气来源、地表网格版本、父数据哈希、字段单位及失效资产。
地形生成版与地表气候版分别固定，月气候、年描述符、生态、水文输入与全球图层保持同批来源。
