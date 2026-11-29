# 世界数据（data/worlds/）规则

本目录是所有世界实例的数据根。本文件承接根目录 `AGENTS.md` 拆出的世界内容
规则；世界目录结构、层级/分支系统与构建命令见根目录。

## 仓库只收录功能演示世界

仓库随版本发布的世界只有两个，它们的身份都是功能演示，而不是作品：

- **`earth`**：真实地球参照世界（reference baseline），同时收录火星、月球、金星
  和泰坦等真实太阳系天体作为额外 `planet_ids`。它锚定真实观测数据，root 永不 build。
- **`demo`**：围绕 K6 橙矮星宜居带内一颗气态巨行星运行的潮汐锁定宜居卫星。它用
  最少的输入展示引擎的功能范围：卫星感知的恒星辐照解析（卫星沿 `orbits` 表回溯到
  宿主恒星）、潮汐加热与热管火山省、慢自转气候、程序生成的板块与地形。它只含
  引擎输入（`world.yaml`、`stellar.yaml`、`planets.yaml`、`terrain_config.yaml`、
  `tidal_heat_history.yaml`），地形完全程序生成，不带 `geography.yaml`。

仓库里的世界**不含**叙事文本、命名地貌或设计笔记：`layers/*/input/*.md`、
`design-notes/`、`geography.yaml` 里的命名大陆、`civilizations.yaml`、
`sky_culture.yaml` 这类创作内容都不进仓库。架空设定住在作者自己的私有仓库里，
成熟后再单独发布；需要用设定数据做验证时，通过 `--data-dir` 或
`DREAMULATOR_DATA_DIR` 指向私有数据目录，而不是把设定拷进仓库。

引擎与测试的回归锚点是 `demo` 里的数值：改世界时数值保持不变，只改标识符与
显示名。需要世界数据的测试一律读取 `data/worlds/demo`，数据缺失时跳过，不依赖
任何设定文本。新增随版本发布的世界时，在根目录 `.gitignore` 的 `data/worlds/*`
否定列表里加一行。

## 模型态 vs obs 态分离（earth root = 真实数据锚，永不 build）

`earth` 是**真实地球参照世界**（reference baseline），不是「模型的地球」。硬规则：

- **root 的 `maps/planet_earth/cvt_mesh.json` 绝对只含真实地球数据**：ETOPO1 高程、
  真实板块边界、海陆掩膜，以及 `import_earth_climate` 导入的真实观测 obs 态字段
  （ERA5 / GPCP / Beck / SODA）。
- **所有模型算出的字段**（`temperature_C` / `precipitation_mm` / `koppen_class` 等）
  **只写在分支上**（`earth/branches/climate-dev` 等），绝不写进 root。
- **earth root 永不 build**：模型字段宁可空缺，也绝不用生成值填充。前端/验证
  读不到 root 的模型字段时，报「缺失」并指向分支，而不是触发一次 root build。
