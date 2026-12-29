# 城市生成 Profile

`city build` 的城市生成配置。生成参数写在 YAML profile 中。命令行需要世界名、聚落 ID 和 `--profile`。
正式规划需要联合验收的 30 米地形与河网。在命令行用 `--window` 指定已登记的窗口摘要。使用展示水文时还须加 `--local-preview`。城市出图的样式配置另见 `data/profiles/render/city/`。

## 目录与查找

- `voronoi.yaml` — Voronoi 有机街块预设（默认 `seed: 42`、`rural_transition: 0.85`）；
- `planned_grid.yaml` — 正交网格街块预设，其余默认参数相同。
- `--profile` 可传 YAML 文件路径（如 `data/profiles/city/voronoi.yaml`），也可传内置名
  （`voronoi`、`planned_grid`）；`$DREAMULATOR_CITY_PROFILE_DIR` 可指向另一套同结构目录；
- 加载后会校验 `kind: city-plan`、`version: 1`、未知字段、城乡过渡范围与 street 预设名，
  并在命令行打印 profile 名称和 SHA-256 前 8 位；
- profile 内相对路径字段（`data_dir`、`output`）相对 profile 文件所在目录解析。

## 字段

```yaml
kind: city-plan
version: 1
style: voronoi            # voronoi | planned_grid
seed: 42                  # 确定性生成种子
rural_transition: 0.85    # 相对城市半径的城乡过渡强度 0–1（0 紧凑边缘，1 最强农田/村庄渗透）
water_influence: 1.8      # 水体引力系数 0–3：同时缩放水体权重（0.20×系数）与衰减尺度（0.25R×系数）
commercial_share: 0.09    # 商业服务业占可建设池目标（0–1，沿主干路与核心选地块）
public_share: 0.07        # 公共设施占可建设池目标（0–1，分散整街块）
industrial_share: 0.18    # 非港口城市工业占可建设池目标（0–1，外圈与货运走廊整街块）
port_industrial_share: 0.25 # 港口城市港口+仓储+工业占可建设池总目标（0–1，20/30/50 分配）
park_share: 0.08          # 公园绿地占可建设池目标（0–1，按覆盖分散）
plaza_share: 0.012        # 广场占可建设池目标（0–1，中心多街块 + 区级分散）
municipal_share: 0.02     # 市政设施占可建设池目标（0–1，外圈分散）
tier_id: 30m              # 细化瓦片档位
river_min_q_m3s: 0.5      # 仅用于旧瓦片局部预览的溪流门限（m³/s）
planet: null              # 可选：目标行星 ID；空则取首个行星
branch: null              # 可选：分支名
data_dir: null            # 可选：世界数据目录（相对 profile 解析）
output: null              # 可选：输出 JSON 路径；留空时预览写到文明派生目录 cities/local-preview/<ID 末段>.json
```
