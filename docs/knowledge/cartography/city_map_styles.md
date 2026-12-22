# 城市地图图式、标准与常见软件风格

> 城市平面图制图（`dreamulator city render` 的 `--style` 预设）的标准依据与常见软件
> 风格参考。真实城市形态与尺寸见
> [urban_morphology.md](../sociology/urban_morphology.md)，程序化生成方法见
> [city_generation.md](city_generation.md)。

## 一、中国相关标准

### 1.1《城市规划制图标准》CJJ/T 97-2003

适用于城市总体规划、分区规划，详细规划可参照使用。标准要求城市规划图均应标绘图例，
图例由图形（线条或色块）与文字组成；单色图例用线条、图形和文字，多色图例用色块、
图形和文字；图例应绘在图纸下方或下方的一侧。彩色用地图例按《城市用地分类与规划建设
用地标准》GBJ 137 的十类用地给出主色，中类、小类在大类主色调内选色
（[CJJ/T 97-2003 条文摘录](http://www.zhulouren.com/131751.html)；
[大连理工大学基建处转载](https://jjc.dlut.edu.cn/info/1039/1130.htm)）：

| 代号 | 颜色配方 | 颜色名称 | 用地类别 |
|---|---|---|---|
| R | Y100 M10 | 中铬黄 | 居住用地 |
| C | Y80 M100 | 大红 | 公共设施用地 |
| M | Y100 M60 C20 BL35 | 熟褐 | 工业用地 |
| W | M100 C80 | 紫 | 仓储用地 |
| T | BL40 | 中灰 | 对外交通用地 |
| S | Y0 M0 C0 BL0 | 白 | 道路广场用地 |
| U | Y60 M70 C30 | 赭石 | 市政设施用地 |
| G | Y40 C40 | 中草绿 | 绿地 |
| D | C50 M10 Y40 BL30 | 草绿 | 特殊用地 |
| E | Y30 C10 C20 | 淡绿 | 其他用地 |

检索到的条文摘录未给出道路等级（快速路、主干路、次干路、支路）与水系的专门色彩/线型
规定；道路广场用地在上述用地图例中为白色。完整规定应以标准原文第 3.2 节与表 3.1.4、
表 3.2.2 为准。

### 1.2《国家基本比例尺地图图式 第 1 部分：1:500 1:1000 1:2000 地形图图式》
GB/T 20257.1-2017

现行标准（2017-10-14 发布，2018-05-01 实施）规定相应比例尺地形图的地物、地貌要素符号、
注记和图廓整饰。符号分为定位基础、水系、居民地及设施、交通、管线、境界、地貌、植被与
土质、注记等类别（[标准页面](https://ebook.chinabuilding.com.cn/zbooklib/bookpdf/probation?SiteID=1&bookID=124791)；
[全国标准信息公共服务平台条目](https://openstd.samr.gov.cn/bzgk/std/newGbInfo?hcno=424BF824F12B1304C2A1A4828F0DBBE0)）。
按执行该标准的技术资料，我国大比例尺地形图传统采用四色印刷：黑色表示居民地、道路、
管线等人工物体，蓝色表示水系，棕色表示地貌与土质，绿色表示植被；居民地建筑需准确表示
外围轮廓，道路区分主干道、次干道、支线，公路与其他双线道路按实宽依比例尺表示；图面上
宽度小于 0.5 mm 的河流宜用单线表示。标准第 3.7 节规定地形图颜色，具体色值需查原文
附录。

### 1.3 用地分类与配色

《城市用地分类与规划建设用地标准》GB 50137-2011 使用 R/C/M/W/S/U/G 等旧分类代码，
《国土空间调查、规划、用途管制用地用海分类指南》（2023）使用 07 居住用地、12 交通运输
用地、14 绿地与开敞空间用地、17 陆地水域等新分类。两部文件统一的是分类代码与名称，
**并不规定全国唯一的 RGB 色值**；各省市在附录或图则中给出推荐配色，常见范围包括：

| 地类 | 常见 RGB | 来源说明 |
|---|---|---|
| 城镇居住用地 0701 / 旧 R 类 | 255,255,45 或 255,255,0 | 广西、贵州、江苏等多地图则 |
| 农村居住用地 0702 | 255,211,128 | 江苏图则 |
| 交通运输用地 12 / 旧 S 类 | 183,183,183 | 多地图则 |
| 城镇村道路用地 1207 | 163,163,163 | 2023 指南地方配色表 |
| 公园绿地 1401 / 旧 G 类 | 0,255,0 或 122,193,27 | 2023 指南/天津图则 |
| 陆地水域 17 / 旧 E1 类 | 51,142,192 或 73,192,235 | 多地图则 |

这些数值来自地方公开图则的附表（例如
[南宁市图则配色表](https://zrzyj.nanning.gov.cn/zwgk_57/tzgg/gggs/P020250708580037771993.pdf)、
[天津市图则配色表](https://ghhzrzy.tj.gov.cn/zwgk_143/zcwj/jjzcwj/202307/W020230711371142492861.pdf)），
是常见实践而非国家标准强制色值。

## 二、常见地图软件风格

### 2.1 OpenStreetMap Carto（标准瓦片风格）

- 居住区面 `#e0dfdf`，居住区边线 `#b9b9b9`，农田 `#eef0d5`；
- 道路填充多为白色 `#ffffff`，住宅/服务道路路缘 `#bbbbbb`，三级道路路缘 `#8f8f8f`；
- 水体、公园、工业区等用浅蓝、浅绿、淡紫区分
  （[roads.mss](https://github.com/gravitystorm/openstreetmap-carto/blob/master/style/roads.mss)、
  [landcover.mss](https://salsa.debian.org/debian-gis-team/openstreetmap-carto/-/blob/ad1be6d679cf9659c02fd4e26394b6c1c69fc6fc/landcover.mss)）。
- 视觉特点：土地类别颜色最丰富、道路层级靠路缘颜色区分，地图信息密集。

### 2.2 Mapbox Streets（Mapbox Studio 变量）

- 陆地 `#E8E0D8`，水体 `#73B6E6`，建筑由陆地色压暗 8%；
- 道路填充多为白色，主干道/普通道路路缘分别用 `#333333`、`#666666`；
- 公园/林地等以 25% 左右透明度的浅绿叠加
  （[Mapbox Streets 变量文件](https://raw.giteeusercontent.com/mirrors_mapbox/mapbox-studio-streets.tm2/raw/master/vars.mss)）。
- 视觉特点：低视觉层级，浅色底图、白路网配深色路缘，适合叠加专题数据。

### 2.3 中国常见电子地图浅色风格

常见中国电子地图（高德、百度、天地图等）的浅色路网风格有共同约定：浅米白/浅灰陆地
背景，白色道路加灰色路缘，主干道用暖黄或浅橙色并加深色路缘，水体为明亮浅蓝，
公园绿地为浅绿，建筑为浅灰或暖灰；地名采用中文无衬线字体。本次检索未取得各厂商公开的
权威色值表，以上为通用做法概括；具体配色属于各厂商私有设计规范。

## 三、与本库城市图样式预设的对应

| `--style` | 依据与用法 |
|---|---|
| `zh_plan`（默认） | 中国城市规划图版式：CJJ/T 97-2003 用地区色（居住黄、公共红、道路广场白、绿地绿）+ carto 纸底/墨色系；右侧图例与图幅信息栏 |
| `zh_topo` | 同 `zh_plan` 色系；山体阴影改为独立 `--hillshade` 选项、默认关闭。参考的官方详细规划图（内江、岱山老城）以纸白/浅色平底突出用地与路网，山体阴影通常只在山区城市地形分析或需要看起伏时作为浅色可选底图，不随默认城市图叠加 |
| `zh_street` | 中国电子地图浅色路网风格：米白底、白色普通道路与暖黄主干道、浅蓝水系、暖灰建筑、浅绿绿地 |
| `osm` | OpenStreetMap Carto 色系：灰色居住区、白色道路与分级路缘、浅蓝水体、浅绿绿地 |

## 参考资料

- [CJJ/T 97-2003 条文摘录](http://www.zhulouren.com/131751.html)
- [大连理工大学基建处：城市规划制图标准](https://jjc.dlut.edu.cn/info/1039/1130.htm)
- [GB/T 20257.1-2017 标准页面](https://ebook.chinabuilding.com.cn/zbooklib/bookpdf/probation?SiteID=1&bookID=124791)
- [全国标准信息公共服务平台 GB/T 20257.1-2017](https://openstd.samr.gov.cn/bzgk/std/newGbInfo?hcno=424BF824F12B1304C2A1A4828F0DBBE0)
- [南宁市国土空间规划图则配色表](https://zrzyj.nanning.gov.cn/zwgk_57/tzgg/gggs/P020250708580037771993.pdf)
- [天津市规划图则配色表](https://ghhzrzy.tj.gov.cn/zwgk_143/zcwj/jjzcwj/202307/W020230711371142492861.pdf)
- [OpenStreetMap Carto roads.mss](https://github.com/gravitystorm/openstreetmap-carto/blob/master/style/roads.mss)
- [OpenStreetMap Carto landcover.mss](https://salsa.debian.org/debian-gis-team/openstreetmap-carto/-/blob/ad1be6d679cf9659c02fd4e26394b6c1c69fc6fc/landcover.mss)
- [Mapbox Streets 变量文件](https://raw.giteeusercontent.com/mirrors_mapbox/mapbox-studio-streets.tm2/raw/master/vars.mss)
