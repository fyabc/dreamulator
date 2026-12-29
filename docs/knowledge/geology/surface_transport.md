# 坡面输运的物理尺度与体积收支

线性坡面模型将单位宽度的土体通量写作 $q_s=-D\nabla h$，其中高程 $h$ 的单位为 m，
扩散系数 $D$ 的单位为 m²/yr。连续方程给出 $\partial h/\partial t=D\nabla^2h$。
这一闭合用于具有可搬运风化物的坡面，扩散系数由独立观测或作者给定的过程参数约束。
在相同密度和固定孔隙率近似下，几何体积收支对应物质收支；岩性、风化供应和临界坡度另由过程模型描述。

`map/surface_transport.py` 的 `hillslope_transport` 采用有限体积交换。
均匀方格的相邻格在一步内交换 $D\Delta t(h_i-h_j)$ 的体积，成对通量等量反向。
边框采用零通量；海洋边界以水面高程为基准，输出体积单独计账，原海底高程保持。
稳定步满足 $D\Delta t/\Delta x^2\leq1/4$，大步长通过内部细分满足该条件。
在正系数条件下，格值是原值与相邻值的加权平均，保持高程范围和常量表面的平衡。
参考海面平移时，高程与海面共同平移，通量保持原值。

扩散长度满足 $\sigma^2=2D\Delta t$，二维单位脉冲的径向二阶矩为 $4D\Delta t$。
固定像素宽度的平滑在分辨率改变后对应不同的 $D$，多尺度地形计算应明确物理系数和步长。
按连续高斯函数的格心采样，在扩散长度远小于格距时会丢失邻格交换；有限体积通量仍表示其小量输运。

扩散系数的适用域随材料和地貌记录。Struble 与 Roering（2021）第 3.3.1 节在俄勒冈海岸山地采用
$D=0.003$ m²/yr 的土壤坡面估计。该值在 10 万年内对应约 24.5 m 的扩散长度，
可用于这一地貌类比的尺度诊断。数千米网格上的跨格谷地、山前盆地和低地宽度还需要河流输运、
沉积与构造来源。临界坡度附近的非线性输运按相应材料模型另行约束。

河流侵蚀使用既有 Braun–Willett 隐式核。面积指数 $m=0.5$、坡度指数 $n=1$ 时，
物理汇水面积写作 $A=\Delta x^2a$，坡长写作 $l=\Delta x\,l_g$，因此
$\sqrt{A}/l=\sqrt{a}/l_g$。这一相消适用于均匀格距和一致的面积权重口径；
降水权重的参考单位、抬升率、侵蚀时长及地表边界分别记录。
SPL 的侵蚀效率属于过程参数，单纯的量纲与数值核验用于验证离散算子，其地质标定另行进行。

填洼后的水面用于计算流路，基岩面用于计算剥蚀，两种表面在湖盆内分别保存。
Braun–Willett 的线性更新在下游基岩高于上游基岩时可能产生正高程变化，
因此前置过程应明确湖盆作用域与沉积来源，并分别记账剥蚀、储存和边界输运。
Landlab 的 `StreamPowerEroder` 提供 `erode_flooded_nodes` 以声明淹没格的处理；
其文档也要求瞬态解核对时间步收敛。共用核的复用以这些适用条件为接口约束。

## 一次搬运中的沉积和输出

在固定的单向排水图上，每格的来沙量等于本格剥蚀量加所有直接上游格的输出量。应先将各格的厚度乘以实际面积，
再合并体积。直接累加厚度会在格子大小不等的球面网格上破坏收支。

设来沙体积为 $L$，溢流面以下可容纳的体积为 $C$。一次搬运可以用 $D=LC/(L+C)$ 估计沉积量；
任一项为零时取零。这个经验近似保证 $0\le D\le\min(L,C)$，余量 $L-D$ 传给下游。来沙不足时沉积受供给限制，
来沙充足时沉积受空间限制。它没有求解含沙浓度、颗粒沉速或再次冲刷，不能从中推断真实的湖泊寿命。

单向排水图只给出沿程输运，不能确定沉积带的宽度。对共享溢流面的相邻洼地格，可以用剩余填深之差近似横向输运的驱动力。
设格子 $i$ 的面积为 $A_i$，泥沙体积为 $V_i$，剩余可容纳体积为 $R_i$，则剩余填深是 $r_i=R_i/A_i$。
若只在一条共边两侧交换，使两格填深相等所需的有符号体积为 $(r_j-r_i)/(1/A_i+1/A_j)$，正值表示从 $i$ 流向 $j$。
先将它限制在 $[-\min(V_j,R_i),\min(V_i,R_j)]$ 内，再取四分之一作为实际交换量。这样即使四条边同时转出或转入，
也不会透支泥沙或超过容量。每条边两端的体积变化大小相等、符号相反。若两格的溢流面不同，填深差不等于床面高差。

在等面积、平底且没有触发限幅的方格上，每步每个邻格的权重为八分之一，沿每个轴的方差增加四分之一格的平方。
因此 16 步对应的单轴标准差为两个格距。这是控制沉积带宽度的数值近似，不代表实测扩散距离或演化时间。

把所有格相加，内部输运项相互抵消，剥蚀量等于沉积量与越过边界的输出量之和。
卸载导致的地壳回弹改变高程，但不提供可搬运的颗粒。若再把高程改变量插值到另一套网格，或限制其不能穿过海面，
原网格的体积等式不能证明输出网格也守恒。后者需要按实际面积另算残差。

## 湖盆铺积与河流漫滩

泥沙经过哪些格子与泥沙最终沉在哪里是两个问题。填洼面上的一条排水路径可以把入流送到溢口，但路径经过的格子并不等于沉积区。若把所有截留量留在这条路径上，即使各格都不高于溢流面，也可能在盆底堆出高于两侧的狭长土埂。

Gailleton 等（2024）在 CHONK 的第 4.1.5 节采用简化的湖底铺积模型。以下是按统一填充比例分配体积的推导。设一个连通水体的水面为 $H$，第 $i$ 格床面为 $z_i$，水深为 $d_i=\max(H-z_i,0)$，容量为 $C=\sum_i A_i d_i$。已知本次截留体积 $0\le D\le C$，当 $C>0$ 时取 $f=D/C$，每格沉积厚度为 $f d_i$。体积之和正好是 $D$。在水面以下，新床面为 $(1-f)z_i+fH$，两格原有高差缩小为原来的 $1-f$ 倍，深浅次序不会反转。此性质只适用于同一水面下的原计算格，不是后续回弹、重采样或重新排水的保证。溢流面给出可能淹没的上限，并不证明洼地实际蓄满水。

goSPL 的内陆洼地模型区分两种情形。小或浅的洼地从低处向上填。大而深的洼地按目标水位下的深度分配一部分泥沙，另一部分留在入水口附近，然后在盆内扩散并校核体积。入口附近的堆积可表示三角洲前伸。只有流路而没有水深、来沙粒径和入口信息时，不能反推各部分的真实比例。

河流漫滩是另一种过程。Cabezas 等（2010）在西班牙埃布罗河中游一次漫滩洪水中发现，河道与滩地的形态以及局部微地形会影响沉积的空间分布。漫滩范围需要结合洪水位和连通性确定；把所有低海拔地面合并成同一个沉积面，会越过不被淹没的分水岭。

## 支谷纵剖面的尺度

当侵蚀速率近似正比于汇水面积的 $m$ 次方和坡度，且沿程抬升与侵蚀效率均匀时，稳态坡度与 $A^{-m}$ 成正比。
沿水路把每段长度 $\Delta s$ 改写成 $\Delta\chi=\Delta s(A_0/A)^m$，稳态高程与累计的 $\chi$ 近似线性。
这里 $A_0$ 是统一的参考面积。把同一段支谷的累计距离除以总距离后，参考面积的选择不影响插值。
这只能给出两端之间可能的剖面，不能仅凭现今地形确定谷头后退速度或河道年龄。

`map/native_valleys.py` 的 `profiles` 用汇水格数近似 $A/A_0$，在同一求解块内按定格距计算距离。
它仅对高于端点插值的部位估算切深，并按有限传播距离削减幅度。以 9 个细格识别支谷起点、
在主谷前停止和只允许下切，都是区域地貌合成的工程选择，不是普适的起沟或侵蚀定律。
出口附近为恢复父格均高所做的再分配也不代表实测泥沙通量。

参考资料：

- Gailleton, B. 等（2024）。CHONK 1.0，第 4.1.5 节讨论湖底铺积。*Geoscientific Model Development*，doi:10.5194/gmd-17-71-2024。
- goSPL 技术手册，*Inland depressions & deposition*，第 2026.7.14 版，`tech_guide/dep` 介绍盆内沉积分布与入口偏置。
- Cabezas, A. 等（2010）。*Spatial variability in floodplain sedimentation*。*Hydrology and Earth System Sciences*，doi:10.5194/hess-14-1655-2010。
- Braun, J. & Willett, S. D. (2013). A very efficient O(n), implicit and parallel method to solve the stream power equation governing fluvial incision and landscape evolution. *Geomorphology*, 180–181, 170–179. doi:10.1016/j.geomorph.2012.10.008。
- Perron, J. T. & Royden, L. (2013). An integral approach to bedrock river profile analysis. *Earth Surface Processes and Landforms*. doi:10.1002/esp.3302。
- Roering, J. J., Kirchner, J. W. & Dietrich, W. E. (1999). Evidence for nonlinear, diffusive sediment transport on hillslopes and implications for landscape morphology. *Water Resources Research*, 35(3), 853–870. doi:10.1029/1998WR900090。
- Struble, W. T. & Roering, J. J. (2021). Hilltop curvature as a proxy for erosion rate: wavelets enable rapid computation and reveal systematic underestimation. *Earth Surface Dynamics*, 9, 1279–1300. [正文第 3.3.1 节](https://esurf.copernicus.org/articles/9/1279/2021/)。[2022 年勘误](https://esurf.copernicus.org/articles/9/1279/2021/esurf-9-1279-2021-corrigendum.pdf)涉及第 3.2 节的尺度公式，坡面扩散系数按正文的地貌适用域引用。
- Landlab. [StreamPowerEroder](https://landlab.readthedocs.io/en/latest/generated/api/landlab.components.stream_power.stream_power.html) 的淹没格接口与瞬态时间步说明。
