# CLI 命令参考

> 完整命令行接口文档。快速入门见 [README.md](../../README.md)。

---

## 基础命令

### 创建世界

```bash
dreamulator templates
dreamulator init myworld --title "群星之间" --seed 42
dreamulator init another-world --template minimal
dreamulator init sketch --quality draft
dreamulator init archipelago --preset ocean --parameters '{"planet.axial_tilt_deg":40}' --seed 42
dreamulator init custom --cells 75000
dreamulator init atlas --template earthlike --seed 42 --plate-algorithm cortial2019
dreamulator init coast --heightmap coast.png --seed 42 --quality standard
```

用 `dreamulator templates` 查看模板标识、默认选项、板块算法和网格数。命令行、API 和网页默认使用 `earthlike`（类地行星）。需要最简世界时请显式指定 `--template minimal`。重新构建沿用已有世界的输入。

- 第一个参数是世界 ID，也用作目录名。新 ID 最多 48 个字符，以小写英文字母或数字开头，后续还可包含短横线和下划线。`earth` 和 Windows 设备名（如 `con`、`nul`、`com1`）保留。
- `--title` 指定显示名，可使用中文。省略时采用 ID。去掉首尾空白后须有 1 到 120 个 Unicode 码点。
- `--seed` 接受 0 到 2147483647 的整数，省略时随机生成。指定 0 会保留该值。复现世界还需要使用相同的模板输入和引擎版本。
- `--preset` 选择模板提供的预设。类地行星的 `ocean` 将水面覆盖率设为 0.85，`land` 设为 0.5，`seasons` 将轴倾角设为 40°。海陆比例是生成目标，海岸形状由地形推演决定。
- `--parameters` 接受由参数标识和数值组成的 JSON 对象。显式数值优先于预设。两个内置模板都能设置 `planet.rotation_period_days`（地球日）、`planet.axial_tilt_deg`（度）、`planet.water_coverage`（比例）、`planet.surface_pressure_atm`（标准大气压）、`planet.substellar_longitude_at_epoch_deg`（度）、`planet.albedo`（比例）。两种模板均可设置 `planet.co2_mole_fraction`，例如 800 ppm 写成 `0.0008`。还可以指定其他干气的摩尔分数，例如 `planet.o2_mole_fraction`。同一次请求的数值合并校验，氮气自动补足余量。导入图片时海陆来自图片，不能再指定水面覆盖率或模板预设。
- 本机默认的类地模板使用 Material。用 `--quality draft`、`--quality standard` 或 `--quality fine` 选择六面模拟网格，每面边长分别为 96、160 和 192 格，总计 55,296、153,600 和 221,184 格。省略时使用标准档。三档地形分辨率相同，精细档会增加后续计算的时间和内存开销。
- `--cells` 与 `--quality` 互斥。完整 Material 构建只接受三档对应的格数。Cortial 和高度图导入也支持这三档，还可以指定 100 到 221184 之间的格数预算。程序将每面边长取到最接近的偶数，最少为 6 格。世界会保存换算后的实际格数。
- 类地模板默认使用 `material` 联合生成板块和陆壳。若要缩短构建时间，可选择 `--plate-algorithm cortial2019`。网页在「板块生成方式」中选择，API 创建请求使用 `plate_algorithm`。该选项独立于网格精度，不适用于高度图导入。
- `--heightmap` 接受长宽比为 2:1 的全球 PNG、TIFF 或 JPEG，最大尺寸为 4096 × 2048 像素，文件大小上限为 64 MiB。模板提供恒星与行星设定，高程来自图片，默认使用 153,600 格采样。可以用 `--mapping` 传入高程映射的 JSON 对象，例如 `'{"mode":"range","min_m":-5000,"max_m":6000,"sea_level_m":0}'`。省略时使用范围映射的默认值。图片和设定全部通过校验才会保存世界。

网格单元数控制推演采样密度。默认类地模板在本机使用 Material 生成每面 2560 像素的六面地形和 8192 × 4096 像素的全球交换图。使用 `dreamulator build myworld --no-truth` 可单次跳过这一步。浏览器和本机都可明确指定六面高程的精度。导入的高度图保留原始像素尺寸。

例如，运行 `dreamulator init archipelago --template earthlike --seed 42 --quality standard --truth-face-pixels 320`，再运行 `dreamulator build archipelago`。要与浏览器比较，须匹配模板、种子、行星参数、板块算法、环境模拟格数、地形宽度和文明细分阶数。单面宽度可选 320、640 或 2560 像素，浏览器默认使用 320 像素，最高支持 640 像素。导入图不指定该参数时，程序根据原图尺寸和模拟格数选取水文网格。若超出浏览器预算，可显式选择较小的水文网格，或在本机用相同输入构建。

### 交换模板创建配置

网页的「新建世界」选择模板后，可在「高级选项与创建配置」中下载表单配置，或载入 JSON 并应用到表单。配置使用 `POST /api/worlds` 的请求字段。`name` 是世界 ID，`title` 是显示名称。保存前请核对模板、种子和精度。预设会展开为可编辑的参数。静态站遇到超出浏览器构建上限的地形精度时保留原值，用户可以自行选择支持的精度或在本机创建。

```bash
dreamulator init coastline --seed 0 --quality draft --truth-face-pixels 640 --preset seasons --export-config coast.json
dreamulator init second --config coast.json
```

第一条命令只写新文件，不创建世界，也不覆盖已有文件。第二条命令用位置参数 `second` 作为新 ID，其他创建设置从文件读取。不要同时传入模板参数或高度图。模板版本会影响结果，要保留原始输入、文档和成果，请使用世界快照。

### 复制世界

```bash
dreamulator copy coastline alternate --title "另一片海岸"
dreamulator copy coastline dryland --branch dry
dreamulator copy coastline archive --full
```

默认复制输入和设定文档，副本需要重新构建。`--branch` 会将分支的有效输入和继承的设定合并到新世界，原分支保留。`--full` 仅用于基础世界，它复制磁盘工程内的分支、历史、试算和构建成果。浏览器工作文件夹的完整复制请在静态站进行，以便同步更新浏览器工程索引。目标 ID 已存在时停止，地球参照世界不能作为复制来源。

本机网页使用 `GET /api/worlds/{world_name}/copy` 核对文件和空间。可传 `branch` 或 `full=true`。确认时向相同路径提交 POST 请求，正文包含 `name`、可选的 `title`、`full` 和预览返回的 `revision`。选择分支时保留相同的 `branch` 查询参数。来源改变后需重新核对。

### 检查已有世界的升级选项

`check-upgrade` 读取指定世界的输入。用 `--template` 选择参照，不根据世界名称或种子猜测来源。加 `--branch` 可以检查分支继承后的输入。报告中的 `current` 和 `target` 分别列出当前值与模板值，`missing` 列出可补的角度，`options` 列出可在副本中试算的项目，`impact` 说明重建影响。

```bash
dreamulator check-upgrade demo --template earthlike
dreamulator check-upgrade demo --template earthlike --plates --copy-to demo-trial
dreamulator build demo-trial
```

第一条命令只读。第二条用新 ID 创建副本，保留种子和当前生效的各层输入，不复制分支树或构建结果。副本 ID 已存在时命令会停止。第三条才开始构建。

- `--plates` 在适用时将 `cortial2019` 换成 `material`，保留网格和其余地质输入。从地质层开始的结果需要重算，海岸、气候、生态、城市位置以及已有镜头看到的景观都可能改变。导入高程、演化模式或少于四块板块的配置不提供这个选项。
- `--orientation` 从模板补齐未填的自转轴黄经和纪元本初子午线相位，保留已有角度。需要从天文层重建。同步自转天体的天空朝向由轨道决定，不套用类地行星的角度。

两个选项可以同时使用，都必须指定 `--copy-to`。本机网页调用 `GET /api/worlds/{world_name}/upgrade?template=earthlike` 检查。创建副本时向同一路径发送 POST，正文包含新 ID `name`、参照 `template`、检查结果中的 `revision` 和勾选的 `options`。分支名通过查询参数 `branch` 传入。检查后相关输入变化时，需重新核对。

### 查看世界

```bash
dreamulator list                    # 列出所有世界
dreamulator info earth              # 查看 earth 详情
dreamulator validate earth          # 校验数据完整性
```

`dreamulator validate myworld` 校验基础设定、各分支的元数据和输入文件，并沿父级检查重复定义的物理参数。只想检查某条分支及其依赖时，使用 `dreamulator validate myworld --branch coast`。错误会标明对应的分支和文件。

### 分支管理

```bash
dreamulator branch create myworld pangea --at geological   # 在地质层分叉
dreamulator branch list myworld                            # 列出分支
dreamulator branch info myworld pangea                     # 查看分支详情
dreamulator branch promote myworld pangea --as coast       # 将分支提升为独立世界
dreamulator validate coast
dreamulator build coast
```

分支从指定层分叉，共享上层数据。构建时，程序按文件从当前分支逐级查找父分支，最后查找基础世界。同层的不同文件可以来自不同分支。例如，父分支修改了行星的轴倾角和气压，子分支只修改模拟网格。子分支使用自己的网格和父分支的行星设定。仍有子分支依赖时，删除和提升都会停止并列出直接子分支。要保留当时的父级资料，可以在本机网页[固定分支历史](build-progress.md#固定分支历史)。完整快照包含这些版本。删除整个世界前需要先处理它的历史资料。

提升适用于自建世界中没有子分支的分支。程序将各级生效的输入、原始高程素材和设定文档写入新世界。只有当前分支自己固定的气候会随它转移。请先处理引用该分支的试算、区域包和画布。带有浏览器工作索引的文件夹请在浏览器内提升。

默认情况下，新世界使用分支名。可以用 `--as` 指定未被占用的世界标识。程序核对新世界和来源后才移除原分支，父分支和基础世界仍可使用。若要同时保留原分支，可改用 `dreamulator copy myworld coast --branch pangea` 复制设定。若只想删除分支，可用 `dreamulator branch delete myworld pangea`。

`--climate-source gcm` 建立固定气候分支：分支必须在 climate 层分叉，气候层直接使用一次
ExoPlaSim GCM 运行的结果，`build` 只导入预先算好的逐格字段，不做模拟。建法和校验规则见
[exoplasim-gcm.md](exoplasim-gcm.md) §9。

```bash
dreamulator branch create demo gcm-t42 --at climate --climate-source gcm
```

### 其他基础命令

```bash
dreamulator version                 # 显示版本号
dreamulator schema                  # 从 Pydantic 模型生成 JSON Schema
dreamulator delete earth            # 删除世界（--branch 可删分支）
```

---

## 完整世界快照

世界构建后，各层的生成记录会跟随已有成果进入快照。打开旧世界和恢复快照都不会自动重算。打包时的软件版本和生成地图的软件版本可以不同。缺少生成记录的旧工程仍可使用，建议在重新构建前先备份。

使用已有成果继续区域细化、生成街区、将试算采用为正式气候、创建或提升分支前，程序会检查相应的版本和依赖。若写入被暂停，仍可查看和导出可读的成果、单独试算或备份。子分支只有继承的聚落数据时，请先在该分支构建文明，再将街区保存到分支。

在本机运行 `uv run dreamulator check-upgrade myworld --template earthlike --terrain-reuse` 可额外核对能否保留天文与地形。检查分支时加 `--branch`。此选项只读，不可与另存选项同时使用。网页可在「查看升级影响」中选择「地形复用检查」。

检查通过后，本机可执行 `uv run dreamulator upgrade-climate myworld --copy-to myworld-new`，也可用 `--branch coast` 选择源分支。目标 ID 必须尚未使用。命令保留当前生效的设定、文档、天文成果和地质底图，在新工程里从气候开始重算。具有原生地形的工程会根据新的逐月来水重新生成全球河湖。仅有模拟网格的工程仍按原精度计算，不创建原生水文。两者都会重算生态和文明。原有区域细化、城市街区、试算与分支历史只留在原工程。

请预留一份新世界的磁盘空间。检查或计算失败时不会发布副本。新副本处于保护状态，可以浏览、备份和继续编写设定，不能强制覆盖固定成果。需要更换地形时，用下方的设定另存方式创建另一个世界。

`terrain_reuse.status` 为 `ready` 表示通过，`unknown` 表示证据不足，`changed` 表示来源或内容不一致，`invalid` 表示校验失败，`unsupported` 表示当前不支持。报告的 `step` 指明检查停在哪一步。通过后也不会固定或重建世界。当前另存仍只复制设定、原始素材和文档。保留地形的范围不包括随气候重算的河湖。

如果生成记录损坏或算法版本不兼容，构建会在写入前停止，`--force` 也不会绕过这项保护。可以在世界概览的构建区打开「查看升级影响」，核对保护范围和预计空间后选择「用当前设定创建副本」，或用以下命令将当前生效的输入和种子另存为独立世界。此处的模板仅用于检查，副本不应用模板改动。副本保留设定文档和原始素材。分支的继承参数会合并为独立输入。地图、细化、试算和分支历史留在原世界。副本需手动构建，届时地形和聚落可能不同。

```bash
dreamulator check-upgrade myworld --template earthlike --inputs-only --copy-to myworld-new
dreamulator build myworld-new
```

在本机服务的世界页，在「世界构建」或「世界数据」中选择「下载世界备份」，即可下载完整世界快照。命令行也支持导出同一格式。请等构建、区域细化和其他写入完成后再导出。

```bash
uv run dreamulator snapshot export myworld --output myworld.dreamulator.tar.gz
uv run dreamulator snapshot restore myworld.dreamulator.tar.gz --data-dir ./restored-worlds
uv run dreamulator serve --data-dir ./restored-worlds
```

快照保留世界及所有分支的设定、保存在世界目录中的原始高程和换算声明、已有的各层结果、地图、画布与区域包。世界目录内保存的区域细化结果随区域包一起备份；另存于世界目录之外的区域包、浏览器存储和模型缓存不在其中。没有生成的层在恢复后仍然缺失。

恢复命令会验证归档清单与各文件的 SHA-256 校验和，按原世界 ID 恢复，并拒绝覆盖同名目录。恢复不会构建任何层。快照最多包含 10 万个文件，原始文件总大小不能超过 16 GiB。快照包含用户设定和原始数据，分享前请确认这些资料可以公开。

### 将浏览器自建世界恢复到本机

用模板或高度图创建世界后，在网页的「世界数据」中下载备份。进入下载目录，将示例文件名和世界 ID 换成自己的。第一条命令直接读取整个 `.tar` 文件，无需解压。仅在恢复提示基础世界需要构建时执行第二条命令。

```bash
dreamulator snapshot restore "./myworld-world-data.tar" --data-dir "./restored-worlds"
dreamulator build myworld --data-dir "./restored-worlds"
```

命令按内容识别备份。格式 2 会核验外层全部文件的大小和校验和，格式 1 没有外层校验表。两种格式都会核对世界 ID、配置和内层快照。已有同名世界时，请选择其他目标目录。恢复会提取创建设定、随附的原始素材，以及格式 2 备份内经过校验的[世界设定文档](getting-started.md#在工程里写世界设定)，并保留原文件。格式 2 中的分支关系、分支输入、分支历史、已保存的气候试算、温度草稿和区域图层也随世界恢复。使用 `dreamulator branch list <世界名>` 查看分支。恢复命令会列出需要执行的分支构建命令。本机网页可以直接查看恢复的气候试算。温度草稿保存在 `experiments/temperature`，区域图层及其原图保存在 `packs/browser-<图层标识>/input`。在静态站[打开恢复目录](map-workflow.md#在静态站另存或恢复世界文件夹)可继续使用这些资料。只有附加资料的备份需导回对应的网页世界。含附加资料的格式 1 备份请先在网页导入再导出，让网页补齐校验表。

格式 2 的基础世界会核对创建设定、五层生成记录、算法版本、逐文件摘要、地形和水文。核对通过后可直接在本机打开地图。分支按继承顺序分别核对，只写入分叉层及其后续各层的衍生文件。分支未通过时仍保留其设定和已通过检查的基础世界。

请保留原备份。外层校验失败会中止恢复。如果没有当前成果、使用了临时种子、输入已变更、版本不兼容或缺少复用依据，恢复命令会提示构建。基础世界未通过检查时，分支也需要重新构建。

## 人工语言（conlang）

```bash
dreamulator conlang evolve <world> <lang>   # 对词汇表运行 SCA 音变
dreamulator conlang tokenize <word>         # 显示 ASCIIPA 词的 token 分解
```

`dreamulator conlang evolve` 从 `<world>/layers/civilization/input/languages/<lang>/` 读取 `sca_rules.sca` 与 `lexicon.yaml`；内置的 `earth` 与 `demo` 世界不附带语言数据，需要先在世界目录中准备这些文件。详细格式与独立 CLI 的瓦克里克语示例见 [conlang 命令行文档](../../packages/conlang/docs/cli.md)。

---

## 地形

地形生成由 `dreamulator build` 统一管理（见 [build 命令](#构建build)）。查看、导出与出图属于地图呈现，归 `map` 命令组；旧的 `terrain …` 路径仍可用一个版本，运行时提示新名字。

### 生成地形

```bash
# 完整构建（含地形）
dreamulator build <world>

# 仅跑地质层
dreamulator build <world> --only geological
```

在世界的 `layers/geological/input/terrain_config.yaml` 中调整地形。[类地样例](../../data/templates/earthlike/layers/geological/input/terrain_config.yaml)逐项说明参数的用途和调节方向。已有世界只需补入想改的字段，不要用整份模板覆盖世界设定。建议固定世界种子，一次只改一个参数，再运行 `dreamulator build <world>`。

例如，想让自动生成的大陆分出更多离岸陆壳，可以提高 `plates.crust_microcontinent_sampling.material_fraction`。默认的 `0.06` 是总陆壳的 6%，不是全球面积的 6%，也不保证形成相同比例的岛屿。想让陆上旧山带更清楚而不改变初始陆块分配，可以改 `advanced.inherited_relief_strength`。

想让内陆平原向低丘延伸，可以提高 `advanced.plain_extent`；设为 `0` 则关闭这一步。想在平原中留下更多残丘和河谷，可以提高 `advanced.plain_roughness`；设为 `0` 时整平最强。两个参数的范围都是 `0` 到 `3`，默认都是 `1`。它们只影响 Material 的六面根地形及其后续结果，不指定平原面积。

只想改变细化时的谷深，可以在已有的 `advanced` 下修改 `valleys_720m`：

```yaml
advanced:
  valleys_720m:
    erosion_my: 2.0
```

这里把 720 米档的正式侵蚀缩短到 200 万年，保留默认的谷头退缩。重新构建后按新根版生成窗口。选择样条插值时不应用这组谷地参数。浏览器自建世界可以生成原生六面高程。要调整这组谷地细化参数，请使用命令行。

### 查看地形

```bash
dreamulator map info earth --planet earth --branch terrain-dev
```

显示高程范围、板块数、种子、节点数等摘要信息。

### 打开输出目录

```bash
dreamulator map open earth --planet earth --branch terrain-dev
```

在文件资源管理器中打开地形输出目录。

### 验证地形基准

```bash
dreamulator map validate earth --planet earth --branch terrain-dev
```

使用 `benchmark.json` 记录的种子与参数重新生成地形，再与 `benchmark.json` 对比。偏差超阈值时退出码非零。

---

## 构建（Build）

### 完整构建

```bash
dreamulator build demo --data-dir data/worlds
```

命令依次构建天文、地质、气候、生态和文明。每层的摘要保存在对应的 `layers/<layer>/derived/` 目录。
标准生成世界在气候层导出逐月气候后自动计算全球河网和湖泊。文明层直接使用这次的水体范围选址，不需要再运行一次水文或文明构建。720 米及更细的区域仍按需生成。

CLI 使用快速气候核心。将 **Node.js 22.18 或更新版本**放在 `PATH` 中即可离线计算。
Python 负责世界构建、网格转换和输出，Node 运行 TypeScript 气候核心。快速核心在 1° 全球网格求解，再把结果映射到
世界的模拟网格。输出仍存入现有的逐月、年均气候包与地图图层，`climate_summary.yaml` 记录实际的 `climate_solver`。
缺少 Node.js、启用旧版辐射覆盖或母行星增温、显式将 CO₂ 设为零时，气候层会报出阻止构建的原因。已有气候结果仍可查看。
指定已有 GCM 气候数据的分支继续使用冻结的 GCM 结果。

### 按层构建

```bash
dreamulator build demo --only geological   # 只跑地质层（地形生成）
dreamulator build demo --only climate      # 只跑气候层
dreamulator build demo --layer climate     # 从气候层开始（跳过已完成的层）
dreamulator build demo --only civilization --force   # 重跑文明层并生成聚落、道路和政区
```

`dreamulator init myworld --civilization-level 2` 选择二阶文明网格，默认使用一阶。已有世界可在 `layers/civilization/input/settlement_config.yaml` 中设置 `grid_level: 2`。当子格数量超过 220 万时，改用一阶或降低环境网格数量。细分级别改变后应复核按聚落标识设置的覆盖和街区计划。

`--only civilization` 在 `layers/civilization/derived/` 中写出聚落 `settlements.json`、城际路网 `roads.json`、海上航线 `shipping.json` 和政区 `districts.json`。同一环境格允许多个聚落。格号有歧义时，覆盖文件必须使用完整标识。聚落选址和人口分配不使用命名时的随机序列。`dreamulator init myworld --naming syllabic` 选择架空音节式名称，默认的 `regional` 按地域分配命名风格，`geographic` 统一使用中文地貌式名称。已有世界可以在文明层的 `settlement_config.yaml` 中设置 `naming: regional`、`naming: syllabic` 或 `naming: geographic`，再运行 `dreamulator build myworld --only civilization --force`。相同种子、行星、聚落标识、命名规则版本和聚落输入会生成相同名称。更换命名风格时，作者指定的名称优先保留。

可选输入
`layers/civilization/input/settlement_config.yaml` 用于覆盖承载力标定、层级阈值、
中心地间距/服务范围、水源策略与站点坡度约束；
`settlement_overrides.yaml` 按稳定 ID 或格号改名、加注、锁定、排除或替换职能。
要保留原名并指定中文译名，请在对应的 `overrides` 条目中填写 `name_zh`，例如
`name_zh: 荆平`。重建文明层后，中文显示优先采用这个译名。
两个文件都可按分支覆盖，改动会被构建脏检查发现；带 `--only` 时 `--force` 只强制
目标引擎，详细字段与默认值见[文明管线](../design/pipelines/civilization/civilization-pipeline.md)。

### 分支构建

```bash
dreamulator build earth --branch climate-dev --only climate
```

在分支上构建，输出保存到 `branches/<branch>/layers/<layer>/derived/`。

### 选项

| 选项 | 说明 | 示例 |
|------|------|------|
| `--only` | 运行指定引擎并检查其依赖 | `--only climate` |
| `--layer, -l` | 先检查上游，从需要补算的最早一层或指定层开始 | `--layer climate` |
| `--force, -f` | 强制重算（跳过输出存在检查 + 禁用子阶段缓存） | `--force` |
| `--seed` | 本次使用指定种子，保留世界设定中的种子 | `--seed 123` |
| `--data-dir` | 自定义数据目录 | `--data-dir data/worlds` |

> **v0.25+**: `terrain generate` 已移除，管线执行统一归 `dreamulator build`。
> 开发调试时使用 `build --only geological`；地形参数在 `terrain_config.yaml` 中配置。

已有构建记录时，命令行和网页按各层实际使用的输入、随机种子和上游版本判断是否需要重算。只改气压会更新天体目录中的大气信息，并从气候层重算。原样再次运行 `build` 时，已有完整且匹配的结果可以复用。没有构建记录的旧磁盘工程仍按文件时间检查。

使用 `--layer civilization --force` 时，如果上游完整且有效，程序只重算文明。若气候已经过期，程序会从气候层开始补算。分支只能指定分叉层及之后的层。若构建记录显示继承的上游已经过期，命令行和本机服务会提示先在所属世界或分支重建，避免覆盖父级成果。使用 `--seed 0` 时，基础世界从天文层开始使用 0，气候分支只在气候层及其下游使用 0。星空与星系使用天文成果记录的种子。下次省略 `--seed` 时，当前世界或分支恢复使用设定中的种子。

构建命令会在世界所在磁盘复制相关输入和成果，等待所选引擎全部成功后再替换原成果。请预留副本和计算所需的空间。详情见[构建中断时](build-progress.md#构建中断时)。

浏览器自建世界的[构建选项](build-progress.md#浏览器构建选项)提供自动判断、强制全部重建、指定起点重建和单次临时种子。只生成某个引擎及其依赖的成果，请使用 CLI 的 `--only`。批量比较地形仍使用 `explore-seeds`。

### `--force` 使用场景

| 场景 | 命令 | 行为 |
|------|------|------|
| 只改 `geography.yaml` | `build`（无 `--force`） | 引擎级检查输出存在→地质引擎运行；子阶段缓存自动失效 geography 依赖阶段（plates/tectonics/terrain），mesh 从缓存加载 |
| 改引擎代码（地质/气候） | `build --force` | 跳过输出存在检查，禁用所有子阶段缓存，全量重算 |
| 只想重跑气候 | `build --force --only climate` | 地质引擎正常缓存，仅气候引擎强制重算 |
| 什么都没改，再次构建 | `build`（无 `--force`） | 引擎级跳过（输出已存在）

---

## 气候工具

### 解码 UCC 简码

```bash
dreamulator ucc decode "Dp-Slgmo-H" "Ct-Smo" "An"   # 多码同查，表格输出
dreamulator ucc decode "Dt-H" --json                 # 机器可读（脚本/校验用）
```

解析 v2 区域语法简码为完整分类（热量带·供需·修饰语·形态·相位），并校验
语法——非法码给出原因并以退出码 1 结束。语法与字母表见
`docs/ucc/specification.md` §5.4。

### 查看气候状态

```bash
dreamulator climate info demo --data-dir data/worlds
dreamulator climate info earth --branch climate-dev
```

显示温度/降水范围、Koppen 分类分布、输出文件列表。

### 验证气候精度

```bash
dreamulator climate validate earth --branch climate-dev
dreamulator climate validate earth --branch climate-dev --spatial  # 含逐 cell 空间对比
```

读取已构建的模型分支，与 ERA5 温度、GPCP 降水和 Beck 柯本参考比较。报告注明实际产物分支和求解器。

需要验证依赖：`uv sync --extra validation`

### 导入真实高程

```bash
dreamulator climate import-elevation earth --branch climate-dev
dreamulator climate import-elevation earth --branch climate-dev -n 100000  # 更多节点
```

首次使用时下载 ETOPO1 全球高程数据（约 400 MB）。导入程序保留经纬度栅格，并按六面模拟格的中心采样。

### 典型工作流

```bash
# 1. 创建气候开发分支
dreamulator branch create earth climate-dev --at geological

# 2. 导入真实高程
dreamulator climate import-elevation earth --branch climate-dev

# 3. 构建气候层
dreamulator build earth --branch climate-dev --only climate

# 4. 验证精度
dreamulator climate validate earth --branch climate-dev --spatial

# 5. 查看结果
dreamulator climate info earth --branch climate-dev
```

---

## 数据包（data）

`data fetch` 从**版本化开发数据包**下载并安装某个世界的「基础地形」（被 git 忽略、导入自真实数据的
高程、板块和水陆分类），需要索引中有与当前配方匹配的包。地球的六面参照包尚未发布，请先用上一节的高程导入命令准备独立副本。`earth` 主世界保持真实观测状态，气候计算在分支上执行。

```bash
# 地球参照包发布后，可下载基础地形并在气候分支构建
dreamulator data fetch earth --branch climate-dev --data-dir data/worlds
dreamulator build earth --branch climate-dev --only climate

# 从本地包安装（网络受限 / 断网时）
dreamulator data fetch earth --branch climate-dev --from /path/to/earth-terrain-base-*.tar.gz
```

行为：

- 按世界/分支的 `terrain_import` 配方（分辨率 / mesh 节点数 / seed）计算**兼容性指纹**，在
  `data/dev-data/index.json`（git 提交的固定索引）里查匹配包；找不到就明确报错并给出原始导入恢复命令。
- 下载需要 GitHub CLI（`gh`）。未安装时，命令会说明原因，并提示从发布页下载后使用 `--from` 安装。
- 安装前校验包摘要、清单摘要、兼容性指纹以及逐文件摘要和大小。包内必须恰好声明目标行星的四个基础地形文件；清单版本、网格格式和配方必须一致，网格不能含气候字段。
- 安装先在临时目录解包和校验，再逐文件原子替换 `maps/<planet>/` 下的基础地形。安装不覆盖 `layers/` 下的源配置，四个文件的替换不构成一次目录事务。
- 本地网格的种子或节点数与配方不同时，命令会拒绝覆盖。已有网格包含观测或模型气候数据时，命令也会拒绝安装，以保留现有参考；可以在独立数据目录准备基础地形。重复安装相同基础地形保持文件摘要一致。
- 安装后的提示会保留 `--data-dir`。直接准备 `earth` 主世界时，后续计算提示会指向 `climate-dev` 分支。

`build` 在缺少已导入地形时，若索引确有匹配包，会提示 `data fetch` 命令（否则给原始导入命令）。
没有 `data fetch` 的机器仍可用 `climate import-elevation` 走真实数据导入（见上一节「导入真实高程」）。

---

## AI 叙述

```bash
dreamulator narrate earth                  # 生成世界描述
dreamulator narrate earth --branch pangea  # 分支描述
```

需要 Anthropic API key。OpenAI 兼容接口通过 `ANTHROPIC_BASE_URL` 环境变量指定。

---

## 天球星历（sky）

`sky` 回答「在时刻 T、从天体 B 的 (lat, lon) 看去，天空里有什么」：每个目标天体
（恒星、行星、卫星）的高度/方位、黄道与赤道坐标、视直径、相位与照亮、视星等与照度、
距角、升落状态与高度变化率。引擎实现是 `engine/ephemeris.py`（纯模块），经 guard 查询
注册表暴露（`POST /api/guard/queries/sky_ephemeris`）；`--json` 输出即消费方（视频
镜头规划、FUI 数据卡、前端星图）读取的载荷。

```bash
# 向星点岛新机位在样片冻结时刻的天空（表格）
uv run dreamulator sky demo --from satellite_demo     --lat -0.106 --lon 1.121 --at 61.979

# 同一查询的 JSON（--targets 省略 = 除观测者外全部天体）
uv run dreamulator sky demo --from satellite_demo     --at 61.979 --targets planet_giant,satellite_inner --json
```

选项：`--from`（观测天体，缺省取 catalog 的 `target_body_id`）、`--lat/--lon`
（观测点，北正东正）、`--at`（catalog 历元起的天数）、`--targets`（逗号分隔或
`all`）、`--branch`、`--data-dir`、`--json`。

坐标系与约定（黄道/本体赤道/站心 ENU、自转轴阶梯、历元零点、升落窗口）见
`docs/knowledge/astrophysics/observer_sky_frames.md`。注意：观测天体的自转轴方位
不可导出时（catalog 会警告，如演示世界的气态巨行星）查询明确报错，而不是猜一个方位。

## 守护轴（guard）

守护轴（Harness）是校验 / 审计 / 设定维护的**第三条轨道**（总纲见 `docs/design/proposals/methodology/harness.md`）。
`guard` 命令组做两件事：**过期检测**（`check`）与**决策记录（ADR）台账管理**
（`accept` / `supersede` / `deprecate`）。

### 过期检测

```bash
dreamulator guard check demo [--branch <b>] [--data-dir <dir>]
```

命令检查模板引用、决策登记的输入和接受时的事实基线。输入不变时，也会比较事实。检查通过返回退出码 0；发现输入或事实变化返回 1；缺少产物、指纹或基线，或者模板无法求值时返回 2。

`divergence: intentional` 只将声明过的输入变化转为提示，事实漂移仍需复核。完整判定和继承规则见[守护台账技术参考](../design/pipelines/methodology/guard-ledger.md)。

### 决策记录台账（ADR）

ADR 是保存问题、依据和结论的决策记录。新记录放在世界或分支的设计笔记目录，以 `00NN-<slug>.md` 命名，并使用 `status: proposed`。

```bash
dreamulator guard accept demo 0001
dreamulator guard accept demo 0001 --branch variant
dreamulator guard supersede demo 0001 --by 0002
dreamulator guard deprecate demo 0001
dreamulator guard archive demo --limit 20
```

接受命令先验证事实，再保存输入指纹和模板基线。已经接受的记录没有变化时，重复接受不会写文件；需要变更结论时，先另写并接受新记录，再以替代命令关联两者。替代记录必须已经存在且已接受。

归档命令只隐藏超出容量的已接受记录，仍保留其结论并继续检查变化。弃用表示记录的前提失效。所有台账写命令都支持 `--branch`；写入分支前，该分支需要自己的设计笔记目录，继承的父世界记录保持原样。

---

## 地图、区域与画布（map / region / canvas）

地图类产品按对象分为三组：整颗星球的呈现与数据出口、单个区域的交换包与出图、大陆级画布生产链。

| 命令 | 对象 | 用途 |
|---|---|---|
| `map layers` | 整颗星球 | 按网页或模型网格的绘制方式导出彩色 PNG |
| `map layer-catalog` | 整颗星球 | 列出网页和命令行支持的图层、单位、绘制方式和海陆范围。 |
| `map globe` | 整颗星球 | 太空俯瞰镜头：地表与云纹理、双层云、大气和圆盘静帧 |
| `map plates` | 整颗星球 | 从全球 2:1 高程图推断板块边界与板块分区 |
| `region prepare` | 全球细化仓库 | 从权威真值高程与月度气候生成五图块全球条件场。 |
| `region refine` | 全球细化仓库 | 在固定全球格网上按指定档位（`90m` / `30m`）细化窗口并落盘缓存瓦片。 |
| `region status` | 全球细化仓库 | 查看条件场状态及各图块在指定档位下已落盘的瓦片数量。 |
| `region export` | 全球细化仓库 | 导出单独的高程预览。正式地形与水文请使用 `region hydrology-export`。 |
| `region index` | 在指定天体和分支上从已登记窗口重建预览索引。原始窗口和水文资格保持不变。 |
| `region hydrology-build` | 全球细化仓库 | 单独重算全球水文并输出根版本号。标准世界的完整构建已包含此步骤。 |
| `region hydrology-refine` | 全球细化仓库 | 在指定根版上细化内陆、沿海或单个溢流湖的局部矩形。通过验收才输出联合版本。 |
| `region hydrology-join` | 全球细化仓库 | 合并同一 90 米父版下的 30 米内陆核心，或同一座湖的同档矩形。命令复核水路，不改变各块高程。 |
| `region hydrology` | 全球细化仓库 | 读取窗口统计。仅在指定 `--local-preview` 时计算局部水文。 |
| `region hydrology-export` | 全球细化仓库 | 导出只读窗口。指定 `--publish` 后，API 和静态导出也可以读取它。 |
| `region hydrology-query` | 只读窗口 | 查询指定半径内最近的水体，精度不足时不返回距离。 |
| `region minecraft` | 全球细化仓库 | 把仓库窗口导出为 Minecraft Java 存档（气候群系 + 水文 + 溯源护照）。 |
| `region pack` | 单个区域 | 从世界高程与气候取样一个方形区域数据包。 |
| `region build` | 单个区域 | 生成区域包的地形预览。局部水文需要显式开启。 |
| `canvas …` | 全球画布 | 整块大陆的 90 m 画布链：规划、生成、侵蚀、水文、裁窗和总览图 |
| `region render` | 只读窗口或兼容包 | 从同版快照绘制测绘图或手绘图，也可读取已有区域包和画布裁窗。 |

静态站和本机网页可以在[区域地图或城市街区下载 Minecraft 存档](map-workflow.md#minecraft-存档)。若要指定目录、版本、种子或高世界数据包，请使用 `region minecraft`。选项 `--max-exaggeration` 设置垂直夸张上限，传入 0 时按可用高度自动适配。选区外为虚空，导出器在水体截面放置隐形屏障，防止水流出选区。

仓库窗口（`region refine` / `export` / `hydrology` / `minecraft`）支持矩形：`--span-km` 是
东西宽度，另传 `--span-km-y` 设南北高度；`export` / `hydrology` / `minecraft` 还可用 `--size-y`
设南北像素/方块数。像素间距保持各向同性（宽度/列数 == 高度/行数），y 跨度吸附到整像素。
不传 `--span-km-y` 时为方形。`region pack` / `build` 与画布裁窗仍是方形产品。

### 六面瓦片细化

新登记窗口会自动更新索引。旧工程可运行 `uv run dreamulator region index myworld --planet planet_gaia`，可用 `--branch` 指定分支，或用 `--data-dir` 指定世界目录的上级路径。该命令逐份读取快照并重新生成候选清单，不运行水文模拟，不更改原目录名。

标准生成世界在构建地质时生成六面高程。本机类地模板默认每面为 2560 × 2560 像元。气候层在同一网格计算全球水文，通过校验后才切换当前根版。`layers/climate/derived/climate_summary.yaml` 中的 `hydrology_revision` 和对应星球的 `refinement/terrain-pyramid/root/current` 记录这个版本号。`build --only climate` 也会执行气候层的水文步骤，但不重算下游。

导入世界保留原图，按球面重叠面积采样到水文网格。浏览器自建世界与本机构建都使用全球高程和配套月气候计算全球河湖。水文计算失败时，构建在气候层停止并报告原因。已发布世界的局部水文窗口由发布者另行准备。

切换全球水文版本不会移动已有聚落。要按当前湖海范围重新选址，在同一世界和分支运行 `uv run dreamulator build myworld --layer civilization --force`。该命令同时重算道路、航线和政区。若没有匹配的全球水文，文明层使用地形与模型湖泊，在地图上标明来源。
若 `terrain/truth.json` 没有 `cube`，默认命令仍构建经纬度根版。显式加 `--cube` 可以从已有经纬度图另建六面版本，但不会切换当前根版，站点也不会自动读到该版的窗口。

用 `--window` 依次给出纬度、经度和正方形窗宽（千米），程序按球面位置选取覆盖窗口和采样外围的完整瓦片。下例的坐标只是示例，请根据自己的世界选择内陆位置。

```powershell
$root = (Get-Content -Raw data/worlds/myworld/maps/planet_gaia/refinement/terrain-pyramid/root/current).Trim()
$pair = uv run dreamulator region hydrology-refine myworld --revision $root --tier 30m --window -1.77671448 -45 1.4
if ($LASTEXITCODE -ne 0) { throw "No verified pair was produced." }
uv run dreamulator region hydrology-export myworld --revision $root --pair $pair --tier 30m --lat -1.77671448 --lon -45 --span-km 1.4 --publish -o exports/river.json
```

已知地址时，可把 `--window` 换成 `--tile 4,8319,1097 --tile 4,0,1097`。三个整数依次表示深度、横坐标和纵坐标。深度 2、3、4 分别对应 720 米、90 米和 30 米档。可重复指定同档瓦片，地址取决于星球半径。程序自动补齐所需父块，不需要先算所有兄弟瓦片。

默认在 720 米档使用谷网，也可选 `--terrain-720m spline`。90 米和 30 米档默认使用样条。分档选择 `td` 时，程序根据网格倍率使用 Terrain Diffusion（TD）或随软件安装的 E3 模型。

在支持文件空间预留和映射页回收的系统上，细化命令会借用系统临时目录，减少常驻内存。标准档每面 2560 像素，解码后的根版高程和五列水文数据合计约需 1.06 GiB 临时空间，不含模型权重和推理图幅。系统不支持或无法预留空间时，相应的列改用内存，峰值可能更高。临时文件不需要随世界备份。

新建六面 90 米档时，如果每个父格沿单轴细分八倍，`--terrain-90m td` 根据实际的 720 米地形生成细节。除了 90 米模型，还需要 `xandergos/terrain-diffusion-autoencoder`。首次运行会从 Hugging Face 获取固定版本，离线运行前需在模型环境中缓存两者。小型条件模型随软件安装。程序优先使用 CUDA，没有 CUDA 时使用 CPU。

新建六面 30 米档时，如果每个父格沿单轴细分三倍，`--terrain-30m td` 使用 E3，按水文处理后的 90 米地面生成细节。E3 在 CPU 上运行，本身不要求外部 TD 环境，也不受 TD 的纬带和日界线限制。其他倍率的模型档使用全球地形和气候驱动的 TD。已有档位续建时保留原配方，包括使用 TD 的 30 米档。权重缺失或校验失败会停止计算，不会自动改用样条。

以下示例先验收 720 米档，再续建两档。请将 `--td` 的值替换为带独立 `.venv` 的模型仓库路径。

```powershell
$base = uv run dreamulator region hydrology-refine myworld --revision $root --tier 720m --window -1.77671448 -45 1.4
if ($LASTEXITCODE -ne 0) { throw "No verified 720m pair was produced." }
$fine = uv run dreamulator region hydrology-refine myworld --revision $root --parent $base --tier 30m --window -1.77671448 -45 1.4 --terrain-90m td --terrain-30m td --td C:\models\terrain-diffusion
if ($LASTEXITCODE -ne 0) { throw "No verified fine pair was produced." }
```

`--tile` 和 `--window` 指定的是核心范围。程序在每档核心外自动补一圈共边或共角的过渡瓦片，让细节逐渐减弱，不把完整细化的地面直接接到粗格。例如，面内单块请求实际计算 1 块核心和 8 块过渡。父档先覆盖这 9 块，再补它自己的过渡带。地形和水文使用同一片过渡后的地面。清单中 `cores` 是核心，`tiles` 包含过渡带。

用 `--parent` 追加瓦片或继续细化时，省略 `--terrain-720m` 和已有档的生成器选项。程序保留已有核心的地面，按新范围重算过渡带和水路，不允许中途更换同一档的生成器或水文模式。需要新算模型块时仍需模型环境。TD 可跨立方体面缝，也可跨南北纬 25° 的模型分界线。每个瓦片连同计算外围须位于南北纬 50° 之间，不含两端，且不能跨日界线。不满足条件时命令报错，不会改用样条。失败不改写原版。单档含过渡带最多处理 1,048,576 个子像元，导出窗口连同插值外围最多包含 262,144 个像元。

**选择水文模式。** 新建六面联合版本默认使用 `--water-mode simple`。程序在各档局部挖低或填高河床，调整两岸地形并重算支流。90 米档在填洼后的等高区选路时会尽量避开横穿陡坡的长直段，局部挖填量可能增大。30 米档从修整后的 90 米地面细化，不再对横坡额外计费。两档在水路确定后都会保留本档河床和水路，让挖填量向两岸逐渐减小。重新生成 90 米地面可能改变 30 米档的支流位置。

即使流量小到地图不画河线，程序也会修整已登记的湖口下泄通道。细化后，继承湖中能沿不高于海平面的共边低地连到外海的部分归入海洋。与外海隔开的近岸洼地按月蓄水，水位达到溢口后才排水。地图显示这些湖盆的满水范围，不是逐月岸线。已有版本不会自动改变。要按当前算法重新计算整片选区，请从根版新建联合版本，不要用 `--parent` 复用已有核心。

需要严格核验父子河网与下游湖泊收支时，使用 `--water-mode strict`。核心或过渡带覆盖登记湖海或湖泊溢流入口时不发布。细化允许局部分水岭移动。本地产水改流到其他湖泊或海洋的总量只作诊断，外来水去向、主河跨边流量和接收水体月量仍须通过核验。

要查看未经河床修整的地形，使用 `--water-mode display`。该模式沿用父层水体和水位，湖海边缘可能沿父格截断。`simple` 和 `display` 都核对选区逐月水量，不保证每段河床处处下坡，也不重算全球湖泊收支。两者的快照均为 `state: display`，查询和制图回执用 `water_mode` 区分具体算法，并标明 `strict_verified: false`。三种模式在失败时都不会自动切换。

以下命令从已构建的六面世界直接生成两档 TD 细节并制图。请把模型路径和选区替换为本机实际值。若只想验通文件流程，省略两个 `td` 选项和 `--td` 路径即可使用样条。

```powershell
$pair = uv run dreamulator region hydrology-refine myworld --revision $root --tier 30m --window 27.0629 -43.7096 6 --terrain-90m td --terrain-30m td --td C:\models\terrain-diffusion
if ($LASTEXITCODE -ne 0) { throw "No display pair was produced." }
$sha = uv run dreamulator region hydrology-export myworld --revision $root --pair $pair --tier 30m --lat 27.0629 --lon -43.7096 --span-km 6 --publish -o exports/display.json
if ($LASTEXITCODE -ne 0) { throw "No display window was produced." }
uv run dreamulator region render exports/display.json --revision $root --sha256 $sha --style survey -o exports/display-sheet
```

排查验收失败时，给细化命令加 `--trial-output exports/cube-trial`，目录必须尚不存在。`trial.json` 记录覆盖范围、逐月水账残差和所选模式的检查结果。各档的 `depth-*.npz` 保存高程、填洼水位、流量和水路。`pixels` 是本档的全局像元编号，`receiver` 是同一文件内的下游数组下标。值为 −1 时，`outside_parent` 指向父级的外部像元；若两者都是 −1，展示版用 `receiving_body` 标识本地接收水体。试算不会发布联合版本，不能作为 `--pair` 制图、发布或查询。

### 从全球金字塔制图

全球地形和河网只需生成一次。下面的 PowerShell 示例在空数据目录中创建一个类地世界。
请安装 Python 3.12 或更高版本、uv 和 Node.js 22.18 或更高版本，在软件仓根目录运行。
地形和水文计算使用项目自带的引擎，制图需要 `terrain` 依赖组，
不需要下载细化模型。已有世界请跳过初始化，并确认地质和气候构建成功。

```powershell
uv sync --locked --extra terrain
$env:UV_NO_SYNC = "1"
$env:DREAMULATOR_DATA_DIR = "$PWD/exports/water-example/worlds"
uv run dreamulator init terra17 --template earthlike --seed 20261220
uv run dreamulator build terra17 --force
if ($LASTEXITCODE -ne 0) { throw "World build failed." }
$rev = (Get-Content -Raw "$env:DREAMULATOR_DATA_DIR/terra17/maps/planet_gaia/refinement/terrain-pyramid/root/current").Trim()
$file = "exports/water-example/west.json"
$sha = uv run dreamulator region hydrology-export terra17 --revision $rev --lat -37.55 --lon 16.875 --span-km 560 --publish -o $file
uv run dreamulator region render $file --revision $rev --sha256 $sha --style survey -o exports/water-example/sheet
uv run dreamulator region hydrology-query $file --revision $rev --sha256 $sha --lat -37.55 --lon 16.875 --radius-km 12 --max-spacing-m 5000
```

`$rev` 固定全球版本，`$sha` 固定窗口文件的内容。最后两条命令只读该文件，在离线环境中也可执行。
测绘图写到 `sheet/topo.png`，`sheet/topo.source.json` 记录实际档位、格距、投影和瓦片来源。
`--style hand` 生成手绘图。增加 `--res` 只增加展示像素，不会生成新的地形或河流。
`--publish` 只登记本机可供 API 和静态导出读取的窗口，不会上传文件。

`hydrology-query` 找到水体时，`pixel` 标识命中的全球原生格，`body` 给出水体信息。
河流的 `pixel_q_m3s` 是命中格的年均流量，`receiver_pixel` 指向下一格。`body.q_m3s` 是整段河的
下游端流量，`body.downstream` 为 `ocean` 时，该值就是这条河的入海流量。湖泊的 `body.q_m3s`
是溢流量，`body.level_m` 是湖面高程。海洋的 `ocean_pixel_inflow_m3s` 是流入该海格的总量，
可能包含多条水路，不能当作某一条河的流量。流量单位均为立方米每秒，高程单位为米。

**经纬度根版的局部细化。** 以下 `--box` 示例只适用于已有经纬度根版，不接续新建六面世界。请换成对应的世界名和根版号。新建世界请用[六面瓦片细化](#六面瓦片细化)。
经纬度水文根层的原生行距在半径 6371 千米、宽 8192 像元的星球上约为 4.89 千米。
`region hydrology-refine` 按根层像元选取矩形。`--box` 依次给出上、左、下、右边界，
从左上角的零开始计数，不包含下边和右边。以下命令需要 Node.js 运行共享格网代码。
这个 30 米示例显式选择保均值样条作为 720 米起始地面，以便复现该窗口的水文结果。

```powershell
$pair = uv run dreamulator region hydrology-refine terra17 --revision $rev --box 1219 302 1223 310 --tier 30m --terrain-720m spline
if ($LASTEXITCODE -ne 0) { throw "The requested joint window was not accepted." }
$fine = "exports/water-example/core.json"
$pin = uv run dreamulator region hydrology-export terra17 --revision $rev --pair $pair --tier 30m --lat 36.3427734375 --lon -166.552734375 --span-km 6 --publish -o $fine
```

**只构建 720 米地形和水文。** 命令默认用 `valleys` 生成地形。
它根据根层地面和来水生成谷网，再模拟侵蚀和沉积，不下载模型，也不需要先算 90 米。
下例使用根图第 1790 至 1793 行和第 672 至 677 列。请按自己的世界选择范围，不能假定每个选区都能通过水文核验。

```powershell
$middle = uv run dreamulator region hydrology-refine terra17 --revision $rev --tier 720m --box 1790 672 1794 678
if ($LASTEXITCODE -ne 0) { throw "No verified 720m pair was produced." }
```

需要更快的插值地面时，可选 `--terrain-720m spline`。谷网比样条计算更慢，在大河附近更容易被拒绝。
谷网要求根图宽高比为 2:1、宽度能被 16 整除、
每个根格沿单轴细分为 3 至 12 格，且求解范围和外围不越过极点。程序不会在失败时改用样条。
内陆地面会根据细化范围外的出口高度重新塑形，局部可能改动数百米。要保留已验地形，请固定其联合版本，
不要换一个更大的选框重新生成。从根层请求 90 米或 30 米时，这个选项只决定起始的 720 米地面，
更细两档默认用保均值样条。指定 `--parent` 或 `--preview` 时沿用已有地面，不可再传 `--terrain-720m`。

**给内陆细档添加模型细节。** 用 `--terrain-90m td` 和 `--terrain-30m td` 分别选择 Terrain Diffusion（TD）。
两档可以单独选择，未指定的档位仍用 `spline`。从已验 90 米版本续建时，只能给新建的 30 米档选择 TD。
模型根据全球高程和气候生成细节，程序把细节叠加到父层决定的坡面上，再从新地形核算水路。
选区及相应过渡带可以跨南北纬 25°，但不能到达南北纬 50° 或跨日界线。经纬度根版的湖岸和海岸不支持 TD。
模型缺失、计算失败或水文未通过时，命令不会自动改用样条。

以下独立示例使用已构建地质和气候的 `demo`。请在指向该世界所在数据目录的终端运行，
将 `$td` 换成已安装[独立虚拟环境的模型仓库](../knowledge/cartography/terrain_diffusion.md)的绝对路径。
也可以设置 `DREAMULATOR_TD_DIR` 并省略 `--td`。首次运行需要下载所选档位的固定版本权重，离线运行须提前缓存。
Windows 下模型仓的解释器是 `.venv\Scripts\python.exe`。以下命令从包含 `demo` 的软件仓根目录运行，
假设已安装本节开头列出的依赖。若切换过 `DREAMULATOR_DATA_DIR`，请先确认该目录中有 `demo`。

```powershell
$td = "D:\models\terrain-diffusion"
if (!(Test-Path "$td\.venv\Scripts\python.exe")) { throw "Missing TD environment." }
uv run dreamulator build demo --force
if ($LASTEXITCODE -ne 0) { throw "World build failed." }
$data = if ($env:DREAMULATOR_DATA_DIR) { $env:DREAMULATOR_DATA_DIR } else { "data/worlds" }
$rev = (Get-Content -Raw "$data/demo/maps/satellite_demo/refinement/terrain-pyramid/root/current").Trim()
$pair = uv run dreamulator region hydrology-refine demo --planet satellite_demo --revision $rev --tier 30m --box 1740 1029 1742 1031 --terrain-90m td --terrain-30m td --td $td
if ($LASTEXITCODE -ne 0) { throw "No verified 30m pair was produced." }
$file = "exports/water-example/td-30m.json"
$pin = uv run dreamulator region hydrology-export demo --planet satellite_demo --revision $rev --pair $pair --tier 30m --lat 13.4912109375 --lon -134.736328125 --span-km 6.5 --publish -o $file
if ($LASTEXITCODE -ne 0) { throw "Window export failed." }
uv run dreamulator region hydrology-query $file --revision $rev --sha256 $pin --lat 13.4912109375 --lon -134.736328125 --max-spacing-m 32 --radius-km 3 --seasonal
if ($LASTEXITCODE -ne 0) { throw "Window query failed." }
uv run dreamulator region render $file --revision $rev --sha256 $pin --style survey -o exports/water-example/td-sheet
```

要比较同一窗口的各档，导出时保留 `$pair`，分别指定 `--tier 720m` 和 `--tier 90m`，并更换输出文件名。
导出全球根图时使用 `--tier truth` 并省略 `--pair`。每个文件都有自己的 `$pin`。
在 `td-sheet/topo.source.json` 中核对 `tier` 为 `30m`、`fallback` 为 `null`，且 `tiles` 指向本次的 `$pair`。
`source_spacing_m` 是原生格距，`display_spacing_m` 只反映输出图片的尺寸。

以下可选步骤按同一中心逐级缩小窗口，分别从全球根版和刚才的联合版本生成四张测绘图。
要固定范围对比细节，请把四个宽度都设为 6.5 千米。

```powershell
$widths = [ordered]@{truth=800; '720m'=17; '90m'=12; '30m'=6.5}
foreach ($tier in $widths.Keys) {
    $span = $widths[$tier]
    $selection = @()
    if ($tier -ne 'truth') { $selection = @('--pair', $pair) }
    $file = "exports/water-example/zoom/$tier.json"
    $pin = uv run dreamulator region hydrology-export demo --planet satellite_demo --revision $rev --tier $tier @selection --lat 13.4912109375 --lon -134.736328125 --span-km $span --publish -o $file
    if ($LASTEXITCODE -ne 0) { throw "Export failed: $tier" }
    uv run dreamulator region render $file --revision $rev --sha256 $pin --style survey -o "exports/water-example/zoom/$tier"
    if ($LASTEXITCODE -ne 0) { throw "Render failed: $tier" }
}
```

在内陆从根层请求 30 米时，命令依次生成 720 米外围、90 米过渡区和 30 米核心，每级外扩一圈根格。
也可只请求 `720m` 或 `90m`。`--preview` 可指定覆盖外围的
720 米原生候选版本，`--parent` 可指定已验的较粗联合版本，二者不能同时使用。已有父版必须包住新选区及过渡带。
指定 `--parent` 时，程序不会改写已有地形或水路。程序记录经过过渡框的水量，
但不会为了让水路经过框角而调整坡面。各档仍须满足它与各祖先之间的水量限额。
如果选区和过渡区都是陆地，外围核算用到的湖泊和海洋可以沿用根层水位，不要求用户扩大选区。
如果过渡区本身覆盖湖海、细化会替换湖泊溢口，或水流直接进入水体而无法核对原入水位置，命令仍会拒绝联合版本。
目标矩形本身含海格时，不传 `--preview`，命令将直接在同一矩形内生成各档沿海地形，不外扩过渡带。
用 `--parent` 从已验沿海版本继续时，必须保持原矩形。瓦片内的水路可以重排，跨界来水和区外河口仍须接续。
沿海选区须为核算留出十二格外围，核算框内暂不支持湖泊。若原地形未通过验收，命令会尝试调整粗细格交界的下坡接收点，
必要时微调陆地主河和支沟附近的坡面，再从保存的高程重新计算水路。程序不移动海岸线，也不改写已验父版。

选区只涉及一座有溢流的湖泊时，不传 `--preview`，各档使用同一矩形，续建时也不能改变范围。
请把原溢口和部分湖面留在选区外。全湖及选区的外围须留出十二格，紧邻的核算框中不能出现其他湖泊或海洋。
程序核对共享湖岸、湖面连通、来水和逐月收支。暂不支持整湖替换或闭流盆地。

新建的全球根层、720 米、90 米和 30 米河网分别从年均流量每秒 50、约 2.06、0.1 和 0.01 立方米起登记河段。
较小的水流仍参与汇流，但不要求细化后保留它们的路径。细层新出现的河流在下一次细化时才受保护。
内陆细化按全球根层每 256 行和每 256 列的瓦片边界验收。选区完全位于一块内时，不在正中另划接缝。
主河可以沿同一条瓦片边移动，但必须核对过缝方向、共同来水和下游去向。
过渡区和核心区各自的外缘仍需与周围地形接续。续建时沿用父版已有的边界。
细化不要求复刻块内的分水线、汇合顺序或河口位置。例如，同一瓦片内的坡面可以改流到相邻入海口。
若改变跨块去向、区外登记断面或接收水体，仍须核账。不同的湖泊不能相互替代，湖泊溢口和逐月收支也必须保持。
相邻两档各自允许 0.5% 的水源去向差异。30 米档还要分别对 720 米档和根层满足 1% 和 1.5% 的限额。
小河的年均和逐月流量另按[断面流量限额](../design/pipelines/map/region-hydrology.md)核对。
例如，每秒 5 立方米的小河在相邻两档间允许相差约每秒 0.206 立方米。多股小水流不能代替一条受保护的主河。

水文未通过时命令以状态码 1 退出，
标准错误中的 JSON 给出失败档位、原因和 `candidate`。请求精度的地形保存在星球地图目录下的
`refinement/terrain-pyramid/root/<根版本>/candidates/<candidate>/elevation_m.npy`，单位为米。
同目录的 `manifest.json` 标明 `unverified`，该候选没有水文，不能用作 `--pair`。

谷网和样条生成的内陆矩形、过渡区和沿海矩形都可以跨日界线。左列要在根图内，右边界沿经度向东继续计数。
例如根图宽 8192 格时，`--box 118 8189 122 8195` 取最后三列和最前三列，共四行六列。
导出时 `--lon 180` 和 `--lon -180` 指向同一条经线。是否通过水文验收取决于实际地形和水路。
选区不能越出南北行界或超过一周。跨线细化要求根图宽度是 256 格的整数倍。指定 `--preview` 时，选区和过渡区不能跨线。
地形已生成但水文核算框越过极点、重复覆盖同一经度、湖岸跨线或外围不足时，命令会报告 `unsupported_footprint`，
仍保留请求档位的地形。若谷网求解块本身缺少非极区外围，地形生成会直接失败，不会产生候选。

如果 `$west` 和 `$east` 是同一已验 90 米父版下两个 30 米核心的完整版本摘要，可以合并后导出：

```powershell
$joined = uv run dreamulator region hydrology-join terra17 --revision $rev --pair $west --pair $east
```

每个输入都要单独指定 `--pair`，也可把上一次的合并结果作为输入。相接的核心必须拼成完整矩形，
不能重叠。分离核心之间仍使用原来的 90 米地形和水文，跨过空隙的窗口不能按 30 米导出。
合并后使用新输出的摘要指定 `--pair`。合并失败时，原版本仍可用。

同一全球根版上，同一座湖的相邻矩形也能用这条命令合并。各矩形可以独立构建，但最高档和 720 米生成器必须相同，
且合起来必须恰好填满一个矩形。比如将四个角分别建到 30 米后，可一次传入四个 `--pair`，
也可先合并北侧两角和南侧两角，再合并这两个结果。合并时各档高程保持不变，程序重新计算整片水路。
即使各角都通过了检查，合并后若湖面接触范围、跨块来水或逐月收支不再满足要求，程序也会拒绝合并。

如果已有通过联合验收的内陆、沿海或湖岸地形和水文，可以给 `region hydrology-export` 加上
`--tier 90m --pair <联合版本的完整摘要>`。可请求的细档为 `720m`、`90m` 和 `30m`。
`--revision` 仍指定全球水文根版本。导出不会生成细档，也不会自动选择最近的联合版本。
不指定 `--pair` 时，默认只能读取 `truth`。已指定的版本若缺失或不匹配，导出会报错。

窗口连同外围每边至多 512 个原生像元。细档覆盖不足或窗口过大时，默认拒绝导出，不改写目标文件。
只有显式指定 `--allow-fallback`，才逐档尝试更粗的同版地形与水文，并记录实际档位和原因。
`region hydrology` 和 `region minecraft` 同样默认读取 `truth`，指定细档时也遵守这个约定。
对于已经降档的快照，`region hydrology-query` 必须另加 `--allow-fallback` 才会返回查询结果，
且仍然检查最大格距。请求 90 米或 30 米时，可用 `--review <拒绝报告的完整摘要>` 附上对应的验收失败原因。
查询距离量到水体所在的原生像元边缘，不能代替实际河岸测量。查询半径为 1 千米时，根层返回 `insufficient_precision`，
不代表附近没有水。`--seasonal` 允许查询季节河，默认只考虑常年河、已确认的湖泊和海洋。
窗口未覆盖整个搜索圆时返回 `missing`，应导出更大窗口。全球输入变化后请重建根层并重新导出。
算法、覆盖上限和接口见[区域水文通道](../design/pipelines/map/region-hydrology.md)。

已有区域包和画布仍可用于独立预览。它们不会覆盖金字塔中的正式地形或河网。

`dreamulator terrain info|export|validate|open`、顶层 `render` 与 `dreamulator export …` 是旧路径，仍可用一个版本：运行时会提示新名字，帮助里不再列出。

### 整球图层（map layers）

命令行把模型网格中的图层按同一经纬度范围导出为彩色 PNG。多张图使用相同的输出尺寸时，可以在绘图软件中叠放。命令和网页共用 `palettes.json` 色标。网页平滑图还会按地表高程和周围网格重新采样，因此不能保证与导出图逐像素相同。

```bash
dreamulator map layers demo                                # 默认 5 张图，分辨率取 map.yaml
dreamulator map layers demo --layers terrain,koppen        # 指定图层（逗号分隔）
dreamulator map layers demo --grid 4096x2048               # 指定输出分辨率 WxH
dreamulator map layers demo -l terrain --graticule 30      # 叠加经纬网（每 30° 标注，默认不叠加）
dreamulator map layers demo --output out/ --data-dir data/worlds
dreamulator map layers demo -l temperature,precipitation,pressure,slp  # 气候图层
dreamulator map layers demo -l koppen,temperature --mesh <其他网格>    # 渲染另一份网格（如 GCM 投影）
dreamulator map layers demo -l temperature_diff,koppen_agreement \
    --mesh <网格A> --compare-mesh <网格B>                                  # 差值图层：A − B
```

要在网页和命令行之间复用设置，先用 `map layer-catalog` 查看两端支持的图层。下面的例子导出地形和年均温。将 ZIP 解压后，在同一世界、分支和天体的[地图导出面板](map-workflow.md#把全球图层带到绘图软件)载入 `manifest.json`。反向操作时，把网页保存的设置文件作为 `--request` 的输入。

```bash
dreamulator map layer-catalog
dreamulator map layers demo -l terrain,temperature --grid 1024x512 --zip -o exports/maps
dreamulator map layers demo --request exports/maps/manifest.json -o exports/replay
dreamulator map layers demo --request exports/web.json --zip -o exports/redraw
dreamulator map layers demo --request exports/web.json --use-local-render -o exports/mesh
```

`--zip` 把 PNG 和清单打包为 `layers.zip`。`--manifest` 将清单与 PNG 分开写入目录。`--request` 接受设置 JSON 或解压后的清单，默认分开输出。输入文件提供图层、尺寸和经纬网间距，这三项不能再从命令行指定。分支须用 `--branch` 显式匹配。比较网格等本机文件仍要手动指定路径。

这三个选项使用宽高比 2∶1、最高 8192 × 4096 像素的全球图幅，在像素中心采样。普通 PNG 命令包含网页图层时也在像素中心采样。仅按模型网格绘制的普通 PNG 从西经 180° 起列，首尾两行为两极。

地形、年均温、年降水量和农业适宜度共用网页绘制程序。地图具备元数据和原始高程 PNG 时，直接导出宽度为 1024、2048 或 4096 像素的 2∶1 图幅默认使用该程序，需要 Node.js 22.18 或更高版本。网页绘制使用高程栅格，平滑连续变量，对陆地温度做高程订正，并保留海洋上的温度和降水。CLI 会列出各图层采用的绘制方式。

`--request` 按清单逐层复现绘制方式。网页清单缺少高程、指定其他网格或叠加经纬网时会报错。要明确改用模型网格，请加 `--use-local-render`。模型网格模式按格设色，温度和降水只覆盖陆地。直接导出其他尺寸、指定网格文件、叠加经纬网或缺少高程时，CLI 使用模型网格绘制。命令行遇到逐月设置或仅网页支持的图层会拒绝整个请求。

| 图层 | 类型 | 字段 | 说明 |
|------|------|------|------|
| `terrain` | 自适应高程色带 | `elevation` | NOAA ETOPO1 海洋 + ESRI 陆地，水深加深 |
| `koppen` | 分类（Beck 2018） | `koppen_class` | 海洋回退 `Ocean` |
| `biome` | 分类（Whittaker） | `biome` | 未匹配处透明 |
| `agriculture` | 0–100 连续 | `agriculture_score` | 仅陆地 |
| `habitability` | 0–100 连续 | `habitability_score` | 仅陆地 |
| `plate_motion` | 板块速度 | 欧拉极 | 需要 `geology/plates.json` |
| `temperature` | −40…+40 °C 连续 | `temperature_C` | 仅陆地，与前端温度图层同色标同区间 |
| `precipitation` | 对数连续 | `precipitation_mm` | 仅陆地，log10(P+1)/log10(30001)，与前端一致 |
| `pressure` | ±5 hPa 发散 | `pressure_anomaly_annual_hpa` | 陆地与海洋；`slp_reduction_unreliable` 的格点透明 |
| `slp` | ±12 hPa 发散 | `slp_annual_hpa` | 陆地与海洋；画的是相对自身纬向均值的偏差（作用中心是经度特征，否则会被气压带盖住）；`slp_reduction_unreliable` 的格点透明 |
| `temperature_diff` | ±20 K 发散 | `temperature_C` 之差 | 需要 `--compare-mesh`；仅陆地，区间同前端误差图层 |
| `precipitation_diff` | ±2000 mm/年 发散 | `precipitation_mm` 之差 | 需要 `--compare-mesh`；仅陆地 |
| `slp_diff` | ±8 hPa 发散 | `slp_annual_hpa` 之差 | 需要 `--compare-mesh`；两边各自化为相对纬向均值的偏差后相减，所以各自的参考基准抵消 |
| `koppen_agreement` | 三类 | `koppen_class` | 需要 `--compare-mesh`；绿＝同一类，黄＝同一大组，红＝不同大组 |

`--mesh` 渲染指定的网格文件而不是世界的构建产物，地图元数据（分辨率、海平面）仍取自世界；
`--compare-mesh` 指定差值图层的参照网格，两者必须是同一套格点。

输出为 RGBA PNG（未着色处透明），文件名 `<layer>.png`。

### 板块边界推断（map plates）

从任意全球 2:1 等距圆柱高程图推断板块边界。该命令不在默认构建链里，
只在显式执行时运行；模型和特征是地球标定的，对架空世界的结果应视为参考而非物理真值。
模型以扁平树数组随包发布，运行时只依赖已有的 NumPy 和 Numba，不需要额外安装。

```bash
# 带海底的全球高程图（mapping 取图的高程范围）
dreamulator map plates world.png --mapping range --min-m -11000 --max-m 9000 \
    --ocean-mode full -o exports/plates/world

# 只有陆地高程的图；海洋由中轴脊 + 年龄–深度 + 陆架估算
dreamulator map plates land-only.png --mapping threshold --sea-level 0.5 \
    --ocean-mode backfill -o exports/plates/land-only

# 复用已构建的 200k 网格，避免首次生成
dreamulator map plates data/worlds/earth/maps/planet_earth/terrain/exchange.png \
    --mapping range --min-m -10765.7 --max-m 7487.4 \
    --mesh data/worlds/earth/maps/planet_earth/mesh/cvt_mesh.msgpack.gz \
    --geojson -o exports/plates/earth
```

输入必须是 2:1、宽度不超过 4096；`--mapping-file` 可读入 `ElevationMapping` YAML。若高程图旁边有 `map.yaml` 且没有显式改高程映射，CLI 会自动采用其中的 `elevation_min_m`/`elevation_max_m`/`sea_level_m`。
默认输出 `exports/plates/<stem>/`，包含 `plates.png`、`plate-ids.png`、
`plate-boundaries.png`、`boundary-field.png`、`plate-candidates.json` 和 `run.json`。候选板块没有运动参数，不能直接替代世界的 `geology/plates.json`。
`--geojson` 额外写出 `plate-boundaries.geojson`。首次运行若没有网格缓存，会生成并缓存
每面边长 160 格的六面网格。详细算法和模型卡见
[板块边界推断](../design/pipelines/map/plate-inference.md)。

### 目录迁移（map migrate-layout）

把旧世界平铺的 `maps/<planet>/` 文件移入 `terrain/`、`mesh/`、`geology/`、`climate/`
子目录，并写入 `data_model.layout_version`。读取端仍保留旧路径回退，迁移可重复执行；
规范文件已存在时不覆盖，冲突会列出。

```bash
dreamulator map migrate-layout demo --dry-run   # 只报告
dreamulator map migrate-layout demo             # 迁移根世界与所有分支
dreamulator map migrate-layout demo --branch climate-dev
```

### 区域数据包（region pack）

裁剪一个以千米为边长的正方形区域，产出外部渲染器（Gaea / Blender 链）直接消费的数据包：

```bash
dreamulator region pack demo --lat 0 --lon 0 --span-km 2350
# → data/worlds/demo/packs/demo-0_0_2350km/input/{height.meters.npy, height.png, height.gaea.png,
#    color.png, precipitation.mm.*, temperature.C.*, ice.m.*, npp.gc_m2_yr.*,
#    headwaters.png, koppen.*, biome.*, meta.json}
# pack 根目录布局：input/（引擎通道）+ gaea-out/（Gaea 产物）+ color/（着色产物）
dreamulator region pack demo --lat 30 --lon -40 --span-km 1200 --output data/worlds/demo/packs/my-shot
dreamulator region pack demo --no-climate   # 只出高度 + 配色（旧行为）
dreamulator region pack demo --seafloor-clamp -800   # height.gaea.png 的海底压平深度
dreamulator region pack demo --out-res 4096   # 数据包栅格分辨率（默认 2048，正方形）
```

数据包的输出分辨率与源分辨率分开设置。导入过全球高程图的世界优先从保留的原图采样，气候仍取计算网格。没有保留原图的世界从网格插值高程。连续的网格通道使用格心插值，类别通道取最近格。所有通道共用同一方形输出窗口。

高度主通道是 float32 米值的 `.npy`（精确无编码损失）；配色 PNG 与前端同一调色板单源；
`meta.json` 记录物理范围、千米/像素与源 mesh 指纹。pack v4 起区域窗口是局部方位等距
投影（`meta.json` 的 `projection` 字段；与全球画布链共用 `map/td_canvas.py` 的换算单源）：
窗口在任意纬度都是真实千米正方形，极区中心与跨 ±180° 经线的窗口都可直接导出，
只有 span 触及对跖点（πR）才会被拒绝。

`height.gaea.png` 是 Gaea 2 专用的高程变体：海底按 `--seafloor-clamp`（默认 −400 m）
预压平后按新量程归一（记录在 meta 的 `height_gaea_png_range_m`），因为 Gaea 2.3 的
Terrain Definition 有 Height ≤ 10 km、Width ≤ 2400 km 上限，深海沟不压平就装不下。
喂给 Gaea 时区域 span 建议 ≤ 2350 km；操作配方见
[gaea-video-chain.md](gaea-video-chain.md)。

#### 独立局部高度图

局部图可以直接生成区域包。源图需要是正方形，图像上方代表北方。`--px-km` 指定源像素的千米尺度，
所以窗口边长由源图像素数乘该尺度决定；`--out-res` 只改变包内分辨率。

```bash
dreamulator region pack --from-image local.png --px-km 0.35 \
    --z-range=-200,3000 --climate-file local-climate.yaml \
    --lat -41 --lon 174 --out-res 3072 -o exports/local-pack
dreamulator region build exports/local-pack --td <terrain-diffusion-repo>
dreamulator region render exports/local-pack --style survey -o exports/local-survey
```

`--z-range` 把整数图的全量程映射为米值。也可以改用 `--mapping-file mapping.yaml`，
其字段与[高程导入契约](../design/pipelines/map/map-system.md)的映射模型相同。
已经带米值的浮点 TIFF 使用 `mode: metres`；无海底图使用 `mode: threshold`，
并声明海面灰度阈值、陆地曲线、最高高程和假设海底深度。两种映射入口互斥。

月气候文件提供 12 个地表月均温和月降水量。月份按顺序排列，每月按 365.25 / 12 天计，
全年按 365.25 天计。温度使用摄氏度，降水使用毫米，降水不得为负。

```yaml
temperature_basis: surface
description: 作者指定的均匀地表气候情景。
temperature_C: [8, 9, 12, 15, 18, 21, 23, 22, 19, 15, 11, 8]
precipitation_mm: [80, 70, 80, 90, 100, 110, 110, 100, 90, 80, 80, 80]
```

空间气候可以把两个列表换成相对于 YAML 所在目录的 `.npy` 文件名，数组形状必须同为
`(N, N, 12)`。这张粗气候网格覆盖整幅局部图，上方同样代表北方，分辨率可以不同于高程图。
若现有气候描述的是低地温度，需要先换算成各处地表温度；TD 条件转换只会做一次海平面温度还原。
当前入口要求海平面为 0 m，并要求显式输出到一个新包。它与世界名、分支、星球和 `--span-km` 互斥。

`--lat`、`--lon` 和 `--radius-km` 指定局部图放置到方位等距平面的假设；半径缺省为 6371 km。
包记录这项假设、高程映射、输入哈希和气候说明。包内已有高程、基本配色、年温度、年降水、
年径流、月径流和湖冰月数。生态分类、生产力、陆冰厚度和能量型湖面蒸发需要额外输入，
本入口不生成这些通道。制图可以显示地形与水文；卫星着色的未分类陆地显示为中性色。

#### 可移交的细化输入

带月气候的世界包和独立局部包都保存五个 TD 条件场与 12 个月径流。
细化和 `--reuse-height` 从包内读取这些输入，因此移交完整包后可以脱离母世界运行。
输入清单校验形状、单位、时间口径和文件哈希，并检查月径流之和是否等于年径流。
有清单却缺文件或校验失败时会报错。旧世界包仍按原路径读取母世界，
已有外部实验包可以读取自身的两个月气候数组。

### 全球画布链（canvas）

每块大陆整块生成为一张 90 m 分块画布（S1），可选地做二次侵蚀与沉积，在画布上做外存水文（S2），再裁出区域
窗口（S3）。子命令按链路顺序列出：

| 命令 | 阶段 | 作用 | 入参 |
|---|---|---|---|
| `plan` | S1 | 布局、归属表与每张画布的 TD 输入（条件场、气候通道、网格类海湖） | 世界名 |
| `refine` | S1 | 可选：连续山带来源的细化输入批次 | 世界名 |
| `generate` | S1 | terrain-diffusion 生成 90 m 分块，多 GPU、可续算 | 布局根 |
| `status` | — | 每张画布的完成数、缺块与坏块 | 布局根 |
| `erode` | S1 之后 | 二次侵蚀与沉积，写 `surface_process/` 增量 | 画布或布局根 |
| `hydrology` | S2 | 外存填洼、湖与河段 | 画布或布局根 |
| `run` | S1 之后 | `erode`（可关）再 `hydrology`，已完成的步骤跳过 | 画布或布局根 |
| `window` | S3 | 按经纬度裁出窗口包，交给 `render` | 画布 |
| `mosaic` | — | 整张画布的超高清总览图 | 画布或布局根 |

「画布或布局根」的命令既可以给单张画布目录（含 `canvas.json`），也可以给布局根目录（含 `layout.json`）：
给布局根时处理其中全部画布，`--canvas a,b` 只处理指定的几张。

```bash
# S1：规划与生成（整张布局一次完成）
dreamulator canvas plan <world>                     # 写到 data/worlds/<world>/canvases/<画布名>/
dreamulator canvas generate data/worlds/<world>/canvases/<画布名> --td <terrain-diffusion 克隆> --gpus 0-7
dreamulator canvas status data/worlds/<world>/canvases/<画布名> --verify

# 生成之后：侵蚀加水文，一条命令跑完整个布局
dreamulator canvas run data/worlds/<world>/canvases/<画布名> --local-preview
dreamulator canvas run data/worlds/<world>/canvases/<画布名> --canvas <画布名> --block 16 --local-preview

# S3 与出图
dreamulator canvas window <画布目录> --lat 15 --lon -100 --span-km 550
dreamulator region render <窗口包> --style all                # topo、relief 与 biome 三张
dreamulator canvas mosaic data/worlds/<world>/canvases/<画布名> --step 2
```

各命令的要点：
- `plan` 的布局根默认是 `data/worlds/<世界>/canvases/<分支>/`（已被 git 忽略），`--root` 可改，分支默认取布局配置的
  `branch`。已有分块的画布如果几何、条件场或生成参数变了，`plan` 会拒绝继续，需要先把旧的 `chunks/` 与
  `chunks.sha256` 移走（`--force` 只跳过这项检查）。`--backfill mesh-sea-lake` 不做规划，只给已规划的画布补写
  网格类海湖字段；`--backfill lake-evaporation` 补写年度与逐月的湖面蒸发通道（过路湖的逐月收支要用）。
  两者都要求网格指纹与规划时一致，补写后要重跑 S2。
- `generate` 每张 GPU 起一个 worker，用 terrain-diffusion 虚拟环境的解释器运行（安装见
  [knowledge/cartography/terrain_diffusion.md](../knowledge/cartography/terrain_diffusion.md)）；中断后重跑即续算，
  `--canvas` 可只跑指定的画布。
- `erode` 先在约 720 m 粗网格上做下切、谷坡与沉积（大画布用 `--block 16`，即 1.44 km），再在 90 m 分块上清理
  亚格子凹坑（`--no-native` 跳过）；平台与岛屿的下切时长取 `--t-max-myr`（缺省 50 Myr）。粗级缺省按流域求解
  （`--by-basin`）：每个流域按自己的最大河流取时间步、各流域并行，一次运行内分水岭固定；`--single-grid` 回到全画布
  共用一个时间步。时间步按「裂点每步后退 `--cells-per-step` 格」取（缺省 5，地球标定值）。原生级的进程数缺省按 CPU
  配额与可用内存的一半自动确定（每进程约 9 GB），`--workers` 可指定。结果写成 `surface_process/` 下的逐块增量，
  不改 TD 块。
- `hydrology` 读「安装地表」：缺省 `--surface auto` 在侵蚀产品完整时读「TD 块加增量」，否则读 TD 块；`--surface td`
  强制用 TD 块。结果在 `hydro-work/`（每个分块带校验和，可续算）与 `hydro/`，两处都记录所用地表；地表变了会
  自动整体重算。河网起始阈值 `--river-threshold` 缺省 27000，对应约 2.1 m³/s 的平均流量；要更密的小溪网时调低。
  S2 的并行进程数用 `--workers`（缺省取可用核数与 16 的较小者），在 8 核、32 GB 的机器上取 8 是安全的。
- `run` 默认只做侵蚀。加 `--local-preview` 才计算画布水文，同时指定 `--no-erode` 可跳过侵蚀。
- `window` 只裁切已有画布预览。水文缺失、地表或河道阈值不匹配时，命令会提示先显式运行 `canvas hydrology`。
- `mosaic` 缺省 `--step 4`（约 360 m 一像素），写 JPEG 到 `exports/mosaic/<布局根名>/`；JPEG 每边不超过 65535 像素，
  原生分辨率（`--step 1`）请输出 `.png` 或 `.tif`。`--style relief|carto` 选画法（缺省 `relief`），`--palette` 选陆地
  色表（`adaptive`、`pastel`、`gmt-etopo1`、`gmt-globe`、`gmt-relief`、`cross-blended`），`--sea` 选海洋颜色，
  `--intertidal LO,HI` 把海平面附近的高程带画成潮间带色（缺省 `-2,2`，`off` 关闭），`--exaggeration` 是晕渲的高程
  放大倍数（缺省 4），`--ice/--no-ice` 选是否叠加覆冰，`--quality` 是 JPEG 质量（缺省 95）。不加选项时就是共用的印刷
  外观，见[画布链 2.8 节](../design/pipelines/map/canvas-chain.md#28-总览图)。`--surface` 与 `hydrology` 同义。

布局规则、坐标约定、归属与混合、侵蚀、水文算法与输出契约见[画布链技术参考](../design/pipelines/map/canvas-chain.md)。

### 卫星真彩合成（render --style satellite）

视频素材链第 ③ 步：读取区域数据包 + Gaea 构建产物，合成卫星真彩色贴图：

```bash
uv sync --extra media        # 首次需要（OpenEXR）
dreamulator region render data/worlds/demo/packs/demo-15_90_2350km --style satellite
# 默认读 <pack>/gaea-out/（缺失时回退 refined-out），写 exports/canvas/<slug>/color/{albedo.png, preview.png}
# --gaea / --output 可覆盖；--no-texture 关闭植被纹理（默认开）
```

基色由引擎群系驱动（气候权威），Gaea 掩膜只做质感调制；`albedo.png` 供
Blender 当贴图（不烘焙光照），`preview.png` 叠软 hillshade 供肉眼快检。
植被纹理 pass 按群系参数化 fBm 斑驳（森林细密 / 荒漠宽场 / 冰原微起伏，
参数在 `TEXTURE_PARAMS`）。色表与调制权重在
`src/dreamulator/media/satellite_color.py` 顶部常量。

同分辨率气候通道由 `region pack` 导出（`--climate/--no-climate` 控制），`region render --style satellite` 不生成气候通道。完整通道包括年降水量
`precipitation.mm`（float32 `.npy` 为主，16-bit PNG 按区域最大值归一，供 Gaea 2 作
降雨 mask）、年均温 `temperature.C`、冰川厚度 `ice.m`（无冰格为 0，雪线 mask 由下游
从冰厚与温度导出）、NPP `npp.gc_m2_yr`（着色器的连续植被密度通道）、河源掩膜
`headwaters.png`（陆地且 P > Hamon PET，接 Gaea Rivers 的 Headwaters 输入）、
Köppen 与群系各一份 uint8 类别码 `.npy` 加调色板配色 PNG。
类别码在全网格上按类名字典序分配，同一世界不同区域的同类同码；`meta.json` 的
`climate.*.legend` 只列本窗口出现的类，`missing` 字段给出缺值像素数。所有通道与高度
共用同一正方形输出网格，套准由构造保证。技术参考见
[design/pipelines/region-pack.md](../design/pipelines/map/region-pack.md)。

### 区域构建（region build）

区域包可以用 TD 重绘地形、在原图上混合细节，或直接提取原图水文。
默认模式为 `redraw`，输出网格为包网格的两倍。

```bash
dreamulator region build <pack> --mode redraw --td <terrain-diffusion-repo>
dreamulator region build <pack> --mode blend --td <terrain-diffusion-repo> \
    --native-resolution-km 0.36
dreamulator region build <pack> --mode blend --native-resolution-km 0.36 --reuse-height
dreamulator region build <pack> --mode hydrology
dreamulator region build <pack> --mode redraw --residual-gain 2 --seed 7
```

`--native-resolution-km` 声明混合输入的有效原生尺度，默认使用图像像素尺度或 模拟网格平均格距。
`--preserve-wavelength-km` 声明可信长波边界，默认是四个原生像素长度。
`--cap-depression-depth` 显式限制新增洼地深度，修整结果单独保存。
`--reuse-height` 校验模式、输入与尺度后复用 TD 供体，改变这些条件时需要重新构建。
`redraw` 和 `blend` 默认只生成地形。加 `--local-preview` 可在生成后计算独立的局部水文；
`--mode hydrology` 明确选择在原图上计算局部水文。仅在这些预览中，`--river-threshold` 调整河道起点，`--debug` 增加汇流诊断图。
`--seed` 设置重绘和混合的随机种子（默认 42）。`--residual-gain` 把重绘中模型细小起伏的强度放大多倍（1 到 3），
只对 `--mode redraw` 有效；网页表单的「重绘并增强细节」就是默认 2 倍的这一项。

重绘和混合需要 TD，`--td` 可以省略。省略时的查找顺序与环境变量 `DREAMULATOR_TD_DIR` 的用法见[地图工作流的查找顺序](map-workflow.md#本机网页细化)，与本机网页细化相同；找不到时命令退出并提示，找到的路径会打印在输出里。

最终高程统一写入 `refined-out/height.meters.npy`，供探针和渲染读取；各阶段高程与身份记录保存在同目录。
模式、缓存与接缝的详细约定见[地形视频链](terrain-chain.md#②-区域构建与细节模式)。

### 制图（render --style survey|relief|biome|hand|medieval）

视频素材链的制图变体腿（共用 ①pack → ②构建目录的产物），所有风格走一个
命令（`--style`）：

```bash
dreamulator region render <pack> --profile survey              # 用内置渲染 profile（等价 --style survey）
dreamulator region render <pack> --profile my-sheet.yaml       # 自定义 YAML 渲染 profile
# 未指定 --profile 时，若 <pack>/render.yaml 存在会自动读取；命令行参数覆盖 profile
dreamulator region render <pack> --style survey                # 分层设色测绘图 topo.png
dreamulator region render <pack> --style relief                # 遥感自然色晕渲 relief.png
dreamulator region render <pack> --style biome                 # 群系图 biome.png
dreamulator region render <pack> --style all                   # 一键出 topo + relief + biome 三张（默认风格为 satellite）
dreamulator region render <pack> --style hand                  # 旧印刷质感 topo.hand.png
dreamulator region render <pack> --style medieval --title "演示世界 · 未知海域"
# 读 <pack>/input + <pack>/gaea-out（或 --gaea 指向 refined-out）
# survey → carto/{topo.svg, topo.png}；relief → carto/{relief.svg, relief.png}；
# biome → carto/{biome.svg, biome.png}；hand → carto/topo.hand.png；medieval → carto/medieval.png
# --title 自定义标题（默认「Demo —— 15°N 100°W 附近」式）
# --res 网格分辨率（默认 2048） / --dpi PNG 输出 DPI
# --contour-labels 等高线 inline 高程标注（默认关，仅 survey/hand）
```

survey = 分层设色（前端 terrain 同源色阶）+ hillshade + 两级等高线 +
自适应经纬网 + 海部平色 + 河流 + 高程色阶图例/比例尺/指北针。
hand = survey 叠印刷伪影（水彩晕/套色偏移/墨线重描/楷体/磨白）。
medieval = 羊皮纸插画（山峰/树群符号、粗河流、绶带标题、罗盘玫瑰，
无图例无等高线；画风迭代中，暂搁置）。
biome = 分类群系图（whittaker 色表平色填充 + 类界发线 + 海洋留白 +
群系图例；不需要构建产物，无 --gaea 时自动回退
refined-out → gaea-out → input/）。操作细节见
[usage/gaea-video-chain.md](gaea-video-chain.md) 第③'步；色表与等高距
在 `src/dreamulator/media/carto_render.py` 顶部常量。

[网页区域地图](map-workflow.md#导出区域地图)和 `render --style survey` 调用同一份 `render_carto`。网页按选区提供高程和已有水系，使用经纬度标题，输出 PNG。两端默认使用原比例晕渲，不叠加等高线。命令行可加 `--hillshade-exaggeration 10` 增强山体明暗，也可加 `--contours` 叠加等高线。命令行可指定标题、输出分辨率和其他制图风格。比较两端时需使用相同的数据、网格、等高线选项、字体和输出尺寸。

测绘图采用浅色图例底板，色阶仅列覆盖选区的分段，色标仍以全球统一范围取色。命令行的 `relief` 是平面晕渲。需要斜视角时请使用网页的[立体地形图](map-workflow.md#导出立体地形图)。

### 太空俯瞰镜头（map globe）

这条链从已构建的世界地图生成三类产物，全部以同一份 `map globe` 输出目录为输入：

1. **全球纹理与圆盘静帧**：`dreamulator map globe`；
2. **全球旋转视频**：`scripts/media/spin_video.py`；
3. **云系演化视频**：`scripts/media/cloud_flow_video.py`（L4 原型）。

前置条件：世界已构建（`dreamulator build <world> [--branch ...]`）；媒体/噪声依赖随项目环境安装；视频编码需要 ffmpeg，脚本会自动调用 `imageio-ffmpeg`，按下面的方式运行即可。

#### 1. 纹理与静帧：map globe

```bash
dreamulator map globe demo --branch gcm-t42 --grid 8192x4096 --globe-res 1600 --cyclones
# 用气象图层包的一帧做条件场（云量/云层分层/太阳方向都来自模式自身天气）：
dreamulator map globe demo --branch gcm-t42 \
    --weather-pack exports/weather/demo-gcm-t42 --frame 1460
# 同上，并叠加该帧真实气旋（移动温带轨迹 + 基准参数化热带）：
dreamulator map globe demo --branch gcm-t42 \
    --weather-pack exports/weather/demo-gcm-t42 --frame 1464 --cyclones
```

`map globe` 的完整参数（`clouds` 为别名）：

| 选项 | 默认 | 说明 |
|---|---|---|
| `WORLD` | — | 世界名（位置参数） |
| `--planet, -p` | 自动 | 行星/卫星 ID；默认取第一张地图 |
| `--branch, -b` | root | 读取的分支 |
| `--config` | 无 | YAML 配置文件；显式命令行参数覆盖文件 |
| `--grid, -g` | `4096x2048` | 等距圆柱纹理分辨率 `WxH`；16K×8K 内存开销较大 |
| `--seed` | 7 | 噪声种子；同场 + 同 seed = 逐位相同 |
| `--output, -o` | `<export-dir>/globe/<world>[-<branch>][-f<frame>]/` | 输出目录；带 `--weather-pack` 时追加帧号后缀 |
| `--globe-res` | 1600 | 正交圆盘预览分辨率（方形） |
| `--center-lon/--center-lat` | 90/15 | 视图中心经纬度；带 `--weather-pack` 且未显式指定时，经度默认取该帧次太阳点（向阳面对着镜头） |
| `--sun-lon/--sun-lat` | 中心−25°/20° | 次太阳点；带 `--weather-pack` 且未显式指定时，取包内该帧的日下点 |
| `--cover-scale` | 1.0 | 云量倍率；0 = 跳过纹理合成，只出地表与无云圆盘 |
| `--cyclones` | 关 | 叠加 L3 气旋模板：带 `--weather-pack` 时用包内真实移动温带轨迹 + 基准参数化热带；否则合成占位集 |
| `--cyclone-seed` | 31 | 合成集种子；带包时为热带基准抽样种子 |
| `--stationary-lows` | 关 | 仅 QA：同时画出包内准静止低压（默认不画，多为陆上热低压） |
| `--weather-pack` | 无 | 气象图层包目录（`meta.json` + `fields/`，放在 `exports/weather/` 下，不进 git）：条件场切换为该包的逐帧云量 |
| `--frame` | 0 | 图层包帧号（配合 `--weather-pack`；帧间隔见包的 `meta.json`，演示世界的基准图层包 4 小时一帧） |
| `--atmosphere/--no-atmosphere` | 开 | L5 物理大气壳；关闭退回旧版边缘光晕预览 |
| `--data-dir` | 环境默认 | 覆盖世界数据目录 |

`--weather-pack` 的条件场处理（与 GCM 侧约定的口径，参数记入 `meta.json` 的
`weather_pack` 块）：瞬时云量接近非 0 即 1，先取以当前帧为中心、18 小时窗口内各帧的等权平均
（4 小时一帧时为 5 帧；序列两端收缩为可用的帧），再在原始 T42 网格上做标准差 1 个格距
（赤道约 310 km）的高斯平滑（经度环绕、纬度边缘延拓）。低/中云与高云的比例经
同一处理后驱动两层云壳的厚度分配。

输出文件：

| 文件 | 内容 |
|---|---|
| `surface.png` | 等距圆柱地表底图（sRGB） |
| `clouds_low.png` | 低/中云壳 + 薄霾（4 km 层） |
| `clouds_cirrus.png` | 高壳卷云（9 km 层，带对比曲线） |
| `cloud_cover.png` | 大尺度云量场（GCM 总云量，年均或 `--weather-pack` 逐帧；引擎世界为降水 + SLP 占位）。仅 `--debug` |
| `cyclone_template.png` / `cyclone_envelope.png` | L3 模板与包络。仅 `--cyclones --debug` |
| `globe.png` | 正交圆盘静帧（地表 + 双层云 + 大气 + 高光） |
| `meta.json` | 网格、种子、机位、云量来源与图层包参数、气旋轨迹、大气参数、食影参数与 provenance |

两层云壳是消费方读的产物；过去还会写一张把两层合成好的 `clouds.png`（4K 档 30 MB、8K 档约
120 MB），它的像素就是两层叠加的结果，现已不再写出。视频脚本仍保留读它的回退分支，旧导出
目录照常可用。`--debug` 另写两类诊断图（云量场与气旋的模板和包络），它们没有下游消费方，
只在调云或调气旋参数时看。

#### 2. YAML 配置

推荐把一次镜头用 YAML 固定下来；命令行显式参数会覆盖文件。完整字段：

```yaml
grid: 8192x4096
seed: 7
globe_res: 1600
center_lon: 60
center_lat: 15
sun_lon: 45
sun_lat: 15
cover_scale: 1.0
cyclones:
  enabled: true
  seed: 31
  tropical_per_hemisphere: 1
  extratropical_per_hemisphere: 2
  tropical_scale: 1.0
  extratropical_scale: 1.0
  tracks:                     # 可选：显式轨迹表，覆盖合成占位轨迹
    - lat_deg: 5
      lon_deg: -5
      kind: tropical          # tropical | extratropical
      central_pressure_hpa: 950
      rmax_km: 180
      outer_radius_km: 2600
      motion_east_m_s: 6
      shape_seed: 201
atmosphere:
  enabled: true
  cloud_altitude_km: 4.0      # 低/中云壳；L1 云顶高度到达后替换
  cirrus_altitude_km: 9.0     # 高壳卷云（必须高于低云壳）
  cirrus_shadow_strength: 0.6 # 高壳卷云对低云/地表的投影强度
  exposure: white_balance     # white_balance | physical
  cloud_shadows: true
  sun_glint: true
  water_roughness: 0.08
  multiple_scattering: true
  mie_scale: 1.0
  ozone_scale: 1.0
  # star_temperature_k: 4365  # 覆盖世界输入（QA）
  # surface_pressure_atm: 1.0
eclipse:                      # 卫星食影子（通用接口；天文层提供几何）
  enabled: false
  center_lon_deg: 50
  center_lat_deg: 10
  umbra_radius_deg: 90        # 气态巨行星的本影覆盖整个可见半球（见第 5 节）
  penumbra_radius_deg: 90
  depth: 0.9
```

#### 3. 全球旋转视频

相机与恒星固定、晨昏线不动；地表与云纹理旋转一整圈，末尾定格。大气只预计算一次，每帧只重采样纹理，720p 240 帧约数分钟。

```bash
uv run --with imageio-ffmpeg python scripts/media/spin_video.py <globe_dir> -o exports/spin/demo_spin_720p.mp4 --res 720 --seconds 8 --fps 30
```

| 选项 | 默认 | 说明 |
|---|---|---|
| `<globe_dir>` | — | `map globe` 的输出目录（含 `surface.png`、`clouds_low.png`/`clouds_cirrus.png`、`meta.json`） |
| `--res` | 720 | 方形球面渲染分辨率 |
| `--seconds` / `--fps` | 8 / 30 | 片长与帧率 |
| `--rotation-seconds` | `seconds − 1` | 转一整圈的时间；剩余时间定格 |
| `--width` / `--height` | 1280 / 720 | 输出画幅；方形球面居中，两侧留黑 |
| `--crf` | 18 | H.264 质量（越小越好） |
| `--no-ocean` | 关 | 跳过海洋掩膜与太阳高光 |
| `--poster` | 无 | 额外保存首末帧 PNG |

云系随行星刚性旋转，不做时间演化；两层云壳都会读取。

#### 4. 云系演化视频（L4 原型）

同一份输出目录，把低云与卷云做半拉格朗日平流（BFECC 抑制扩散），固定机位、晨昏线不动。风源两档：`--weather-pack` 给定时用包内逐帧风（低/中云壳随中层风、卷云壳随高层风，帧间插值），且静帧含气旋时风暴中心与强度逐帧取自真实轨迹（含基准参数化热带）；不带包时用年均风，快照风暴按环境风漂移。热带气旋叠加 Holland 涡旋，温带逗号默认只随环境风/锋面切变。

```bash
uv run --with imageio-ffmpeg python scripts/media/cloud_flow_video.py <globe_dir> -o exports/video/cloudflow/demo_cloudflow_720p.mp4 --res 720 --seconds 8 --fps 30 --sim-hours 24 --texture-width 2048 --weather-pack exports/weather/demo-gcm-t42
```

| 选项 | 默认 | 说明 |
|---|---|---|
| `<globe_dir>` | — | 同旋转视频 |
| `--res` / `--seconds` / `--fps` | 720 / 8 / 30 | 渲染分辨率、片长、帧率 |
| `--sim-hours` | 24 | 模拟的云演化时长；与片长解耦 |
| `--texture-width` | 2048 | 平流网格宽度（高度 = 宽度/2） |
| `--substeps` | 自动 | 每帧子步数（按位移自动，封顶 8） |
| `--no-bfecc` | 关 | 关闭前后误差补偿（更糊，作对照） |
| `--interp` | `cubic` | 半拉格朗日插值：`cubic`（Catmull–Rom，保边但约慢 3 倍）或 `linear` |
| `--no-vortex` | 关 | 只用环境风，不叠加风暴 Holland 涡旋 |
| `--crf` / `--no-ocean` / `--poster` | 18 / 关 / 无 | 同旋转视频 |

不带 `--weather-pack` 时风场用年均值；只输运现有纹理，不做凝结/蒸发。平流默认用 Catmull–Rom 三次采样压低插值扩散，代价约为双线性的 3 倍；更长时段仍需要 L1 帧间插值或更强的低扩散格式。

#### 5. 卫星食影子

`eclipse` 块是渲染侧的通用接口：天文层算好次食点、本影/半影角半径与最大暗化，渲染器在表面与云壳的直接日光上乘一个平滑圆形剖面；大气入射散射按地表次点做同样的局部衰减。`umbra_radius_deg = 0` 表示环形/偏食（掩食体小于恒星），只留下半影式变暗。

气态巨行星掩食演示世界的实算（演示世界半径 6817 km、轨道 723,300 km、气态巨行星半径 R_g = 71,355 km、母星 4365 K）：

- 气态巨行星角半径 5.66°，恒星角半径 0.447°（角半径比 12.65）；本影锥长 `L = R_g·d★/(R★ − R_g)` ≈ 10.98M km，在演示世界轨道处收束到约 66,653 km（9.78 个演示世界半径），半影约 77,948 km（11.43 个半径）；
- 中心食时本影半径大于行星半径，食界不落在行星表面上，整个可见半球都在本影内；接口中取本影与半影角半径 90° 表示全覆盖（角半径在 90° 处饱和），画面是**全球均匀变暗**，不是一个小圆斑；
- 偏食时阴影不是以次食点为中心的圆斑，而是沿掩食轴的带。设掩食轴偏离行星中心 $b$，表面上法线为 $\mathbf{n}$ 的点到轴的距离为 $\rho^2 = R_p^2 + b^2 - 2bR_p(\mathbf{n}\cdot\mathbf{u}) - R_p^2(\mathbf{n}\cdot\mathbf{s})^2$，其中 $\mathbf{s}$ 是次食点方向、$\mathbf{u}$ 是轴的偏移方向；局部遮蔽率是恒星盘（角半径 0.447°）与巨行星盘（5.66°）在角距 $\delta=\arctan(\rho/d)$ 下的重叠面积。最靠近轴的点落在晨昏线上（与次食点相差 90°），所以影子从晨昏线一侧进入昼半球。当前 `EclipseShadow` 的圆形剖面是中心食与局部近似接口，真实偏食需要按上式逐点计算；
- 小卫星（内卫星/外卫星）角半径约 0.07°/0.02°，小于恒星，只有环形/偏食，对应 `umbra_radius_deg: 0` 的半影式变暗。

限制：大气入射散射按地表次点做局部衰减，不是三维遮蔽输运；阴影为圆形且静态，真实椭圆/移动食影需天文层逐帧提供参数。

#### 6. 复现与分辨率

同场 + 同 seed 逐位相同；`meta.json` 记录全部参数。16K×8K 纹理内存开销大，预览以 8K×4K/1600² 为主；需要 4K 全圆盘时按镜头加细。区域数据包的 Blender 静帧是另一条链，见 `render` 与地形链手册。

---

## 种子探索（explore-seeds）

批量生成多个 seed 的地形，对比关键指标 + 缩略图，落盘种子目录。回应技术债 #16
（Cortial-2019 对 seed 高度敏感：不同 seed 产出完全不同的星球，需工具链辅助选种子）。

```bash
dreamulator explore-seeds demo --seeds 42,123,456         # 指定 seed
dreamulator explore-seeds demo --count 10 --nodes 55296   # 随机取 10 个种子，每面 96 格。
dreamulator explore-seeds demo --raw                      # 纯 seed（跳过 geography 锚定）
```

| 选项 | 说明 | 默认 |
|------|------|------|
| `--seeds, -s` | 逗号分隔的 seed 列表 | 无（用 `--count`） |
| `--count, -n` | 随机 seed 数量（固定 RNG，可复现） | 5 |
| `--nodes` | 分辨率（num_nodes） | 55296 |
| `--raw` | 跳过 geography.yaml 锚定 | 关 |
| `--width` | 缩略图宽度 | 512 |
| `--output, -o` | 目录输出路径 | `<world>/seed_catalog/` |

对比指标：海洋/陆地占比、均陆高、最大海拔、最大洋深、大陆数、板块数。
输出 `seed-catalog.json` + `thumbnails/<seed>.png`（地形 RGBA，配色与前端一致）。

---

## 城市街区（city）

`city build` 可以为镇（`town`）、城市（`city`）和都会（`metropolis`）生成街区计划（`city-plan-v1`）。街区沿用聚落的原始等级和人口，村庄和小村不支持独立规划。
正式规划使用当前行星上未降档的 30 米联合窗口，可选默认的简化水文或严格验水。先围绕聚落的 `site` 坐标运行
`region hydrology-refine`，再用同一根版本和联合版本运行 `region hydrology-export`。
导出时指定 `--tier 30m --pair <联合版本> --publish`，将打印的完整窗口摘要传给 `--window`。
这里的 `--publish` 将窗口登记在本地工程中，供本机接口和静态导出读取。
窗口要覆盖聚落原址和细化锚点周围的城市生长范围。覆盖不足时需扩大窗口或重新细化。

```bash
dreamulator city build <世界名> --settlement <聚落完整ID> --profile voronoi --window <窗口摘要>
dreamulator city build <世界名> --settlement <聚落完整ID> --profile planned_grid --window <窗口摘要> --local-preview
```

| 选项 | 说明 | 默认 |
|------|------|------|
| `--settlement` | `settlements.json` 中的聚落完整 ID（如 `civ/settlement/sb9f805cd3c9cf89b`） | 必填 |
| `--window` | 传入已登记的正方形联合窗口的完整 SHA-256。降级窗口不能用于规划。 | 正式规划必填 |
| `--local-preview` | 生成不进入正式目录的预览。展示水文必须选择此项。省略窗口时只在已有旧格式瓦片上计算局部水文。 | 关闭 |
| `--profile` | 城市生成 profile（必填）：内置名（`voronoi`、`planned_grid`）或 YAML 文件路径；字段见 `data/profiles/city/README.md` | 必填 |

城市生成参数全部保存在 YAML profile 中，profile 字段包括
`style`、`seed`、`rural_transition`（相对城市半径归一化的城乡过渡强度 0–1，默认 `0.85`）、`tier_id`、
`river_min_q_m3s` 以及可选的 `planet`、`branch`、`data_dir`、`output`（相对 profile
文件目录解析；局部预览在 `output` 为空时写到文明层派生目录 `cities/local-preview/<ID 最后一段>.json`）。

联合窗口直接提供河网，只有旧瓦片预览使用 `river_min_q_m3s`。计划包含连续样条高程底图、带流量和
宽度的矢量河道、按连通分量输出的湖泊多边形、聚落锚点细化、按地形与近邻聚落方位选线的
区域主干路、以可达性分数场圈定可建设包络并由面片细分生长出的主干路/次干路/街道三级路网、
由道路围合面片自然得到的街块、地块与建筑占地（每栋建筑记录由样条曲面求得的底面高程），
城市包络外按坡度与水系生成的自然绿地与农田背景、外圈低密度城乡过渡带与农田间的小型低层
村庄，以及配方、瓦片和水文引用与内容哈希。可用 `city render` 读取预览文件出图。
检查结果中的 `checks.invariants.building_on_street` 表示建筑轮廓侵入道路的楼数。
同一栋楼占用多条道路只计一次。此项大于零时，城市计划无法通过几何检查。
网页城市视图和探索器读取已有城市计划，API 与静态导出均跳过标记为本地预览的文件。接口与限制见
[文明层管线第 8 节](../design/pipelines/civilization/civilization-pipeline.md#8-城市街区计划city-plan-v1)。

```bash
dreamulator city render exports/city-demo/sb9f805cd3c9cf89b.json -o exports/city-demo/sb9f805cd3c9cf89b.png --svg
dreamulator city render exports/city-demo/sb9f805cd3c9cf89b.json --profile zh_topo --world demo
dreamulator city render exports/city-demo/sb9f805cd3c9cf89b.json -o exports/city-demo/sb9f805cd3c9cf89b_first.png --world demo
dreamulator city render exports/city-demo/sb9f805cd3c9cf89b.json -o exports/city-demo/sb9f805cd3c9cf89b_topo.png --style zh_topo --hillshade --world demo
```

| 选项 | 说明 | 默认 |
|------|------|------|
| `plan_path` | 城市计划 JSON 路径 | 必填 |
| `--output, -o` | 地图输出路径（`.png` 或 `.svg`） | 与计划同名的 `.png` |
| `--profile` | 渲染 profile：内置名（`zh_plan`、`zh_topo`、`zh_street`、`osm`）或 YAML 路径；见下方「渲染 profile」 | 无（用内置默认值） |
| `--style` | 地图样式：`zh_plan`（中国城市规划图）、`zh_topo`（同色系地形预设，默认同样不叠加阴影）、`zh_street`（中国电子地图浅色）、`osm`（OpenStreetMap Carto 色系） | `zh_plan` |
| `--dpi` | PNG 分辨率 | 200 |
| `--svg` | 额外导出同名 SVG | 关 |
| `--title` | 自定义地图标题 | 聚落显示名生成的默认标题 |
| `--hillshade` | 叠加 30 米瓦片山体阴影地形底图（默认关闭） | 关 |
| `--exit-labels` / `--no-exit-labels` | 在地图边界标注通向图外的主干道去向（邻接聚落显示名或八方位区域名，如 `通向城市050931`、`通向东部`） | 开 |
| `--road-level` | 最低显示道路等级：`street`（街道，全部道路）、`collector`（次干路及以上）、`main`（仅主干路）；低于该等级的道路隐藏，其走廊由城市底衬填充，相邻街块视觉上连成整体 | `collector` |
| `--block-outlines` / `--no-block-outlines` | 是否绘制街块轮廓线（`blocks` 的深色外边界）；开启后描出街块边界，默认关闭 | 关 |
| `--world` / `--planet` / `--branch` / `--data-dir` | 读取地形/海洋底图使用的世界与 30 米细化瓦片 | 计划内的世界字段与行星 |

正式城市平面图默认中文标注、按中国城市规划图常见版式绘制：左上标题带与右上深色图类框，
右侧「图例」与「图幅信息」栏，主图不绘制坐标轴与坐标网格，保留图形比例尺、数字比例与
指北针（北）；地块按正式用地分类着色（居住 R、公共设施 C、工业 M、仓储 W、市政 U、绿地 G、
广场 S、道路 S、水域 E），海港聚落另绘港口码头用地 T 与突堤（港口码头 T），建筑用同色系饱和色叠加，街道与主干路绘制在地块和建筑之上并
避开街块，河道按真实地面宽度完整绘制到图框边缘，能在 30 米瓦片中读取高程时叠加海洋
水面填色，桥梁位于河道之上。`zh_plan` 用
CJJ/T 97-2003 用地色系并与 `media/carto_render.py` 纸底/墨色对齐；`zh_topo` 为同色系
地形预设（默认同样使用纸底，不自动叠加山体阴影）；`zh_street` 为中国电子地图浅色路网
风格；`osm` 为 OpenStreetMap Carto 色系。山体阴影是独立选项 `--hillshade`，默认关闭（仅调试查看地形起伏时使用）：
常规城市用地规划图通常以纸白/浅色平底表现用地与路网，只有需要同时看地形起伏的山区城市
或调试时才叠加淡淡的地形阴影。样式依据见
[城市地图图式、标准与常见软件风格](../knowledge/cartography/city_map_styles.md)。渲染
依赖 matplotlib（`uv sync --extra media`）。

### 渲染 profile（city render / region render）

`city render` 与 `region render` 共用 YAML 渲染 profile，命令树不变（两者仍分别挂在
`city` 与 `region` 组下）。profile 只保存出图参数，不改变城市 JSON 或世界数据：

- 内置 profile 在 `data/profiles/render/city/`（`zh_plan`、`zh_topo`、`zh_street`、
  `osm`）和 `data/profiles/render/region/`（`satellite`、`survey`、`hand`、
  `medieval`、`biome`、`relief`）；
- `--profile <名>` 查找内置 profile，`--profile <path.yaml>` 直接加载文件；
  `$DREAMULATOR_PROFILE_DIR` 可指向另一套同结构的 `render/` 目录；
- `region render` 未给 `--profile` 时，若 `<pack>/render.yaml`（或 `.yml`）存在则自动
  作为任务级 profile；
- 优先级：显式命令行参数 > profile > 内置默认值；profile 内相对路径字段相对 profile
  文件所在目录解析；
- profile 必须写 `kind`（`city-map` 或 `region-sheet`）与 `version: 1`，未知字段报错。

```yaml
# data/profiles/render/city/zh_plan.yaml
kind: city-map
version: 1
style: zh_plan
dpi: 200
svg: false
hillshade: false
```

```yaml
# data/profiles/render/region/survey.yaml
kind: region-sheet
version: 1
style: survey
res: 2048
dpi: 300
contours: false
contour_labels: false
svg: false
```

完整字段见 `data/profiles/render/README.md`。`region render --profile survey` 等价于
`region render --style survey` 的内置默认参数，显式参数（如 `--res 4096`、`--svg`）
会覆盖 profile。

---

## 服务端

```bash
dreamulator serve                    # 启动 API + 前端
dreamulator serve --reload           # 开发模式（热重载）
dreamulator serve --open             # 启动并打开浏览器
dreamulator serve --data-dir data/worlds  # 自定义数据目录
```

前端访问 `http://localhost:8000`，API 文档访问 `http://localhost:8000/docs`。

---

## 全局选项

| 选项 | 说明 |
|------|------|
| `--data-dir` | 覆盖默认数据目录（所有命令） |
| `DREAMULATOR_DATA_DIR` | 环境变量等效 `--data-dir` |

---

## 配置

地形管线配置通过 YAML 文件管理，路径：`layers/geological/input/terrain_config.yaml`

「类地行星」模板 `earthlike` 默认在快速模式下生成连续板块和大陆地体。`planet.use_world_seed: true`
表示沿用世界种子，也可用 `planet.seed` 单独指定。导入高度图的世界沿用原图的地形与海平面定义。

```bash
dreamulator init myworld --template earthlike --seed 20261220
dreamulator build myworld --only geological
```

完整构建可直接用 `dreamulator build myworld`。标准类地模板在 `maps/planet_gaia/terrain/truth.cube.npy`
中保存六面高程，每面有 2560 × 2560 个像元。`truth.tif` 是 8192 × 4096 像元的经纬度投影。
标准 Material 世界完成五层构建后可以没有这张 TIFF。首次需要经纬度栅格时，程序会从原生六面生成它并校验像元摘要。
两者均用同目录 `truth.json` 中的 `encoding` 解码：高程（米）等于
`offset_m + scale_m × 像元值`。`exchange.png` 是缩小的交换图，不是这张 8K 高程。
`geology/tectonics.npz` 保存板块、地体、边界和短脊线位，`geology/terrain_sources.npz`
保存冰前地面、冰厚和高程回采等原生网格数据。各自的同名 JSON 文件说明字段及校验信息。

在 `terrain:` 下，`orogen_relief_strength` 控制山体内部的峰谷起伏，降低后山脊趋缓，设为 0
时只保留宽山体。`orogen_relief_localization` 越高，起伏越集中在挤压强的地段，调低则弱山段
也能看到短脊。两项的范围都是 0 到 1，默认均为 1。已有世界沿用自身的配置，不跟随模板切换。

**关键配置项**（小节 `planet:` / `terrain:` / `plates:` / `noise:` / `climate:` / `export:`
与扁平顶层键都支持，加载时自动展平；真实完整示例见
`data/worlds/demo/layers/geological/input/terrain_config.yaml`）：

```yaml
terrain:
  num_nodes: 153600         # 标准档每面边长 160 格
  mountain_asymmetry: 0.4   # 山脉不对称度（0=对称， 1=强不对称）
  shelf_width_km: 150.0     # 大陆架宽度
  target_land_fraction: 0.29  # 陆地占比目标；缺省从 planets.yaml 的
                              # hydrosphere.water_coverage 推导（1 − 水覆盖率），
                              # 显式值与之偏差 >20% 时保留并告警
  terrain_algorithm: cortial2019_asymmetric  # 地形合成策略

plates:
  num_plates: 20            # 板块数量
  continental_fraction_min: 0.28   # 大陆地壳配额下限；地壳面积必须大于出露陆地
  continental_fraction_max: 0.36   # 目标（1 − 水覆盖率），否则海平面压到克拉通
                                   # 基座之下、洋中脊出露成陆（引擎会告警）
  crust_noise_freq_scale: 4.0  # 地壳分配噪声频率倍率；默认 1.0 海岸线会呈
                               # 大圆式长直线段（逐板块得分场过低频所致）
  continent_seeding_enabled: false  # 实验：用全局连续场加克拉通种子替换逐板块
                               # 独立选格；关闭时保持原行为
  continent_count: 6          # 大陆种子数（0 = 只用全局连续场）
  continent_size_variety: 0.4 # 种子尺寸的对数均匀变化幅度
  continent_seed_weight: 0.6  # 种子距离项在总得分中的权重（0–1）
  continent_coast_warp: 0.0   # 给种子距离场加高频扰动，增加海岸细碎度（demo 覆写 0.1）
                               # （0 = 圆滑的种子等值线）
  continent_coast_warp_freq: 16  # 扰动的频率倍率；4 是大尺度起伏，
                               # 16 更接近海湾/岬角尺度
  crust_kinematic_inference: true  # 从板块速度与周界类型推断陆壳比例
  crust_kinematic_exponent: 0.8    # 陆壳比例对运动学分数的敏感度（0=均匀）
  plate_algorithm: material
  plate_subseeds: 1        # 每块板块的 Voronoi 子种子数；>1 允许凹形板块
  plate_size_factor_min: -0.8  # 板块面积权重的对数均匀下限
  plate_size_factor_max: 0.8   # 上限；越宽，极少数大板块越突出
  tectonic_mode: quick     # quick = 现状快照（t=0）；evolving = 按 tectonic_duration_my 正向演化
  tectonic_algorithm: cortial2019   # 正向模拟算法；"" = 不跑构造阶段
  tectonic_output_time_my: null  # evolving 模式的快照时刻（Myr）；null = 演化到完整时长
  convection_harmonic_amp_auto: true  # 用边界密度 + 内部加热半推导环向幅度
  internal_heating_fraction: 0.37     # Q_internal/Q_total；Earth≈0.37，演示世界≈1
  tectonic_steps: 0         # 演化步数（0 = 跳过演化）
  tectonic_dt_my: 0.0       # 步长 Myr（0 = 自动缩放）

noise:
  noise_anisotropy: 0.3     # 各向异性噪声

# truth 物化的分辨率。8192×4096 是默认最终档；快速迭代时可设为
# 4096×2048，并把 truth_block_px 调到 1024 让更多块并行，实测约 53 s。
truth_width: 8192
truth_height: 4096
truth_block_px: 2048
```

**算法选择**（策略模式）：

| 配置项 | 可选值 |
|--------|--------|
| `plate_algorithm` | `material` 在至少四块板块的快速模式下生成连续几何。`cortial2019` 和正向演化使用网格剖分。两种算法都支持地理锚定。 |
| `terrain_algorithm` | `cortial2019_gaussian`, `cortial2019_asymmetric` |
| `tectonic_mode` | `quick`（现状快照 t=0）, `evolving`（正向演化到时长或快照时刻） |
| `tectonic_algorithm` | `cortial2019`（正向模拟）, `""`（跳过构造阶段） |

### 指定海陆的大致轮廓

例如，创建 `atlas` 后，在 `data/worlds/atlas/layers/geological/input/geography.yaml` 写入以下内容，再运行 `dreamulator build atlas --force`：

```yaml
version: 1
land_fraction_target: 0.32
features:
  - name: 西大陆
    polygon: [[-123, 21], [-100, 57], [-47, 62], [-17, 31], [-65, -44]]
    edge_deg: 10
  - name: 东岸海湾
    lon: -40
    lat: 18
    radius_deg: 13
    strength: -2.5
```

多边形顶点按经度、纬度排列，单位为度。`strength` 默认为 1，正值偏向陆地，负值偏向海洋，绝对值越大影响越强。
`material` 用 `land_fraction_target` 分配陆壳面积，包括可能淹没的陆架。最终海岸由地形和海平面决定，不会精确描边。

在同目录的 `terrain_config.yaml` 中，用 `plates.anchor_weight` 控制轮廓约束。省略此项或填写 `null` 时，Material 快速模式采用 0.35，网格板块算法采用 0.6。显式填写 0 到 1 的数值时，两种算法都以该值为准。
调低时，种子生成的起伏对陆壳位置影响更大，轮廓外更容易出现岛屿，指定的大陆也可能偏移或断开。
调高时，海陆更贴近设定，未指定区的独立陆块通常更少。这个权重不直接规定岛屿数量，也不锁定海岸线。
如果只想保留一片海域，建议明确写入负强度的特征，不要仅仅留白。

只想局部调整地形时，把特征写入 `overlays`，不改变板块和地体分区。更多选项见[地理锚定](../design/pipelines/geology/grid-tectonics.md#44-地理锚定geographyyaml)。

---

## 目录结构

```
data/worlds/<name>/
├── world.yaml                    # 世界元数据
├── maps/<planet>/                # 地图产物（构建输出，已 gitignore）
│   ├── terrain/exchange.png      # 高度图（4K 交换栅格）
│   ├── mesh/cvt_mesh.msgpack.gz  # 列式模拟网格，具体几何由包内标识决定
│   ├── geology/plates.json       # 板块数据
│   └── climate/                  # 气候派生与气候图层
│       ├── climate_monthly.msgpack  # 月度气候场
│       └── climate_yearly.msgpack   # 年度气候与 UCC 分类
├── layers/
│   ├── astronomy/input/          # 恒星系参数
│   ├── geological/input/         # 行星参数 + terrain_config.yaml + geography.yaml
│   └── civilization/input/       # 文明设定
└── branches/<name>/
    ├── branch.yaml               # 分支元数据
    ├── layers/                   # 仅分叉层及之后
    └── maps/<planet>/            # 分支自己的地图产物（存在时优先于父世界）
```

分支地图解析顺序（`map/manager.py`）：分支 `maps/<planet>/` → 父世界 `maps/<planet>/`
→ 旧版层级路径回退（`layers/*/derived|input/maps/`，仅为兼容保留）。
