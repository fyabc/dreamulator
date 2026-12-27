# 渲染 Profile

`region render` 与 `city render` 共用的 YAML 渲染配置。它们只影响出图（样式、分辨率、DPI、
标题、是否叠加山体阴影等），不改变世界数据或城市产物几何；城市生成参数另属
`layers/civilization/input/` 的世界输入。

## 目录

- `city/*.yaml` — `city render` 的内置 profile：`zh_plan`、`zh_topo`（默认关闭 `hillshade`，仅调试查看地形起伏时开启）、
  `zh_street`、`osm`；
- `region/*.yaml` — `region render` 的内置 profile：`satellite`、`survey`、`hand`、`medieval`、
  `biome`、`relief`。

新建 profile 可直接在本目录新增 YAML；也可用 `$DREAMULATOR_PROFILE_DIR` 指向另一套
`render/` 目录（与 `data/profiles/render` 同结构）。`--profile path/to/file.yaml` 可直接
加载任意位置的 profile。

## 查找与优先级

- `region render`：`--profile` 指定具名 profile 或文件路径；未指定时若 `所渲染的 pack 目录`
  下存在 `render.yaml` / `render.yml`，自动把它作为任务级 profile；
- `city render`：使用 `--profile` 指定具名 profile 或 YAML 文件；
- 优先级：**显式命令行参数 > profile（含 pack 内的 `render.yaml`）> 内置默认值**；
- profile 内的相对路径字段（`output`、`gaea`、`data_dir`、`vegetation_palette`）相对 profile
  文件所在目录解析。

## 字段

两个模型都要求 `kind` 与 `version: 1`，未知字段会报错（避免拼写错误静默失效）。

`city-map`：

```yaml
kind: city-map
version: 1
style: zh_plan          # zh_plan | zh_topo | zh_street | osm
dpi: 200
svg: false
title: null             # 可选标题覆盖
hillshade: false        # 是否叠加 30m 山体阴影
exit_labels: true       # 地图边界是否标注 通向<去向>（主干道）
block_outlines: false   # 是否绘制街块轮廓线
road_level: collector   # 最低显示道路等级：street / collector / main（含更高等级）
world: null             # 可选：读取地形/海洋底图的 world
planet: null
branch: null
data_dir: null
output: null
```

`region-sheet`：

```yaml
kind: region-sheet
version: 1
style: survey           # satellite | survey | hand | medieval | biome | relief | all
res: 2048
dpi: 300
texture: true           # satellite
contours: false         # survey / hand
contour_labels: false
biome_legend: false     # relief
vegetation_palette: null
title: null
svg: false
gaea: null              # 可选：build 目录
data_dir: null
output: null
```

测绘和手绘图式可用 `hillshade_exaggeration` 指定 1 至 20 的整数倍晕渲夸张，默认为 1。该参数只影响光照。要叠加等高线，需另设 `contours: true`。
