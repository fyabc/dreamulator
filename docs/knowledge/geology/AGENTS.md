# 地质学知识库

## 已有文档

- `cvt_mesh.md` — CVT 球面网格生成（Fibonacci 螺旋、Lloyd 松弛、球形 Voronoi）
- `plate_tectonics.md` 介绍欧拉极运动学、板块划分、边界分类与地球数据导入，并用劳伦大陆和戴维斯海峡说明古老陆核的拼合、改造和再活动。
- `terrain_synthesis.md` 介绍双峰基准、构造效应和噪声，区分陆核内部的沉降、盖层、抬升和冰蚀，并比较定向纹理、分级河网、构造抬升与河流侵蚀模型的输入和解释范围。
- `orogen_topography.md` 说明造山带与海沟的格平均地形，涵盖亚格起伏标定、留存缩短量与 Airy 增厚、力平衡平均高程上限、翼部坡度和有限山带端部的数值延拓。海沟部分区分断板挠曲的点值、沟外隆起的峰位与格均值，并说明板块极性、年代来源、弧前楔和地球体积检验。
- `mountain_belt_morphology.md` 区分山前缘、山脊和分水岭，用天山和西尼泊尔说明多列山地与局部山前分叉的区别。文中比较逆冲带逐次形成、旧盆地反转和山间断层再活动的条件，并介绍山盆间距和程序化褶皱的脊谷骨架。
- `mid_ocean_ridge_morphology.md` 说明扩张速率、轴部形态和洋底热沉降的关系，并区分活动转换断层、历史断裂带和海底构造线的制图依据。
- `abyssal_seafloor_texture.md` 说明深海底 1 到 20 km 频段的丘陵、海山、破碎带和沉积覆盖。文档介绍 Goff–Jordan 随机场与 SYNBATH 方法，以及 TD 海底纹理的来源限制；洋壳出生条件部分解释形成速率、方向搬运、出生归属、重叠处的确定性搬运、初始老洋壳与俯冲事件，并区分来源面积和地理面积的验收口径。
- `thermal_regimes_and_metamorphism.md` — 温压体制作为构造背景到岩性的换算标尺：两条相变界线（10–11 与 25–35 °C/km）切出阿尔卑斯型/巴罗型/巴肯型三相系、四元动力学与热力反馈回路、主动与被动俯冲的产物差异（含陆壳是否增生）、碰撞连续谱与岩石圈拆沉、两类陆内造山与隐性张裂；本库暂不建模，定位为知识储备
- `plate_force_budget.md` — 板块速度从逐板块净力矩平衡解出（Forsyth & Uyeda 1975：板片上的力主导且强一个数量级）、力的清单与线性求解结构（不需要地幔流场），以及远场应力传递：对侧边界重组使张应力增加 5–10 MPa（Gianni 等 2026）
- `isostasy_elevation_limits.md` — 地壳均衡与高程极限（Airy/Pratt 补偿、挠曲海沟、重力标度；2026-08）
- `cortial_2019_notes.md` — Cortial et al. 2019 论文解读（自 geological-pipeline.md 附录 D 上浮）
- `tidal_plate_speed.md` — 内热与板块速度的关系（v ∝ q^β 标度律与争论、金星悖论；热管体制下板块只排出传导部分，板块排热按半空间冷却 ∝ √v）
- `supercontinent_cycle.md` — 超大陆旋回周期的标度估算（T ∝ R/v、阶段比例、裂谷沿古缝合带张开；演示世界约 0.3–2.9 亿年；2026-10）
- `hydrology.md` 说明全球网格的洼地与封闭盆地，以及画布链的汇流、方向诊断、径流加权河网和湖泊水收支。D∞ 介绍包含四步流程、三角面几何、分流算例和原文的 D8 填洼及平地路由；连续流线部分解释样条新低点、三角面跨边事件、谷底沿边下降，以及排水连通与方向偏差的区别。扩大邻域部分说明两圈路由的双线性下降、水体首触、交叉拒绝与单接收格水量账本，画布部分说明独立的整数平地距离、跨块拓扑顺序、固定行列顺序的分带交叉检查，以及高程量化对坡度的影响与亚米级存储。
- `surface_transport.md` 介绍坡面扩散、有限体积交换、海洋边界体积收支、河流侵蚀量纲和按汇水面积重标支谷纵剖面的适用条件。
- `river_channel_geometry.md` 说明河线、河槽与河谷的尺度区别，区分年均流量和满岸流量，介绍观测幂律、断面连续性、曼宁坡度与阻力估算，以及独立流域和相同标定样本的检验。河口部分说明出口分类、累计库存、沉积孔隙率与水沙反馈。
- `volcanic_geometry.md` 区分岛弧基座、火山中心、火山体和出水岛屿，说明火山体积、出水面积和粗格载荷的区别，并解释热点链的年龄为何不能直接换算成地表热流。
- `inland_water_classification.md` — 内陆水体分类学：water_class × is_lake 二维语义矩阵、尺寸分界依据、各层湖语义与不变式（2026-10）
- `coastal_geomorphology.md` 区分大陆轮廓与局地岬湾，介绍基岩岸侵蚀、沙岸输运、潮差控制和粗网格的表达范围。
- `continental_margins.md` — 大陆边缘：陆架即淹没陆壳、坡折深度与低海面和浪基面的关系、陆缘类型与宽度、陆坡坡度；俯冲陆缘的作用域、连续岸坡与海面位移、同等约 50 km 输入的地球陆架对照、局部宽度来源及地貌曲线的连接和剖面。
- `ice_sheets.md` — 极地冰盖物理学：初始冰量、高程语义、物质平衡、积累柱热诊断、约化全球体积估算、共享球面冰流、亚格子冰面响应与海洋输出、保持零冰厚的数值体积校正、平床与有坡度基岩上的塑性剖面、连通外海与静水接地的海洋边界，以及冰体与基岩侵蚀的响应时间。

## 关键参考

- Cortial, Y., Peytavie, A., Galin, E., & Guérin, E. (2019). *Procedural Tectonic Planets*. Computer Graphics Forum, 38(2).（`tectonic_simulator.py` 的算法来源）
- Frank, F. (1968). *Curvature of Island Arcs*. Nature.（海沟小圆弧涌现机制）
- Tovish, A., & Schubert, G. (1978). *Island Arc Curvature, Subducting Slab Dip*.（弧矢标定）
- Zheng, Y.-F. 等 (2026). *Structure, composition and dynamics of divergent and convergent plate margins*. Geoscience Frontiers 17(6).（温压体制框架；见 `thermal_regimes_and_metamorphism.md`）
- Gianni, G. M. 等 (2026). *Western Pacific double subduction drives Gulf of California rifting*. Science 394(6823).（远场应力传递；见 `plate_force_budget.md`）
