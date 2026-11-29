---
title: "现实世界参照锚 · 派生文档"
type: overview
---

# Earth design-notes（现实世界参照锚）

`earth` 是**现实世界数据锚**（reference anchor，永不 build）：地球观测基线
（NCEP/GPCP/Beck）加上太阳系真实天体（Mars / Moon / Venus / Titan，作为额外
`planet_ids` 并入本世界；天体 ID 沿用 stellar.yaml 约定，卫星用 `satellite_*`）。
本目录只存放从观测或 GCM 气候态数据读出的派生文档，由脚本生成，不手改；
这里没有设计笔记（决策记录属于设定世界，不进仓库，见 `data/worlds/AGENTS.md`）。

各天体 mesh cell 数按数据源精度定（声明于 world.yaml 注释）：
Earth 200k（2.5° obs）· Moon 100k（GCP 0.5°）· Mars 10k（MCD ~5.7°）·
Venus 10k（VCD ~1.9°）· Titan 3k（TAM T21 5.6°）。

UCC worked examples（Earth/Mars/Moon/Venus/Titan）已迁至 `docs/ucc/examples/`，
由 `scripts/climate/ucc_examples_earth.py` 与 `scripts/solar/ucc_examples_solar.py`
生成。导入管线：`scripts/earth/`（地球）与 `scripts/solar/`（四天体；数据源缓存于
作者本机临时目录，LMD 抓取用 `fetch_lmd_slices.py`）。
