# 程序化城市生成方法

> 城市生成的主流技术路线与竞品做法的调研汇总。真实城市的经验尺度与时代/文化形态见
> [urban_morphology.md](../sociology/urban_morphology.md)。

## 一、管线分层

主流程序化城市生成几乎都按同一顺序组织：**路网 → 街块 → 地块 → 建筑与立面**。
每一层有自己的几何粒度：城市形态在千米级，街块在百米级，地块与建筑在十米级。
综述指出，目前没有一个系统能端到端地同时生成从城市布局到单个物件的完整城市；
反复出现的挑战包括路网可行性与连通性、多样性与可控性的平衡，以及规则集的编写成本
（Freiknecht 与 Effelsberg 的虚拟世界程序化生成综述；[IEEE 2019 完整城市技术整合综述](https://ieeexplore.ieee.org/abstract/document/8939012)；
[Computational Urban Science 城市程序化生成综述](https://link.springer.com/article/10.1007/s43762-026-00263-8)）。

## 二、路网生成

### 2.1 L-system 与规则生长（Parish & Müller 2001）

Parish 与 Müller 的《Procedural modeling of cities》把城市生成组织为「全局目标 + 局部
约束」：全局目标是人口密度图、公路与地形，局部约束是街道方向、街块尺寸与水体。
扩展 L-system 先生成高速公路主干，再生长局部街道，生长线遇到已有街道就停止；街道围合
出的面成为街块，再递归切分为地块，最后每块地放一栋建筑。它是 CityEngine 的算法源头
（[SIGGRAPH 2001 论文](https://dl.acm.org/doi/abs/10.1145/383259.383292)）。
局限是用户只能按段修改街道，控制粒度粗，覆盖多种情形时规则容易变得复杂。

### 2.2 张量场街道生成（Chen 等 2008）

Chen 等的《Interactive Procedural Street Modeling》用二阶对称张量场同时表达两个正交
方向：主特征向量控制主干道，次特征向量控制次路。用户先用网格、放射等约束构造基础
张量场，再用径向基函数混合并用拉普拉斯方程外推；沿迹线布种子点，向垂直方向长出次路。
输入可包含水体、公园、高程与人口密度，并支持生成后交互编辑图结构
（[ACM TOG 2008 论文](https://dl.acm.org/doi/abs/10.1145/1360612.1360702)）。
需要警惕奇异点与细长不可用地块。

### 2.3 智能体生长

Lechner 等（2003、2006）与 Watson（2007）用两类行为智能体造路：extender 在未连通
地形上延伸新路，connector 沿已有路行进并建立连接。只需地形描述与简单局部规则，复杂
形态会自己涌现。早期版本只生成小路，加高速与街道层级后更可信，但较慢——早期实现
在简单地图上约需 30 分钟（转引自 [代尔夫特理工学位论文](https://graphics.tudelft.nl/Publications-new/2009/Gro09/Thesis-SGroenewegen-lowres.pdf)）。

### 2.4 图生成与学习式路网

2024 年的综述把深度生成模型用于城市形态的路线归纳为：用图生成模型生成街网，再用
深度模型生成建筑与地块配置（Lin 等，[综述入口](https://scholar.google.hr/citations?view_op=view_citation&hl=hr&user=Co0d_poAAAAJ&sortby=pubdate&citation_for_view=Co0d_poAAAAJ:XiVPGOgt02cC)）。
这类方法依赖训练数据，风格与可控性仍是开放问题。

## 三、街块与地块细分

### 3.1 Voronoi 与半边结构（Watabou 系生成器）

Medieval Fantasy City Generator（MFCG）是几何驱动的自顶向下地图生成器，作者
自述目标是「好看的地图，而不是准确的城市模型」。对开源版本的算法重建是：
Voronoi 图作为底图（螺旋撒种、部分松弛点）；按到原点的距离选出城市与城墙；城门取
接触至少两个内侧格的墙顶点；街道沿 patch 边从城门通向广场并合并成主路；街区类型
（wards）按评分函数从内到外分配；每个 ward 多边形按半街宽向内收缩成街块
（主路与广场 2.0、内部边 1.0、墙外 0.6）；街块再按随机比例与倾斜角（gridChaos）
递归切分，低于面积阈值的小块成为建筑或空地
（[算法重建](https://git.gi7b.org/gi7b/procedural-maps/raw/commit/96345e735a77960fe0a9b10c7a55ea4a18148d35/analysis/47-voronoi-recursion-and-the-scale-ladder.md#1)；
[Isaac Karth 的说明](https://procedural-generation.isaackarth.com/2017/06/05/medieval-fantasy-city-generator-oleg-dolya-has.html)）。
Watabou Village Generator 则道路先行：128×128 高程与水掩膜，turtle 规则生长道路，
房屋沿路展开，田块用 Voronoi 加二分；可重掷但不支持手工放置
（见 [程序化生成指南](https://github.com/depuschm/procedural-generation-guidelines/blob/main/specific/cities/README.md)）。

### 3.2 有向包围盒与直骨架细分（Vanegas 等）

Vanegas 等（2009）把街区/地块细分与城市模拟（UrbanSim）耦合：每轮取面积最大的地块，
计算其有向包围盒（OBB）的轴，选能保持临街出入的轴向切开；当街块内地块数低于目标值
时同步生成新街道。约束包括街道可达性（egress）与与邻近地块一致的长宽比
（[IEEE TVCG 2009](https://cgvlab.github.io/cgvlab/www/publications/Vanegas09TVCG/)）。
Vanegas 等（2012）把它形式化为两种细分：OBB 递归切分，以面积范围
(A_min, A_max)、临街宽范围 (W_min, W_max) 与街道可达性为约束；以及粗骨架
（straight skeleton）细分——为街块每条临街边生成一条面片，再从临街边向骨架射线切成
地块，适合不规则、环状与尽端街块。算法会限制「尖刺」地块，并做小地块、大地块与三角形
地块的后处理；地块在道路编辑时保持身份
（[EUROGRAPHICS 2012](https://onlinelibrary.wiley.com/doi/10.1111/j.1467-8659.2012.03047.x)）。

### 3.3 模板与放置（OFMP）

OFMP 是 MIT 许可的离线平面/行星地图编辑器，包含八种来自 OSM 的街块模板与五种放置
方法，以种子、碰撞、退距（setback）与尽端检查控制布局。重建前保存快照，允许换模板
重试，失败时显式报错而不是悄悄产出半成品（[OFMP](https://github.com/ofoa/OFMP)）。
这套「模板 + 放置 + 显式失败」是街区生成工程化时值得借鉴的交互与容错模式。

### 3.4 图语法与递归切分

CityEngine 等规则式工具把街块细分描述为图语法或递归切分，并加入分区、临街面与最小
地块约束；建筑再由 shape grammar 从地块挤出并分解立面
（[Computational Urban Science 综述](https://link.springer.com/article/10.1007/s43762-026-00263-8)）。

### 3.5 局部约束语法与 WFC

Wave Function Collapse（Gumin 2016）与 Townscaper 类邻接语法适合建筑立面与局部填充：
它们用局部约束产生看似合理的细节，但缺少全局一致性与数量控制，不能承担全城分配。

## 四、学习式城市形态生成

GAN 与扩散模型被用于城市形态生成：综述列举了 GANmapper、InstantCITY、HPix 等从
街网到建筑的分层模型，以及 LUCGAN+、CLUVAE/CLUGAN 等地块—分区层级模型
（[Generative AI for complex urban planning 综述](https://www.sciencedirect.com/science/article/pii/S2226585625001888)）；
另有基于拓扑框架的街网图生成与地块配置路线（Lin 等 2024 综述）。这些方法的数据依赖、
可控性与评价仍是开放问题，也没有单一端到端系统覆盖全部层级
（[ACM Computing Surveys 3D 生成综述中的规则驱动建模节](https://dl.acm.org/doi/full/10.1145/3843767#5)）。

## 五、竞争产品速览

| 工具 | 做法与能力 | 可借鉴之处与边界 |
|---|---|---|
| Watabou MFCG / Village Generator | Voronoi/半边结构与规则生长；街区、城墙、地块、建筑；可重掷 | 有机中世纪形态与「道路先行」语法；作者自述审美驱动，非准确模型 |
| Azgaar Fantasy Map Generator | Voronoi 格上的聚落（burg）及人口、文化、港口；无街块与建筑 | 聚落层级与稳定 ID；启发式地形不是因果链 |
| CityEngine | L-system 路网 → 图语法/递归街块切分 → 地块 → shape grammar 建筑 | 工业级规则管线，可直接参照的算法顺序与约束定义 |
| OFMP（MIT） | OSM 街块模板 + 放置方法 + 碰撞/退距/尽端检查 + 快照 | 模板化与显式失败模式 |
| planet-simulation（PolyForm Noncommercial） | citygen 与城内平面图：道路、河桥、城墙、码头、宫殿、神庙、学院、特殊地块与农田；配方读取局部高程、水体、交通、时代、文化与城市类型 | 只借思路不抄码；验证了「世界地图 → 城市平面」的展示价值 |
| Townscaper | 非周期网格上的局部邻接语法 | 局部细节的涌现感，不适合承担全城分配 |
| Civ VI / Humankind / Manor Lords / Cities: Skylines | 城区相邻加成、有机生长、分区网格等游戏机制 | 选址与分区可解释性；经济与交通模拟属于另一类问题 |

## 参考资料

- [Parish & Müller（2001）Procedural modeling of cities](https://dl.acm.org/doi/abs/10.1145/383259.383292)
- [Chen 等（2008）Interactive Procedural Street Modeling](https://dl.acm.org/doi/abs/10.1145/1360612.1360702)
- [Vanegas 等（2009）IEEE TVCG](https://cgvlab.github.io/cgvlab/www/publications/Vanegas09TVCG/)
- [Vanegas 等（2012）Procedural Generation of Parcels in Urban Modeling](https://onlinelibrary.wiley.com/doi/10.1111/j.1467-8659.2012.03047.x)
- [IEEE 2019 完整城市技术整合综述](https://ieeexplore.ieee.org/abstract/document/8939012)
- [Computational Urban Science 城市程序化生成综述](https://link.springer.com/article/10.1007/s43762-026-00263-8)
- [Generative AI for complex urban planning](https://www.sciencedirect.com/science/article/pii/S2226585625001888)
- [ACM Computing Surveys：3D Object and Scene Generation 综述](https://dl.acm.org/doi/full/10.1145/3843767#5)
- [Watabou MFCG 算法重建分析](https://git.gi7b.org/gi7b/procedural-maps/raw/commit/96345e735a77960fe0a9b10c7a55ea4a18148d35/analysis/47-voronoi-recursion-and-the-scale-ladder.md#1)
- [Isaac Karth 对 MFCG 的说明](https://procedural-generation.isaackarth.com/2017/06/05/medieval-fantasy-city-generator-oleg-dolya-has.html)
- [程序化生成指南（城市）](https://github.com/depuschm/procedural-generation-guidelines/blob/main/specific/cities/README.md)
- [OFMP](https://github.com/ofoa/OFMP)
- [代尔夫特理工学位论文（智能体路网）](https://graphics.tudelft.nl/Publications-new/2009/Gro09/Thesis-SGroenewegen-lowres.pdf)
