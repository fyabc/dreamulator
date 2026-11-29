# 演示世界 · UCC Worked Examples（解读）

> 手写解读文档；数据表（摘要表 / 逐站点详情 / 类覆盖检查）在
> [`demo-data.md`](demo-data.md)，由
> `scripts/climate/ucc_examples_demo.py` 生成、勿手改。本文不随脚本再生。

## 这份例证是什么

演示世界是 UCC 的架空侧迁移夹具：一颗围绕 K6 橙矮星宜居带内气态巨行星运行的
潮汐锁定卫星，自转周期约 3.13 天、轴倾角约 19.9°、海洋覆盖约七成。它用最少
的输入覆盖引擎的功能范围——卫星感知的恒星辐照解析、巨行星遮蔽与反照、潮汐加热
驱动的板块与地形、慢自转下的行星尺度环流。它只含引擎输入，不含叙事设定；需要
按设定检验世界时，用私有数据目录通过 `--data-dir` 指向世界，而不是改这里的夹具。

数据来自引擎对演示世界的构建（根世界地图目录 `data/worlds/demo/maps/satellite_demo`），
不是观测。夹具的判据是语义正确而不是像地球：阈值在所有世界间共享，从不按世界
分位数调整，所以一个慢自转、短年的世界必须得到「语义正确但不像地球」的标签。
profile 或引擎配置变化若移动了这些表，应当当作一次需要接受的意识到的差异，或
一次需要追查的回归，而不是悄悄改数。

## 重新生成

```bash
uv run dreamulator build demo --force
uv run python scripts/climate/ucc_examples_demo.py
```

脚本读取构建产出的 `climate_yearly.msgpack` 与 `climate_monthly.msgpack`，按当前
UCC profile 重新分类并写 `demo-data.md`。GCM 参照列可选：传入一个冻结气候分支的
地图目录（`--map-dir`），不传时以根世界构建为唯一来源。描述量与分类语义见
[`../specification.md`](../specification.md)；真实地球侧的对照例见
[`earth.md`](earth.md)。
