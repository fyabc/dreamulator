# 城市形态与尺度

> 真实城市在街块、街道、地块、建筑与城市范围上的经验尺寸，以及按时代与文化划分的
> 城市形态类型。程序化生成方法见 [city_generation.md](../cartography/city_generation.md)。

## 一、尺度层级

城市形态跨越约四个数量级。写作生成规则时必须把每一层分开，不能用一个常数覆盖全部尺度。

| 层级 | 典型范围 | 说明 |
|---|---|---|
| 城市整体 | 前工业城镇 0.5–3 km；近代城市 5–15 km | 人口 1 万、密度约 100 人/公顷的城镇约 100 公顷，即约 1 km 见方 |
| 街块 | 60–200 m，网格城市常见 80–130 m | 由街道围合或局部街道围合的面 |
| 街道 | 巷道 1–6 m，次街 5–10 m，主街 8–20 m，大道 25–50 m | 宽度按等级和时代变化很大 |
| 地块 | 临街面 4–10 m（常见 6–7 m），进深 15–30 m（常见 20–25 m） | 前工业排屋地块约 200 m² 量级 |
| 建筑 | 面宽 6–20 m，进深 10–20 m；公共建筑与广场数十至上百米 | 建筑占地通常小于地块，余下为院子和附属棚屋 |

城市平面图的常见比例尺是 1:2,000 至 1:10,000（图上 1 cm 对应地面 20 至 100 m），
街块、街道与地块在这一比例尺上才是可读的几何元素。

## 二、通用尺寸经验

### 2.1 街块

适宜步行的城市设计指南通常建议街块边长 60–120 m，很少建议超过 150–200 m 而不加公共通道。
网格城市实例：Portland 的街块块面约 61×61 m（街道中心线间距约 80 m）；Manhattan 的
典型街块约 80×274 m（中心线间距，横街约 18 m、大道约 30 m）；Barcelona Eixample 的
街块约 113×113 m，标准街道约 20 m，干道约 50 m；Salt Lake City 的街块约 200×200 m，
街道约 40 m 宽（[arch2o 城市街区尺寸对比](https://www.arch2o.com/city-block-size/)；
[City block — Wikipedia](https://en.wikipedia.org/wiki/City_block)）。

### 2.2 街道宽度

中世纪欧洲城堡型城镇的经验描述给出：主街约 24 ft（约 7.3 m），较大城镇可达 30 ft
（约 9 m）；次要巷约 18 ft（约 5.5 m）；过道约 6 ft（约 1.8 m）
（Town Planning Past and Present，[archive.org 全文](https://archive.org/download/townplanningpast00triguoft/townplanningpast00triguoft.pdf)）。
近代网格城市的大道可达 25–50 m，而服务巷道可以只有约 4 m。
这些数字来自历史城市的描述性总结，应作为参数范围而非定律。

### 2.3 地块与建筑

前工业城市排屋地块的临街面约 4–10 m（常见 6–7 m），进深约 15–30 m（常见 20–25 m）；
中世纪新城地块更大，例如吕贝克约 15×30 m、部分新城为 20×40 m；12 至 13 世纪西欧城市
平均临街面约 8.75–9.25 m；长宽比常见 1:1.5 至 1:3，约 200 m² 是常见量级
（[都灵理工大学历史地块研究](https://webthesis.biblio.polito.it/secure/24015/1/tesi.pdf)）。
建筑占地从地块中扣除退线与后院后得到，排屋面宽约 6–10 m、进深约 10–20 m。
广场与市场宽度常见 50–150 m；bastide 的市场广场很少超过约 80 m
（[Boerefijn 2010 论文](https://pure.uva.nl/ws/files/994540/75671_thesis.pdf)）。

### 2.4 人口密度与城市范围

中世纪欧洲城市的人口密度研究对 900–1500 年的 65 个城镇做过回归，人口与居住面积的
$R^2 = 0.79$，回归斜率对应平均约 100 人/公顷，另有 57 个城镇的独立标定给出
$R^2 = 0.88$（[Brill 期刊论文](https://brill.com/downloadpdf/view/journals/rdj/6/1/article-p1_3.pdf)）。
该均值周围的离散约为两倍：稀疏城镇约 50 人/公顷，稠密核心可达 200 人/公顷；文中还列出
威尼斯（1363 年约 309 人/公顷）、突尼斯（约 270 人/公顷）与巴黎（约 125 人/公顷）等
个别估计，而新建规划城镇可低于 50 人/公顷。这些数字的口径依赖「面积」指城墙内面积、
建成区还是市政辖区，不能跨口径直接比较。

Cesaretti 等（2016）对约 1300 年 169 至 173 座中世纪欧洲城市的面积—人口关系做了
独立研究，发现次线性标度（面积随人口增长慢于线性），即大城市的密度更高
（[PLoS ONE 论文](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0162678)）。
对生成的启示是：由人口推城市面积时，默认取每公顷 50–200 人的范围，并把密度作为
时代/文化的模板参数。

## 三、时代与文化形态类型

以下是四类城市形态及其空间逻辑与尺寸依据；建模时可按这些范围取值，不必固定为单值。

### 3.1 有机中世纪欧洲型

围绕城堡、修道院、教堂或市场生长，常有环形城墙与放射状主街，街道弯曲、街块不规则。
主街通向城门与市场，支路近似直角分出，城墙拆除后的环路成为后来的环街
（[Town Planning Past and Present](https://archive.org/download/townplanningpast00triguoft/townplanningpast00triguoft.pdf)）。
街块边长约 60–130 m，主街约 7–9 m，巷约 5.5 m，过道约 1.8 m；地块为 4–8 m 临街面、
15–30 m 进深的排屋。

### 3.2 正交规划网格型（bastide 与古典网格）

13 至 14 世纪法国西南部新建的 bastide 城镇超过 200 座，多沿河流轴线选址，采用正交
网格。组成包括封闭的带拱廊市场广场（很少超过约 80 m）、广场旁的教堂、正交街块
（îlot）和十字交叉的街道。典型地块约 4–7 m 宽、20–30 m 长；主街约 6–10 m；
Monpazier（1284 年）的模块地块约 7.3×22 m，主街约 6 m，后巷约 1.8 m
（[Boerefijn 2010 论文](https://pure.uva.nl/ws/files/994540/75671_thesis.pdf)）。
古罗马与希腊化城市共享 cardo/decumanus 正交轴线与 insula 街块的传统，同样属于这一
「先定网格、再分地块」的类型。近代网格城市（Portland、Manhattan、Barcelona）的街块与
街道尺寸见 §2.1。

### 3.3 东亚里坊型（唐长安）

唐长安外郭城约 9,721 m（东西）× 8,652 m（南北），由 11 条南北向与 14 条东西向大街
划分出 108 个里坊。里坊是带坊墙的封闭单元，面积跨度很大：旁皇城与朱雀大街第一列的
里坊约 514×477 m，靠皇宫的里坊可达约 808×955 m 至 1,115×838 m。坊内由大十字街
（约 10 步宽，考古实测约 15 m）与小十字街（约 4 步）分成 16 格，再以巷（实测约 2 m 余）
细分；主街宽度文献口径 47 至 100 步（约 69 至 147 m），考古实测 20 至 150 m 不等；
东西两市的市内街道约 16–30 m（[科普中国·唐长安城](https://www.kepuchina.cn/wiki/ct/201903/t20190323_1029448.shtml)；
[NTNU 实测数据表](http://api.lib.ntnu.edu.tw:8080/server/api/core/bitstreams/3a5bcd8c-8de4-45f2-9161-46d422cbe46a/content)；
[京都大学长安里坊研究](https://repository.kulib.kyoto-u.ac.jp/dspace/bitstream/2433/259639/1/traverse_16_60.pdf)）。
文献复原与考古实测数值有出入，引用时应注明口径。

### 3.4 内陆庭院式（伊斯兰 medina）

传统 medina 是从内院式住宅向外生长的有机密集肌理，不是按统一规划线构建的。街道按
私密性分级：连接城门、清真寺与集市的主路，次级巷，以及尽端巷（cul-de-sac）。
大马士革的研究给出巷宽约 2–3 m、尽端巷约 0.8–2.0 m，尽端巷长度约 9–140 m；
早期伊斯兰城市（如 Kufa）的宽度规定为主路 40 cubit、中间路 20 cubit、巷 12 cubit、
尽端巷 7 cubit；集市街道比住宅区街道更宽、更连续、更直
（[大马士革城市形态研究](https://www.jstage.jst.go.jp/article/aija/65/533/65_KJ00004225818/_pdf)；
[Tlemcen 论文](https://theses.hal.science/tel-04514540v1/file/BATITA_Iman2.pdf)）。
需要注意，「伊斯兰城市」不是单一普遍类型，不同城市差异很大，尽端巷也并非伊斯兰城市
独有（[韩国城市空间研究](https://kci.go.kr/kciportal/landing/article.kci?arti_id=ART001320961)）。

## 四、城市用地分布与港城空间

### 4.1 经典用地布局理论

- **竞租（bid rent）与级差地租**：阿隆索（1964）将杜能的地租理论用于城市土地，
  不同职能的付租能力通常商业 > 住宅 > 工业，交通可达性越高的区位地租越高，因此
  商业优先占据市中心与交通节点，工业被推到地价较低的外围（[冯长春：城市土地区位与
  城市土地收益分析](https://ccj.pku.edu.cn/Article/DownLoad?id=271015336&type=ArticleFile)；
  [区位理论（科普中国）](https://www.kepuchina.cn/article/articleinfo?ar_id=347035&business_type=100)）。
- **三大经典空间结构**：伯吉斯（1925）同心圆模式把城市从 CBD 向外分为过渡带、
  工人住宅、中高收入住宅与通勤带；霍伊特（1939）扇形模式强调各类用地沿交通干线与
  自然障碍最少方向呈扇形延伸，工业、批发沿铁路/水路分布，中高收入住宅沿主干道、
  河岸与高地发展；哈里斯与乌尔曼（1954）多核心模式指出城市存在商业、工业、批发、
  外围零售、大学、近郊社区等多个次中心，功能区没有固定同心顺序（[区位理论（科普
  中国）](https://www.kepuchina.cn/article/articleinfo?ar_id=347035&business_type=100)）。
  现实城市还受地形、河流、历史与规划政策影响，不会完全照搬任何一种模式。
- **现代城市规划的用地组织**：商业服务业沿主干路与中心节点呈点状、条状分布，
  居住用地是面积最大的基底；工业用地成片向城市外围与货运走廊集中，有污染的工业
  布置在城市最小风频的上风侧或盛行风垂直方向、河流下游，并与居住区保持隔离；公共
  服务设施按生活圈分级、均衡布局。中国《城市居住区规划设计标准》GB 50180-2018
  将居住区分为十五分钟、十分钟、五分钟生活圈与居住街坊：幼儿园服务半径不宜大于
  300 m、小学不宜大于 500 m、初中不宜大于 1000 m，配套设施应按服务半径相对居中
  布置（[GB 50180-2018 条文](https://gf.cabr-fire.com/m/article-28024.htm)）。
- **绿地系统**：《城市绿地规划标准》GB/T 51346-2019 要求城区公园绿地与广场用地
  500 m 服务半径覆盖居住用地的比例大于 90%（新区 100%、旧城区 80%）；国家生态
  园林城市考核通常按 5000 m² 以上公园 500 m、2000–5000 m² 公园 300 m、历史文化
  街区 1000 m² 以上 300 m 分级，地方常概括为「300 米见绿、500 米见园」
  （[城市绿地规划标准条文说明](http://gf.cabr-fire.com/m/article-43720.htm)；
  [郑州市公园绿地三年建设规划](https://public.zhengzhou.gov.cn/attachment/%E9%83%91%E5%B7%9E%E5%B8%82%E2%80%9C300%E7%B1%B3%E8%A7%81%E7%BB%BF%E3%80%81500%E7%B1%B3%E8%A7%81%E5%9B%AD%E2%80%9D%E4%B8%89%E5%B9%B4%E5%BB%BA%E8%AE%BE%E8%A7%84%E5%88%92.pdf)）。

### 4.2 港城空间与港口城市用地

- **Anyport 模型（Bird 1963）**：以英国河口港为原型，港口城市经历设置（setting，
  港口与城市中心紧邻，仓储批发位于港口与城市之间）、扩张（expansion，工业革命后
  码头、船坞、仓库与铁路扩展，临港工业在下游深水区布局）、专业化（specialization，
  集装箱与大型船舶推动港区向下游/远离城市迁移，老港区岸线转为住宅、商业、滨水公园
  等城市用途）三个阶段；后续 Hoyle 等把它扩展为港口—城市界面模型（[El Mehdi
  Jebrane 论文综述](https://theses.hal.science/tel-05085524v1/file/THESE%20EL%20MEHDI%20JEBRANE%20ENCG.pdf)；
  [port-city interface 研究](https://thesis.eur.nl/pub/17556/MA-thesis-Daan-Veenboer-303826.pdf)）。
- **港产城功能分区**：港口城市通常按「港口作业区—临港产业区—仓储物流区—城市
  生活服务区」组织，明确港城边界并保持产城之间交通联系；岸线、港口作业区、后方
  仓储物流和疏港交通廊道需要统筹布局，居住和公共服务配套同步规划
  （[嘉兴港区总体规划](https://jxgq.jiaxing.gov.cn/art/2025/2/11/art_1229854190_5455388.html)；
  [北海铁山港临海工业区总体规划](http://www.beihai.gov.cn/xxgkbm/bhstsglhgyqglwyh/tzgg_24/P020260818606804952379.pdf)；
  [港口城市用地冲突研究](https://www.sciencedirect.com/science/article/abs/pii/S0964569126000657)）。
- **码头设施的一般构造**：常见港口由港池与防波堤/护岸围合，沿实际岸线布置顺岸码头
  或突堤/栈桥；码头前沿紧邻一条连续的码头前沿作业带（apron，用于装卸、临时堆存与
  车辆通行，小型泊位常 10–20 米宽），其后依次为中转仓库/堆棚、堆场与集疏运道路，
  再后方为仓储、临港工业和港区配套；突堤从岸线垂直或斜向伸入水域，根部与前沿作业带
  相连，泊位布置在突堤两侧。小型渔港通常为受防波堤保护的卸鱼码头加指状突堤，岸边
  配套鱼市场、冰鲜冷库、渔具仓库与修补场地
  （[FAO 小型渔港与码头设施](https://www.fao.org/4/v5270e/v5270e03.htm)；
  [CWPRS 港口规划技术备忘录](https://cwprs.gov.in/storage/pdf-uploads/Technical%20_Memorandum_Port_planning_CWPRS.pdf)；
  [JICA 港口规划与防波堤/突堤示例](https://openjicareport.jica.go.jp/pdf/10291698_02.pdf)）。
- **对小港口城镇的建模启示**：城市应紧邻受遮蔽的海湾/河口岸线选址；沿岸一线
  布置码头、仓储与渔业/物流用地（W），其后方布置临港工业（M），核心生活与服务
  区（R/C/U/G）向陆侧展开并与岸线保持步行可达；滨水岸线留出连续的公共绿地与
  开敞空间；对外主干路连接港口与腹地，港区作业道路与居住街道适度分离；码头
  前沿应贴合真实岸线连续布置，突堤须从岸线伸入水中并与前沿相接。

### 4.3 城市边缘区、城乡过渡与周边村庄

- **边缘区不是清晰边界而是渐变带**：城市边缘区、城乡结合部、城乡交界面与半城市化
  地区是城市向乡村过渡的动态地带，土地利用混杂交错，具有「似城非城」的过渡性
  （[半城市化现象及其研究重点](http://ir.igsnrr.ac.cn/bitstream/311030/7129/1/%e4%b8%ad%e5%9b%bd%e5%8d%8a%e5%9f%8e%e5%b8%82%e5%8c%96%e7%8e%b0%e8%b1%a1%e5%8f%8a%e5%85%b6%e7%a0%94%e7%a9%b6%e9%87%8d%e7%82%b9.pdf)；
  [中国城市边缘区空间结构特征及其发展](https://www.geog.com.cn/CN/article/downloadArticleFile.do?attachType=PDF&id=20637)）。
  距建成区越远，城市型用地越少、农用地越多；城市型用地沿交通干线与环城道路呈
  方向性、阶段性或飞地式渗入，近郊农业用地又常转为菜地、园艺、工业与居住填充
  （同上；[Peri-urban villages in Kunming](https://www.tandfonline.com/doi/full/10.1080/13602365.2022.2156911)）。
- **内部圈层与用地拼贴**：研究通常区分内缘区（城市型与农业、工业、居住激烈竞争）
  与外缘区（仍以乡村为主）或「城市—边缘—乡村」梯度；边缘区是农场、住宅、道路、
  空地、商铺、仓储与公共设施并存的马赛克，沿放射状公路出现带状发展与密度递减
  （[Suzhou urban-fringe-rural study](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0332934)；
  [Land Use Conflict in the Urban–Rural Interface](https://onlinelibrary.wiley.com/doi/10.1002/ldr.70398)）。
- **城乡交界面村庄**：周边村庄保留村落形态与部分农业活动，同时接受城市经济影响；
  近郊村庄常沿主要道路形成带状聚落，村庄内部由若干小地块与巷道组成，局部出现
  商业、仓储或小型工业，远处村庄则以低层居住与农田为主
  （[Kunming dual urban–rural villages](https://www.tandfonline.com/doi/full/10.1080/13602365.2022.2156911)；
  [徐州汉王村城乡交界面多功能演化](https://www.geog.com.cn/CN/10.11821/dlxb202610020)）。
- **对城市建模的启示**：建成区边缘应采用可渗透的过渡而非硬边界——外圈街块降低密度、
  穿插绿地/果园/空地，农田与自然绿地以不规则楔形深入边缘；周边农田中布置少量低层
  小村庄，优先沿放射状对外道路形成带状村落并用短巷连接，其余以散点村落分布在农田中。

### 4.4 滨海农田与海岸盐渍化梯度

- **近岸带通常不是普通农田**：滨海盐渍化与海水入侵风险总体随离海距离增加而下降，
  但受高程、地下水位、潮汐/风暴潮、排水与灌溉共同调节；近岸低地常为盐沼、滩涂、
  养殖塘、沙丘或荒地，农田集中在经过脱盐、排水或围垦的滨海平原与三角洲
  （[FAO 盐渍土管理指南](https://www.fao.org/4/i0035e/i0035e06j.pdf)；
  [Global impact of seawater intrusion on coastal agriculture](https://iopscience.iop.org/article/10.1088/1748-9326/ad9bcd)）。
- **离海距离的案例尺度**：山东莱州湾/渤海湾沿岸近海盐沼含盐量可达约 2%，向外依次为
  耐盐植物带与脱盐潮土（根层含盐量可降至 0.3% 以下）；台湾沿海盐分带约 3 km 以内以
  养殖与耐盐作物为主、3 km 以外才常规稻作；湄公河三角洲盐分影响可深入 40–50 km；
  韩国未围垦的海滩、沙丘与潮滩多不耕作，筑堤淋盐后才转为农田
  （[渤海湾北部盐碱地利用与改良](https://www.geog.com.cn/CN/article/downloadArticleFile.do?attachType=PDF&id=19851)；
  [Mekong Delta salinity intrusion](https://onlinelibrary.wiley.com/doi/full/10.1111/1477-9552.70042)）。
- **对城市建模的启示**：建模时不应禁止所有滨海农田（三角洲与围垦平原确实可以耕作），
  但应在海岸线内侧保留自然海岸带（盐沼/海滨绿地/防护林），并让农田概率随离海距离
  由 0 逐渐升高；淡湖岸不作为海盐影响处理。

### 4.5 乡村聚落规模、中心地与郊区/卫星城

- **聚落规模分布**：城市体系常用位序—规模律（Zipf：第 i 位聚落人口约等于首位人口除以 i，
  等价于帕累托分布）；把乡村纳入后的完整聚落体系通常呈高度偏斜的对数正态/Gibrat 分布，
  由聚落规模乘性增长产生，乡村与城市体系常在约 2,000 人处出现斜率变化
  （[Settlement Size Dynamics in History](https://shs.hal.science/halshs-01625477v1/file/2002-36.pdf)）。
  乡村聚落自身存在独立的位序—规模规律，曲线常因土地约束与中心地作用呈凸形；国内研究
  用位序累积规模模型拟合县域/村镇聚落体系，比简单城市位序—规模模型更稳健，并可用
  Zipf 指数判断集聚或分散（城市体系常 1<Zipf≤2，乡村与城乡体系常 0<Zipf≤1）
  （[A Reinterpretation of the Rank-Size Rule](https://grf.bgu.ac.il/index.php/GRF/article/view/63/59)；
  [县域村镇聚落体系研究](https://www.geog.com.cn/EN/article/downloadArticleFile.do?attachType=PDF&id=56063)；
  [Xilingol 牧区聚落体系演变](http://geoscien.neigae.ac.cn/EN/Y2018/V38/I3/410)）。
- **中心地与腹地**：中心地理论把聚落分为服务范围逐级嵌套的若干等级，中心地越大、服务
  半径与腹地越大；乡村聚落规模因而与周边人口密度、腹地承载力和到高等级中心的交通
  可达性相关，而非彼此独立的随机变量（[中心地理论综述](https://www.geog.com.cn/CN/article/downloadArticleFile.do?attachType=PDF&id=20637)）。
- **可达性与城乡连续体**：DEGURBA 用人口规模与密度划分城市/城镇/乡村，URCA 再用到
  不同规模中心的最短出行时间细分近郊与远郊，说明郊区身份是可及性函数而非行政标签
  （[Beyond urban and rural: form, accessibility, and interconnectivity](https://www.nature.com/articles/s42949-025-00304-x)）。
- **郊区化与卫星城生成**：郊区与卫星城并非逐点随机产生，而是人口与就业在核心—边缘
  间重新分配的结果。重力/空间交互模型用核心与外围的规模与距离解释通勤与人口迁移，
  产业与居住沿交通走廊外溢；在核心引力降低、外围次中心形成足够自身就业与服务引力
  后可出现相对独立的卫星城或次级聚落簇（[空间交互与城市增长模拟](https://journal.its.ac.id/index.php/jpr/article/download/4424/8016/26392)；
  [Simulation of suburban migration](https://austriaca.at/0xc1aa500e_0x00062021.pdf)；
  [KAKENHI 城市自组织与 Edge Cities 研究](https://kaken.nii.ac.jp/en/grant/KAKENHI-PROJECT-22530242/)）。
  基于主体（ABM）的郊区模型把住户/开发者/政府作为决策者，按交通可达性、地价、环境
  质量与政策/邻避反馈选择迁居与土地转换；细胞自动机（CA）则常与人口重分布和网络重力
  模型耦合模拟边缘增长（例如 CHALMS、STAU-Wien 等，见上列文献）。研究同时表明：若
  就业没有同步分散，边缘扩张容易变成沿交通走廊的低密度蔓延，而非均衡的多中心结构。
- **对城市建模的启示**：当前城市周边村庄的规模用独立对数正态随机抽样只适合作为占位；
  后续应改为基于文明层聚落人口、腹地承载力、中心地服务范围、交通可达性与农田/水源
  约束推导村庄规模与选址，并允许在对外交通廊道或次级中心处自然生成郊区与卫星城。
  可先做确定性/可复现的规则与空间交互（不引入难以审计的黑箱 LUTI）：先用现有
  `settlements.json` 的聚落人口、职能、腹地容量与距离/通行代价推导候选村庄等级和规模，
  再在城市演化阶段用重力/可达性与土地可用性分配新增人口；ABM 与细粒度地价/就业模型
  留作后续可选扩展。

### 4.6 山地河谷城市与沿河道路

- **河谷走廊确实引导城镇与路网**：山地河谷城市多沿狭窄平坦的河谷呈带状或组团状分布，
  建设用地沿河流主河道延伸；主干路常沿河道方向单侧或双侧布置，横向道路较少、依赖桥梁
  联系两岸，形成「轴向贯通、横向鱼骨」的骨架（[River valley urban network and morphology:
  Lanzhou](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0302686)；
  [适应山地中小城市特征的交通发展策略研究](https://www.chinautc.com/upload/fckeditor/022-%E9%80%82%E5%BA%94%E5%B1%B1%E5%9C%B0%E4%B8%AD%E5%B0%8F%E5%9F%8E%E5%B8%82%E7%89%B9%E5%BE%81%E7%9A%84%E4%BA%A4%E9%80%9A%E5%8F%91%E5%B1%95%E7%AD%96%E7%95%A5%E7%A0%94%E7%A9%B6.pdf)）。
- **但沿河不等于贴着水边**：道路工程通常把路线布设在不受洪水冲刷的**河流阶地**上，
  并在谷底、坡脚、山腰与山脊方案之间比较纵坡、土方、桥隧、洪水与地质灾害风险；谷底
  路线纵坡小、里程短，但受洪水、冲刷和狭窄谷地限制；宽谷、台地或弯曲河谷中，干道
  可能贴近河岸，也可能沿阶地或山腰离开河道，窄谷中则常由河流、道路、铁路共用有限
  谷底（[河谷线（科普中国）](https://www.kepuchina.cn/article/articleinfo?ar_id=237389&business_type=100&classify=0)；
  [公路路线设计地形分类资料](https://ghzrzyw.beijing.gov.cn/biaozhunguanli/bz/szjgdjt/202506/P020250610561757506985.pdf)）。
- **对城市建模的启示**：河谷城市的主干路宜把「沿谷轴」作为软约束而非硬规则：在
  河道两侧一定距离的阶地/缓坡带降低寻路代价，同时继续禁止或重罚直接沿河道与穿越
  深水/陡坡，保留桥梁跨河与横向联系；对外出口方向也应考虑谷地延伸方向，而不是仅按
  邻接聚落方位决定。

## 五、对城市建模的启示

1. 所有尺寸以米为单位保存为参数范围，按时代/文化模板登记；城市形态在千米级、街块在
   百米级、地块与建筑在十米级，三层不能共用同一个常数。
2. 人口推面积时使用模板密度（默认 50–200 人/公顷范围）与次线性标度提示，不要把
   100 人/公顷当作跨时代普适常数。
3. 街道宽度按等级给多档（过道、巷、次街、主街、广场），宽度差一到两个数量级是历史
   城市的常态。

## 参考资料

- [GB 50180-2018 城市居住区规划设计标准（条文）](https://gf.cabr-fire.com/m/article-28024.htm)
- [GB/T 51346-2019 城市绿地规划标准条文说明](http://gf.cabr-fire.com/m/article-43720.htm)
- [郑州市“300 米见绿、500 米见园”三年建设规划](https://public.zhengzhou.gov.cn/attachment/%E9%83%91%E5%B7%9E%E5%B8%82%E2%80%9C300%E7%B1%B3%E8%A7%81%E7%BB%BF%E3%80%81500%E7%B1%B3%E8%A7%81%E5%9B%AD%E2%80%9D%E4%B8%89%E5%B9%B4%E5%BB%BA%E8%AE%BE%E8%A7%84%E5%88%92.pdf)
- [Bird Anyport 模型与港口城市演变综述](https://theses.hal.science/tel-05085524v1/file/THESE%20EL%20MEHDI%20JEBRANE%20ENCG.pdf)
- [港口城市用地冲突研究](https://www.sciencedirect.com/science/article/abs/pii/S0964569126000657)
- [FAO：Construction and Maintenance of Artisanal Fishing Harbours and Village Landings](https://www.fao.org/4/v5270e/v5270e03.htm)
- [CWPRS：Technical Memorandum on Port Planning](https://cwprs.gov.in/storage/pdf-uploads/Technical%20_Memorandum_Port_planning_CWPRS.pdf)
- [JICA：Port layout / jetty and breakwater plan](https://openjicareport.jica.go.jp/pdf/10291698_02.pdf)
- [嘉兴港区总体规划修编简介](https://jxgq.jiaxing.gov.cn/art/2025/2/11/art_1229854190_5455388.html)

- [How Big Is a City Block? Sizes Compared Across 12 Cities](https://www.arch2o.com/city-block-size/)
- [City block — Wikipedia](https://en.wikipedia.org/wiki/City_block)
- [Town Planning Past and Present（archive.org 全文）](https://archive.org/download/townplanningpast00triguoft/townplanningpast00triguoft.pdf)
- [都灵理工大学历史地块研究](https://webthesis.biblio.polito.it/secure/24015/1/tesi.pdf)
- [Boerefijn（2010）中世纪新城布局论文](https://pure.uva.nl/ws/files/994540/75671_thesis.pdf)
- [Brill 期刊：中世纪欧洲城市人口—面积回归](https://brill.com/downloadpdf/view/journals/rdj/6/1/article-p1_3.pdf)
- [Cesaretti 等（2016）PLoS ONE](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0162678)
- [科普中国·唐长安城](https://www.kepuchina.cn/wiki/ct/201903/t20190323_1029448.shtml)
- [NTNU 唐长安实测数据表](http://api.lib.ntnu.edu.tw:8080/server/api/core/bitstreams/3a5bcd8c-8de4-45f2-9161-46d422cbe46a/content)
- [京都大学长安里坊研究](https://repository.kulib.kyoto-u.ac.jp/dspace/bitstream/2433/259639/1/traverse_16_60.pdf)
- [大马士革城市形态研究（J-STAGE）](https://www.jstage.jst.go.jp/article/aija/65/533/65_KJ00004225818/_pdf)
- [Tlemcen 伊斯兰城市形态论文](https://theses.hal.science/tel-04514540v1/file/BATITA_Iman2.pdf)
- [韩国城市空间伊斯兰典型性研究](https://kci.go.kr/kciportal/landing/article.kci?arti_id=ART001320961)
- [半城市化现象及其研究重点（IGSNRR PDF）](http://ir.igsnrr.ac.cn/bitstream/311030/7129/1/%e4%b8%ad%e5%9b%bd%e5%8d%8a%e5%9f%8e%e5%b8%82%e5%8c%96%e7%8e%b0%e8%b1%a1%e5%8f%8a%e5%85%b6%e7%a0%94%e7%a9%b6%e9%87%8d%e7%82%b9.pdf)
- [中国城市边缘区空间结构特征及其发展（地理学报）](https://www.geog.com.cn/CN/article/downloadArticleFile.do?attachType=PDF&id=20637)
- [Peri-urban villages in Kunming, Southwest China](https://www.tandfonline.com/doi/full/10.1080/13602365.2022.2156911)
- [Spatial structure evolution and ecosystem service relationship changes in urban-fringe-rural areas of megacities: Suzhou](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0332934)
- [Land Use Conflict in the Urban–Rural Interface](https://onlinelibrary.wiley.com/doi/10.1002/ldr.70398)
- [非对称作用下城乡交界面乡村多功能演化过程与空间响应——徐州市汉王村](https://www.geog.com.cn/CN/10.11821/dlxb202610020)
- [Settlement Size Dynamics in History（HAL）](https://shs.hal.science/halshs-01625477v1/file/2002-36.pdf)
- [A Reinterpretation of the Rank-Size Rule: Examples From England and the Land of Israel](https://grf.bgu.ac.il/index.php/GRF/article/view/63/59)
- [县域村镇聚落体系规模分布研究（地理学报 PDF）](https://www.geog.com.cn/EN/article/downloadArticleFile.do?attachType=PDF&id=56063)
- [Xilingol 牧区聚落体系演变与机制](http://geoscien.neigae.ac.cn/EN/Y2018/V38/I3/410)
- [Beyond urban and rural: exploring form, accessibility, and interconnectivity in global urban classifications（npj Urban Sustainability）](https://www.nature.com/articles/s42949-025-00304-x)
- [Spatial Interaction Analysis Based on Urban Growth Simulation in South Gresik District](https://journal.its.ac.id/index.php/jpr/article/download/4424/8016/26392)
- [Simulation of suburban migration](https://austriaca.at/0xc1aa500e_0x00062021.pdf)
- [KAKENHI：城市形成过程的经济地理复杂系统模型与计算机模拟](https://kaken.nii.ac.jp/en/grant/KAKENHI-PROJECT-22530242/)
- [River valley urban network and morphology: A study on the urban morphology evolution of Lanzhou](https://journals.plos.org/plosone/article?id=10.1371/journal.pone.0302686)
- [适应山地中小城市特征的交通发展策略研究](https://www.chinautc.com/upload/fckeditor/022-%E9%80%82%E5%BA%94%E5%B1%B1%E5%9C%B0%E4%B8%AD%E5%B0%8F%E5%9F%8E%E5%B8%82%E7%89%B9%E5%BE%81%E7%9A%84%E4%BA%A4%E9%80%9A%E5%8F%91%E5%B1%95%E7%AD%96%E7%95%A5%E7%A0%94%E7%A9%B6.pdf)
- [河谷线（科普中国）](https://www.kepuchina.cn/article/articleinfo?ar_id=237389&business_type=100&classify=0)
- [FAO：Management of salt-affected soils](https://www.fao.org/4/i0035e/i0035e06j.pdf)
- [Global impact of seawater intrusion on coastal agriculture](https://iopscience.iop.org/article/10.1088/1748-9326/ad9bcd)
- [渤海湾北部盐碱地的利用与改良的研究（地理学报）](https://www.geog.com.cn/CN/article/downloadArticleFile.do?attachType=PDF&id=19851)
- [Rising Tides, Falling Harvests: Salinity Intrusion on Paddy Production in Vietnam's Mekong Delta](https://onlinelibrary.wiley.com/doi/full/10.1111/1477-9552.70042)
