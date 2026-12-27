# 第十四波审计 · 多端创作流程

> 2026 年 12 月 27 日。基线为前端验收版（提交 `754ca32c`），Git 文件树为 `36d597d815b00a912ce38533278ec321e1a4f37d`。
> 本轮核对能力清单、生成矩阵、命令行指南和地图工作流共四份文档。覆盖原有 21 行、静态限制与共享实现清单，按操作补充五行。没有执行发布前全量审计。
> 两个严格引用范围均无未知符号，机械基线检查了 1,779 个文件的文档路径和 273 个 Markdown 文件，新增本快照后复检 274 个 Markdown 文件。一个问题仍需归因。

## 按用户操作核对

下表记录本轮样本与限制。持续维护的功能状态见[多端能力矩阵](../pipelines/frontend/static-capability-matrix.md)。本机网页指连接本机服务的界面，不能由服务端有接口推断网页有按钮。

| 操作 | 静态站自建世界 | 静态站已发布世界 | 本机网页 | CLI |
|---|---|---|---|---|
| 创建、编辑和构建 | 模板可保存。地球高度图示例以种子 42、1,500 格完成五层构建。基础参数可改，须重建。 | 原世界只读，可另建世界。 | 可创建、检查设定、改参数和运行任务，受参照世界权限约束。 | init、validate 和 build 可分别执行。 |
| 导入 | 同一幅 512 × 256 灰阶图以灰度 PNG 保存可读，RGB PNG 被拒绝。 | 无法替换发布底图。 | 新建页受同样的文件限制。概览的导入入口还要求没有地图且可写。 | init 可用高度图，另有 climate import-elevation。 |
| 查看 | 地球示例完成后直接打开地图失败。恢复到空浏览器环境后两种投影都失败。 | demo 平面图可打开，实验台可见。城市取决于导出目录。 | demo 平面图可打开，城市目录为空。 | 可制图，无交互地图。 |
| 试算和采纳 | 可使用已构建输入或未构建的原始高程，前提是能进入实验台。 | demo 快速气候用 20 万格完成一次试算，界面报告 47 秒。保存并换浏览器环境恢复后可见该记录。 | 可采纳气候到正式结果或分支。 | 可管理分支和采纳 EPS 年度数据。 |
| 导出 | 有区域高程下载和浏览器备份。 | 可带走浏览器附加资料，不能将发布底图随包带走。 | 可下载完整世界快照。网页均缺少全球彩色图批量导出。 | 实测地形、年均温、降水和柯本分类均输出 1024 × 512 像素的 PNG。 |
| 恢复 | 恢复地球示例后再导出，29 个成员中 28 个哈希相同，仅外层 world.yaml 的创建及修改时间变化。 | demo 的试算包在独立环境下重新关联到同名世界。 | 世界数据页只合并同一世界的浏览器附加资料。 | 从模板包提取创建快照后恢复，再导出完整快照并恢复到另一个目录，五个文件内容一致。 |

## 发现与处置

位置按审计前基线记录。路径前缀 F 表示 frontend/src，P 表示 src/dreamulator，M 表示 docs/design/pipelines/frontend/static-capability-matrix.md。

| 编号 | 范围 | 类型 | 位置（文档与代码证据） | 当前事实与证据 | 处置 | 验证 |
|---|---|---|---|---|---|---|
| 14.1 | 自建地图 | 阻断 | M:26，F/api/staticClient.ts:1116，F/viewers/map/usePlanetViewState.ts:493，F/viewers/map/plateMotion.ts:23 | 高度图世界的板块文件是 `{"plates":[]}`。自建读取路径把对象当数组迭代，抛出 `plates is not iterable`。发布路径兼容两种格式。应共用解析，并对新建与恢复后的两种投影做回归。 | planned | 直接打开和恢复后打开均复现。 |
| 14.2 | 导入与气候 | 数值 | M:23，P/map/fast_climate.py:160，F/climate-core/orogenOcean.ts:9 | 512 × 256 的南北线性灰阶图在快速气候海洋输入校验时报错。相同种子与网格的地球示例通过。尚不能推断触发条件，需分别检查网格、海陆比例与逐月输入。 | OPEN | 导入保存成功，恢复后构建取得报错堆栈。 |
| 14.3 | 首次构建 | 中断 | M:23，F/components/world/BrowserWorldBuildPanel.tsx:68，F/projects/runBrowserWorldBuild.ts:38 | 组件卸载会取消计算，仅完整结果写入存储。应在离开页面前说明后果。 | planned | 检查启动、卸载和保存路径。 |
| 14.4 | 快速气候与 EPS | 权限 | M:24、M:60，F/pages/MapWorkbenchRoute.tsx:101，F/components/map/MapTemperatureTrial.tsx:215，F/api/staticClient.ts:508 | 两端地图均提供 EPS。独立预览页另有开发限制。保存本地试算、导出断点与采纳正式结果不同。 | fixed | 两端打开实验台，静态端完成快速试算并恢复。未跑 EPS 积分。 |
| 14.5 | 备份与校验 | 格式 | M:21，F/projects/worldDataArchive.ts:63，F/components/world/useWorldImport.ts:13，P/world_snapshot.py:127 | 本机重打包的快照首项为 PAX 扩展头，浏览器拒绝该条目。浏览器 TAR、创建快照和完整快照应分别说明。 | fixed | 双向交换样本。修正能力描述，未改变格式。 |
| 14.6 | 导图 | 输出 | docs/usage/cli.md:598，P/cli_export.py:401，F/viewers/map/climateDownscale.ts:154 | 同色标不能保证逐像素相同。命令行按网格索引取值，网页可按高程订正。 | fixed | 核对两种取样并导出四图。 |
| 14.7 | 地图素材 | 缺入口 | M:37，F/viewers/packs/SavedRegionView.tsx:145，P/cli_export.py:286 | 网页区域高程导出不能代替整球彩色图及透明叠层。 | planned | 核对下载入口和命令。 |
| 14.8 | 世界数据与实验 | 权限 | M:22、M:34、M:37、M:38，F/api/staticClient.ts:358，F/pages/PackViewerPage.tsx:182，F/pages/CivMapEditorPage.tsx:64，P/cli.py:295 | 副本受模板限制。本机可检查已有区域包，命令行没有领土编辑器。板块推断只有命令行入口。 | fixed | 核对路由、命令注册、模板和权限测试。 |
| 14.9 | 示例街区 | 数据 | M:39，scripts/release/export_static.py:1020，P/city/catalog.py:98 | 已缓存的静态目录有两个城市。独立执行城市导出与本机 API 均返回空目录。本地预览不进入正式目录。 | planned | 发布候选必须重新导出后检查链接。 |

## 复核与覆盖范围

- 运行 `uv run python scripts/dev/verify_contracts.py`。按清单检查组件、接口、静态委托与测试引用。矩阵由 `uv run python scripts/dev/check_capability_matrix.py --update` 生成。
- Python 使用 `uv run pytest -n 0` 定向运行创建、升级、快照、参数、分支、任务、气候试算、城市、区域导出与静态导出等 13 个测试文件，共收集 193 项，执行成功。前端运行清单列出的 47 个测试文件，255 项通过，1 项跳过。
- 浏览器在本机静态开发模式和本机 API 模式走查。开发服务沿用启动时的版本标识，静态数据复用本地导出，另在空目录中复核城市目录。浏览器恢复使用全新的 Chrome 上下文，未模拟跨版本升级。截图、错误堆栈、归档哈希与导出样本在本机 `exports/audit-58/`，不随文档发布。
- 命令行使用 `dreamulator map layers demo -p satellite_demo --grid 1024x512 -l terrain,temperature,precipitation,koppen`。快照使用 `snapshot export` 和 `snapshot restore`，每次写入独立目录。
- 对照了天球、细化、地形水文、迁徙、聚落、叙述和 Minecraft 的代码入口及静态依赖。没有发布新站、重建正式城市、运行板块推断、重新训练模型或实测所有设备。本次结果不能替代正式发布包、真机与网络验收。
