# 项目文档

本目录包含 dreamulator 项目的所有文档，分为四个子目录：

```
docs/
├── knowledge/       # 学科知识库（天体物理、地质、气候等真实科学知识）
├── worldbuilding/   # 架空世界创建思路与方法论
├── usage/           # 项目用法指南（CLI、API、前端操作说明）
├── design/          # 架构设计文档（面向开发者，含设计决策记录）
└── ucc/             # 统一气候描述（UCC）专门目录（规格书 + 例证 + 设计锚点 + 评审研究）
```

## ucc/ — 统一气候描述（UCC）

跨世界统一气候分类的单一主题目录（2026-09-24 文档收拢）：`specification.md`（主文档/规格书）、
`design-anchors.md`（设计原则 + 锚点体系 + 已否证方向）、`examples/`（地球观测 + 太阳系四天体的
worked examples；演示世界 `demo` 的例证由手写的 `demo.md` 与
`scripts/climate/ucc_examples_demo.py` 在构建 `demo` 之后生成的 `demo-data.md` 组成）、
`research/`（专项评审、L2 分类实验、天体气候划分文献调研、时间基准二元性裁决）。详见 `ucc/AGENTS.md`。

## knowledge/ — 学科知识库

存放各学科的真实科学参考文档，为世界推演提供科学依据。

LLM 编写世界 input 文件时应参考这些文档确保物理合理性；开发者实现模拟引擎时参考其中的公式和参数。

详见 `knowledge/AGENTS.md`。

## worldbuilding/ — 世界创建指南

存放架空世界设定的方法论、设计思路和最佳实践。包括：

- 如何从恒星参数出发逐步构建一个自洽的世界
- 各层面设定之间的因果关系和约束
- 常见架空世界设计模式和反模式
- 创意决策的指导原则

详见 `worldbuilding/AGENTS.md`。

## usage/ — 项目用法指南

存放 dreamulator 工具本身的使用说明（面向用户的操作指南）。包括：

- CLI 命令参考（`cli.md`）
- 地图工作流指南（`map-workflow.md`）
- ExoPlaSim GCM 参照臂运行指南与踩坑记录（`exoplasim-gcm.md`）
- 文明地图使用指南（`civmap-guide.md`）
- 3D 恒星系可视化器操作（`frontend-3d-viewer.md`）

详见 `usage/AGENTS.md`。

## design/ — 架构设计文档

存放面向开发者的架构与设计文档。分三类：

- **根目录**：项目架构（`architecture.md`）、路线图（`roadmap.md`）、竞品分析（`competitor-analysis.md`）、审计计划（`audit-plan.md`）、性能剖析（`profiling.md`）与优化记录（`performance-optimizations.md`）
- **`pipelines/`（已实现管线技术参考）**：世界生成管线总览（`world-generation-pipeline.md`）、地质层（`geological-pipeline.md`）、地图系统（`map-system.md`）、气候层（`climate-pipeline.md`）、生态层（`ecology-pipeline.md`）、文明层（`civilization-pipeline.md`）、气候验证（`climate-validation.md`）、真实地球数据导入（`earth-real-data.md`）
- **`proposals/`（设计提案 + 方法论）**：愿景（`vision.md`）、守护轴（`harness.md`）、层级控制模型（`layer-control-model.md`）、生态层（`ecology-layer.md`）、文明层（`civilization-layer.md`）、语言谱系（`language-phylogeny.md`）、神话层积（`myth-strata.md`）、AI CLI（`ai-cli-commands.md`）、Moltke 引擎（`moltke-engine.md`）、Gaea 精细化（`gaea-refinement.md`）、Blender 渲染链（`blender-render-pipeline.md`）、气候改进系列（`climate-layer-improvement.md`、`climate-gcm-plan.md`、`climate-steady-coupling.md`）、前端入口（`frontend-entry.md`）、地质改进（`geology-layer-improvement.md`）、地质时间轴（`geological-timeline.md`）、演化模式（`evolution-mode.md`）

> 统一气候分类（UCC）已于 2026-09-24 收拢到独立目录 [`ucc/`](ucc/)，不再属于 `design/proposals/`。

详见 `design/AGENTS.md`。

## 命名约定

内容文档（`knowledge/`、`worldbuilding/`）用 **snake_case**；工程文档（`design/`、`usage/`）用 **kebab-case**。


## 知识库与设计模式文档同步

引入新的学科知识（公式、参数、模型）或设计模式时，**必须同步更新**对应文档：

1. **学科知识** → `knowledge/<discipline>/`：
   - 新的物理公式、化学方程式、地质参数、气候模型、生态分类等
   - 参考现有格式：公式 + 参数表 + 源码引用 + 学术参考
   - 各学科子目录的 `AGENTS.md` 索引文件也需更新

2. **设计模式** → `worldbuilding/design_patterns.md`：
   - 新的 YAML/JSON 配置模板、分支工作流、数据编码方式
   - 每个模式包含：概念说明 + YAML 示例 + 源码引用路径

3. **路线图/架构变更** → `design/roadmap.md`：
   - 竞品分析更新、Phase 优先级调整、新功能提案

**原则**：代码是"实现"，文档是"解释"。代码变更无文档同步 = 技术债务。
