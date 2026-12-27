# 新手教程：创建你的第一个世界

> 本教程带你从空仓库出发，走到「在浏览器里看到自己星球的地图，并导出高清图像」。
> 全程约 40 分钟，其中约 25 分钟是引擎在后台计算。你只需要基本的命令行操作经验，
> 不需要天文学背景。卡住时先看该节末尾的「如果出错」，再查 [CLI 命令参考](cli.md)，
> 或到 GitHub Issues 提问。

如果想先试用网页，可以从首页点击「开始教程」，使用地球示例，或者从「新建世界」导入自己的全球高度图；帮助页另按主题提供聚落图层、分层地图与检查面板、分支与参数修改、区域细化与仓库、探索器与星图等短教程。静态站和本机版能完成的步骤不同，见[从高度图走到完整世界备份](map-workflow.md#从高度图走到完整世界备份)。以下正文演示如何用命令行从头构建。

## 0. 你将构建什么

一颗围绕 0.9 倍太阳质量恒星运行的类地行星。你会亲手设定它的恒星、轨道和自转轴
倾角，然后让引擎依次推演出地形、气候、生态与文明，最后在浏览器里查看地图并导出图像。

整条链路是：`init` 创建世界 → 编辑 input 设定 → `build` 推演 → `serve` 查看 →
`export` 出图。

Dreamulator 有一条核心规则，教程全程都会体会到它：**你只写创意设定（各层
`input/` 目录里的 YAML），所有物理结果都由引擎计算（写到 `derived/` 目录）**。
设定与计算结果严格分离，引擎输出永远不需要、也不应该手工修改。

## 1. 安装与环境自检

需要 Python 3.12+、[uv](https://docs.astral.sh/uv/)（Python 包管理器）、
Node.js 22.18 或更新版本和 npm（快速气候与 TypeScript 核心需要 Node 22.18+）。

```bash
git clone https://github.com/fyabc/dreamulator.git
cd dreamulator
uv sync --all-extras          # 安装 Python 依赖
cd frontend && npm ci && npm run build && cd ..   # 构建前端（serve 要用）
```

验证安装：

```bash
uv run dreamulator version
```

预期输出：打印版本号，例如 `dreamulator v1.7.0`。

**如果出错**：`uv sync` 报 Python 版本问题时，uv 会提示并可以自动下载 3.12；
`npm ci` 失败时先确认 `node --version` 不低于 22.18。

## 2. 创建世界

从默认的 `earthlike` 模板创建世界。示例用 `myworld` 作为目录名，用「我的世界」作为显示名。

```bash
uv run dreamulator init myworld --title "我的世界"
```

验证：

```bash
uv run dreamulator list
```

世界列表中应出现一行，名称为 `myworld`，描述为「我的世界」，分支数为 0。

看看生成了什么：

```
data/worlds/myworld/
├── world.yaml                          # 世界元数据：名称、随机种子
└── layers/
    ├── astronomy/input/stellar.yaml    # 恒星系设定 ← 下一节编辑它
    ├── geological/input/planets.yaml   # 行星设定（自转、大气、海洋…）
    ├── geological/input/terrain_config.yaml  # 地形生成参数（分辨率、板块、演化步数）
    └── civilization/input/             # 文明设定（本教程不涉及）
```

每个层级的 `input/` 是你写的设定，`derived/` 是引擎算出的结果（构建后才出现）。
现在还没有任何 `derived/` 目录——这正是我们要做的事。

**如果出错**：`init` 提示世界已存在时，换一个名字，或先
`uv run dreamulator delete myworld`。

### 已经有一个世界时

在世界概览中点击「检查升级选项」，再选择要参照的模板。核对天空朝向、板块算法、网格和行星参数后，可以直接关闭。已有世界按自己的输入重建，模板更新不会自动改变它。

想试用其中一项时，勾选改动并为副本指定新 ID。先在副本中构建，再对照两个世界的结果。已发布世界和地球参照世界只提供对照。命令行示例见[检查已有世界的升级选项](cli.md#检查已有世界的升级选项)。

## 3. 设置天文参数

打开 `data/worlds/myworld/layers/astronomy/input/stellar.yaml`，做三处改动：

1. 把恒星的 `mass: 1.0` 改成 `mass: 0.9`——一颗比太阳稍小、稍暗的恒星。
2. **删掉** `luminosity: 1.0` 这一行。引擎遵循「自变量/因变量」约定：你给质量，
   它用质光关系推导光度；两个都给，它会做一致性校验。删掉手写光度，让引擎自己算。
3. 把行星轨道的 `semi_major_axis_au: 1.0` 改成 `0.75`。0.9 倍太阳质量的恒星只有
   约 0.57 倍太阳光度，行星轨道要内移才能保持宜居。

如果想在列表中区分不同的恒星设定，可以在 `data/worlds/myworld/world.yaml` 中为
`metadata.description` 填写「我的世界 · 0.9 倍太阳质量」。这是创建时填写的显示名，不影响计算。

构建天文层：

```bash
uv run dreamulator build myworld --only astronomy
```

预期输出：

```
>> astronomy  (astronomy)
  done (0.0s)

Results: 1 succeeded, 0 failed, 4 skipped
```

验证：打开构建产出的 `layers/astronomy/derived/stellar_derived.yaml`，可以看到
引擎从质量推出的结果：

```yaml
  input_mode: mass
  computed_mass: 0.9
  computed_luminosity: 0.569665    # 引擎推导的光度（太阳光度 = 1）
```

同目录的 `habitable_zones.yaml` 给出这颗恒星的宜居带为 0.72–1.27 AU——我们定的
0.75 AU 在宜居带内侧，行星仍然是宜居的。

## 4. 配置行星与地形

打开 `data/worlds/myworld/layers/geological/input/planets.yaml`，做两处改动：

1. `axial_tilt_deg: 23.44` 改为 `37.0`——更大的自转轴倾角意味着更极端的季节。
2. `hydrosphere` 下的 `water_coverage: 0.708` 改成 `0.65`——海洋覆盖率 65%，
   陆地比地球略多但保留开阔大洋。地形引擎的海平面校准目标默认就取
   「1 − 水覆盖率」：设定里写多少水，生成的地图上就有多少水，两者不会脱节
   （细节见 [地质管线](../design/pipelines/geology/geological-pipeline.md) §7.5）。

再改世界种子。`init` 给每个世界随机分配了一个种子（`world.yaml` 里的
`seed.seed`），而引擎遵守「相同输入 + 相同种子 = 相同结果」。为了让你得到和本教程
完全一致的地形，把 `world.yaml` 里的种子改成 `42`：

```yaml
seed:
  seed: 42
```

日常创作时不必固定种子——保持随机，换个种子就是另一颗星球。

（地形生成的更多旋钮——网格分辨率、板块数量、构造演化步数——在同目录的
`terrain_config.yaml` 里，本教程保持模板值；完整参数表见
[CLI 参考](cli.md) 的「配置」一节。）

构建地质层（地形管线：球面网格 → 板块 → 构造演化 → 边界检测 → 地形合成 → 极地冰盖 →
导出。构建耗时约 2–3 分钟；truth 物化不计入耗时，8K 图由浏览器统一算法在地质层直接生成）：

```bash
uv run dreamulator build myworld --only geological
```

验证：

```bash
uv run dreamulator map info myworld --planet planet_gaia
```

预期输出（关键几行）：

```
Terrain Data: myworld / planet_gaia
  Seed: 42
  Nodes: 200,000
  Plates: 80
  Elevation: [...] m
  ...
  Emergent land:       ... km2
```

陆地占比按设定的 `1 − water_coverage = 0.35` 经海平面校准得到；模板使用
`num_plates: 80` 与 `tectonic_mode: quick`（不做构造演化步进），具体数值以
`map info` 输出为准。

**如果出错**：改了 input 之后重跑同一层需要加 `--force`
（`build myworld --only geological --force`）——引擎默认跳过已有输出的层。

## 5. 构建气候

```bash
uv run dreamulator build myworld --only climate
```

这一步约 9 分钟：引擎计算温度场、风场、水汽输送、降水，最后做气候分类
（[气候管线](../design/pipelines/climate/climate-pipeline.md)）。卫星地表由浏览器在打开
地图页时从高程 truth 与群系就地合成，无需额外命令。

验证：

```bash
uv run dreamulator climate info myworld
```

预期输出：

```
             Climate Summary
┌─────────────────────┬───────────────────┐
│ Metric              │ Value             │
├─────────────────────┼───────────────────┤
│ Mean Temperature    │ 17.2 C            │
│ Temperature Range   │ -19 to 28 C       │
│ Mean Precipitation  │ 933 mm/yr         │
│ Precipitation Range │ 58 to 4850 mm/yr  │
│ Koppen Classes      │ 29 types          │
└─────────────────────┴───────────────────┘
```

均温 17.2 °C、29 种气候类型——0.75 AU 的补偿轨道让这颗行星保持了和地球相近的
能量收支，而 37° 的轴倾角会给它带来比地球更剧烈的季节。

## 6. 在浏览器里看你的世界

```bash
uv run dreamulator serve --open
```

浏览器自动打开 `http://localhost:8000`。进入 **myworld** → 选择行星 **Gaia**，
可以切换到 2D 地图查看器（等距圆柱投影，可叠加地形、
气候分类、温度、降水等图层）或 3D 球体视图。按 Ctrl+C 停止服务。

**如果出错**：页面空白时先确认第 1 步执行过 `npm run build`——`serve` 提供的是
前端构建产物；端口 8000 被占用时用 `--port` 换端口。

创建时可选择「草稿」（5 万格）快速检查设定，或用「标准」（20 万格）增加采样密度。需要精确控制时可以输入 100 至 200000 之间的网格单元数。界面会提示本次构建的高程精度。保存后仍可从「修改参数」调整网格。

**从全球高度图开始**。在本机版或静态站选择「新建世界」，再选择「从全球高度图开始」。可以点击「使用地球示例」并自动填入高程范围，也可以上传北方在上、长宽比为 2:1 的 8 位或 16 位非交错灰度 PNG；JPG 也可以导入，浏览器会先把它转换为 8 位灰度 PNG，因为 JPEG 有损压缩，海岸线会比 PNG 略糊。核对黑白对应的高程、海平面和海岸线后保存。高程映射有两种：范围映射按纯黑、纯白和海平面换算，适合带水深的图；阈值映射把阈值及更暗的灰度当海，海底深度是假设值，更亮的陆地从 0 m 升到纯白高程，适合黑色是海洋、灰色是陆地的图。切换映射后，右侧预览和调整建议都会按新映射重算。高度图世界沿用类地行星模板的大气压和成分，默认 CO₂ 浓度为 362 ppm。创建时不运行气候。静态站在此浏览器保存，不上传原图；本机版保存到世界目录，不自动构建。静态站可从世界标题旁的「地图」查看原始高程，从「世界数据」导出备份，再从世界列表恢复。

**调整行星设定**。使用类地模板时，可以先选「多海」或「多陆」，再叠加「强季节」。预设只修改它对应的数值。展开「高级参数」可以调整地表气压、历元恒星直射经度、邦德反照率和等效温室增温。快速气候模型根据大气组成计算辐射，等效温室增温用于兼容旧模型。自带高度图时，可调整轴倾角和自转周期，海陆由图片与映射决定。

**从头创建**。在「新建世界」中选择「我想从头创建」，比较各模板的板块算法和默认网格，选择模板并填写世界名称。三端默认选中类地行星，构建时按种子生成新的海陆分布。网页会建议一个世界 ID，保存前可以展开该项自行修改。[创建规则](cli.md#创建世界)说明了名称、ID 和种子的限制。模板更新不会覆盖已保存的世界。可以保留随机种子的默认值，也可以输入整数以便复现构建。保存后只有世界设定，没有地图或气候。若要把静态站的世界交给本机继续工作（例如创建正式分支或使用命令行），从「世界数据」导出数据包，解出其中的 `creation.tar.gz`，再用 `dreamulator snapshot restore` 恢复。本机版可以从世界标题旁为还没有地图的世界导入全球高程，也可以手动开始世界构建。

**调整计算网格**。在当前世界的左侧栏点击「修改参数」，打开「地形」组，填写网格单元数并保存。保存后可在本机版或静态站自建世界的概览点击「构建」；浏览器世界最多支持 20 万个单元，浏览器会按管线计算天文、地质、气候、生态、文明各层并保存到浏览器。计算完成后可在地图查看结果，或从「世界数据」打开指定的历史结果。正式气候分支与已发布世界的重建需要本机版。

**修改参数并查看变化**。在地图或恒星系界面点击左侧栏的「修改参数」，可以编辑正式世界输入。保存后，从顶栏查看待重算的层并发起构建。要先查看一个气候变体，在地图右侧「实验台」展开「本次试算参数」，再点击「启动」。同时有正式图和试算图时，可以从顶栏切换地图数据。

**管理分支**。在「世界管理」中展开世界名称旁的「分支」，即可查看分叉层、父分支和说明，也可以直接打开该分支的概览或地图。静态站可查看已发布分支。本机版可以删除分支及其设定和成果。如果还有子分支继承它的数据，请先删除子分支。

在静态站，浏览器自建的模板或高度图世界和支持试算的已发布地图可以从「实验台」运行快速气候，结果可保存在当前浏览器；自建世界也可以在概览点击「构建」运行完整五层构建。自建世界顶栏的「生成气候」也会打开实验台。已保存的结果可在「世界数据」管理，并随浏览器世界备份导出。

## 7. 导出图像

无需打开浏览器，直接把地图图层导出成 PNG（配色与前端完全同源）：

```bash
uv run dreamulator map layers myworld --layers terrain,koppen --output export/
```

预期输出：

```
        Exported layers — myworld/planet_gaia
┌─────────┬─────────────────────────┬────────────────┐
│ Layer   │ File                    │ Size           │
├─────────┼─────────────────────────┼────────────────┤
│ terrain │ export/terrain.png      │ 2138 KB · 0.9s │
│ koppen  │ export/koppen.png       │ 379 KB · 0.6s  │
└─────────┴─────────────────────────┴────────────────┘
```

可用图层与选项（降水、温度、双网格差值等）见 [CLI 参考](cli.md) 的「地图图层
导出」一节。

## 8. 下一步

至此你走通了「设定 → 推演 → 查看 → 出图」的完整链路。可以从这些方向继续：

- **分支与假设实验**：`dreamulator branch create myworld hot-house --at climate`
  在气候层分叉，探索「如果温室效应更强会怎样」，不影响主线
  （[CLI 参考](cli.md) 分支节）。
- **精细地形与高清渲染**：区域裁剪 + 外部渲染器出影视级图像，见
  [CLI 参考](cli.md)「区域数据包」一节与
  [区域数据包与 Blender 静帧](../design/pipelines/map/region-pack.md)。
- **地图迭代与地理锚定**：手绘大陆形状引导地形生成，见
  [地图工作流](map-workflow.md)。
- **AI 叙述**：`uv run dreamulator narrate myworld` 让世界自己开口
  （需要 Anthropic API key）。
- **对照真实地球**：用观测数据校验气候引擎的精度，见
  [气候验证工作流](climate-validation-workflow.md)。
