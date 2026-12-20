# 项目文档

本目录包含 dreamulator 项目的所有文档，分为五个子目录：

```
docs/
├── knowledge/       # 学科知识库（天体物理、地质、气候等真实科学知识）
├── worldbuilding/   # 架空世界创建思路与方法论
├── usage/           # 项目用法指南（CLI、API、前端操作说明）
├── design/          # 架构设计文档（面向开发者）
│   ├── pipelines/   # 已实现管线的技术参考，按学科分组
│   ├── proposals/   # 活跃设计与方法论，按学科分组
│   ├── archive/     # 已终止或已被技术参考取代的设计
│   └── audit/       # 历史审计快照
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
- 探索器操作（`explorer.md`）

详见 `usage/AGENTS.md`。

## design/ — 架构设计文档

存放面向开发者的架构与设计文档，按生命周期分组：

- **根目录**：跨子系统的总览与规划——项目架构（`architecture.md`）、数据模型入口（`data-model.md`）、路线图（`roadmap.md`）、竞品分析（`competitor-analysis.md`）、审计计划与台账（`audit-plan.md`）、性能剖析（`profiling.md`）与优化记录（`performance-optimizations.md`）。
- **`pipelines/`**：已实现管线的技术参考，与当前代码对齐。按 `astronomy/`、`geology/`、`climate/`、`map/`、`ecology/`、`civilization/`、`frontend/`、`methodology/` 分组；世界生成管线总览留在 `pipelines/` 根目录。
- **`proposals/`**：活跃设计与方法论。已接受但未完全实现、候选方案与开放问题放这里；已实现部分只保留物理依据、取舍、已否证方向，并用指针指向 `pipelines/`。同样按学科分组，另有 `media/`、`methodology/`、`content/`。
- **`archive/`**：已终止或已被技术参考完全取代、且没有独有未实现内容的设计；保留状态头与归档日期。
- **`audit/`**：按波次保存的审计快照，属于历史记录，不随实现更新。

统一气候描述（UCC）独立维护在 [`ucc/`](ucc)，不放在 `design/proposals/`。完整的文件清单、状态模板与归档判据见 `design/AGENTS.md`。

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
