# 第十二波审计：气候文档合版核对

> 审计日期为 2026-12-08。范围为 Windows 主线 `5255464f` 与已暂存的 OurWebEPS 和快速气候集成文档。本文记录本次合版看到的差异。入口和现行说明已在对应文档收口，自动检查由统一入口运行。

## 检查结果

管线代码引用、提案引用、代码及界面帮助中的文档路径、Markdown 链接和锚点检查均通过。管线扫描覆盖 36 处文件行号引用，代码及界面帮助路径扫描覆盖 1,218 个文件，Markdown 链接检查覆盖 244 个文件。六项 agent 规则一致性测试通过。提案未知符号按规则只作提示。

## 需要处理的差异

| 发现 | 证据 | 建议处置 |
| --- | --- | --- |
| 同一篇运行时文档对浏览器正式构建使用的求解器给出了两种说法。 | [浏览器气候实验台第 24 至 28 行](https://github.com/fyabc/dreamulator/blob/601f30791b94abd219be172c70b1ea55ce8a0acf/docs/design/pipelines/frontend/browser-playground.md#完整-ebm)将构建写成 EBM，[从高度图创建](../pipelines/frontend/browser-playground.md#从已有高度图创建世界)写的是快速气候。[浏览器客户端](../../../frontend/src/api/staticClient.ts#L357)区分 `build` 和 `trial`，[高度图输入](../../../frontend/src/projects/heightmapWorld.ts#L95)为默认参数选择快速核心。 | 将正式构建、EBM 试算和兼容路径合为一份入口说明。其他页面链接过去。 |
| 提案混用了独立求解器与外部对照入口的名称。 | [浏览器计算路线的精度表](../proposals/frontend/browser-playground.md#eps-精度策略与对照口径)写 OurWebEPS 复用外部求解器。[OurWebEPS 预览](../../../frontend/src/playground/ourEpsPreview.ts#L58)启动仓内 Worker，[外部 WebEPS 预览](../../../frontend/src/playground/epsPreview.ts#L66)另行加载外部候选。 | 将现行入口及对照关系集中到[源码导航](../pipelines/climate/ourwebeps-code-map.md)，提案保留正式开放条件和现行实现链接。 |
| 行号存在，落点已离开入口定义。 | [气候管线的调用方表](../pipelines/climate/climate-pipeline.md#1-架构总览)写 `climate.py:184`。合版树的 `ClimateEngine.run` 在[第 97 行](../../../src/dreamulator/engine/climate.py#L97)，第 184 行在函数体内。Windows 基线已存在该引用。 | 用文件和函数名定位。需要固定某行举证的历史记录同时固定提交。 |
| 文件按学科归位，但浏览器技术参考吸收了大量气候研发材料。 | [浏览器气候实验台](../pipelines/frontend/browser-playground.md)在合版中增加约 650 行。入口、浏览器数据与备份之间插入了多个算子、长期统计和逐轮对照小节。[独立 EPS 规格](../proposals/climate/eps-core.md)及[精度说明](../pipelines/climate/ourwebeps-precision.md)已分别承担部分信息。 | 前端篇保留入口、Worker 数据契约和恢复流程。已实现的核心、稳定精度取舍、可复现测量分别放入气候实现文档、精度说明和验证材料。浏览器计算提案的状态头补上现行实现链接。 |

## 守护改进建议

1. 本地使用版本化的文档检查入口，并验明安装的推送钩子调用了它。安装方式应能在普通克隆和 Git 工作树中工作。CI 对根 agent 规则及其镜像的改动也应运行对应检查。
2. 对新增或改动状态头的提案检查状态、日期和现行实现链接。对本轮新增公开文本检查明确的私有路径和机器地址。逐轮数字是否应归档、主题是否已有事实源，由提交前人工复核。
3. agent 开工从共享记忆和目标目录规则定位执行台及现行文档。涉及默认求解器、入口开关和数据格式时，对照实际调用及相关测试，再修改唯一负责的文档。对新文档说明现有文档为何无法承担它的职责。
