# ExoPlaSim GCM 参照臂运行指南与踩坑记录

本文说明如何为一个 dreamulator 世界运行 ExoPlaSim 全球气候模式（GCM），并读取
结果与 EBM 气候引擎对比；运行中遇到过的坑与处理方法集中在 §2.3（环境变量）、
§4.3（对齐配置的归因）、§7（读结果的口径）、§7.1（分辨率与步长的数值条件）、
§8（与 EBM 对比的已知限制）、§10（续算时钟）和 §11（常见问题）。

ExoPlaSim 是 PlaSim 的系外行星扩展版本（Paradise et al., MNRAS 2022），能显式求解
大气原始方程，因此副热带高压、急流、季风等大尺度特征会自然涌现。在本项目里它的
角色是**离线参照**：用来检验 EBM 引擎在 Ω、倾角、温室强度等杠杆上的响应是否
合理，它不进入 `dreamulator build` 的模拟管线。唯一的例外是作者指定的固定气候分支（§9）：
这种分支的气候层直接使用一次 GCM 运行的结果，`build` 只导入预先算好的逐格字段，不做模拟。

为什么要接 GCM、各后端如何取舍、潮汐锁定卫星型世界需要哪些特化输入，这些设计讨论在
[`../design/proposals/climate-gcm-plan.md`](../design/proposals/climate/climate-gcm-plan.md)；
固定气候分支的配置口径见 [`../design/pipelines/gcm-weather-pack.md`](../design/pipelines/climate/gcm-weather-pack.md)，
GCM 与引擎的逐项对比结论见[气候验证指南](../design/pipelines/climate/climate-validation.md)。

---

## 1. 代码与脚本位置

| 位置 | 作用 |
|---|---|
| `scripts/climate/gcm/bootstrap.sh` | 在任意 Ubuntu 机器或 WSL 上准备 Fortran 工具链和 Python 虚拟环境 |
| `scripts/climate/gcm/run_exoplasim.py` | 命令行入口：参数映射、运行模式、写 manifest、提取诊断、出概览图 |
| `scripts/climate/gcm/make_landmap.py` | 把世界网格重采样成 ExoPlaSim 的 `.sra` 地表文件：海陆掩膜，以及可选的地表位势（地形） |
| `src/dreamulator/gcm/mapping.py` | 世界输入到 ExoPlaSim 参数的纯函数映射，所有单位换算都集中在这里 |
| `src/dreamulator/gcm/runner.py` | 运行编排：环境自检、多年连续积分、续算、manifest |
| `src/dreamulator/gcm/diagnostics.py` | 从 NetCDF 输出提取急流、Hadley 环流边界、全球均温等指标 |
| `src/dreamulator/gcm/plotting.py` | 生成全球概览图 `overview.png` |
| `src/dreamulator/gcm/to_mesh.py` | 把 GCM 结果投影到世界的 CVT 网格（§8、§9） |
| `src/dreamulator/gcm/fields.py` | 固定气候分支的逐格字段文件：读写、网格指纹校验、写回网格（§9）；不依赖 netCDF4 |
| `scripts/climate/gcm/gcm_to_mesh.py` | 投影的命令行入口，可输出对比用网格或固定气候分支的字段文件 |
| `scripts/climate/gcm/gcm_runs_appendix.py` | 把一组运行渲染成带复现命令的 Markdown 附录（§10） |
| `scripts/climate/gcm/compare_resolution.py` | 核对实际数值参数，比较共同物理时间窗口，输出纬度预算与晴空辐射分解（§7.1） |

ExoPlaSim 的版本固定为 3.4.2（`pyproject.toml` 的 `[gcm]` 可选依赖组），适配层的
所有修复都是针对这个版本验证的，不要随意升级。

### 1.1 浏览器独立核心复验

OurWebEPS 的独立验证不需要安装 ExoPlaSim，也不需要 WebEPS 的检出目录。先安装
`frontend` 的锁定依赖，再在单独的浏览器测试目录安装 Playwright 和它配套的 Chromium。
在仓库根执行下列命令，将 `<浏览器测试目录>` 换成该 Playwright 安装所在的目录，而非浏览器二进制所在的目录。

```bash
export EPS_PLAYWRIGHT_ROOT="<浏览器测试目录>"
node frontend/eps-worker-bundle-audit.mjs
node frontend/eps-runtime-origins-audit.mjs
node frontend/eps-dry-webgpu.mjs --live --require-hardware
node frontend/eps-dry-webgpu.mjs --mixed-surface --require-hardware
```

前两条 Node 命令检查干核、湿气候和原版交接组合 Worker 的打包依赖与逐文件来源清单，不启动浏览器。
后两条分别检查干核的实时消息和
合成海陆算例的短程守恒；成功时输出 JSON，记录实际适配器。若浏览器拒绝启用硬件 WebGPU，
先检查显卡驱动和 Chromium 配置；可改用 `--swiftshader` 排查软件路径，但不能将软件结果视为实卡验收。
保存实验的报告和检查点时，使用独立的 `exports/gcm/` 子目录，记录浏览器及驱动版本。
真实地表、季节输入和续跑见[技术参考](../design/pipelines/climate/ourwebeps-validation.md#组合积分海陆与季节)。
这些命令运行的是独立探针，不是需要外部 WebEPS 文件的旧开发预览。它们不发布地图图层，也不将通过短程比较视为已经达到原版的长期气候精度。

对带原版季节清单的续跑，不要直接把 `day-*.json` 都纳入统计。中断可能发生在写出日报之后、
提交检查点之前。在仓库根运行以下命令，把用于对照的日报提取到一个尚不存在的目录：

```bash
python scripts/climate/gcm/collect_eps_seasonal_days.py <检查点目录> <季节清单> <对照日报目录>
```

提取过程核对最后一个检查点、所用清单、最后一份日报的校验和，以及每一天与原版对齐的时钟范围。
它只提取已经确认的连续窗口；是否覆盖完整季节以及模型是否达标，仍由后续的配对统计判定。

## 2. 准备环境

### 2.1 一键引导

在仓库根目录执行：

```bash
bash scripts/climate/gcm/bootstrap.sh <gcm-workdir>/venv
```

脚本分四步：用 apt 安装 gfortran、gcc 和 make；在指定目录建立 Python 虚拟环境并安装
`exoplasim==3.4.2`、netCDF4、matplotlib、meson、ninja、pyyaml、scipy，以及参数映射要用到的
dreamulator 引擎核心依赖（安装时锁住 numpy 版本）；强制编译 ExoPlaSim 的 pyfft 扩展并验证
能导入；最后对演示世界做一次参数映射冒烟（不运行模式）。

这里刻意使用 pip 加 venv，而不是 uv。原因是仓库里的 `uv.toml` 会覆盖包索引配置，
在安装 meson 等构建依赖时出过两次问题。国内网络可以设置镜像：

```bash
PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple bash scripts/climate/gcm/bootstrap.sh <gcm-workdir>/venv
```

虚拟环境和所有运行输出建议放在不入 git 的本地工作目录 `<gcm-workdir>/` 下。

源码核对以当前虚拟环境中安装的发行版本为准，而不是以 Git 标签或 `git describe` 的结果为准。
如果日常排查使用另一份工作树干净的本地源码检出，先在仓库根运行以下命令，确认该检出的模式源码和构建输入
与发行包相同。命令会核对安装记录中的 SHA-256，并输出检出提交和逐文件校验和；找不到文件或
校验失败时，请直接读取已安装发行包中的对应源码。

```bash
<gcm-workdir>/venv/bin/python scripts/climate/gcm/verify_reference_sources.py <ExoPlaSim-checkout>
```

这项核对覆盖发行包列在 `plasim/src` 下的文件，包括 `make_plasim`，但不含安装时生成的 Python 字节码。
做验收时仍须另记编译配置、实际执行文件的校验和以及是否使用了本地补丁。

### 2.2 多核运行需要 MPI

`--ncpus` 大于 1 时，ExoPlaSim 会用 `mpif90` 编译并行版本，需要先安装 OpenMPI：
`apt-get install openmpi-bin libopenmpi-dev`。以 root 身份运行时，还要设置
`OMPI_ALLOW_RUN_AS_ROOT=1` 和 `OMPI_ALLOW_RUN_AS_ROOT_CONFIRM=1`。

### 2.3 环境变量

PlaSim 的 makefile 没有声明完整的 Fortran 模块依赖，必须串行编译。共享服务器上常见的
`MAKEFLAGS=-j<N>` 会导致 `Cannot open module file 'landmod.mod'` 一类错误。引导脚本和
`run_gcm` 在编译前都会自动清掉 `MAKEFLAGS`、`MFLAGS` 和 `GNUMAKEFLAGS`，不需要手动处理。

如果环境用 `LD_PRELOAD` 预加载了 libiomp5 或 jemalloc 等库，建议运行前执行
`unset LD_PRELOAD`，避免干扰 Fortran 程序。

## 3. 快速上手：两年纯海洋行星冒烟

```bash
source <gcm-workdir>/venv/bin/activate
python scripts/climate/gcm/run_exoplasim.py \
    --world data/worlds/demo --planet satellite_demo \
    --years 2 --workdir <gcm-workdir>/runs/demo_smoke
```

不传 `--landmap` 时，模式按全海洋表面运行。第一次运行会先编译对应分辨率和核数的
Fortran 程序，约需两分钟；之后同样的配置直接复用编译结果。

判断冒烟是否通过，看三点：命令退出码为 0；`summary.json` 里 `wind_alive` 为 `true`；
`overview.png` 里能看到中纬度的两支急流和赤道附近集中的降水带。纯海洋行星的
平均场呈纬向条带状，这是对称强迫下的正确结果，不是故障。

## 4. 正式运行：带海陆分布

### 4.1 生成海陆掩膜和地形

地表文件从世界网格生成，所以要先构建该世界的地质层：

```bash
uv run dreamulator build demo --only geological
uv run python scripts/climate/gcm/make_landmap.py --world demo --planet satellite_demo \
    --mesh data/worlds/demo/maps/satellite_demo/mesh/cvt_mesh.msgpack.gz --resolution T21 \
    --out <gcm-workdir>/surf/demo_N032_surf_0172.sra \
    --topo-out <gcm-workdir>/surf/demo_N032_surf_0129.sra
```

`make_landmap.py` 依赖 dreamulator 的地图模块，用项目的 uv 环境运行即可。

- `--out` 是海陆掩膜（代码 172），用最近邻重采样；脚本会打印陆地占比，演示世界在 T21
  下约为 0.30。
- `--topo-out` 是地表位势（代码 129，单位 m²/s²），等于格点框内陆地格点的面积加权平均
  高程乘以该行星的重力加速度，海洋为 0。重力由 `--planet` 从世界输入算出，保证和运行用的
  重力一致。演示世界在 T21 下陆地平均高程约 670 m；地球的结果和 ExoPlaSim 自带的地球地形
  逐格点相关系数为 0.995。

做 T21 原版与 OurWebEPS 的海陆对照时，在同一条命令中加
`--eps-boundary-json <gcm-workdir>/surface.json`。脚本将刚生成的两个地表文件按相同格点顺序写入
JSON，并记录原始网格与两个地表文件的 SHA-256。两套模式由此共享外部海陆掩膜和位势输入；这并不强制内部地形滤波相同。
地球模型对照应把 `--mesh` 指到准备验收的模型分支。不要为该对照构建地球观测主干。

可以用以下命令检查生成的文件能否被独立浏览器核心读取，并短程对照同核心的 CPU 结果：

```bash
node frontend/eps-dry-webgpu.mjs --mixed-surface --require-hardware \
    --surface-boundary <gcm-workdir>/surface.json
```

该命令使用文件中的重力、海陆掩膜与地形，其余仍沿用合成筛查配置。要短程检查带真实边界的季节起点，传入与地表文件配套的季节对照清单：

```bash
node frontend/eps-dry-webgpu.mjs --mixed-surface --require-hardware \
    --surface-boundary <gcm-workdir>/surface.json \
    --seasonal-comparison <gcm-workdir>/seasonal.json
```

`seasonal.json` 使用 `dreamulator-eps-seasonal-comparison-v6` 格式。准备好原版 `reference.json` 和 `MOST_DIAG.00000` 后，运行 `uv run python scripts/climate/gcm/make_eps_seasonal_manifest.py <surface.json> <原版目录> <seasonal.json>`，核对两边地表文件的摘要并生成清单。清单记录实际生效的逐层成云阈值、长波水汽连续吸收系数、瑞利散射系数和对流云公式采用的当地太阳日秒数。太阳日取运行时摘要的 `Solar day`，不取初始参数区的 `SOLAR_DAY`，也不把整数时间步数乘以步长当作物理日长。陆面积雪的有效反照率端点按原版光谱诊断和静态森林比例计算；开阔海面与海冰的反照率取有效的海面模块设置。此配对要求原版使用内部初始化的均一森林，并让两个短波带共用固定的开阔海面反照率。较早格式须用原版诊断重新生成清单，并使用新的检查点目录；不要沿用旧的积分或把旧清单直接改名为 v6。

`stockCalendar` 记录原版时间步秒数、启动步编号、每轨道的步数和每太阳日的步数。启动步和每太阳日的步数以原版启动诊断为准；对比的步长必须与清单一致。清单中的锚定相位相对于原版时钟原点，不是浏览器启动时太阳直射点的位置。运行会核对地表摘要，并在报告中记录清单摘要。这个命令只比较同一个独立核心的 CPU 与实卡启动，不代替原版气候统计验收。有关强迫时间的细节见[季节起点](../design/pipelines/climate/ourwebeps-validation.md#组合积分海陆与季节)。

配对清单从原版实际读取的 `N032_surf_0169.sra` 取得均一初始海温，并从 `N032_surf_0210.sra` 核查初始海冰为零。原版诊断必须确认读取了这两个文件；若参照记录有文件摘要，生成器也会核对摘要。此流程只支持与浏览器相同的 `271.25 K` 冰点、均一海温和无预置海冰的启动，不接受会被冰点截断的海温。检验活跃海冰时，可用接近冰点的海温启动，让两套模式自行形成海冰，然后在至少一个相同的完整季节比较冰面积、冰厚和水热收支。

对 `--stock-step` 的全海洋冷启动，若地形和海陆掩膜由原版 `NAQUA=1` 内部生成，给清单生成器和配对校验器传入只含 `{"format":"dreamulator-eps-t21-native-aqua-v1"}` 的边界声明，不要创建原版没有读取过的地形文件。该声明不是浏览器地表请求：浏览器请求仍使用从原版冷启动捕获的有效地表数据。配对校验器还核对原版可执行文件、各模块配置和海温及海冰输入的摘要，并从取证文件检查气压谱、掩膜和地形是否确实为零。

要在实卡上累积完整的海陆日统计，在同一命令末尾加上 `--days 1 --checkpoint-dir exports/gcm/eps-seasonal`，并为每套输入选一个单独的目录。用相同参数再次运行会从上一个完整日续算。`latest.json` 是本地检查点；每份 `day-*.json` 记录一个 `86 400 s` 时间窗及其对应的原版步号。原版应输出相同窗口的累计通量，或输出能完整拼接到该窗口的更短时间段。例如在 `900 s` 步长下，原版每 `96` 步输出一份日统计。核对输出记录是否覆盖所需步号，并单独确认每个字段是区间统计还是瞬时状态。不能把当地太阳日、浏览器报告窗和日末瞬时值互换。

#### 季节统计与地球观测

海陆季节对照按共同轨道的太阳经度划分。每跨过 `0°`、`90°`、`180°` 或 `270°` 就进入下一个季节；偏心轨道上这四段不一定等长。`seasonal_validation.py` 从共同清单的时钟和轨道求各分界时刻，再按每个完整日报告与季节的重叠秒数加权。跨越分界的日报告以日均值近似当天两侧，头尾未覆盖整个季节的结果只能用于起跑筛查。先分别合成两个模式的季节纬带均值，再计算面积加权偏差和纬带均方根误差，不能把逐日误差直接平均作季节误差。

若起跑不在季节分界，跑满一轨道仍会把同一个季节分在头尾两端。要比较四个完整季节，应跑过起跑后的第一个分界，再覆盖从该处分界起的一整轨道。先按共同清单算出所需的报告日数，再安排原版和浏览器的输出，不把冷启动的头尾两段拼成一个连续季节。

独立地球降水对照可使用 [NOAA PSL 提供的 GPCP 月降水分析](https://psl.noaa.gov/data/gridded/data.gpcp.html)。下载其 `precip.mon.ltm.1981-2010.nc` 后，运行：

```bash
uv run --extra gcm python scripts/climate/gcm/prepare_gpcp_eps_reference.py \
    <观测文件> exports/gcm/gpcp-t21-1981-2010.json
```

工具检查版本、完整历月和单位，记录输入校验和，并按纬带交叠面积将月平均降水率汇总到 T21 高斯纬带。它不改写地球观测主世界，也不把观测用于校准运行中的模式。对比月值时需先对齐地球历月的季节相位；不能把观测的一月直接与模拟启动后的第一个月配对。两套模式都要对照相同观测，并与两模式之间的数值对照分别报告。

年均降水可在仓库根用同一条命令独立检验两套模式：

```bash
uv run --extra gcm python -m scripts.climate.gcm.compare_eps_gpcp \
    <地球模型分支的原版运行目录> <surface.json> <seasonal.json> \
    <gpcp-t21-1981-2010.json> <观测对照报告.json> --checkpoints <浏览器检查点目录>
```

报告取两套模式的首个完整轨道，要求原版记录与实卡日报均覆盖所需窗口。以 `365.25` 日的轨道为例，需要第 `366` 份日报；最后一天仅取前四分之一的时长，以整日均值近似其降水率。两边都比较雨雪合计的液态水当量，不再另加已包含的雪量。观测侧按 1981 至 2010 年每个历月的平均天数加权，报告全球均值、全球平均偏差和纬带均方根误差。省略 `--checkpoints` 只生成原版对照，不能算浏览器验收。首轨道对三十年观测是独立诊断，不是平衡气候比较，也不设原版精度的通过阈值。

若检查点来自 `--stock-step` 冷启动，还需传入 `--stock-request <原始请求.json>` 和 `--stock-capture <原版冷启动取证目录>`。取证目录应包含生成请求时保存的 `cold-coupled.json`、原版可执行文件、各模块的 namelist 和地表输入。工具核对取证与季节存档是否使用同一二进制和物理输入，其中只允许积分总步数不同。它用原版捕获的有效常数和地表输入校验请求，再核对检查点是否来自那份原始请求。这样不必把经过地形订正的参考气压误当作海平面输入气压，也不必把不同格式的边界摘要视为同一个值。比较结果会附上这次配对所用的校验和。

#### 湿物理与辐射时间层对照

给季节配对加上 `--coupled-spectral-vapor` 时，`--step-s` 仍表示柱物理和日报使用的名义步长，不要改填谱时钟的有效秒数。谱水汽的时间区间由配对清单给出，详见[双时间层谱水汽候选](../design/pipelines/climate/ourwebeps-validation.md#组合积分海陆与季节)。比较不同谱时钟的候选时，用不同的源码快照和空检查点目录，从同一组初值起跑。

`--stock-alignment` 只用于重现旧干积分器的辐射时序诊断，不是[原版交接的组合候选](../design/pipelines/climate/ourwebeps-validation.md#组合积分海陆与季节)，也不能为新候选生成验收报告。组合候选使用单独的实卡探针。已有配对请求时，可从仓库根运行：

```bash
node frontend/eps-dry-webgpu.mjs --stock-step <request.json> --require-hardware > <report.json>
```

请求包含比较清单和地表输入的 JSON 文本。比较清单的格式为 `dreamulator-eps-stock-step-v2`。地表输入的 `forestFraction` 记录原版每格实际使用的固定森林覆盖率；`landOptics` 中的 `coldSnow` 和 `meltingSnow` 保留原版未混合的开阔地积雪反照率端点。冷启动请求指定 `start: "cold"`，从静止状态运行三个短步和第一个正式步；暖启动请求指定 `start: "warm"`，并包含转换后的检查点文本和原版重启摘要。报告附上适配器、球谐读回次数、谱水汽账本和结果检查点。不能把原版的二进制重启文件直接交给此探针，也不能与早期版本或其他探针共用检查点。

原版冷启动取证必须包含三个短步和首个正式步。取证校验会分别检查短步的物理步长与谱推进区间，并确认这四个阶段使用同一日历步号。原版土壤初始含水量须设为零。若地表输入含有固定陆地冰川，`glacierFraction` 应使用原版实际生效的二值掩膜，`landOptics.meltingGlacier` 须按波段记录原版报告的两项 `Glacier min`。没有陆地冰川的旧请求可以省略这两个反照率值。

可加 `--stock-steps N` 运行指定数量的正式步。要短程复验续跑，保留同一份输入和原版重启摘要（若有），把请求的 `start` 改为 `"resume"`，并把报告中的 `checkpoint` 字符串放回请求。

检查区域误差时，从有地形或海冰的原版暖态起跑，让两端从同一起点各推进一个正式步。把浏览器报告中的结果检查点与原版在该步末相同交接位置捕获的逐格数据比较，不与原版区间均值混用。比较前核对输入摘要、起止步号和海陆掩膜，分别对陆地、海岸相邻格和海冰区计算按高斯格面积加权的误差。海冰厚度非零和大气感知到海冰是两个不同的掩膜，应分别核对。单步逐格结果不能代替季节或多年统计。

原版从文件暖启动的首步，与同一步号的连续积分不是同一个参照。以 ExoPlaSim 3.4.2 启用 `limitwater` 的构建为例，读档后的陆面初始化可能把无雪海格的湿润度置零，使该格首步没有蒸发潜热。海耦合随后恢复海面的湿润度。若要验收暖启动，先核对两端在首步边界层计算前读到的海面湿润度；若要追查一次连续积分的海冰偏差，应在原连续积分路径上采集热通量，不用暖启动首步替代。

按日持久化时，用原始冷启动或暖启动请求，指定累计到达的报告日与专用目录：

```bash
node frontend/eps-dry-webgpu.mjs --stock-step <request.json> --require-hardware --stock-days 1 --checkpoint-dir <directory>
uv run python scripts/climate/gcm/collect_eps_seasonal_days.py <directory> <request.json> <verified-days>
```

每个报告日包含 86,400 秒。续跑时保持请求、Worker 构建、浏览器和适配器不变，并用同一个目录；`--stock-days` 表示从原始请求起算的目标日，不表示再运行多少天。不要同时向同一目录写入。收集日报时使用原始请求文件，不使用重新序列化后的文件或单独的季节清单。

从相同源码和依赖运行 `node frontend/eps-worker-bundle-audit.mjs` 可保存构建清单。实卡报告的 `workerBuild` 记录该清单的摘要、入口分块及 Vite 版本。验收时将清单与请求、原版配对回执一同归档。没有构建标识的历史运行仍可作诊断，但不能作为固定构建的验收证据，也不能从原有目录续入一个带构建标识的新运行。

若已有匹配的原版归档，可配对比较降水、蒸发、大气柱水汽、云量、地表皮肤温度、两波段反照率、地面积雪、海冰、大气顶辐射和地表能量通量，以及十层位于等距 σ 坐标中心的空气温度和东向风：

```bash
uv run python -m scripts.climate.gcm.compare_eps_stock_seasons \
  <原版归档目录> <共同地表.json> <季节清单.json> <冷启取证目录> <request.json> <检查点目录>
```

脚本验证归档与启动请求的校验和及生效的物理设置，并拒绝回退适配器的检查点。它使用诊断中实际的输出间隔，要求原版以低频均值模式输出，并且报告窗由完整的 86,400 秒日组成。多日报告只在凑齐整窗后配对；浏览器日报须包含窗内各日末的谱环流样本，才能按原版顺序重建窗口。只有日报均值的旧记录仍可用于一日报告的对照。

对于使用原版日报的季节筛查，在评阅浏览器结果前归档精度门槛文件（`dreamulator-eps-native-season-screen-v1`）。文件记录匹配步长下原版单、双精度的敏感性摘要、原版配对回执、完整季节及混合层海温的时间窗、逐指标门槛和 Worker 清单摘要。门槛按指标及模式层取各完整季节的最大原版精度差，不用半步长结果或浏览器结果放宽。将上条命令的标准输出保存为配对报告，再运行：

```bash
uv run python -m scripts.climate.gcm.score_eps_stock_seasons \
  <冻结门槛.json> <配对报告.json> <worker-audit.json>
```

评分退出码 `2` 表示至少一项超限；配对不一致则拒绝评分。加 `--completed-windows-only` 只评价已完整覆盖的季节，输出不会把部分覆盖标为整套通过。该门槛针对这组原版精度对照，不能代替长期气候、守恒或独立观测验收。

配对已有的暖启动归档时，只能选择运行目录的最后一段，因为原版每段都会重写同一个 `ocean_output`。制作季节清单时给 `make_eps_seasonal_manifest.py` 加上 `--native-segment <段号> --native-restart <父重启文件>`。在独立目录用同一原版可执行文件、物理配置和父重启文件取证，只改变运行长度，并保存第一步入口的 `warm-coupled.json`。将该目录和对应的暖启动请求传给对照脚本，再加同一 `--native-segment <段号>`。脚本核对父重启摘要、实际步号及检查点中的两时间层大气谱场、前步云和海陆储库；它拒绝带有未结算海陆耦合通量、处于大气输出窗中途或需要重新读取地表文件的重启。包含陆地时，它还核对原版保存的两份陆地皮温一致，以及供整年插值的两波段背景反照率与独立端所用的常量一致。暖态取证只确认共同起点，不证明后续演化或长期守恒。

`scripts/climate/score_earth_models.py` 默认选取春分至春分的地球评分窗口。共同重启落在年中时，可用 `--orbit-start restart` 从首个报告日的起点取完整轨道。程序只统计两端共有的完整窗口，并按时长将跨春分的分段归回同一套春分起算的 12 个观测月份。365.25 日的地球轨道需要 366 份连续日报。最后一份只使用落入窗口的时长。

地表通量与大气谱场分别按实际覆盖的时间加权。地表热通量以进入地表为正，包括净短波、净长波、感热和潜热。大气柱水汽读取柱物理入口，对应原版字段 230，不是步末谱水量。海冰面积和厚度按整个纬圈取窗口均值，陆地和无冰海面计为零；两者不能与只对海洋加权的日末值互换。积雪是地表水当量，不是实际几何深度。

结果报告两端共同覆盖的前缀、完整的天文季节和逐轨道均值。逐轨道从共同起点划分，每个窗口包含完整的一次公转，连续窗口在相同的轨道相位起止；末尾不足一轨的片段不进入逐轨道结果。相邻两轨均满足采样要求时，报告分别计算原版和浏览器的后一轨减前一轨，以及两端变化量之差。混合层海温仅在两轨有匹配的轨道相位覆盖时比较变化量，同时报告各轨实际覆盖范围。这些变化量与同轨道的两端偏差回答不同的问题；两边同向漂移不等于达到平衡。只有一天时，结果只是首日对照。不完整的季节只列覆盖时长，不评价季节气候或是否达到平衡。海冰始终为零的算例不计为海冰验收。

保留原版运行目录中的 `ocean_output`。配对脚本从代码 939 读取真实混合层海温，在同一绝对步号比较两端更新后的海洋温度；它不使用大气归档的地表皮肤温度，也不把快照当作日均。当前配对支持每月 30 日的原版日历和每 32 个正式步写一次的海洋归档。脚本核对原版输出日期和海陆掩膜，以实际海洋面积加权，报告配对快照数、覆盖时刻、汇总温差和单帧最大全球海洋平均温差。对完整的大气季节和轨道，脚本还对匹配的海温快照作分段线性积分，并分别标出海温实际覆盖的起止时刻。海温采样未到窗口边界时只统计有快照覆盖的区间，不向两端外推。

每份组合候选日报包含 `atmosphereEnergy`。季节对照先核验日报链，再用同期的蒸发、总降水、吸收短波、出射长波和地表热通量复算大气边界收入，并用前后两时间层的库存平均值和各项通量复算残差。这个检查只允许统计归约造成的舍入差，不要求物理残差为零。其中的 `decompositionErrorJPerM2` 核对各数值阶段加总后是否还原大气能量变化；值接近零不代表守恒。用 `residualJPerM2` 检查边界通量、时间滤波及水汽订正能否解释实际储能变化。除以 `86,400 s` 可把每日残差换成平均功率密度。地表热量、水汽与海冰账本仍分别读取，不用某一项的通过结果代替全系统验证。

季节或积云探针可用 `--dry-convective-adjustment` 启用干调整。日报分别记录触发面积、层间交换的水与显热，以及最大的柱预算舍入比。收到非零触发面积才说明实际测到了这个分支。和原版做干调整开关实验时，原版用 `NDCA`，并独立确认浅对流设置没有变化。

用 `--radiation-pre-wet-thermodynamics` 只改变辐射读取温度和湿度的时刻，不改成云的时间层。比较这两个开关时应分别运行，只改变其中一个变量。每组从同一初值起跑，并使用自己的空检查点目录；不要用同一目录跨开关续跑。

从仓库根目录执行 `uv run python scripts/climate/gcm/compare_eps_shallow_ablation.py --switch radiationPreWetThermodynamics --off <控制组报告> --on <干预组报告> --output <对比报告>`，可复核辐射采样配对。将 `--switch` 改为 `dryConvectiveAdjustment` 可复核干调整。季节探针还可用 `--vertical-momentum-mixing` 单独开启垂直动量混合，比较时选用 `--switch verticalMomentumMixing`。日报记录动能转成热的份额、球谐写回产生的热量，以及动能和角动量的收支。脚本拒绝不同适配器、不同输入清单、不同时间窗，或除了目标开关还改变了其他配置的配对。它比较浏览器的两组结果；与原版对照时还要使用匹配的原版时间窗。

#### 全海洋浅对流对照

比较独立浅对流时，可给上述季节探针加 `--shallow-convection`，也可以用全海洋冷启动。开关只控制无雨浅对流的扩散，不改变气团选择。比较原版时仍使用原版默认开启浅对流的结果。

```bash
out=exports/gcm/eps-aquaplanet-shallow-900
mkdir -p "$out"
for arm in off on; do
    options=()
    if [[ "$arm" == on ]]; then options=(--shallow-convection); fi
    node frontend/eps-dry-webgpu.mjs --cumulus-convection --native-comparison \
        --require-hardware --step-s 900 --days 30 "${options[@]}" \
        --checkpoint-dir "$out/$arm" > "$out/$arm.json" || break
done
uv run python scripts/climate/gcm/compare_eps_shallow_ablation.py \
    --off "$out/off.json" --on "$out/on.json" --output "$out/comparison.json"
```

从空检查点目录起跑。分段运行时，每个 `--days` 表示新增日数；把同一组报告按顺序逐一传给 `--off` 或 `--on`，不要覆盖前一段。脚本核对源码指纹、浏览器运行设置、适配器、网格和完整日序列，再按格区面积计算全球均值、纬带和逐层差异。分别查看降水纬带、分层云量和温度，以及大气顶吸收短波与出射长波，不用全球降水均值一项判定通过。这是启动过程的单因素实验，不是长期气候验收。有关独立算子和诊断字段，见[无雨浅对流](../design/pipelines/climate/ourwebeps-validation.md#湿物理辐射与边界)。

#### 匹配液态云的短波光学

做光学单因素对照时，给上述全海洋或海陆季节探针加 `--cloud-optics-fit <fit.json>`。输入是一个 JSON 对象，恰有三个 `0` 到 `1` 之间的无量纲数：`visibleBackscatter` 是可见光后向散射系数，`nearInfraredBackscatter` 和 `nearInfraredAbsorption` 分别是近红外后向散射和吸收系数。用规定单层云的两波段通量反演这些数，再用未参与反演的柱验证，方法见[云的短波反射与吸收](../design/pipelines/climate/ourwebeps-validation.md#湿物理辐射与边界)。不要用整月气候偏差直接反推系数。

不传文件时用独立端默认光学。给两组用相同初态、步长、物理开关和源码，各自从空检查点目录起跑。报告和续跑清单都记录生效的系数；更换系数不能沿用旧检查点。这项对照不改变临界相对湿度。随着积分推进，短波变化可以间接改变温湿和云量，因此首次调用的响应和整段气候差异应分开报告。

地球参照臂也用同样的流程从 earth root 网格生成地表文件，不使用 ExoPlaSim 自带的地球文件，
这样两边只差输入数据，不差处理方法。

### 4.2 运行

```bash
source <gcm-workdir>/venv/bin/activate
export OMPI_ALLOW_RUN_AS_ROOT=1 OMPI_ALLOW_RUN_AS_ROOT_CONFIRM=1   # 仅 root 需要
python scripts/climate/gcm/run_exoplasim.py \
    --world data/worlds/demo --planet satellite_demo --years 30 --ncpus 8 \
    --landmap <gcm-workdir>/surf/demo_N032_surf_0172.sra \
    --topomap <gcm-workdir>/surf/demo_N032_surf_0129.sra \
    --configure '{"twobandalbedo": true}' \
    --workdir <gcm-workdir>/runs/demo_aligned
```

### 4.3 对齐配置

GCM 与 EBM 比较、或与地球参照臂比较时，尽量只让输入数据不同、处理方法相同。下面这些
设置构成当前的对齐配置，地球参照臂和演示世界运行都使用它：

| 设置 | 取值 | 理由 |
|---|---|---|
| 海陆掩膜与地形 | 都从世界网格生成（§4.1） | EBM 和观测都带地形；GCM 平地表会系统性偏暖约 1.5 K（地球陆地平均高程约 0.8 km） |
| 双波段反照率 | `twobandalbedo: true` | EBM 对非太阳型恒星使用光谱冰反照率；冰在近红外反照率低，K 型星近红外份额高，宽带反照率会高估冰面反照 |
| 平流层臭氧 | 保持默认（关闭） | ExoPlaSim 默认配置在地球上已基本校准，内部参数吸收了「无臭氧」；打开后地球参照臂偏暖约 3.7 K |
| 物理滤波 | 保持默认（关闭） | 属于数值稳定手段，却使地球参照臂偏暖约 2.9 K；T21 带地形不开滤波也稳定 |
| 固定轨道 | `fixedorbit: true`（映射默认开启） | 不开时 PlaSim 忽略给定的偏心率、倾角和近日点，改用地球公元 1 年的 Berger 轨道 |
| 近日点相位 | 由基准历元推导：演示世界 `MVELP = 262.68°`，地球保留默认 102.7° | 见下文 |
| 混合层深度 | 50 m（默认） | 与 EBM 的 `ocean_mixed_layer_depth_m` 相同 |

**固定轨道与核对。** ExoPlaSim 的 `fixedorbit` 默认是关闭的，这时 PlaSim 不读给定的
轨道参数，而是按 Berger（1978）的地球轨道解计算公元 1 年的轨道（偏心率 0.0175、倾角
23.7°）；manifest 里记录的却仍是请求的值。映射现在默认开启 `fixedorbit`，`run_gcm` 在积分
前检查 `NFIXORB = 1`，积分后读取 `MOST_DIAG` 里「Computed Orbital Parameters」一段，
与请求的偏心率、倾角和近日点逐项核对，不一致就报错（`runner.verify_orbit`）。

**近日点相位。** PlaSim 的 `MVELP` 是从春分点量起的近日点经度，内部按 `MVELP + 180°`
使用，所以近日点落在春分时 `MVELP = 180°`。映射函数用 EBM 的同一套推导
（`resolve_perihelion_day`）计算它。演示世界是同步自转的卫星，自转轴近似垂直于自己的
轨道面，推导得到基准历元的相位 φ = 82.7°（近日点在北半球夏至前约 2 天），对应
`MVELP = 262.68°`。这个相位随约 13 年的「近日点大年」轮转，基准取当前历元的快照，
目的正是保留南北半球季节性的不对称。推导不出来时（地球）映射给出警告，ExoPlaSim 用
地球的 102.7°，EBM 退回「近日点在春分」。

两边都没有考虑的因素：宿主行星造成的食、宿主行星的反照光和红外辐射、内部热流（约
0.5 W/m²，相对日照可忽略）。陆地冰盖在 GCM 里没有掩膜，只靠积雪体现。

### 4.4 运行耗时参考

以下数字在演示世界、T21、10 层配置下测得，换机器会有出入：

| 分辨率与核数 | 每个模式年的墙钟时间 | 30 年积分耗时 |
|---|---|---|
| T21，1 核 | 约 4 分钟 | 约 2 小时 |
| T21，4 核（MPI） | 约 1.5 分钟 | 约 45 分钟 |
| T21，8 核（MPI） | 约 1 分钟 | 约 30 分钟 |
| T42，16 核（MPI），45 分钟步长 | 约 2.3 分钟 | 约 70 分钟 |

T42 的数字来自 1 年试跑，测量时机器接近满载；带地形和物理滤波的 30 年运行实测约 2.2 小时
（16 核，含后处理）。

**T42 必须打开物理滤波**：`--configure '{"twobandalbedo": true, "physicsfilter": "gp|exp|sp"}'`，
45 分钟步长即可。不开滤波时，多年积分会在短波辐射子程序 `swr_` 中崩溃（SIGFPE），单双波段、
有无地形都会发生，气候越暖越早（712 ppm 约第 8–10 年，2000 ppm 约第 7 年），缩短步长只能推迟；
陷阱位置是 `radmod.f90:1783` 的 `SQRT(273./dt)`，说明某格点气温已在上游发散成非物理值，物理
滤波抑制了这种网格尺度的噪声。打开滤波后，地球参照臂与演示世界冷暖双臂（最长 40 年）全部稳定，
地球偏差（−0.6 K）与 T21 不开滤波时（−0.8 K）几乎相同，扩散系数不需重标。注意 T21 不要开滤波：
它在 T21 会使地球偏暖约 2.9 K。

另一个已知问题：高 CO₂ 下 Kuo 对流方案会溢出，T42 在 6000 ppm 第 5 年崩溃（此测试未开滤波）。
高 CO₂ 端用 T21。

积分结束后还有单线程的后处理：ExoPlaSim 自带的 pyburn 把原始输出转成 NetCDF，
主输出和快照各处理一遍。15 年运行的后处理约需 3 分钟。上游 pyburn 读取原始文件的
写法是平方复杂度，同样的工作原本要十几分钟；`run_gcm` 已换用线性时间的读取函数
（`runner.fast_readallvariables`），输出与上游逐位一致。

`--ncpus` 应取能整除模式纬圈数的值。T21 有 32 个纬圈，可选 1、2、4、8、16；T42 有 64 个纬圈，
可选到 32。同时启动多个运行时，如果某个核数的程序还没编译过，先单独启动一个运行让它完成编译，
再启动其余运行：所有运行共用 venv 里的同一棵源码树，并发编译会互相干扰。

## 5. 命令行参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--world` | 必填 | 世界目录，或 `data/worlds/` 下的世界名 |
| `--planet` | 必填 | `planets.yaml` 中的天体 ID，例如 `satellite_demo` |
| `--host` | 自动 | 卫星所绕的行星 ID，用于计算日照；默认从轨道关系解析 |
| `--years` | 2 | 连续积分的模式年数 |
| `--resolution` | T21 | 谱分辨率；T21 网格约 620 km，T42 约 310 km |
| `--layers` | 10 | 垂直层数 |
| `--ncpus` | 1 | MPI 进程数，大于 1 时需要 OpenMPI |
| `--workdir` | `gcm_runs/<天体>_<分辨率>` | 运行目录，建议显式指定到不入 git 的本地工作目录下 |
| `--landmap` | 无 | `.sra` 海陆掩膜；不传时为纯海洋行星 |
| `--topomap` | 无 | `.sra` 地表位势（地形），必须和 `--landmap` 一起使用 |
| `--configure` | `{}` | 以 JSON 传入额外的 `Model.configure` 参数，例如对齐配置的三个开关 |
| `--namelist` | `{}` | 以 JSON 传入额外的 namelist 项，格式为 `"键@namelist文件": "值"`，例如平板海洋水平扩散 `{"NHDIFF@oceanmod_namelist": "1", "HDIFFK@oceanmod_namelist": "5.0E4"}` |
| `--greenhouse-mode` | none | 温室处理方式，见下文 |
| `--pco2-bar` | 无 | `pco2` 模式下显式给定的 CO₂ 分压，单位 bar |
| `--flux-boost-factor` | 无 | `flux_boost` 模式下的恒星通量放大倍数 |
| `--override` | `{}` | 以 JSON 覆盖映射结果中的字段，例如 `'{"obliquity": 0}'` |
| `--restart` | 无 | 从另一个运行的重启文件（如 `<运行目录>/MOST_REST.00000`）暖启动；`MOST_DIAG` 里没有确认加载就报错（§10） |
| `--nc` | 无 | 只诊断一个已有的 NetCDF 文件，不重新运行 |
| `--no-plot` | 关 | 不生成概览图 |

**温室模式。** 默认的 `none` 模式会按世界大气成分里的 CO₂ 比例自动换算 pCO2
传给模式。`pco2` 模式用 `--pco2-bar` 显式指定 CO₂ 分压，用于做 pCO2 扫描。
`flux_boost` 是早期原型阶段放大恒星通量的做法，现在不推荐使用。

**参数映射的单位约定。** `radius` 以地球半径为单位而不是米，`year` 以 24 小时
地球日为单位。这些换算都由 `mapping.py` 完成，用 `--override` 改字段时也要遵守同样的
单位。完整对照表见 `mapping.py` 的模块说明。

## 6. 输出文件

运行目录里会保留模式的全部原始输出，主要关注以下几个：

| 文件 | 内容 |
|---|---|
| `MOST.00000.nc` | 后处理后的 NetCDF，每个模式月一条记录 |
| `summary.json` | 诊断指标：急流纬度与强度、Hadley 边界、全球与赤道和极区均温、`wind_alive` 等 |
| `overview.png` | 全球概览图：地表气温、降水、海平面气压、低层纬向风、纬向平均风、涡动方差、经向流函数 |
| `manifest.json` | 可复现性记录：输入文件哈希、映射参数、版本、墙钟耗时 |
| `MOST.00000`、`MOST_DIAG.00000` | 原始 Fortran 输出和诊断日志，后处理失败时可用来恢复 |
| `MOST_REST.00000` | 积分结束时的重启文件，可作为续算的起点 |

只想重新诊断或重画图时，用 `--nc` 指向已有的 NetCDF 即可，不必重跑模式。

## 7. 读结果时要注意的口径

- **近地面气温读取 `tas`。** `t_global_c` 使用高斯球面面积权重，`t_eq_c` 与
  `t_pole_c` 也读取近地面气温。整层大气均温单独保存在 `t_global_column_c`。
  摘要使用末 120 条记录，按十二个已覆盖的轨道相位箱等权平均；`phase_counts`
  和 `complete_seasonal_coverage` 给出季节覆盖。实际步长读取运行目录中的 `MPSTEP`。
  详细口径见 [GCM 气候统计](../knowledge/climatology/gcm_climate_statistics.md)。
- **比较分辨率时读取模式实际参数。** 数值预设、步长和滤波尺度的核对步骤见
  [§7.1](#71-分辨率与步长比较的数值条件)。
- **参照臂不开臭氧，而且不能单独打开。** 基准运行与地球参照都以 `ozone=False`（`NO3 = 0`）运行。开臭氧后
  平流层气温对上了实况（地球顶层 184 → 220 K），但地球近地面气温升 5 K、云量降 4.4 个百分点，偏暖约
  6.5 K，所以第一轮拟真度验收判否；地表气候依赖关臭氧时的一组误差抵消。与浏览器 web-exoplasim
  （默认开臭氧）比较时要先对齐这一项，细节见 roadmap 技术债 53。
- **云量不能跨自转速率直接比较。** 对流云总量是对流降水率的对数经验式，而它吃的是「每个
  太阳日的降水毫米数」（`rainmod.f90` 的 `zrfac = solar_day * 1000`），常数却在地球上按每
  地球日标定。地球的太阳日恰好是 86400 秒，所以地球是该式的基准情形；慢自转世界的云量按
  构造偏高。演示世界（太阳日 3.16 地球日）的干预实测是云量高 4.8 个百分点、行星反照率高
  2.2 个百分点、平衡温度低约 1.2 K。这是 2026-11-04 定下的刻意物理读法（云在一个
  昼夜循环里长成，所以对应的是每昼夜的降水累计量），基准运行不改；但拿架空世界的云量与地球
  观测比较时必须记住这一项，分层云量同理。机制、量级与干预方法见
  [日长效应 §3.1](../knowledge/climatology/day_length_effects.md)。
- **云量也随时间步长变化。** 同一份平衡态暖启动下，20 / 30 / 45 分钟步长给出全球总云量
  57.02 / 58.79 / 60.57%，在 ln(步长) 上是直线且没有平台，而 90 分钟在 T42 上数值崩溃，
  所以 45 分钟（ExoPlaSim 对 T42 的默认值）处的云量是「最大可运行步长处的值」而非收敛值；
  温度与降水同样随步长移动。主因已定位：层云诊断建立在本步末的状态上，而云量是状态的非线性
  函数，所以诊断值带一个随步长增长的离散化偏差（消融该项后步长依赖塌掉四分之三、温度塌掉九成）。
  **收敛值约为全球 55.7%、洋面 55.3%，基准 45 分钟步长下的 60.6% 高约 4.9 个百分点，温度相应低约
  0.75 K**；用户裁决先不修，所以与地球观测对比云量时要扣掉这一项。换步长比较任何与云有关的量之前
  先读这一条，细节见 roadmap 技术债 52。
- **绝对温度直接读取，不做订正。** 按对齐配置（§4.3）跑的地球参照臂，全球均温比观测低约
  0.8 K（T21）或 0.6 K（T42 加物理滤波），这个量按 ±2 K 计入不确定度，不加回到结果上。
  残余偏差有很强的空间结构（北半球高纬偏冷、南半球高纬偏暖，见 §8 的已知限制），而它
  来自地球特有的海洋热输送，搬不到别的海陆分布上，所以也不做分纬度订正。同一协议下不同
  运行之间的差值不受这个偏差影响，是更可靠的量。
- **和观测比之前，先统一高程口径。** 观测的近地面气温是在真实地表高度上测的。GCM 如果
  不带地形（例如纯海洋或平地表运行），陆地就相当于在海平面上，南极高原约 2.5 km，按
  6.5 K/km 的递减率相差约 16 K。这时要先把观测的陆地气温订正到海平面再比较：以 NCEP 2 m
  气温换算的工业革命前全球均温，不订正时为 13.6 °C，订正到海平面后为 15.1 °C。带地形的
  运行与观测高程大体一致，直接比较即可。
- **冷启动需要足够长的积分。** 两年的结果仍在调整期，只用于确认模式能跑。正式比较
  至少用 15 年，并取最后几年的平均。
- **模式日历与真实轨道年不一致。** 模式年的日数由自转周期取整得到（演示世界为 120 个
  模式日，每个模式日约一个太阳日），所以演示世界的一个模式年约 370 地球日，约等于 3.7 个
  轨道年（真实轨道年是 99.8 天），季节在记录序号上会漂移，每条月记录约是 0.3 个轨道年的平均。
  做季节分析时用 `diagnostics.orbital_phase_of_records()` 按轨道相位重新对齐；设计随时间变化的
  强迫（例如用重启链逐段改倾角）时，周期要按「1 模式年 ≈ 370 地球日」换算，不能按轨道年算。
- **能量收支使用明确的通量符号。** 净 TOA 辐射等于 `rst + rlut`，其中 PlaSim
  以向下为正，`rlut` 为负。`rst` 是吸收短波，`rsut` 是负的向外短波，因此入射短波
  可由 `rst - rsut` 推出；这一推算量用于收支分解，独立的日照验证仍需轨道和入射通量。

### 7.1 分辨率与步长比较的数值条件

物理输入相同时，大气步长、水平扩散和物理滤波仍会改变云量与辐射。ExoPlaSim 3.4.2
对 T42 使用专门的水平扩散预设，T85 沿用其他预设；这些缺省量由 Fortran 设置，
Python 配置字典和 manifest 中的显式覆盖项只提供部分信息。指数滤波按截断波数
归一，因此相同的 `gp|exp|sp` 字符串在不同分辨率上也对应不同的空间作用尺度。

分辨率对照按以下步骤准备和解释：

1. 从 `MOST_DIAG.00000` 的 `PLASIM_NL` 核对实际 `MPSTEP`、`NDEL`、`NHDIFF`、
   `TDISST`、`TDISSQ`、`TDISSZ` 和 `TDISSD`，同时核对滤波设置、轨道、地表来源、
   种子与代码补丁。扩散时间按模式打印的单位转换信息读取。
2. 说明扩散和滤波按截断尺度、共同物理尺度或其他收敛策略定义，再设计对照。
   多项数值条件同时变化的运行用于比较整体模式表现；单项干预用于判断对应响应。
3. 使用共同物理时间窗口和完整轨道季节覆盖，分别检查云量、短波吸收、长波及净
   TOA 收支。已有晴空通量时，同时检查云短波冷却和云长波保温，两项作用可以相互抵消。

对已有运行可直接执行：

```bash
python scripts/climate/gcm/compare_resolution.py \
    --run T42=<T42运行目录> --run T85=<T85运行目录> \
    --tail-days 3600 --out exports/mosaic/gcm-resolution-comparison
```

在同一 T42 网格上的固定时长暖启动对照已确认，缩短步长会改变云的诊断并增加短波
吸收，水平扩散变化也有追加影响。短对照说明数值配置的敏感性，平衡温差的因果份额
仍需共同配置长积分；全球云量接近时，纬度分布也需另行核对。

更换步长续算时，先按物理时间换算重启文件的 `nstep`，保存原终态并记录舍入误差，
再核对实际轨道相位及初期调整。`--restart` 负责加载文件，时钟换算由调用方完成，
操作边界见 [§10](#10-续算与暖启动)。扩散预设、滤波公式、晴空通量及重启时钟的定义
集中在 [GCM 气候统计](../knowledge/climatology/gcm_climate_statistics.md)。

## 8. 与 EBM 对比：投影到网格并导出图层

为了让 GCM 和 EBM 用完全相同的配色、投影和分辨率比较，先把 GCM 结果投影到世界的 CVT 网格上，
再用 `dreamulator map layers` 渲染：

```bash
source <gcm-workdir>/venv/bin/activate
python scripts/climate/gcm/gcm_to_mesh.py --world data/worlds/demo --planet satellite_demo \
    --nc <gcm-workdir>/runs/t42o/cold_712/MOST.00000.nc \
    --out <gcm-workdir>/mesh/demo_t42/cvt_mesh.msgpack.gz
deactivate
G=<gcm-workdir>/mesh/demo_t42/cvt_mesh.msgpack.gz
E=data/worlds/demo/maps/satellite_demo/mesh/cvt_mesh.msgpack.gz
uv run dreamulator map layers demo -l koppen,temperature,precipitation,pressure \
    --mesh $G -o <gcm-workdir>/export/gcm
uv run dreamulator map layers demo -l koppen,temperature,precipitation,pressure \
    -o <gcm-workdir>/export/ebm
uv run dreamulator map layers demo -l temperature_diff,precipitation_diff,koppen_agreement \
    --mesh $G --compare-mesh $E -o <gcm-workdir>/export/diff
```

投影（`src/dreamulator/gcm/to_mesh.py`）取运行最后 5 年，按轨道相位分成 12 个「月」，双线性
插值到每个格点，写出与引擎构建同格式的网格，并在旁边写一个 `.gcm.json` 记录来源和摘要。
第 0 个月从北半球春分开始，和引擎的月序一致；春分时刻由 GCM 输出的太阳赤纬 `zdec` 拟合
一阶年谐波得到，忽略偏心率的中心差，误差最多约 2 天（演示世界一个「月」约 8 天）。

逐格字段的处理方式如下：

- **气温**按 6.5 K/km 的递减率从 GCM 的平滑地表订正到格点自身的高程（认识论类别：近似推导）；
- **降水**按地球年口径（每月 365.25/12 天）累计，与引擎的 `precipitation_mm` 一致；
- **Köppen** 用引擎自己的 `koppen_classify` 和同样的季节输入，两边分类器完全相同；
- **气压异常**按引擎的 ΔP 定义（海平面气压减去同月同纬带海洋平均，取年平均）。计算前先对
  海平面气压做 Hoskins 谱滤波（总波数 21 处振幅衰减到 0.1），因为谱模式在地形上外推出的海平面
  气压会产生吉布斯振荡，并从高原一直扩散到海洋。GCM 地表高度不低于 1500 m 的陆地格点仍标记
  `slp_reduction_unreliable`，导出时显示为灰色；
- **风**取 10 米风，输出里没有时取最低模式层；
- 平板海洋给不出、或引擎在自身气候之下派生的字段（洋流、海温距平、生物群系、NPP、农业、
  宜居度）被清空，避免被误读为 GCM 结果。

**已知限制**：

- 即使是 T42（约 310 km），插值到网格后的场也比 EBM 平滑得多，差值图里的小尺度差异大多反映
  分辨率差，不是物理差。
- 谱滤波后的 GCM 气压异常只保留约 1000 km 以上的天气尺度结构，适合比较副热带高压和季风低压
  的位置与强度，不适合比较海岸尺度的细节。
- 风场图层与逐月图层暂不导出。
- 平板海洋没有洋流，只有扩散式的海洋热输送。同样配置的地球参照在 55–65°N 偏冷约 10 K，在
  45–65°S 偏暖 3–5 K，全球平均偏差小是南北误差抵消的结果。因此 GCM 对高纬陆地（岛屿是否为 ET、
  南部大陆是否出现非 E 气候）的判断带有约 ±5–10 K 的洋流不确定度。

## 9. 固定为 GCM 结果的气候分支

作者可以把一次 GCM 运行的结果固定为某个世界的一个分支。这种分支在 climate 层分叉，天文层和
地质层从父世界继承；它的 `branch.yaml` 写有 `climate_source: gcm`，气候引擎遇到这个标记时不做
模拟（加 `--force` 也不会），只把固定的逐格字段写进继承来的网格，然后照常导出气候产物，下游的
生态层和文明层再从 GCM 气候构建。下文以分支 `gcm-t42` 为例，内容是 T42 加物理
滤波、712 ppm 的冷启动基线。

建立一个固定气候分支分三步：

```bash
# 1. 建分支（climate_source: gcm 要求在 climate 层分叉）
uv run dreamulator branch create demo gcm-t42 --at climate --climate-source gcm \
    -d "气候层固定为 ExoPlaSim T42 GCM 结果（712 ppm 冷启动基线）"

# 2. 在 gcm 环境里输出字段文件（需要父世界已构建，网格就是 GCM 运行时用的那份）
source <gcm-workdir>/venv/bin/activate
python scripts/climate/gcm/gcm_to_mesh.py --world data/worlds/demo --planet satellite_demo \
    --nc <gcm-workdir>/runs/t42o/cold_712/MOST.00000.nc \
    --emit-fields data/worlds/demo/branches/gcm-t42/layers/climate/input/gcm_fields.msgpack.gz
deactivate

# 3. 构建分支（不需要 gcm 依赖）
uv run dreamulator build demo --branch gcm-t42
```

字段文件包含年均气温、最热月和最冷月气温、年降水、气压异常、海平面气压、地面风、Köppen 分类、
年均云量（总云量取模式自己的 `clt`；低、中、高三层按 ISCCP 的 680 hPa 与 440 hPa 气压分界从分层云量 `cl`
随机重叠合成，只表示云所在的高度，三层合起来不严格等于总云量），以及逐月的气温、降水、风和气压异常。
云量只有 GCM 气候有，引擎构建的世界这四个字段为空。洋流和海温距平没有对应的 GCM 量，分支里留空，不从 EBM
补，以免混用两套模型。

字段文件约 50 MB，不进 git，随 `worlds-data` release 发布（`scripts/release/publish_world_data.py`
会在构建父世界之后构建这个分支，并把字段文件一起打包）。旁边的 `gcm_fields.msgpack.gz.provenance.json`
进 git，记录来源运行的 manifest（pCO₂、分辨率、积分年数、namelist 覆盖项）、生成时的代码版本、
字段文件的 SHA-256 和网格指纹。在别的机器上构建这个分支之前，先把 release 解包到 `data/worlds`：

```bash
gh release download worlds-data --pattern 'worlds-data.tar.gz' --dir /tmp/worlds-data --clobber
tar xzf /tmp/worlds-data/worlds-data.tar.gz -C data/worlds
```

构建时有两道校验，任何一道不通过都会让气候层构建失败并给出原因，不会悄悄沿用旧数据：

- 字段文件的 SHA-256 必须和 git 里的 provenance 一致，防止 release 里的文件和当前提交不配套；
- 继承来的网格必须和生成字段文件时的网格一致。指纹（格点 id、经纬度、高程和海陆掩膜）完全
  相同时直接通过；不同时，按字段文件里存的参考几何逐格比较，在容差内仍然通过：经纬度偏差小于
  1e-3°，高程差超过 5 m 的格点和海陆翻转都不超过全部格点的 0.1%。容差用来吸收不同 CPU 构建
  同一输入时少数海岸格点的差异，构建结果的 `gcm_provenance.mesh_match` 会记下实际偏差。超出
  容差说明父世界的地形真的改变了，GCM 运行本身就失效了，因为它是按旧的海陆分布跑的，这时要在
  新网格上重跑 GCM，再重新输出字段文件。第 1 版字段文件没有参考几何，只能做精确指纹比较。

### 采用 OurWebEPS 的气候成果

使用当前分支的输入启动 EPS。运行地形取自当前分支，实验台的「技术详情」会显示实际使用的来源。跑满一个模式年后，在 API 版实验台点「采用为正式气候」，把最近完成的模式年保存到当前分支或另存为新分支。选择另存时会创建气候分支，可从保存提示在新标签页打开它，原来的试算可以继续运行。模型网格和正式高程图都可用于采用。系统会核对试算参数和地形条件，高程图结果按本次试算采用的高程和海陆分布校验。保存气候后，系统自动构建目标分支的生态和文明。

网页 EPS 跟随当前世界的轴倾角、自转周期、地表气压和 CO₂ 浓度，优先使用尚未保存的世界草稿。手动覆盖的字段会保留试算值，直到恢复跟随或将该项应用到世界草稿。应用草稿不会自动保存世界。地表重力等没有对应可写输入的参数只供试算。

网页 EPS 的「大气」组与世界参数共用[大气组成编辑器](map-workflow.md)。求解器用干气摩尔分数加权平均摩尔质量和摩尔定压热容，后者取 298.15 K 附近的参考值。通用气体常数和摩尔定压热容分别除以混合气体的摩尔质量，得到气体比常数和质量定压比热。辐射模块按混合气体摩尔质量换算 CO₂ 质量分数。气体数据见[物性表](../../src/dreamulator/atmospheric_gases.json)，参考 [NIST Chemistry WebBook](https://webbook.nist.gov/chemistry/) 的气相热化学数据。

这些估算采用理想气体和固定热容近似。其他干气只参与混合物性计算，未增加各自的吸收谱。水汽随模拟演化。非类地气体配方未经系统校准。遇到物性表未收录的气体时，编辑器保留其占比，EPS 使用标准干空气参数。正式采用前会检查试算记录中的配方与目标世界是否相符。

网页 EPS 的「地表与海洋」使用世界的独立配置。海洋混合层默认厚 50 米，决定季节变化中参与热交换的海水热容量。土壤蓄水容量默认 500 毫米，表示每平方米可存 500 千克液态水。裸地和无冰海水的反照率分别为 0.2 和 0.1。每个反照率同时用于可见光和近红外波段。

网页实验台可单独指定起始温度，并在目标年末或达到能量平衡判据时暂停。完整年气候文件保留本次运行的初温来源和数值，本机版也可读取缺少这项记录的文件。具体操作见[地图工作流](map-workflow.md)。

「高级地表参数」中，冷积雪和融雪反照率默认为 0.8 和 0.4。海冰的反照率上限默认为 0.75，接近融点时默认为 0.45。冷态的值必须大于或等于对应融化状态的值。陆地粗糙度默认 2 米，是对近地风阻力的等效描述。各项设定在相应地表类型上全球统一。快核与离线 ExoPlaSim 参照计算各自使用自己的边界条件。

采用弹窗会将本次试算与目标分支已保存的气候输入比较。如果差异仅涉及轴倾角、自转周期或 EPS 地表参数，弹窗默认勾选将它们随成果一并保存为气候参数。其他差异会阻止直接采用，另存新分支也须遵守相同条件。要改变整颗行星的设定，可先在「修改参数」的「天文」组编辑，再从顶栏另存分支并完成必要的上游构建。若参数与地形仍符合试算条件，上传续跑断点后，可以直接采用其中的完整年。

在实验台的「运行」区从「下载」菜单选择「完整年气候」，可以导出同一份统计。文件记录实际采样范围、使用的地表和强迫，以及 2 米气温、降水、海平面气压和最低模式层风。完整年表示数据覆盖了整个轨道周期。平衡程度仍由运行诊断和所选年份判断。

用以下命令在实际运行时使用的世界和分支下另存一个固定气候分支。

```bash
uv run dreamulator climate adopt-eps earth earth-eps-year-1.json \
    --branch climate-dev --as eps-t42
```

在世界名后连续传入多个文件，可采用同一次运行的多个完整年。命令校验输入和地表，将月度字段对齐到北半球春分，并在气候层构建成功后发布新分支。命令随后自动构建生态和文明。下游失败时，分支和已采纳的气候仍会保留。在该分支执行普通构建即可继续。对于实际地球参照世界，请使用模型分支作为输入。浏览器世界可备份并导入本机，在具备相同模型网格和输入后采用结果。

## 10. 续算与暖启动

用 `--restart` 指定另一个运行的重启文件即可暖启动或续算，例如以 2000 ppm 熔穿 10 年的终态
作为 712 ppm 暖臂的种子：

```bash
python scripts/climate/gcm/run_exoplasim.py --world data/worlds/demo --planet satellite_demo \
    --resolution T42 --ncpus 16 --years 30 --greenhouse-mode pco2 --pco2-bar 0.000721434 \
    --landmap <gcm-workdir>/surf/demo_N064_surf_0172.sra \
    --topomap <gcm-workdir>/surf/demo_N064_surf_0129.sra \
    --configure '{"twobandalbedo": true, "physicsfilter": "gp|exp|sp"}' \
    --namelist '{"NHDIFF@oceanmod_namelist": "1", "HDIFFK@oceanmod_namelist": "1.0E4"}' \
    --restart <gcm-workdir>/runs/t42o/melt_2000/MOST_REST.00000 \
    --workdir <gcm-workdir>/runs/t42o/warm_712
```

在 Python 里则是把重启文件写进映射结果的 `params.extras["restartfile"]` 再调用 `run_gcm`。
不要手动把重启文件复制成运行目录里的 `plasim_restart`：ExoPlaSim 在没有收到 `restartfile`
参数时会删除这个文件，结果悄悄变成冷启动。`run_gcm` 在积分后检查 `MOST_DIAG` 里有没有
`Found N variables in file` 这一行，没有就报错。

暖启动示例保留原步长。更换步长时，重启文件中的 `nstep` 需按物理时间换算，并记录
舍入误差；`--restart` 本身只负责加载文件。换算原理见
[GCM 气候统计](../knowledge/climatology/gcm_climate_statistics.md)。

**复现与存档。** 每个运行的 `manifest.json` 记录完整命令行、代码版本（`git describe`）、
输入文件路径与哈希、映射后的全部参数。`scripts/climate/gcm/gcm_runs_appendix.py` 把一组
运行渲染成 Markdown 附录：配置表、实际使用的轨道、结果摘要和逐运行的复现命令；manifest
里没有命令行的旧运行，会从参数重建一条等价的显式命令。存档用的实验运行附录用它生成。

### EPS 精度诊断

同一份输入状态下，分别用原版 FP64、原版 FP32 和 WebGPU 执行同一个算子。把同一字段的三份输出存在 NPZ 文件里，键名为 `native_fp64`、`native_fp32` 和 `webgpu`。单层字段使用一维气柱数组。多层字段按层、气柱的顺序排列，三份数组使用同样的单位和格点顺序。

```bash
uv run python -m scripts.climate.gcm.eps_precision_diagnostics column <配对字段.npz>
```

报告保留全字段均方根差和超差点数，并给出最坏气柱占 WebGPU 平方误差的比例。若它占比超过一半，报告另列两条路径同时排除该气柱后的数值。气柱索引从零开始，超差点使用原版 FP64 场均方根的十万分之一作为界限。正式验收另按冻结门槛判定。

估计自由积分的自然分离幅度时，可从同一份 T21 原版 FP64 重启文件派生第二份输入。工具用登记的种子生成大尺度温度扰动，在当前层和上一滤波时间层施加同一扰动，并保留全球均值、日历与地表状态。扰动幅度以原生谱系数单位指定。先约定幅度和统计窗口，再运行对照。

```bash
uv run python -m scripts.climate.gcm.eps_precision_diagnostics perturb \
    <原版重启文件> <扰动重启文件> --seed 1 --coefficient-norm 1e-6 > <扰动回执.json>
```

两条运行使用同一个 FP64 可执行文件、namelist、地表输入和低 I/O 输出节奏。分别通过 `--restart` 传入原始和扰动后的重启文件。从两条运行各保留第一个输出段的 `MOST.00000`、`MOST_DIAG.00000` 和实际运行的 namelist 与地表文件。如果运行器清理了输入重启文件，可以在分析目录把它另存为 `plasim_restart`。清单中的 `stockCalendar.startStep` 应是重启文件中的起始步。

```bash
uv run python -m scripts.climate.gcm.eps_precision_diagnostics spread \
    <原版运行目录> <扰动运行目录> <扰动回执.json> <季节清单.json> --days <配对日数>
```

比较器核对两份重启的哈希、配置文件和输出节奏，报告同一统计窗口的全球有符号偏差与纬带均方根差。选取完整的原版输出窗口，并记录扰动回执和可执行文件版本，用于解释季节统计的波动。

## 11. 常见问题

| 现象 | 原因与处理 |
|---|---|
| 编译时报 `Cannot open module file 'landmod.mod'` | make 在并行编译。`run_gcm` 会自动清掉 `MAKEFLAGS` 等变量；如果是绕过 `run_gcm` 直接调用 exoplasim，需要手动 `unset MAKEFLAGS` |
| T42 运行在 `swr_` 中报 `SIGFPE` | T42 没开物理滤波；加上 `"physicsfilter": "gp\|exp\|sp"`（根源未修，见 roadmap 技术债） |
| `ModuleNotFoundError: No module named 'yaml'` | 虚拟环境是旧版引导脚本建的，执行 `pip install pyyaml scipy` |
| 报 `exoplasim.pyfft failed to compile` | 虚拟环境缺 meson 或 ninja，或者它们不在 `PATH` 上；激活虚拟环境后重新运行引导脚本 |
| 报 `ExoPlaSim reported a crash` | Fortran 侧出错，查看运行目录里的 `plasim_diag`、`plasim_output` 和运行日志 |
| MPI 拒绝以 root 运行 | 设置 `OMPI_ALLOW_RUN_AS_ROOT=1` 和 `OMPI_ALLOW_RUN_AS_ROOT_CONFIRM=1` |
| `wind_alive` 为 false，风速接近零 | 多半是半径单位传错（米而不是地球半径）；检查 `--override` 是否改了 `radius` |
| GCM 结果的季节性或温度和预期差很多，日距只变化约 ±1.5% | 多半没开固定轨道，PlaSim 用了地球的 Berger 轨道。查看 `MOST_DIAG` 里的「Computed Orbital Parameters」：`Year AD = 1`、偏心率 0.017465、倾角 23.695° 就是这种情况。开启 `fixedorbit`（映射已默认开启）后重跑 |
| 运行了多年，输出却只有 12 条记录 | 说明绕过了 `run_gcm`。多年积分必须同时设置 `N_RUN_YEARS` 并把 `N_RUN_STEPS` 清零，后处理时 `times` 也要设为年数乘以 12；`run_gcm` 已经处理好这些 |
| 提高分辨率后全球均温或云量明显变化 | 先核对步长、Fortran 扩散预设和滤波的实际空间尺度，再分解辐射差异，步骤见 [§7.1](#71-分辨率与步长比较的数值条件)。 |
| 更换步长续算后季节出现跳变 | 重启文件的 `nstep` 以积分步数保存时钟。换算到新步长并记录舍入误差，再核对实际轨道相位，见 [§10](#10-续算与暖启动)。 |
| 用 `snm` 推算冰川消融时，严寒区也有明显雪融 | `landmod.f90` 将超过雪储量上限的排出量也累计进 `dsmelt`，该量导出为 `snm`。降雪 `prsn`、储量变化 `sndc` 和雪融 `snm` 各按模式语义读取；冰川的消融需求与冰厚另行计算。 |

## 12. 高频快照与气象图层包

太空俯瞰星球链需要模式自己的瞬时天气。做法是从已平衡的运行续算一段，打开瞬时快照，再把快照打成
气象图层包（格式与方法见 `docs/design/pipelines/climate/gcm-weather-pack.md`）：

```bash
# 1. 从基准运行续算 1 个模式年，20 分钟步长、每 4 步一帧瞬时快照，并打开风暴气候诊断
python scripts/climate/gcm/run_exoplasim.py --world data/worlds/demo --planet satellite_demo \
    --resolution T42 --ncpus 16 --years 1 --greenhouse-mode pco2 --pco2-bar 0.000721434 \
    --landmap <gcm-workdir>/surf/refresh-20261028-v2/demo_N064_surf_0172.sra \
    --topomap <gcm-workdir>/surf/refresh-20261028-v2/demo_N064_surf_0129.sra \
    --configure '{"twobandalbedo": true, "physicsfilter": "gp|exp|sp", "timestep": 20, "snapshots": 4, "stormclim": true}' \
    --namelist '{"NHDIFF@oceanmod_namelist": "1", "HDIFFK@oceanmod_namelist": "1.0E4"}' \
    --restart <gcm-workdir>/runs/t42-dt20-20261104/cold_712/MOST_REST.00000 \
    --workdir <gcm-workdir>/runs/t42-dt20-20261104/hf_712_storm

# 2. 打包，每 4 小时一帧（快照间隔 80 分钟的 3 倍）
python scripts/climate/gcm/build_weather_pack.py <gcm-workdir>/runs/t42-dt20-20261104/hf_712_storm \
    --out exports/weather/demo-gcm-t42 --interval-h 4
```

口径要点：

- **步长是真实时间。** `MPSTEP = 20` 是 20 分钟，模式日是恒星自转周期，演示世界一个模式日约 225 步。
  `snapshots` 的单位是步，`"snapshots": 4` 就是 80 分钟一帧，一个模式年 6750 帧。打包脚本把
  `--interval-h` 取整到整数个快照，所以要得到确切的帧距，须取快照间隔的整数倍。
- **风暴诊断要显式打开。** 不加 `"stormclim": true` 时包里的生成潜势与潜在强度全为零，媒体链的参数化
  热带气旋无处生成。
- **快照很大。** 原始快照约 32 GB，后处理后的 NetCDF 每帧约 6 MB；后处理把全部帧读进内存，需要约
  100 GB 内存。打包只取需要的变量并抽帧，4 小时一帧的包约 1.5 GB。
- **快照里的 `zg` 不可用。** pyburn 写出的数值不是位势高度，打包时高度由温度按测高公式积分得到。
- **`psl` 的单位是 Pa**，虽然元数据写的是 hPa（与月平均输出相同）。
- **太阳日按模式日历走。** PlaSim 让太阳按 `N_DAYS_PER_YEAR` 个模式日的一年移动，演示世界的太阳日因此是
  75.75 小时，不是按真实公转算的 77.6 小时；图层包记录模式实际的日下点。
