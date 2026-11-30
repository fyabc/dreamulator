# 第十一波审计：docs 目录重组与整体一致性

> 审计日期：2026-11-30。分支 `feature/docs-audit-wave11`，基于 `0cc82aa`（在未合并的
> `feature/terrain-truth` 之上）。范围：`docs/` 原有的 218 份 Markdown，以及代码、测试、脚本、
> 前端 help JSON、skills 与包文档中的文档路径。状态：已完成。
>
> 验收口径来自执行台「文档整体审计与重构」：关键主题只有一个事实源；公开库没有私有路径与
> 机器信息；文档引用与链接检查通过。

## 1 审计前状态

- `docs/` 共 218 份 Markdown，约 4.2 万行：design 81 份（pipelines 17、proposals 40、
  audit 13、根目录 11）、knowledge 92、usage 15、worldbuilding 7、ucc 21。
- `pipelines/` 与 `proposals/` 平铺，proposal 与已实现技术参考混在同一层目录。
- `terrain-truth-model.md` 仍保留旧布局与迁移步骤，`data-model.md` 把已落地的 truth 称作
  「未实现的重构方案」；`geology-layer-improvement.md` 自认是 §1–§8 的实现事实源，详情未迁入
  地质管线。
- `docs/AGENTS.md` 写「四个子目录」但列出五个；`design/AGENTS.md` 引用不存在的 `archive/`，
  只索引 wave7–10；`audit-plan.md` 仍写「三波审计」。
- 工具只覆盖 `pipelines/` 的 `file:line` 与符号；代码 docstring、前端 help JSON 的 docs 路径
  无人检查；仓库内 `.githooks/pre-push` 缺少文档步骤，与已安装钩子和规则文档不一致。

## 2 目录重组

`pipelines/` 与 `proposals/` 按学科分组，新增 `archive/`，删除两个纯兼容指针：

```
design/pipelines/  根：world-generation-pipeline.md
                   astronomy/ geology/ climate/ map/ ecology/ civilization/
                   frontend/ methodology/
design/proposals/  astronomy/ geology/ climate/ map/ ecology/ civilization/
                   frontend/ media/ methodology/ content/
design/archive/    moist-static-energy-convergence.md
```

- 53 次文件移动（16 份管线、37 份提案）与 1 次归档移动，共 54 次重定位；2 个兼容指针
  （`monthly-climate-display.md`、`nonspecialist-entry.md`）删除。
- 当前数量：pipelines 17、proposals 37、archive 1、audit 14（含本记录）；`docs/` 共 217 份
  Markdown（218 减去两个删除的指针，再加本记录）。

## 3 链接与路径重写

一次性脚本按旧源目录解析 Markdown 内联链接、引用定义与 HTML 属性，经旧→新映射后从新源目录
重算相对路径，保留 `#anchor` 与 query；同时替换仓库根路径字符串。

| 项目 | 数量 |
|------|------|
| 相对 Markdown 链接重写 | 608 |
| 文档/代码/JSON/skills 中的根路径字符串 | 136 |
| 受影响文件 | 164 |

历史边界：`CHANGELOG.md`、`private/`、`frontend/dist/` 等生成或历史内容不重写；`audit/` 只改
真实链接目标，不改正文中的证据路径；`archive/` 的导航链接保持可解析；`docs/ucc/examples/*-data.md`
由脚本生成，完全未动。

## 4 删除与归档

- 删除 `monthly-climate-display.md` 与 `nonspecialist-entry.md`：内容已由 `frontend-entry.md`
  与 `pipelines/map/map-system.md` 维护；删除后更新索引、正文与测试注释，历史审计记录保留原提及。
- `moist-static-energy-convergence.md` 归档：状态改为「已归档（已否证终止）」，补归档日期；
  气候管线、气候迭代结论与柱辐射场提案的链接指向 `archive/`。
- 归档判据写入 `design/AGENTS.md`：终态或完全实现/取代、无独有未实现项、实现事实已进管线、
  入链可指向归档、无待清理历史叙述。按此判据，`climate-engine-round`、`orogen-topography` 与
  `geology-layer-improvement` 保留在 proposals。

## 5 内容修复

- `data-model.md`：修正「未实现的重构方案」矛盾，分辨率阶梯改为当前 truth 派生表述。
- `terrain-truth-model.md`：删除旧平铺布局、目标布局复制与三步迁移计划；只保留 truth 契约、
  兼容行为与未决问题，完整布局指向数据模型入口。
- `geology-layer-improvement.md`：相干速度场、海岸对齐、边界整形、板块形状与裂谷半地堑等实现
  细节迁入 `geological-pipeline.md`；提案只留问题、物理依据、决策、已否证方向与未实现清单。
- 提案状态与历史叙述：37 份提案补齐或修正状态头；`ecology-layer` 与 `geological-timeline`
  改为部分实现并指向现行参考；`parameter-ownership` 删除旧值与迁移叙事，改为现行镜像规则；
  `terrain-morphology-gap` 删除逐轮数字与本地证据路径；`orogen-topography`、`harness`、
  `evolution-mode`、`island-catalog`、`climate-layer-improvement`、`climate-gcm-plan`、
  `sky-ephemeris` 等把翻案叙述改为当前设计陈述。

## 6 检查工具与钩子

- `check_doc_refs.py`：默认仍严格扫描 `pipelines/`；新增 `--allow-missing-symbols` 供提案使用
  （文件与行号严格、未实现符号咨询）；新增 `--include-history`，默认跳过 `archive/`、`audit/`；
  支持带路径的 `file:line` 引用并按仓库根、`src/`、`src/dreamulator/`、`frontend/src/` 解析。
- 新增 `check_code_doc_paths.py`：扫描代码、测试、脚本、前端源码与 help JSON、skills、包文档中的
  `docs/...md` 路径，校验文件与 GitHub 风格锚点，并比对两种 help 语言的路径集合。
- `check_markdown_links.py`：扫描范围加入 `scripts/README.md`。
- `.githooks/pre-push`：补上文档引用、代码路径与 Markdown 链接检查；tracked 钩子与 `setup.sh`
  设为 `100755`，`setup.sh` 复制后 `chmod +x`。CI `docs.yml` 增加提案咨询、代码路径步骤，并把
  代码目录纳入 path filter。

## 7 索引与导航

- `docs/AGENTS.md`：更正为五个子目录，展示 design 的四个分组与放置规则。
- `docs/design/AGENTS.md`：按学科重写索引，pipelines 17、proposals 37、archive 1、audit 13
  每份文件恰好出现一次；新增状态头模板、归档判据与检查器契约。
- 根 `AGENTS.md`：目录树补 `ucc/` 与 design 子目录，文件仍低于 32 KiB。
- `audit-plan.md`：改为「审计计划与台账」，标记第一、三波已执行、第二波未启动，补 wave4–10
  产物索引；本文件为第十一波。
- `roadmap.md`、`docs/usage/AGENTS.md`、`docs/usage/skills.md`、
  `docs/knowledge/agent-engineering/AGENTS.md`、`scripts/README.md` 与 `audit-doc` 技能同步新
  目录、检查器与脚本清单。

## 8 最终验证

| 命令 | 结果 |
|------|------|
| `python scripts/dev/check_doc_refs.py` | 扫描 pipelines，36 个 `file:line` 引用、0 个未知符号，全部有效 |
| `python scripts/dev/check_doc_refs.py --docs docs/design/proposals --allow-missing-symbols` | 0 个 `file:line` 引用、37 个咨询符号，退出 0 |
| `python scripts/dev/check_code_doc_paths.py` | 970 个文件、0 missing |
| `python scripts/dev/check_markdown_links.py` | 239 个文件通过（含本记录） |
| `uv run python scripts/dev/sync_agent_skills.py --check` | skills 一致 |
| `uv run pytest tests/test_agent_instructions.py -q` | 6 passed |
| `git diff --check` | 无空白错误 |
| `git ls-files -s .githooks/pre-push` | `100755` |

索引完整性由一次性脚本核对：design 下 pipelines、proposals、archive、audit 的每份文件都在
`docs/design/AGENTS.md` 中出现。

## 9 残余风险与后续

- `CHANGELOG.md` 与 `private/` 中的旧路径不重写，作为历史记录保留；CLAUDE 检查器不扫描它们。
- 提案咨询输出现有 37 个未实现符号，属设计词汇；实现落地后应从咨询清单中消失，不另设
  全局忽略名单。
- `docs/ucc/examples/*-data.md` 由四个脚本生成，目录重组未修改生成路径；后续若移动 UCC 目录，
  需同步脚本与 CI。
- 文档数值与代码参数的一致性仍由各专题审计负责；本次只处理路径、引用、状态与重复事实源。
- 本分支基于未合并的 `feature/terrain-truth`，合并顺序为先 terrain-truth、后 docs-audit-wave11。
