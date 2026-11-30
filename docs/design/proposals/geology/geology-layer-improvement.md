# 地质层改进方案

> **定位**：地质引擎改进的设计提案——物理第一性 + 文献 + 当前实现 + 未实现 proposal + 已否证方向。
> 职责分工见根 AGENTS.md「任务文档分工」：执行顺序 → today；优先级/技术债 → roadmap；
> 实验记录/历史 → git。**本文件不写「旧值 → 新值」叙事、不写「已修复/遗留问题」历史。**
>
> **状态**：§1–§8 已实现，技术参数、流程与参数表已迁入
> [地质管线](../../pipelines/geology/geological-pipeline.md)；本文件保留问题、物理依据、取舍和
> 已否证方向，未实现项见 §8–§11。
> 2026-09-01 整合（吸收 plate-motion-coherence + geography-tectonics-reconciliation 两份提案）；
> 2026-09-11 清理（剥离旧值→新值/已修复叙事，历史在 git）；
> 2026-11-30 文档审计，把实现细节迁入管线。
>
> 原则：每个决策有**物理第一性**、**地球真实参考**或**业界成熟方案**三者之一支撑；同物理
> （所有世界同一套引擎）；第一性 > 启发式。

---

## 0 总览

| 主题 | 状态 | 技术参考 |
|---|---|---|
| §1 板块运动相干化（含对流谐波） | 已实现 | 地质管线 §4.6 |
| §2 裂谷与离散边界（半地堑断块） | 已实现 | 地质管线 §7.1 |
| §3 板块边界几何 | 已实现；裂谷海宽度沿走向分段未实现 | 地质管线 §6.2 |
| §4 geography 锚定地貌真实化 | 部分实现 | 地质管线 §4.4 |
| §5 geography ↔ 板块运动协调 | 已实现方案 2；方案 1 未实现 | 地质管线 §4.4 |
| §6 地壳类型正交化 | 已实现 | 地质管线 §4.3 |
| §7 网格精度无关性（横切） | 已实现 | 地质管线 §3.5 |

---

## 1 板块运动相干化（已实现）

**问题**：Cortial 2019 的随机欧拉极让板块运动方向彼此独立，相对速度在边界切平面近似随机
均匀，转换边界占比过高（地球约 28.5%）。

**物理依据**：潮汐加热在同步自转卫星的向星点与背星点最高，主模态是 degree-2 order-0
（[Beuthe 2013](https://archive.org/details/arxiv-1212.4630)）；地球板块运动也不是随机的，
极向/环向分解的 toroidal/poloidal 比值约 0.2–0.6
（[Lithgow-Bertelloni & Richards 1993](https://agupubs.onlinelibrary.wiley.com/doi/abs/10.1029/93GL00168)）。

**决策**：用 degree-2 潮汐极向场拟合每个板块的刚体欧拉极，再叠加若干 degree-2 环向对流胞。
纯极向场是梯度场，拟合结果会强制垂直潮汐轴，相对运动以剪切为主，转换边界仍然过多；
环向胞提供内部加热驱动的差速旋转，使欧拉极发散。**已否证方向：只用纯极向场。**

现行速度场、参数与拟合方法见[地质管线 §4.6](../../pipelines/geology/geological-pipeline.md#46-欧拉极与板块运动学plates-相位的组成步骤)。

---

## 2 裂谷与离散边界（半地堑断块，已实现）

真实大陆裂谷（东非、贝加尔、盆岭）的主体是**半地堑（half-graben）**，不是对称地堑：
盆地由单一陡倾边界断层界定，一侧抬升成裂谷肩（footwall）、一侧下沉成盆地（hanging wall）；
裂谷沿走向分段成约 70×130 km 的倾角域，相邻段倾角极性交替
（[Scholz et al. 1998](https://www.science.gov/topicpages/l/lake+tanganyika+africa)；Friedmann &
Burbank 1995）。交替极性的半地堑就是断块，单侧 footwall 抬升就是不对称形，二者不是两种机制。

**决策**：裂谷海深度与扩张速率门控、半地堑极性、走向对齐断块、洋脊速率分档都按这一形态
实现；宽度由累积伸展量决定。现行公式、参数（包括 `rift_fault_block_amp_m` 与
`continental_rift_sea_rate_cm_yr`）见[地质管线 §7.1](../../pipelines/geology/geological-pipeline.md#71-合成流程6-步)末的
「大陆裂谷的半地堑形态」。

---

## 3 板块边界几何（已实现）

物理边界形态（[Frisch et al. 2011](https://link.springer.com/book/10.1007/978-3-540-76504-2)）：
汇聚边界是小圆弧（[Frank 1968](https://www.nature.com/articles/220363a0) 的岛弧曲率），离散边界
是分段洋脊加转换断层错列，转换边界是绕欧拉极的小圆直线；带宽按类型分开，汇聚 ≫ 离散 > 转换
（约 10:3:1）。

**决策**：边界在演化结束后统一整形，汇聚弓成小圆弧、离散切成 en-echelon 分段脊、转换拉直；
汇聚带宽度由累积缩短量按临界楔公式增长（Davis, Suppe & Dahlen 1983），不取固定值；斜交的
转换断层叠加拉分盆地（渗漏转换）；基本类型由法向速度的符号决定，切向分量只用于斜向度。
实现、公式与参数见[地质管线 §6.2](../../pipelines/geology/geological-pipeline.md#62-边界几何整形)。

**未实现**：裂谷海宽度沿走向分段。宽度由大陆地壳被压到海面以下的深度决定，后续应调深度
而不是宽度（见 §8）。

---

## 4 geography 锚定地貌真实化（部分实现）

锚定地貌不应是「椭圆色块」，而应是一块被地形设施塑造的地壳：大陆边缘有造山带与裂谷，内部有
低地和岛弧。地形设施的位置依赖板块边界（§5），但形状的粗糙化、散碎与分段独立于边界对齐。

**决策**：锚定轮廓注入 fBm 粗糙化，打破椭圆规整；古造山带与裂谷按长度上限和走向角度过滤，
从贯穿板块的长条变成散碎短段。实现见[地质管线 §4.4](../../pipelines/geology/geological-pipeline.md#44-地理锚定geographyyaml)
的边界粗糙化小节。

**未实现**：裂谷海宽度沿走向变化。

---

## 5 geography ↔ 板块运动协调（核心架构，已实现方案 2）

`geography.yaml` 锚定「大陆 A 在 (lon,lat)」，而 Cortial 2019 的板块独立生成，边界落在任意
位置时造山带与裂谷会出现在锚定地貌之外。真实世界的大陆就是板块，大陆—海洋边界就是（或曾是）
板块边界。

业界有两条路线：Gleba 同时导入 crustmap 与 platemap，要求地壳边界与板块边界对齐后做正向
模拟；Azgaar FMG 只有高度图与笔刷，没有板块模拟。**已否证方向：从目标地貌反推板块历史**——
演化含不可逆过程，同一地貌有无穷多历史，反演无良定义。

**决策**：采用折中方案 2，保留 Voronoi 板块，给靠近海岸的格加分区代价，把板块边界吸到海岸
附近；板块种子按锚定连通域放置，海岸代价贯穿初始剖分、重采样与最终 warping。承诺的是「吸到
海岸附近」而不是精确重合，Voronoi 凸胞无法贴合非凸海岸线。实现见[地质管线 §4.4](../../pipelines/geology/geological-pipeline.md#板块边界对齐大陆边缘)。

**未实现**：方案 1（板块直接从 geography 派生，重写板块剖分与 geography 接口）。

---

## 6 地壳类型正交化（已实现）

程序化管线取消 `transitional` 地壳，`crust_type` 只留 continental/oceanic 二分；海陆与浅深改由
`water_class` 和 `elevation` 表达。地质上的过渡地壳由厚度与成分定义（15–25 km），不是近海平面
高程；把「±50 m 近海平面」当作过渡地壳，实际描述的是大陆架与浅海。`transitional` 仅保留为
真实地球 CRUST1.0 导入的合法取值。实现与分布见[地质管线 §4.3](../../pipelines/geology/geological-pipeline.md#43-地壳类型分配)。

---

## 7 网格精度无关性（横切，已实现）

所有「宽度、距离、带宽」参数与计算必须以真实长度（km，球面测地距离）为单位，不用格数或
hop 次数；切换 `num_nodes` 后物理形态应近似不变，只改变采样分辨率。参考实现是
`distance.geodesic_bfs`，构造演化中为性能保留平均间距的 hop 步长。见
[地质管线 §3.5](../../pipelines/geology/geological-pipeline.md#35-分辨率与性能)。

---

## 8 未实现 proposal 汇总

**未实现 proposal**：
- 裂谷海宽度沿走向分段（§3.5 transitional 带）。**2026-11-04 补**：分段的成因可以不靠逐条裂谷
  调参。Gianni 等（2026）给出的机制是裂谷速率取决于**整板应力收支**而非局部岩石圈强度——
  西太平洋双重俯冲通过太平洋板块把张应力传到对侧，使加利福尼亚湾附近张应力增加 5 到 10 MPa、
  局部超过 10 MPa，而板块运动方向并未突变。可移植的两条：岩石圈先期变薄变弱是快速张裂的必要
  而非充分条件，额外的远场张应力使变形集中到少数断裂带；以及快速张裂不必伴随运动学突变，所以
  重建中看不到方向剧变不能用来排除动力学原因。依赖
  [`geological-timeline.md` §4.3.1](geological-timeline.md) 的力收支，物理见
  [plate_force_budget.md](../../../knowledge/geology/plate_force_budget.md)。
- 方案 1：板块从 geography 派生（最彻底，重写板块剖分 + geography 接口）。
- 热点火山岛建设剖面（§9）。
- 年龄—水深背景上的洋中脊轴部残差（§10，待评估）。
- 张裂型陆内造山缺口（§11）。

---

## 9 热点火山岛建设剖面（立项未实现，优先级低）

**动机**：潮汐固定热点火山岛（中央大陆：向星点潮汐应力 → 地幔局部熔融 → 单一巨型
火山原地堆积，无板块漂移 hence 无火山链）目前由 geography 锚定 blob 实现——
形态实测为**正圆平顶高原穹丘**（157,000 km²、长短轴比 1.05、50% 陆地 >1000 m、
陆面中位坡 0.7 m/km、海底裙 ~10 m/km）：夏威夷式盾状
判据（上凹对数剖面、裂谷带拉长、持续侧翼坡度、陡海底裙）全线不符，冰岛式
高原判据半符。设定对应的形态族应是**固定点巨火山**（奥林帕斯型：直径与圆度
实测已同级，坡度缓 ~3×）。

**方案候选**（实现时择一展开 + 判据预注册）：
- 建设性剖面核：用盾状对数剖面替换 `pin_exponent` 幂核（幂核 ≥2 天然产
  平顶+边缘落的高原核型）；侧翼坡度从玄武岩流变（岩流长度-坡度标度）推导，
  不裸调。
- 裂谷带向拉长选项（夏威夷双裂谷带 / 金星冕状构造环裂）。
- 锚定强度算术复核：`elevation_target_m` 达成率（中央大陆 1700 → 实测 1210）。

**纪律**：锚定参数值变更属设定变更（设定冻结令），需作者裁决；机制实现
不动设定值。

---

## 10 年龄—水深背景上的洋中脊轴部残差

**状态为待评估，立项日期为 2026-11-04。** 常规非对称管线已有速率分档；开启年龄—水深时，
边界阶段停用额外洋脊剖面。当前实现及按格回退的限制由
[地质管线第 7.5 节](../../pipelines/geology/geological-pipeline.md#75-后处理顺序)维护。

Small（1994）的地球剖面统计表明，轴部裂谷的最大起伏随全扩张速率下降而增大，
这一依赖主要出现在 80 mm/yr 以下；轴部高地的起伏大致恒定。物理依据、观测口径与不确定度见
[洋中脊知识文档](../../../knowledge/geology/mid_ocean_ridge_morphology.md)。

候选方案只表达热下沉背景之外的轴部局地残差，先统一观测剖面与背景水深的参照，
再确定支持宽度及跨体制的连续过渡。背景在轴部已有的年龄零水深不重复计入。
宽度、振幅与过渡阈值属于观测拟合；不能通过移动到代码常数把它们称为第一性量。

验收先用地球快、中、慢速洋脊的独立测深剖面，分开比较点值起伏、覆盖面积积分后的格均水深
以及画布上的轴部几何。演示世界 200000 格网的代表间距约为 54 km，20 到 30 km 宽的中央裂谷
不能直接按最大深度压低一整格。联合检查海陆符号、海底体积及陆架、海沟的阶段连接，
再检查同物理世界的回归与作者效果判断。

下一次数据批次是否采用轴部残差，由上述验收决定；现阶段不增加开关或修改现行输入。
缺失年龄格的回退方式与真正形成时速率分别评估，逐板块力矩平衡继续由其专项提案维护。

## 11 张裂型陆内造山缺口（登记，2026-11-04）

本库的造山带由到边界的距离与汇聚积分驱动，所以**只在汇聚边界附近造山**。Zheng 等（2026）指出
陆内造山有两类：挤压型由远场应力驱动，形成逆冲推覆与褶皱，地温梯度低；**张裂型由近场软流圈
底辟驱动，形成拆离断层与穹隆隆起，地温梯度高，伴生巴肯型变质与长英质岩浆**。后者在本库产不
出来——盆岭式的陆内穹隆与变质核杂岩没有对应机制。

他们还提出**隐性张裂**的概念：不表现为地堑或半地堑，而以拆离断层带与变质核杂岩的形式存在于
碰撞造山带内部，用来解释大陆内部广泛分布却缺乏地表裂谷形态的高温压变质与长英质岩浆活动。

**此处只登记，不立方案**，理由有两条。第一，它需要岩石圈厚度与地温梯度这两个本库不建模的量，
而建模它们属于「增加机制数量」而非「修守恒账本」，与纪律第 5 条的顺序相反。第二，它与
`canvas-conditioning-structure.md` 记录的「金字塔、同质山地与高原无镶边」**不是同一个问题**
——那个是条件场只携带格子平均造成的，与陆内造山机制无关，两者不应混为一条待办。

物理与例证见
[thermal_regimes_and_metamorphism.md](../../../knowledge/geology/thermal_regimes_and_metamorphism.md)。

---

## 参考资料

- Small, C. (1994). *A global analysis of mid-ocean ridge axial topography*. GJI 116(1). — 轴部
  裂谷起伏的速率依赖只在 80 mm/yr 以下出现（§10）。
- Zheng, Y.-F. et al. (2026). *Structure, composition and dynamics of divergent and convergent
  plate margins*. Geoscience Frontiers 17(6). — 主动与被动俯冲、两类陆内造山、隐性张裂（§11）。
- Gianni, G. M. et al. (2026). *Western Pacific double subduction drives Gulf of California
  rifting*. Science 394(6823). — 远场应力传递与裂谷速率（§8 裂谷海宽度分段）。
- Beuthe, M. (2013). *Spatial patterns of tidal heating*. Icarus 223(1). [arXiv:1212.4630](https://archive.org/details/arxiv-1212.4630)
- Lithgow-Bertelloni et al. (1993). *Toroidal-poloidal partitioning of plate motions since 120 Ma*. GRL 20(5). [doi:10.1029/93GL00168](https://agupubs.onlinelibrary.wiley.com/doi/abs/10.1029/93GL00168)
- Scholz, C. A. et al. (1998). *Comparative sequence stratigraphy of … East African and Baikal rifts*. — 半地堑分段、倾角域交替。
- Frank, F. (1968). *Curvature of Island Arcs*. Nature. — 岛弧小圆弧。
- Frisch, Meschede & Blakey (2011). *Plate Tectonics*. Springer. — 边界形态。
- Davis, Suppe & Dahlen (1983). *Mechanics of fold-and-thrust belts and accretionary wedges*. — 临界楔。
- Wilson, J. T. (1963). *A possible origin of the Hawaiian Islands*. — 热点链。
- Smith, D. E. et al. (1999). *The global topography of Mars*. Science 284. — 奥林帕斯山剖面与侧翼坡度（§9 固定点巨火山参照）。
- Cortial et al. (2019). *Procedural Tectonic Planets*. CGF 38(2). [doi:10.1111/cgf.13614](https://onlinelibrary.wiley.com/doi/10.1111/cgf.13614)
- [Gleba — Calandiel 幻想世界模拟器](https://indiegoblin.com/games/gleba-v012) + [crustmap/platemap 导入说明](https://itch.io/t/6057077/how-to-get-started-with-crustmap-and-platemap-imports)
- [Azgaar's Fantasy Map Generator](https://azgaar.github.io/Fantasy-Map-Generator/) — 高度图模板，无板块模拟。
- 源码：`map/plate_generator.py`、`map/geography.py`、`map/terrain_synthesizer.py`、`map/boundary_detector.py`。
