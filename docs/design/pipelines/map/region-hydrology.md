# 区域水文通道（region hydrology）

> 状态：已实现（2026-12-14）；现行实现 `src/dreamulator/map/region_hydrology.py`，
> API `api_routes/refinement_repo.py`（hydrology-window 端点），CLI `cli_region_grid.py::region_hydrology`。
> 未实现：前端区域地图的水文图层与检查器分组、跨窗口连续路由、月循环气温驱动的季节径流。

## 1. 定位

区域水文是**统一细化仓库的一条派生通道**：对任意裁切窗口，用与画布链完全相同的 S2 水文族
（`prog_erosion`）计算排水网络，产物按（档位、窗口、高程指纹）落盘复用。它取代了曾有的
窗口级轻量 D8 自算（已按作者裁决退役），保证全库只有一套路由算法和一套水量平衡口径。
下游消费者是 Minecraft 存档导出（`region minecraft`），后续还有前端水文图层、
浏览器局地 3D 视图与城市生成提案。

## 2. 算法与物理口径

计算入口是 `compute_region_hydrology(elev_m, km_per_px=..., temp_c=..., precip_mm=...)`，
逐步复用画布 S2 族的现成函数，不另写实现：

1. **径流权重**：有条件场气温/降水时，用 Turc–Pike 年径流公式
   （`climate_physics.annual_runoff_turc_pike`）从年降水与潜在蒸散算出每格年径流深，
   除以固定参考径流 `RUNOFF_REFERENCE_MM`（300 mm）归一为权重。潜在蒸散用 Hamon 公式；
   条件场只携带年均气温，月循环由年均值重复 12 个月近似——这是声明在案的近似，
   所有消费者共享同一口径。无条件场时退化为陆地均匀权重。
2. **填洼与流向**：`priority_flood` 做优先队列填洼（eps 梯度保证排水方向唯一），
   输出填洼面、下游优先遍历序与 D8 单接收者。
3. **汇流**：`flow_accumulation` 按遍历序把径流权重向下游累加，得到无量纲汇流量
   （单位是「参考格·月」）。
4. **河道分级**：制图河网用画布标定的河道初始阈值 `RIVER_THRESHOLD_CELLS`
   （2048/550 km 打包网格上 3000 参考格，约合年均流量 2.1 m³/s——「最细永久绘制
   河流」的源头尺度），由 `river_threshold_cells` 按像素尺寸比的平方缩放，保证
   河网密度不随分辨率变化。流态（regime）分类上，画布链用月活跃规则（1 L/s）
   逐月判定；区域条件场只有年均值，因此采用声明在案的干旱度近似：湿润气候
   （年降水 ≥ 年潜在蒸散）的河段判为常年河（perennial），干旱气候的河段判为
   季节性/事件性河道——后者有河床但可能常年无水。月循环条件场落地后，此近似
   由画布月流态取代。
5. **湖泊**：`lake_mask` 取填洼面高出原地面至少 5 m 的封闭盆地，且面积不小于
   最小制图单元 `LAKE_MMU_KM2`（4.616 km²，按 `lake_mmu_cells` 换算成格数），
   避免生成地形碎成微湖。湖面水位取填洼面高度。

## 3. 存储与指纹

产物写入 `maps/<planet>/refinement/hydrology/<tier>/<key>.npz` 与同名 `.json` 清单
（schema `region-hydrology-v2`）。键是窗口指纹：高程 float32 字节、中心经纬度、东西宽度
与南北高度（`span_km_y`，方形时等于宽度）、条件场指纹（conditioning.json 的 truth_sha256）
一起取 SHA-256 前 16 位（`window_fingerprint`）。高程、窗口或气候场任一变化即失效重算；
清单记录 km_per_px 与窗口参数。npz 内含填洼面、汇流量、channels/perennial/lakes 掩膜、
湖面水位、径流深与接收者索引，全部与窗口 DEM 逐格对齐。

窗口支持矩形，但像素间距各向同性（东西宽度/列数 == 南北高度/行数），所以 `km_per_px`
仍是标量，河道起始阈值与湖泊最小制图单元按它缩放，路由内核本身与数组形状无关。

## 4. 接口

- **API**：`GET /worlds/{world}/maps/{planet}/refinement-repo/hydrology-window`，
  参数 lat/lon/span_km/tier/size/branch，矩形另传 span_km_y/size_y。服务端打开仓库、按指纹
  查缓存，未命中则取高程瓦片与条件场气温/降水通道现算并落盘，返回 npz 字节流。条件场查询以
  `cache_tiles=False` 绕过瓦片缓存——瓦片库存的是细化高程，气候通道直接读条件场块，
  不读也不写高程瓦片。
- **CLI**：`dreamulator region hydrology <world> --lat --lon --span-km [--tier --size]`，
  矩形另传 `--span-km-y --size-y`，计算并落盘后打印河道/常年河/湖泊格数。`region minecraft` 内部走同一函数，
  导出存档时自动带上水文。

## 5. 已知限制

- 窗口边缘即流域出口：路由在裁切边界截断，跨境大河的下游连续性要等全球水文步
  （画布链已有全球版，仓库全球通道待接）。
- 月循环气温缺席使 Hamon PET 的季节振幅被抹平，流态分类退化为干旱度近似
  （湿润=常年、干旱=季节性），无法区分季风区的常年大河与事件性洪流；
  条件场升级到月温度后由画布月流态取代。
- 湖泊只覆盖封闭盆地（填洼成因），构造湖/冰川湖等地貌成因湖不在本通道职责内。