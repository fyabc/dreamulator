# 文明引擎实现架构

> 本文档描述 dreamulator 文明引擎（CivilizationEngine）的计算方式：宜居海岸与
> 农业核心区分类、宜居/农业评分（含湖滨淡水修正）、文明摇篮候选区发现、
> 一期聚落生成（G4 一期 A）、星空文化（sky culture）钩子的校验与派生，以及输出格式。
> 对应源码：`src/dreamulator/engine/civilization.py`（引擎封装）、
> `engine/habitability.py`（评分纯函数）、`engine/seed_discovery.py`
>（摇篮候选发现）、`engine/settlement_allocation.py` 与 `engine/water_evidence.py`
>（聚落分配与网格水源证据）、`engine/sky_culture.py`（星空文化纯函数）、
> `models/settlement.py` 与 `models/sky_culture.py`（数据模型）。
> 知识背景见 [knowledge/sociology/human_settlement.md](../../../knowledge/sociology/human_settlement.md)。

---

## 1. 在 DAG 中的位置与数据流

CivilizationEngine 声明 `requires = ["ecology", "climate", "geological"]`，是
DAG 的最后一环。它加载三层数据齐全的 CVT 网格（温度、降水、最热月温、
距海距离来自气候层，`soil_fertility` 来自生态层），逐格计算文明字段后写回
网格，输出 `layers/civilization/derived/habitability_summary.yaml` 与
`civilization_seed_candidates.yaml`。

本引擎是气候/生态与 Phase 3C 半结构化文明模型之间的薄桥：只产出两个逐格
陆地适宜性图层（`habitable_coast` / `agricultural_core`）与连续评分
（`habitability_score` / `agriculture_score`），供 `civilizations.yaml` 锚定。
引擎同时承载星空文化钩子（§6）——与网格无关的纯设定数据，走独立的
加载/校验/派生路径。

## 2. 海陆判据与湖面语义

海陆判据与生态引擎同源：`resolve_land_mask`（`water_bodies.py`，优先
`water_class`、旧网格回退连通性），不用裸海拔符号、不用 `crust_type`。
湖泊格（`is_lake=True`）按水面处理：`habitability_score = 0`、
`agriculture_score = 0`、`habitable_coast = False`、`agricultural_core =
False`——湖面上无人定居也无农业，适宜性落在湖滨陆地而非湖面本身。

## 3. 分类与评分（habitability.py 纯函数）

四个纯函数均接收 `is_ocean` 短路参数（湖面格以 `is_ocean=True` 传入）：

- **classify_habitable_coast** — 布尔分类：陆地格且年均温 >0 °C（永冻以下
  不宜定居）、年降水 >500 mm（雨养定居的水分下限）、距海 ≤200 km（沿海
  门槛，取人类聚落分布的宽松截断）。三个阈值常量为 `T_MIN_C`、`P_MIN_MM`、
  `COAST_THRESHOLD_KM`。
- **classify_agricultural_core** — 布尔分类：陆地格且最热月温 >10 °C
  （Köppen 树线 `TREE_LINE_C`，10 °C 暖月等温线是作物/森林气候与极地气候的
  标准分界）。保留「法罗群岛式可居不可耕」的区分。
- **habitability_score** — 连续 0–100 评分：`f_T`（人类气候生态位不对称
  带，峰值约 13 °C 年均温，冷侧陡峭热侧平缓——Xu et al. 2020）乘 `f_P`
  （`min(1, P/500mm)` 干旱爬坡）。沿海可达性刻意不是因子：那是经济/贸易
  优势（描述人口在何处集中），由 `distance_to_coast_km` 单独承载。
- **agriculture_score** — 连续 0–100 评分：最热月温 ≤10 °C 硬零，之上为
  f_thermal（月分辨 GDD 代理，基数 10 °C）× f_water（仅降水的干旱代理）×
  f_soil（USDA 土纲肥力权重）。

### 湖滨淡水修正（2026-10 加入）

`habitability_score` 增加第四个输入 `near_freshwater`：与任一湖泊格相邻的
陆地格，评分乘 `FRESHWATER_BONUS`（1.15，封顶 100）。引擎侧由
`_compute_near_freshwater`（`civilization.py`）预计算逐格邻湖标志。

该修正的认识论类别是**观测拟合**而非第一性推导：地球湖滨人口密度优势
（五大湖、维多利亚湖沿岸）是经验事实，换算成 15% 乘数是标定选择，标定域为
类地行星。它补的洞是小湖（`water_class=land`）不产生海岸线——气候层的
距海 BFS 以海陆掩膜为种子，内陆小湖不在种子集，其湖岸没有沿海信号；大
内陆海（`water_class=ocean`，里海语义）沿岸已有 coastal 语义，淡水修正
在其上叠加无害（同一乘数，从简不区分）。

## 4. 文明摇篮候选（seed_discovery.py）

`discover_seed_candidates` 在农业核心区布尔场上做连通域标记
（`label_agricultural_regions`，最小 20 格 ≈ 5×10⁴ km² 才够支撑一个摇篮），
对每个区域聚合特征（面积、平均 NPP、土壤肥力权重、群系组成），按
`cradle_score`（面积 × 生产力 × 肥力的几何组合）排序输出候选清单。确定性
算法，无 RNG。种子候选仅供 `civilizations.yaml` 作者锚定参考，不自动生成
文明实体。

## 5. 输出

- **网格字段**（写回 cvt_mesh，经 `DYNAMIC_CELL_FIELDS` 导出）：
  `habitable_coast`、`agricultural_core`、`habitability_score`、
  `agriculture_score`。
- **habitability_summary.yaml**：陆地格的六个计数桶（overlap /
  habitable_not_agricultural / agricultural_not_habitable / neither 及两个
  总数）、评分统计、摇篮候选数量。湖面与海洋格不进计数（summary 只覆盖
  陆地格）。
- **civilization_seed_candidates.yaml**：候选区域清单（排名、特征、评分）。
- **settlements.json**：一期聚落派生文档（§7）；成功构建总是写出，校验失败
  时不发布新的文件。
- **sky_culture.yaml**：校验后的星空文化（§6）；成功构建总是写出（无作者
  输入时 `cultures: []`），失败构建不发布任何 derived。

## 6. 星空文化（sky culture 钩子）

文明层对天文层背景天球目录（`sky_background.yaml`）的消费接口，实现的是
`models/sky_background.py` 设计时预留的两个跨层消费方之一（Stellarium 星空
文化范式）：文化给背景星起专名、把星连成星官图形，**引用一律走稳定 id、
永不复制坐标**——星的位置只住在天文层目录里，移动恒星不需要改任何文化
文件。另一个消费方（生态层的 `transient_events` 辐射强迫）仍为设计预留，
等待生态层的时序事件模型。

**输入**（可选，`layers/civilization/input/sky_culture.yaml`）：

```yaml
cultures:
  - id: culture_xiangxing        # 稳定 id；civilizations.yaml 实体就位后合并对齐
    name: "向星诸族（暂定）"
    description: "…"             # 可选
    star_names:                  # 背景星 id → 该文化的专名（可选）
      star_arrow_alpha: "出鞘"
    asterisms:
      - id: asterism_arrow       # 全局唯一（前端选择命名空间是扁平的）
        name: "箭"
        meaning: "…"             # 可选，详情面板展示
        lines:                   # Stellarium 式无序星对边表，支持分叉图形
          - [star_arrow_delta, star_arrow_gamma]
          - [star_arrow_beta, star_arrow_alpha]
```

**校验分两层**。结构问题由 Pydantic 校验器在加载时拒绝（`models/sky_culture.py`）：
空边表、自环边、文化 id 重复、星官 id 跨文化重复。跨文件引用完整性由
`validate_cultures`（`engine/sky_culture.py`）对照天文层目录检查：边表顶点与
`star_names` 键必须是**署名星或深空天体 id**——程序化暗星场 id（`bg_star_*`）
一律拒绝，因为改 starfield 的 seed/count 会静默重编号，陈旧引用会无声指向
另一颗星（语义漂移比断链更糟）。未知 id 使构建**硬失败**，错误消息一次列全；
天文目录完全不存在时降级为 warning（无法校验，引用原样通过）。目录经
`find_input` 的 derived 优先搜索读取（`_load_sky_catalogue`），fresh checkout
回退到 input 时现场派生。

**派生**（`derive_sky_culture`）只做规范化：无序边对去重（保留首现顺序）。
`SkyCultureDerived` 与输入同形，成功构建总是写出。

**消费**：API 端点 `GET /api/worlds/{world}/sky/culture`（读 civilization
derived，stat 校验缓存，与 `/sky/background` 同款式）；前端天球视图把 id
连到背景星表目录帧单位矢量上，沿大圆采样后经同一旋转/投影管线绘制（两种
视图模式都画，环视模式可悬停/点击选中，选中 id 与署名星/深空天体共用
`data-bg-id` 命名空间）。天球视图在 API 与静态站共用；静态站与浏览器自建世界经同一
Pyodide worker 求解星历，天体目录、背景星空与星空文化随静态导出或项目构建产物提供。
操作说明见 [usage/sky-viewer.md](../../../usage/sky-viewer.md)。

## 7. 一期聚落生成（G4 一期 A）

一期 A 在文明引擎内以纯函数方式生成确定性聚落文档，不引入随机数，也不实现
自己的水文路由。对应源码：`engine/settlement_allocation.py`（承载力、中心地
选取、腹地分配、覆盖与校验）、`engine/water_evidence.py`（网格水源证据降级）、
`models/settlement.py`（配置、覆盖与文档模型）。

### 7.1 承载力与人口

每个陆地非湖泊格的供养人口为

```
K_i = area_km2_i × (agriculture_score_i / 100) × f_arable × 100 / arable_per_person_ha
```

默认 `f_arable = 0.4`、`arable_per_person_ha = 1.1`、`max_urban_share = 0.10`，
分别表示可耕地比例、人均耕地需求与聚落居民占腹地供养人口的上限；参数是观测
拟合与作者设定，标定域为类地行星前工业农业社会，可由 `settlement_config.yaml`
覆盖。单格容量按四舍五入取整数人；聚落人口为
`floor(max_urban_share × K_s + 1e-9)`，其中 `K_s` 是其腹地格的容量之和。
腹地互不重叠，每个聚落记录 `supported_population`、`population` 与
`rural_population` 供检查面板复算。默认层级阈值 50、500、2,000、10,000 与
50,000 人，`hamlet` 同时是最小输出规模；阈值严格递增。

### 7.2 水源证据（一期 A 网格降级路径）

一期 A 只使用网格可核验的水源依据，优先海岸邻接，其次湖岸邻接，最后在
`water.policy: auto` 下允许湿润气候雨养代理：

- 与 `water_class == "ocean"` 格相邻的陆地格为 `ocean` / `mesh_shore`；
- 与 `is_lake` 格相邻的陆地格为 `lake` / `mesh_shore`；
- 其余陆地格在年降水不低于 500 mm 且不低于 Hamon 年潜在蒸散（按月均温重复
  12 个月，与区域水文通道的年均近似相同）时归为 `humid_rainfed` /
  `mesh_water_balance_proxy`，并记录降水、PET 与 Turc–Pike 年径流。

网格邻接不是地表水距离：岸线来源的 `distance_km` 为空，代理来源的
`distance_km` 也为空并在界面明确标注「未测量地表水距离」。`water.policy:
surface_only` 关闭雨养代理。等服务器统一细化与水文模型提供统一产物后，消费
它的适配层将复用同一 `water_source` 结构并记录产品指纹、分辨率与距离；聚落
引擎不自行计算河流、填洼或汇流。

### 7.3 中心地选取与腹地

通过陆地邻接图计算大圆边距。每个 `center_place.orders` 分组按固定步数图扩散
估计局部需求潜力，按（量化潜力，容量，格号）排序；与已选高等级及同等级中心
的距离不足 `min_spacing_km` 的候选被跳过。默认高等级组（城市、都会）间距
150 km、服务范围 300 km，低等级组（小村、村庄、镇）间距 70 km、服务范围
140 km；两者由 M0 在演示世界标定，可由配置覆盖。所有中心按各自服务范围做
多源 Dijkstra 成本距离分配，平局按较小格号决定，只有 `K_i > 0` 的陆地格进入
腹地。人口低于最低阈值的中心被删除并重新分配腹地，直到稳定。默认生成过程中
同时记录被排除的 `no_water`、`no_capacity` 与 `below_min_population` 计数。

### 7.4 职能、父级与作者覆盖

- `farm` 是所有自动聚落的默认职能；靠海或靠湖的聚落追加 `port`（水体类型由
  `water_source.kind` 区分）；每个摇篮候选农业区中人口最多的聚落追加 `admin`。
  自动生成不产生 `mine`；只有作者覆盖声明 `mine` 时才允许，且仍需通过陆地、
  水源等硬校验。
- 父级 `parent` 指向现有 `seed_discovery` 农业区候选 `cradle_XX` 及排名；
  候选只作溯源和行政中心分组，不作为聚落准入的唯一门槛。
- 可选输入 `layers/civilization/input/settlement_overrides.yaml` 可按稳定 ID
  或 `cell_id` 改名、加注、锁定、排除或替换职能；未知目标使构建失败，
  被覆盖项 `source = "author"`。上游改变后锁定的聚落仍按相同硬约束校验。
- 聚落 ID 固定为 `settlement_c<六位格号>`，位置锚定到格号；一期 A 的站点
  精度为 `cell_centroid`。配置和覆盖按分支输入逐文件继承，源路径与哈希记录在
  `inputs` 中。

### 7.5 契约、校验与消费

`settlements.json` 的 schema 为 `settlements-v1`，包含 `planet`、`algorithm`、
生效 `config`、`inputs`（网格相关输入摘要、配置与覆盖来源/哈希）、`summary`
（数量、人口、层级/职能分布、排除计数、rank-size 斜率）和 `settlements`
记录列表。写出前 `validate_settlement_document()` 检查站点为陆地非湖、人口与
层级、腹地互斥与容量守恒、水源依据、职能证据、行政中心唯一性、有限数与
汇总一致性；任何违例使引擎失败且不发布新的聚落文件。同输入与同配置重复构建
逐字节一致。

CLI 使用现有构建命令：`dreamulator build <world> --only civilization [--force]`
（同样支持 `--branch`、`--data-dir` 与 `--layer civilization`）。带 `--only`
时 `--force` 只强制文明引擎；`settlement_config.yaml` 与
`settlement_overrides.yaml` 列入可选输入，改动会触发脏检查与输入投影更新。
`--seed` 不直接重排聚落，因为该算法没有随机数。

API 提供 `GET /api/worlds/{world}/settlements?branch=`（stat 校验缓存）；世界或分支
尚未构建聚落时返回 HTTP 200 与 JSON `null`，避免地图页加载时产生 404 请求。静态
导出为世界或分支目录下的 `settlements.json`，缺少聚落文件时同样写 `null` 占位。
静态站的浏览器自建世界完成构建后，前端从该项目本地构建文件
`layers/civilization/derived/settlements.json` 读取聚落，不依赖静态导出。
全球平面地图、3D 球面地图与区域地图在文明组或聚落组提供聚落特征层：五个等级
分别使用小村圆形、村庄菱形、镇三角形、城市正方形和都会五角星，尺寸逐级明显
增大，颜色区分主要职能。按缩放或相机距离分层显示较大中心，再逐步显示村庄与
小村；图层面板不为这一层提供透明度滑块，而是提供最低显示等级下拉框（默认
「镇」）、主要职能筛选和名称标签开关，实际门槛取缩放分层与下拉框两者中更严格
的一个。名称标签按缩放或相机距离稀疏显示并限制数量；2D 平面与 3D 球面全球地图的
`?settlement=<id>` 深链接均会打开聚落层、聚焦并选中该聚落，点击标记同步写入网址，
关闭检查面板时移除；聚落文档加载完成后，无效或不存在的 id 会从网址中清理，世界或分支没有聚落文档时也执行同样的清理。
悬停显示提示，右侧指标面板的文明节同时列出悬停聚落或所在单元格聚落的名称或 ID、
等级、聚落人口与主要职能；点击打开检查面板查看概况、位置、农业与宜居评分、
腹地承载力与参数、水源证据与模型溯源；纯净模式保留已开启的聚落图层。全球平面与
3D 球面是同属一套全球地图的两个视图，聚落层在两端同步实现；3D 球面用相机
距离选择层级并对背面标记做遮挡剔除，叠加层随球面投影逐帧对齐。全球平面地图
放大到 50 倍或球面拉近到距球心 1.08 倍行星半径后继续滚动进入区域地图，球面
近裁剪面随相机距离自适应以避免贴面穿模。区域地图的临时选区视图与已保存区域
地图视图共用 Leaflet `PackMap` 的聚落叠层、最低显示等级下拉框与标记弹出框；
弹出框列出层级、人口、职能、水源类型与依据、站点定位精度（有实测统一水文
距离时同时显示距离）和所在格。该图层不是行政或政治区域。

### 7.6 已知限制

一期 A 没有真实地表水距离或站点格内细化；水源依赖网格岸线邻域与湿润气候
代理，后者尤其不能当作河流存在的证据。自动矿业、LLM 命名、二期街区几何和
探索器内的聚落标记均未实现。区域细化的统一水文消费与一期 B 站点细化待统一
模型产物接入后进行。
