# 全球地貌与地球的差距

> 状态：部分实现；立项日期：2026-11-06。
> 现行实现：[连续构造地貌](../../pipelines/geology/tectonic-landforms.md)和[网格地形合成](../../pipelines/geology/geological-pipeline.md#7-地形合成)；未实现：以下地貌在不同构造背景下的统一改进与验证。

## 各尺度负责什么

全球地面负责决定大陆轮廓、主要地势、山系走向和大盆地的排水背景。地面如果只有一条等宽隆起，
细化时即使长出许多支谷，也很难得到分叉的山系。反过来，在全球格上沿每条父河强刻沟槽，
会把格距和路由方向误当成自然地貌。支谷、坡面及河岸交给[逐级细化](../map/multiscale-terrain.md)。

## 按成因区分问题

地形不再依赖模拟网格，不代表地面没有方向偏差。独立地形的[区域侵蚀](../../pipelines/geology/tectonic-landforms.md#区域地貌)
在部分山地仍会生成近直角转折。固定底图和扰动后，单独拆分侵蚀时间步不能减少连续直槽，
在填洼面走最短路也可能增加直槽。按坡度加权抽取下游能减少长直沟，但可能增加短碎沟，需同时比较实际地面的谷底连续性和起伏。
换向复算时应保留构造走向，只旋转数值格网，避免把自然平行山带误作伪影。

| 问题 | 候选机制 | 需要排除的误判 |
| --- | --- | --- |
| 大陆外缘过圆或像多边形拼合 | 让地体拼合、拉张和陆缘沉降共同决定边缘分段。比较陆壳边界、陆架坡折与海岸，找出圆弧最先出现的位置。 | 不能用增加海岸噪声掩盖陆块形状。合理的大海湾和陆桥要保留。 |
| 岛弧像等距串珠 | 按俯冲段组织不连续的水下基座、复合岛体和孤立火山锥，守住喷出物预算。 | 海面以上的岛屿不必连续。用连续堤坝连接岛屿会封住海峡。 |
| 陆核内部和高原过平 | 以地体接合、古缝合带、沉降和差异侵蚀组织宽隆起与盆地。老山带继承历史宽度，残余高度与分段另算。 | 不把高原内部山系全部贴在古缝合线上，也不把降高等同于同比收窄。 |
| 小尺度岸线转弯过多 | 固定长波陆缘，分别检验浅水坡度、采样和短波扰动造成的转折。 | 平滑前后须查窄海峡、河口和岛屿是否意外消失。 |
| 板内深海过平 | 以形成时的扩张方向、断裂带、海山和沉积覆盖组织起伏，保留沉积厚的平静海盆。 | 不把活动洋脊剖面无限延伸，也不用全域同强度的噪声填海。 |
| 山系局部等宽且两侧对称 | 检查沿走向的缩短、侧向逃逸、上覆侧范围以及分支起止。横剖面同时检查山前坡折和峰顶形态。 | 板界本身有弧度不保证山带自然。先分离内陆背景，再决定是否改山体。 |

热点链与俯冲岛弧不能共用一条等距布点规则。热点需要区分地幔源与板块相对运动；大陆火山可组织成火山田，
固定源也可能建成单体盾状火山。具体对象见[岛屿目录](island-catalog.md)和[地质层改进](geology-layer-improvement.md)。

## 画布结构与验证

对独立画布，分别量进入模型前和生成后 25 至 150 千米波段的走向。用造山抬升量决定结构幅度是
[竞品分析](../../competitor-analysis.md)中的候选，不是物理常数。要用地球不同山系标定，并与生成过程中的低频约束分开测试。
只拉长输入纹理不足以保证输出保留方向。具体方案见[画布条件场](../map/canvas-conditioning-structure.md)。

[地形验证](../../pipelines/map/terrain-validation.md)规定图件与对照方法。碰撞高原可对照青藏和阿尔蒂普拉诺，
老山带可对照乌拉尔和阿巴拉契亚。不能从粗格平均看不出镶边峰，就判定精细坡面没有镶边；
也不能仅通过放松平均高程上限来补内部起伏。地球统计和作者目测分别验收，单个世界不能代替多种构造条件。

## 参考资料

- Baldwin, J. A., Whipple, K. X., & Tucker, G. E. (2003). Implications of the shear stress river incision model for the
  timescale of postorogenic decay of topography. *JGR Solid Earth* 108(B3). doi:10.1029/2001JB000550
- Cordonnier, G., et al. (2016). Large scale terrain generation from tectonic uplift and fluvial erosion.
  *Computer Graphics Forum* 35(2). doi:10.1111/cgf.12820
- Frank, F. C. (1968). Curvature of island arcs. *Nature* 220.
- Hovius, N. (1996). Regular spacing of drainage outlets from linear mountain belts. *Basin Research* 8.
- Pazzaglia, F. J., & Brandon, M. T. (1996). Macrogeomorphic evolution of the post-Triassic Appalachian mountains.
  *Basin Research* 8.
- Schellart, W. P., et al. (2007). Evolution and diversity of subduction zones controlled by slab width. *Nature* 446.
- Yin, A., & Harrison, T. M. (2000). Geologic evolution of the Himalayan-Tibetan orogen. *Annual Review of Earth and
  Planetary Sciences* 28.
