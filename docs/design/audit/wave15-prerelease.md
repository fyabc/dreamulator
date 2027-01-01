# 第十五波　准发布综合检查

> 检查日期为 2027 年 1 月 1 日，基线为 main 的 `be8f2913`，记录分支为 `audit/prerelease-jan`。第一阶段只记录结果。下表有六组待处理项和一项待裁决问题。
>
> 公开 Markdown 清单共 257 份。设计文档包括 pipelines 34 份、proposals 46 份、设计目录根部 11 份。usage 有 16 份，knowledge 有 97 份，worldbuilding 有 7 份，ucc 有 21 份，packages 有 17 份，项目技能有 5 份，仓库及脚本自述有 3 份。另核对中英文帮助与教程。历史审计和归档只查链接。
>
> 机械检查覆盖全量范围。管线和用法的严格引用无未知符号。提案有 38 条咨询提示，其他非严格范围有 61 条，不据此判错。语义复核聚焦用户入口、版本、网格、备份、静态分发及 30 行能力矩阵。未逐句重验学科知识和全部外部资料，未把第一阶段作为发版批准。

## 发现

| 编号 | 范围 | 类型 | 位置（文档与代码证据） | 当前事实与证据 | 处置 | 验证 |
|---|---|---|---|---|---|---|
| 15.1 | 发布数据 | 发布前提 | `.github/workflows/deploy-pages.yml:44`、`scripts/release/featured_windows.py:161`、`src/dreamulator/map/terrain_pyramid.py:125` 和 `scripts/release/publish_world_data.py:130` | 现有四城资产的地形与气候元数据摘要未通过精选包校验。两城试验副本可单独打包导出，但不满足正式构建来源检查。 | planned。用锁定版本重建，保持校验和回滚包。 | 在干净检出的输入上解包，按发布模式导出并检查每个城市窗口。 |
| 15.2 | 文档接口 | 测试契约 | `tests/test_api/test_world_documents.py:150`、`src/dreamulator/api_routes/worlds.py:1124` 和 `frontend/src/components/world/designNotes.ts:5` | 接口和设计笔记已使用正文存在标记，断言还只允许七个字段。 | planned。核对标记含义并继续检查正文未返回。 | 单跑该文件时十项通过，一项失败。 |
| 15.3 | 浏览器网格 | 数值与用语 | `README.md:41`、`README.md:195`、`README.zh-CN.md:41`、`README.zh-CN.md:193`、`docs/usage/getting-started.md:261`、`docs/usage/map-workflow.md:680`、同文第 705 行、`docs/design/pipelines/frontend/browser-playground.md:114` 和 `src/dreamulator/world_creation.json:7` | 说明仍称默认或最多 20 万格。标准档为 153,600 格，精细档为 221,184 格。基础教程使用 55,296 格。 | planned。按创建入口区分默认值和上限。 | 核对模板、高度图表单、教程和已保存成果。 |
| 15.4 | 地图与帮助 | 实现说明 | `docs/design/pipelines/frontend/static-capability-matrix.md:74`、`docs/usage/explorer.md:187`、两种语言的 `help.json:578` 和 `frontend/src/api/meshColumns.ts:148` | 部分现行说明仍以 CVT 描述网格。对候选包的 11 个地图入口解码后，全部使用六面格序和第二版列式格式。 | planned。区分当前计算网格与旧档案名称。 | 核对包内网格标识，不根据文件名判断。 |
| 15.5 | 构建状态 | 导出语义 | `src/dreamulator/world_layer_status.py:202`、`src/dreamulator/world_parameters.py:386` 和 `frontend/src/components/map/MapTopStatusBar.tsx:267` | 同内容输入仅改写文件时间便能改变地球地质状态和示例行星的重建标记。地球根版只读，界面仍提示输入已改。 | planned。发布时明确区分内容过期与缺少记录。 | 在副本上只改时间，比较构建计划、参数和地图详情。 |
| 15.6 | 网络异常 | 本地化 | `frontend/src/api/staticClient.ts:229`、`frontend/src/pages/WorldList.tsx:188` 和 `frontend/src/pages/WorldDetail.tsx:301` | 模拟服务暂时不可用时，中文页面将 HTTP 503 描述为英文文件不存在。重试可恢复。 | planned。区分服务不可用、文件缺失和离线。 | 分别阻断目录与世界详情请求，恢复后点击重试。 |
| 15.7 | 静态分发 | 交付材料 | `frontend/vite.config.ts:56`、`frontend/package.json:27` 和 `README.zh-CN.md:209` | 产物带有制图字体许可及部分包内声明。未找到集中覆盖所分发组件及素材的说明。 | OPEN。发布前复核各项来源和声明随包情况，确认展示与分发位置。 | 比对依赖自带许可、素材说明、打包清单和站点文件。 |

## 核验范围和复查方法

- 用 `uv run python scripts/dev/verify_contracts.py --base origin/main` 核对链接、能力矩阵、双语键、参数和静态委托。按公开命令树和接口定义筛查命令与路径，剔除示例变量、源码路径和设计提案。未逐条执行会写入世界的命令。
- 在无原有存储的 Chrome 中完成五章创作教程和五个主题教程。42 个候选锚点中，有四个由图层或组标识动态拼成，见 `frontend/src/components/map/MapLayerPanel.tsx:380` 和同文件第 416 行。两城目录和街区 JSON 与本机接口一致。地球试算分支与观测根分别核对。
- 查看静态构建时，先运行 `uv run python scripts/release/export_static.py --release`，再检查成品体积。复验旧工程时，用 `scripts/release/check_save_compatibility.py` 的 `verify` 操作并开启 `--release`。六份回放均匹配，发布样本覆盖仍不足。
- 详细日志、截图及矩阵逐项证据位于本机导出目录 `exports/prerelease-jan/`。结论仅适用于上述代码、数据和测试环境。未发布站点或变更世界数据。
