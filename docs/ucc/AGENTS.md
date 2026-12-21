# 统一气候描述（UCC）文档目录

跨世界统一气候分类的单一主题目录。UCC 用「连续描述量 → 版本化分类 profile」两层
结构替代「给每个地点贴一个 Köppen 式字母码」，目标是让用户在任意世界的地图上读到
一致、可解释的气候描述。2026-09-24 文档收拢：原本分散在 `knowledge/climatology/` 与
`design/proposals/` 的 UCC 文档
统一迁入本目录。

## 文档列表

### 根目录

- `specification.md` — **主文档（规格书）**：为什么不以 Köppen 为统一标准、时间基准
  契约、连续描述量（t_*/p_*/ai/deficit/concentration + 五种部分有效状态）、Hamon-1961
  参考需求模型声明与有效域（冻结线规则）、分类 profile（v1 冻结基线；当前导出
  profile 为 v2，含季节性后缀、热侧域门与双基准 p_total）、L2 实验冻结依据、范围限制、canonical
  合成序列反例对、迁移语义演练表。
- `climate-input.sample.yaml` — 世界气候声明的注释样例（作者输入面
  `layers/climate/input/climate.yaml` 的模板；climate_state 判定线索与
  递减率声明值参考）。
- `design-anchors.md` — 2026-09-14 设计提案的保留部分：设计原则（物理第一性 /
  方案与档案分离 / 时间序列优先 / 可扩展性）、锚点体系（溶剂相窗 θ、能量-水分 AI、
  世界统计分位数、周期性、环流体制、锁定行星空间、海拔气压）——**UCC v2 候选轴的
  设计基础**、已否证方向（防重试）、混合溶剂世界附录（草案七转正的物性参照）。

### `examples/` — worked examples（真实数据例证；手写/生成分离）

每个世界两个文件（2026-10-04 重构）：**`<world>.md` = 手写解读**（世界图景、
数据认知地位、UCC 视角的发现、读表指南——可随时手改）；**`<world>-data.md`
= 生成数据表**（provenance 头 + 全局分布/站点/极值/覆盖检查，脚本再生、
勿手改）。生成脚本只写 `-data.md`，绝不触碰手写文件。演示世界同样只有一个生成
数据表 `demo-data.md` 由脚本在构建之后生成；`demo.md` 是手写夹具与维护说明。

| 世界 | 手写解读 | 数据表（生成） | 数据源 | 生成脚本 |
|---|---|---|---|---|
| Earth（观测） | `earth.md` | `earth-data.md` | NCEP/GPCP/Beck | `scripts/climate/ucc_examples_earth.py` |
| Mars | `mars.md` | `mars-data.md` | MOLA + MCD v6.1（L4） | `scripts/solar/ucc_examples_solar.py --planet mars` |
| Moon | `moon.md` | `moon-data.md` | LDEM + Diviner GCP（观测态例外） | `--planet moon` |
| Venus | `venus.md` | `venus-data.md` | Magellan + VCD v2.3（L4） | `--planet venus` |
| Titan | `titan.md` | `titan-data.md` | TAM 水文 run（L4，CC-BY） | `--planet titan` |
| 演示世界（架空世界，无叙事） | `demo.md`（手写解读） | `demo-data.md`（脚本生成） | 根世界构建；有冻结气候分支时用 `--map-dir` 指定 | `scripts/climate/ucc_examples_demo.py` |

前五个是 `earth` root 的额外 planet_ids（现实世界数据锚，永不 build）；演示世界的
两个例证文件是架空世界侧的迁移语义夹具：`demo.md` 手写夹具目的与维护说明，
`demo-data.md` 在 `uv run dreamulator build demo` 之后由
`scripts/climate/ucc_examples_demo.py` 生成、勿手改。

### `research/` — 评审与研究记录

- `ucc-review-2026-09-17.md` — 专项评审与重设计正文（描述量 + 版本化 profile 路线的
  裁决依据；UCC-01 四步路线的源头）。
- `ucc-l2-classify-2026-09-20.md` — L2 分类候选比较实验（profile v0/v1 冻结依据）。
- `ucc-body-climate-taxonomy-2026-09-21.md` — 天体气候划分文献调研（806 行，~85 条
  文献带核实等级；v2 候选轴的证据分级来源）。
- `ucc-time-basis-duality-2026-09-21.md` — 时间基准二元性裁决（二元性在阈值语义与
  用途，不在时间基准；物理家族 profile 而非 per-body）。
- `ucc-beyond-koppen-geiger-2026-09-27.md` — 「Beyond Köppen-Geiger」三部曲（Pasta
  Bioclimate System，实践者灰色文献）与 UCC 的逐维对照分析：借鉴 9 项（雨热相位
  GrS 先例 + 失败替代清单、光照 regime 词汇、热侧 45→60 °C 曲线、短年行星教训 =
  本地窗口契约外部印证等）/ 存档 5 / 忽略 1；参考文献已合入 taxonomy §5 第 5 类。
  **§4.5（2026-11-04 补）**：PBS 已有第二个实现（web-exoplasim 的 95 陆地 + 9 海洋分区，
  对齐 koppenpasta 2.2.0），于是从灰色文献变成可测对象。它的累计口径把 PBS 切成两半——
  水分轴 Ar 是比值因而年长稳健（与 UCC 同路），热量轴 GDD/GInt 是绝对累计因而不稳健；
  在演示世界上事先预测并验证了真热带外扩到约 40°，而「苔原误蔓延」不成立（热带贴着
  20 度日上限，所以 GDD 不足压缩的是温带带宽）。Köppen 与 PBS 在同一世界朝**相反方向**
  失效，修法互相矛盾，所以不存在统一的按年长缩放补丁——这条直接支撑
  `design-anchors.md` §3.4.1 的生长季双量设计。**§3 第 15 条（2026-11-06 补）**：
  PBS 的 E 群 extraseasonal（霜冻与酷热同年共现、一年两个生长季）存档为 v2
  生长季结构量候选（每当地年生长窗口数/中断计数）——它照出生长季月份数是求和量、
  分不出双季结构；区码不借鉴（EG 与既有域门重叠、整群接入撞并列双产品红线）。

## 实现入口

| 实现 | 位置 |
|---|---|
| 描述量 + 分类 profile | `src/dreamulator/map/ucc.py`（`compute_descriptors()` / `classify_v2()`；`classify_v1()` / `classify_v0()` 保留可复现） |
| 导出格式 | `src/dreamulator/map/export.py` → `maps/<planet_id>/climate_yearly.msgpack` |
| 一条命令重生成全部 | `scripts/climate/ucc_pipeline.py`（全部 yearly + 例证 + 新鲜度审计；`--plan` 只列动作，`--only fixtures,demo` 等可分域） |
| 时间约定 | `src/dreamulator/result_contract.py`（`REFERENCE_MONTH_DAYS` / `result_metadata()`） |
| 前端呈现 | `frontend/src/components/map/MapCellInspector.tsx`（气候描述区，「实验功能」开关门控） |
| 管线技术参考 | `docs/design/pipelines/climate/climate-pipeline.md`（climate_yearly.msgpack 一节） |

## 状态与路线

UCC-01（描述量 + L0/L1 测试 + climate_yearly 浏览 + L2 比较 + profile v0/v1 冻结 +
知识文档 + 前端染色简码 + earth 观测派生 + 太阳系四天体 + 演示世界迁移夹具）**全线完成**。
**v2-α 已冻结（2026-10-04，`classify_v2` 为当前导出 profile）**：季节性后缀字母
（形态 m/d + 相位 h/o，L2 消融证据 65.7% 压缩 + Köppen 恢复 98.7%/61%）、热侧
域门 35 °C（Venus 翻 `An`）、显示字母表重构（A/C/D/E 同向 Köppen、B 永久留白、
修饰语 l/g）、p_total 双基准收口（`p_total_ref365_mm`）。
**轴 F + 轴 B 已落地**：世界级气候态声明 `climate_state`
（temperate/runaway_greenhouse/thin_co2_cold/methane_hydrology/airless，文件元数据
层 + 前端声明块显示，不进 cell 码）与高地区域 `-H`（海平面还原带改变 = 海拔
成因；声明递减率 Earth 6.5/Venus 8.0/Mars 2.5/Titan 1.38，无大气不适用）；
简码用区域语法（连字符分隔、大写头区域，解析器 `parse_ucc_code`）；
两个写入端共用 `ucc.yearly_cell_arrays()`，引擎世界可用
`scripts/climate/regen_climate_yearly.py` 免重建重导出。
v2 其余候选（登记不排期）：跨溶剂广义 AI（轴 C）、光照 regime（轴 D）、
**生长季双量**（§3.4.1：份额进类码保可比、绝对时长作描述量随 `time_basis` 声明，
由 PBS 在短年世界的失效反向确立）、**生长季结构量**（§3.4.1：每当地年生长窗口数/
中断计数，E 群极端双季为判别用例，是否进类码待高倾角合成例冻结实验）等——轴设计
的物理基础见 `design-anchors.md` §3。

## 写作原则

沿用 `docs/design/AGENTS.md` 的设计决策硬门槛（物理第一性 / 地球真实参考 / 业界成熟
方案三者至少其一）与 `docs/knowledge/AGENTS.md` 的知识积累准则（必须附参考来源、
严禁幻觉）。本目录文档只写当前设定，不写历史（历史由 git 管理）。
