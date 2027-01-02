window.BENCHMARK_DATA = {
  "lastUpdate": 1798916852851,
  "repoUrl": "https://github.com/fyabc/dreamulator",
  "entries": {
    "Benchmark": [
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "4acbb6d3bee70c21ee3016a80ae0c9cd56680804",
          "message": "fix: benchmark CI 写权限——仓库 workflow 权限改 read and write + job permissions 声明\n\n仓库 Actions 设置 default_workflow_permissions 已由 read 改为 write\n（经用户确认；否则 GITHUB_TOKEN 无法推送 perf-dashboard 分支）。\nbenchmarks.yml job 加 contents: write / pull-requests: write。\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
          "timestamp": "2026-08-04T08:03:15+08:00",
          "tree_id": "b78888a0722408ede1164298303e95282ef29932",
          "url": "https://github.com/fyabc/dreamulator/commit/4acbb6d3bee70c21ee3016a80ae0c9cd56680804"
        },
        "date": 1785801839809,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 74.9851548140104,
            "unit": "iter/sec",
            "range": "stddev: 0.006562259709334959",
            "extra": "mean: 13.335972999993828 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.603246378745583,
            "unit": "iter/sec",
            "range": "stddev: 0.056379706800565754",
            "extra": "mean: 217.23799200000826 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.8900597349031851,
            "unit": "iter/sec",
            "range": "stddev: 0.8472179707921019",
            "extra": "mean: 529.0838070000063 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1200.3182283613278,
            "unit": "iter/sec",
            "range": "stddev: 0.00006626807610203632",
            "extra": "mean: 833.1124000051204 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 246.0184133954511,
            "unit": "iter/sec",
            "range": "stddev: 0.00010357565584572644",
            "extra": "mean: 4.064736400005131 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "5a678dc6cce4ab44fb96461fa2775fa6634b9254",
          "message": "@\nRelease v0.15.0: 慢自转气候参数化 + gaia-m 样板世界全面改造 + map.yaml 回归修复\n\n气候 3A.3a（慢自转参数化）：\n- config 新增 hadley_extent_deg / polar_cell_start_deg（默认保持地球行为），\n  hadley_cell_wind() 环流胞边界广义化（~Ω^-1/2 标度）\n- climate 引擎与地质管线共读 terrain_config.yaml 气候调优项，消除双路径分叉\n\ngaia-m 样板世界改造（物理自洽化）：\n- 新增 Cadence/Vigil 4:2:1 拉普拉斯卫星链，补上 e_m=0.0025 的共振泵浦机制\n- Aegis 轨道内移 0.2795→0.2722 AU（混合变暖路径），温室 72→75K\n- 有效倾角 9° 启用季节项；气候再校准：均温 9.2→14.4°C，Köppen 9→13 类\n- 海陆分布翻案：潮汐物理（大潮点深海/侧点偏陆）→ 不对称混合案\n  （Aegis 深渊洋、虚空洋、世界岛、破碎群岛带）；合并重复设定文档\n- roadmap-analysis.md → roadmap.md 重组，拆分竞品分析/文明层设计文档\n\n修复：\n- map.yaml 导出回归（v0.14.0 引入）：从零重建缺 planet_id 致 API 崩溃，\n  现完整写入标识字段 + 回归测试 tests/test_map/test_export.py\n- gaia-m 设定数据不一致（轨道年 80.5→77.3d、季节 20.1→19.3d、极夜 31→38.7d）\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n@",
          "timestamp": "2026-08-04T21:57:10+08:00",
          "tree_id": "49b86b984368096524351d3b9f6b65353b964514",
          "url": "https://github.com/fyabc/dreamulator/commit/5a678dc6cce4ab44fb96461fa2775fa6634b9254"
        },
        "date": 1785851936492,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 78.72576244366321,
            "unit": "iter/sec",
            "range": "stddev: 0.006070220711729757",
            "extra": "mean: 12.702322199999116 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 5.138896338504205,
            "unit": "iter/sec",
            "range": "stddev: 0.035796867140103016",
            "extra": "mean: 194.59431250000137 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.9829271060172071,
            "unit": "iter/sec",
            "range": "stddev: 0.8071748599352694",
            "extra": "mean: 504.30497266666663 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 895.4419319322509,
            "unit": "iter/sec",
            "range": "stddev: 0.000057710480008699856",
            "extra": "mean: 1.116767000002028 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 236.2473339487677,
            "unit": "iter/sec",
            "range": "stddev: 0.00004200962984674447",
            "extra": "mean: 4.23285200000123 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "b039a4a8700c3392b8ce48f82fb67acfdf76baa1",
          "message": "refactor(data): replace the canon world with a neutral demo world and move fictional settings out of the repo\n\nThe repository shipped the author's fiction as if it were sample data: a full\nnarrative world (world `nacrea` with named landmasses, three earth\nalternate-history branches and 26 design notes), plus narrative prose woven\nthrough docs, engine docstrings, tests, scripts, frontend catalogs and an\nexample package. Bundled worlds should demonstrate the engine, not publish a\nstory; fictional settings belong to the author and are published separately\nwhen mature.\n\nBundled worlds are now `earth` (real-data reference root) and `demo`: the same\nphysics skeleton as before — a tidally locked habitable moon around a gas\ngiant of a K6 dwarf — with neutral identifiers, no named geography, no design\nnotes and no narrative. Every numeric anchor is unchanged, so the physics and\nits regression coverage still hold; identifiers, display names, default paths\nand prose were renamed (nacrea → demo, satellite_nacrea → satellite_demo,\nplanet_aegis → planet_giant, and so on).\n\nDocs, design notes and knowledge-base case studies were rewritten to describe\nthe demo world or generic physics, keeping every number and design decision.\nTests that read files from the old world now use small synthetic fixtures or\nthe demo world; GCM-branch and full-system tooling that only made sense for\nthe fictional world moved to the author's private repository. Publishing now\nbuilds only the bundled worlds, and the static site exports only their data.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-11-29T13:59:54+08:00",
          "tree_id": "b616c34a23afb88cf977cd8a81f2425b68365261",
          "url": "https://github.com/fyabc/dreamulator/commit/b039a4a8700c3392b8ce48f82fb67acfdf76baa1"
        },
        "date": 1795932263703,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 0.4735984374373526,
            "unit": "iter/sec",
            "range": "stddev: 0.10954712646792",
            "extra": "mean: 2.111493453 sec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 5.728939080085846,
            "unit": "iter/sec",
            "range": "stddev: 0.043094193565597794",
            "extra": "mean: 174.55238850000399 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.477171035798557,
            "unit": "iter/sec",
            "range": "stddev: 0.6456864292490969",
            "extra": "mean: 403.6862959999989 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1062.0665308175553,
            "unit": "iter/sec",
            "range": "stddev: 0.0000553220462534195",
            "extra": "mean: 941.5606000032994 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 254.0736905168713,
            "unit": "iter/sec",
            "range": "stddev: 0.00007036162977889509",
            "extra": "mean: 3.935866000000487 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "a16e82c6d1b8e98f9da67072dafece48affa9bb5",
          "message": "style: wrap docstring paths that exceed the line limit\n\nThe docs directory move lengthened four docstring and comment references\npast 100 columns. Wrap them without changing the documented paths.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-11-30T21:32:29+08:00",
          "tree_id": "99582b30f3076e7bb51c3b0c0641222cf170ad96",
          "url": "https://github.com/fyabc/dreamulator/commit/a16e82c6d1b8e98f9da67072dafece48affa9bb5"
        },
        "date": 1796045600313,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 0.41215779801706465,
            "unit": "iter/sec",
            "range": "stddev: 0.08686077869096581",
            "extra": "mean: 2.426255198399999 sec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.505459621354482,
            "unit": "iter/sec",
            "range": "stddev: 0.05958346196213819",
            "extra": "mean: 221.95293800000115 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.1324860907333067,
            "unit": "iter/sec",
            "range": "stddev: 0.7476610894606093",
            "extra": "mean: 468.93623566666537 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1153.6923577813036,
            "unit": "iter/sec",
            "range": "stddev: 0.0000685560406544577",
            "extra": "mean: 866.7821999992498 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 243.3165446539555,
            "unit": "iter/sec",
            "range": "stddev: 0.00008343338935395404",
            "extra": "mean: 4.109872600000131 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "b4f60c52c404b08c2271792b07e1b11747d07614",
          "message": "feat(map): shared t=0 boundary history and geology atlas command\n\n- Seed quick and evolving from the same inherited boundary state\n  (initial_boundary_age_my) and use the craton-seeded continental field,\n  so t=0 is the end of prior history rather than a zero-history start.\n- Add `dreamulator map atlas` for GPlates-style reference sheets\n  (boundary types, crust, elevation, plate partition) with selectable\n  sheets, DPI and optional CJK font.\n- Sync the earthlike template and retire the temporary plotting script.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-04T11:46:12+08:00",
          "tree_id": "a95ce1999f95b33b04662d6c4d65859b53bd55e8",
          "url": "https://github.com/fyabc/dreamulator/commit/b4f60c52c404b08c2271792b07e1b11747d07614"
        },
        "date": 1796356121353,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 0.28396103426828767,
            "unit": "iter/sec",
            "range": "stddev: 0.41412961562281264",
            "extra": "mean: 3.5216099370000022 sec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.9306671121736927,
            "unit": "iter/sec",
            "range": "stddev: 0.054719946872909236",
            "extra": "mean: 254.40974050000165 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.656246620169992,
            "unit": "iter/sec",
            "range": "stddev: 0.9569306602135234",
            "extra": "mean: 603.7748169999967 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 913.400498720802,
            "unit": "iter/sec",
            "range": "stddev: 0.0000661375495712337",
            "extra": "mean: 1.09480999999505 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 197.61545337013422,
            "unit": "iter/sec",
            "range": "stddev: 0.00005603314418414276",
            "extra": "mean: 5.060333000005812 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "5255464f59f33d94dfac00c69e45121ea7b4f108",
          "message": "style: apply ruff format across the merged tree\n\nThe pre-push formatting gate reformatted twelve files that predated the\nterrain merge. No behaviour changes.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-07T23:47:55+08:00",
          "tree_id": "3339ee9719ec5a9a8121446648d833d64839a958",
          "url": "https://github.com/fyabc/dreamulator/commit/5255464f59f33d94dfac00c69e45121ea7b4f108"
        },
        "date": 1796658521333,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 0.32161034717957954,
            "unit": "iter/sec",
            "range": "stddev: 0.1623823006301788",
            "extra": "mean: 3.109352695800001 sec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.36536938670966,
            "unit": "iter/sec",
            "range": "stddev: 0.05238754454856055",
            "extra": "mean: 229.07568899999475 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.8582786558170519,
            "unit": "iter/sec",
            "range": "stddev: 0.8594685421708093",
            "extra": "mean: 538.1324253333352 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 862.4514181114619,
            "unit": "iter/sec",
            "range": "stddev: 0.00013156563225266872",
            "extra": "mean: 1.1594856000002096 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 193.05408394712546,
            "unit": "iter/sec",
            "range": "stddev: 0.00013698702256376497",
            "extra": "mean: 5.179895600001316 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "a5a9dbdfe8c82bc5a8a5d5e3308e714588347ae5",
          "message": "fix(climate): resolve nested mesh trials and inherited truth hash\n\nMatch maps/<planet_id>/mesh/cvt_mesh.* in resolve_trial_source so EBM\ntrials work with the nested mesh layout, and pass the inherited\nterrain/truth.json path into export_climate_layers so climate branches\nrecord derived_from_truth.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-08T21:47:51+08:00",
          "tree_id": "8e6d01b8cbb652d888c13206dec9b7911a5bfaf4",
          "url": "https://github.com/fyabc/dreamulator/commit/a5a9dbdfe8c82bc5a8a5d5e3308e714588347ae5"
        },
        "date": 1796740853150,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 0.29480459507295065,
            "unit": "iter/sec",
            "range": "stddev: 0.2276263712813385",
            "extra": "mean: 3.3920773852000026 sec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.8374090624471804,
            "unit": "iter/sec",
            "range": "stddev: 0.05774083573556812",
            "extra": "mean: 260.59249449999555 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.6589767343908282,
            "unit": "iter/sec",
            "range": "stddev: 0.9548158950892273",
            "extra": "mean: 602.7812080000009 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 939.9888554915278,
            "unit": "iter/sec",
            "range": "stddev: 0.00007168941972317284",
            "extra": "mean: 1.0638424000006808 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 198.07308952461887,
            "unit": "iter/sec",
            "range": "stddev: 0.0000979496292759826",
            "extra": "mean: 5.04864140000052 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "bb202cd36ca7b25661a077d1991bb2705b80757a",
          "message": "release: bump version to 1.4.0\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-08T23:17:18+08:00",
          "tree_id": "892cf5c70f170597833d0e9690e68cf07b9cb2ee",
          "url": "https://github.com/fyabc/dreamulator/commit/bb202cd36ca7b25661a077d1991bb2705b80757a"
        },
        "date": 1796743084580,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 0.30141753033641666,
            "unit": "iter/sec",
            "range": "stddev: 0.1330253395827974",
            "extra": "mean: 3.3176570681999977 sec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.815872192504683,
            "unit": "iter/sec",
            "range": "stddev: 0.05228739630802554",
            "extra": "mean: 262.0632845000017 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.629616189199123,
            "unit": "iter/sec",
            "range": "stddev: 0.974337217381725",
            "extra": "mean: 613.641424666658 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 934.4126422322425,
            "unit": "iter/sec",
            "range": "stddev: 0.000127488345274446",
            "extra": "mean: 1.070190999996612 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 196.58687441343164,
            "unit": "iter/sec",
            "range": "stddev: 0.00005775352824839192",
            "extra": "mean: 5.086809599998787 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "601f30791b94abd219be172c70b1ea55ce8a0acf",
          "message": "release: bump version to 1.4.0\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-08T23:17:18+08:00",
          "tree_id": "5d5c3e01e3887c70410731195320ba72e1cca855",
          "url": "https://github.com/fyabc/dreamulator/commit/601f30791b94abd219be172c70b1ea55ce8a0acf"
        },
        "date": 1796744015775,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 0.3032260670472246,
            "unit": "iter/sec",
            "range": "stddev: 0.1169351341940936",
            "extra": "mean: 3.297869506200004 sec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.8923312893864597,
            "unit": "iter/sec",
            "range": "stddev: 0.05631914522608334",
            "extra": "mean: 256.91543850000187 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.6728616777342442,
            "unit": "iter/sec",
            "range": "stddev: 0.9481522711927253",
            "extra": "mean: 597.778054999992 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 952.454790304324,
            "unit": "iter/sec",
            "range": "stddev: 0.0000992773380017559",
            "extra": "mean: 1.0499186000004102 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 187.34342305074375,
            "unit": "iter/sec",
            "range": "stddev: 0.0006220339227737843",
            "extra": "mean: 5.337790799995901 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "7ae9b0a844582a1efcdf8d03236a22c3744bc88c",
          "message": "feat(frontend): move coastlines to settings, smooth Köppen coastlines, and upgrade downscale to 4K\n\n- Remove the Coastlines layer from MapLayerPanel and move it to the Map\n  Display section of Settings (showCoastlines, default on, hidden on\n  Satellite Imagery and Elevation Truth).\n- Bilinearly interpolate signed elevation in koppenDownscale so smoothed\n  Köppen land/ocean boundaries and coastlines match at pixel precision, and\n  disable the 200K coastline overlay when smoothed Köppen is active.\n- Load 8K elevation truth automatically on desktop when Terrain Relief is\n  enabled on the Satellite Imagery layer.\n- Raise desktop smooth-interpolation cap from 2K to 4K (mobile stays 2K)\n  and show the tier on the button label (平滑 4K / Smooth 4K).\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-09T05:37:20+08:00",
          "tree_id": "343137f1dbb181d39ef3985bdcebe9e8fc530331",
          "url": "https://github.com/fyabc/dreamulator/commit/7ae9b0a844582a1efcdf8d03236a22c3744bc88c"
        },
        "date": 1796765967624,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 0.2813955376313654,
            "unit": "iter/sec",
            "range": "stddev: 0.5648506559054286",
            "extra": "mean: 3.5537166239999975 sec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.820209240385935,
            "unit": "iter/sec",
            "range": "stddev: 0.05026224248672566",
            "extra": "mean: 261.76576649999816 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.6620916614897023,
            "unit": "iter/sec",
            "range": "stddev: 0.9500950202826581",
            "extra": "mean: 601.651535333327 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 861.2025660407,
            "unit": "iter/sec",
            "range": "stddev: 0.00012704870475101072",
            "extra": "mean: 1.1611669999979313 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 152.01321590752428,
            "unit": "iter/sec",
            "range": "stddev: 0.0026543231771808235",
            "extra": "mean: 6.578375399993774 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "d46603c300f8b489987b8a507d495b894d179302",
          "message": "feat(frontend,api): align the refinement settings and keep the run on the selection\n\nThe local pipeline gains \"redraw with stronger details\" and a free random\nseed, so both backends take the same methods, seed, detail gain and blend\nscale; only hydrology and its river threshold stay local. The staged TD\ndriver takes the seed and the gain as arguments, both enter the cache\ncontract, and the refinement requests and `region build` accept `seed`\nand `residual_gain`.\n\nThe selection frame is withdrawn while a refinement runs and returns when\nit ends. A local run shows its progress in four stages with a bar and the\nelapsed time; when it finishes, the selection shows the refined elevation\nof the region map it saved, comparable with the original in place. The\npreflight no longer checks the memory: it is checked when a job starts,\nagainst the job's own limit of 8 GiB. The download of the original\nelevation and the first-tile inference timing are removed.\n\nThe browser refinement takes the elevation of its conditioning grid from\nthe selection's own picture instead of the world's mesh cells, which\naverage land and sea over tens of kilometres and disagreed with the\nterrain truth along coasts.\n\nThe compute device explanation in the settings is shown in the help\nformat, through a HelpText component shared with the help page.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-12T00:07:11+08:00",
          "tree_id": "8d2aa45aa268be44c8413c5ea4ed1ef0b656b789",
          "url": "https://github.com/fyabc/dreamulator/commit/d46603c300f8b489987b8a507d495b894d179302"
        },
        "date": 1797005299322,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 0.48210922815085494,
            "unit": "iter/sec",
            "range": "stddev: 0.09575664897671306",
            "extra": "mean: 2.0742187488 sec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 5.6995293721912885,
            "unit": "iter/sec",
            "range": "stddev: 0.04520700246483404",
            "extra": "mean: 175.45308299999718 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.458360017363157,
            "unit": "iter/sec",
            "range": "stddev: 0.651323768249844",
            "extra": "mean: 406.77524566666295 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1057.9522994722686,
            "unit": "iter/sec",
            "range": "stddev: 0.000054191388677366",
            "extra": "mean: 945.222199997886 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 169.92373652778574,
            "unit": "iter/sec",
            "range": "stddev: 0.00275277909131791",
            "extra": "mean: 5.884993000000804 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "481ca3d55f06bc1da7185fbb134e9e15cdf6bba3",
          "message": "fix(tests): keep the worker's memory cap out of the test process\n\nThe worker test ran the refinement worker inside the pytest process. On\nLinux that applied the job's memory cap to the test process itself, which\nthen could not allocate, and the CI test job hung. The cap moves into a\nfunction that the test records instead of applying.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-12T01:57:18+08:00",
          "tree_id": "feb2d2babefdd2b5980f430ad06eaa143e74c81e",
          "url": "https://github.com/fyabc/dreamulator/commit/481ca3d55f06bc1da7185fbb134e9e15cdf6bba3"
        },
        "date": 1797011903453,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_climate.py::test_climate_256",
            "value": 0.29603195265641014,
            "unit": "iter/sec",
            "range": "stddev: 0.08856690515446534",
            "extra": "mean: 3.3780137280000018 sec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.580489537276083,
            "unit": "iter/sec",
            "range": "stddev: 0.0636323525627719",
            "extra": "mean: 279.2914179999997 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.512262352438772,
            "unit": "iter/sec",
            "range": "stddev: 1.0586513446741252",
            "extra": "mean: 661.2609236666742 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 900.5380895192875,
            "unit": "iter/sec",
            "range": "stddev: 0.00006215597753845203",
            "extra": "mean: 1.1104471999999532 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 197.25939630368026,
            "unit": "iter/sec",
            "range": "stddev: 0.00008530061601658257",
            "extra": "mean: 5.0694669999927555 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "d9fbb15f9ef2929a2481c78d8685db1db7691a89",
          "message": "fix(ci): resolve Linux spawn crash, retired benchmark, and test drift\n\n- Use multiprocessing spawn context in terrain_truth and display_raster\n  ProcessPoolExecutor to avoid GNU OpenMP fork() aborts on Linux CI.\n- Apply convergence_root subtraction to per-segment orogen contributions\n  so segment envelopes stay consistent with active_orogen_m.\n- Remove retired climate_simulator micro benchmark.\n- Format climate_input.py and fast_climate.py with ruff.\n- Align build_jobs, climate_trials, shelf, island arc, and subduction\n  polarity tests with current templates and terrain physics.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-12T03:33:27+08:00",
          "tree_id": "c9f8d996ab2011be96b401135f18764a6ef15efd",
          "url": "https://github.com/fyabc/dreamulator/commit/d9fbb15f9ef2929a2481c78d8685db1db7691a89"
        },
        "date": 1797017638184,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.680869260833507,
            "unit": "iter/sec",
            "range": "stddev: 0.18219023339561083",
            "extra": "mean: 271.6749575000001 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.481116474757461,
            "unit": "iter/sec",
            "range": "stddev: 0.6449676713874779",
            "extra": "mean: 403.04435933333355 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1035.7008142060072,
            "unit": "iter/sec",
            "range": "stddev: 0.0000749198368941532",
            "extra": "mean: 965.5297999998425 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 254.8384910094967,
            "unit": "iter/sec",
            "range": "stddev: 0.00006888213661123969",
            "extra": "mean: 3.9240540000008655 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "4ca90316046a950016d8f6c01a27ceba8f8aba09",
          "message": "fix(climate): use RLIMIT_DATA instead of RLIMIT_AS in climate trial worker\n\nOn 64-bit Linux, Node.js (V8) reserves a multi-GiB virtual address space\ncage at startup regardless of actual RSS, so RLIMIT_AS kills the fast\nclimate solver before it can run. Switch to RLIMIT_DATA, matching\nregion_refine_worker.py.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-12T03:41:01+08:00",
          "tree_id": "7a8d2a82444f9e723e1d16b2789789b103c2b3ce",
          "url": "https://github.com/fyabc/dreamulator/commit/4ca90316046a950016d8f6c01a27ceba8f8aba09"
        },
        "date": 1797018092473,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.6036999360220645,
            "unit": "iter/sec",
            "range": "stddev: 0.18906557900020166",
            "extra": "mean: 277.4925820000007 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.437651685161426,
            "unit": "iter/sec",
            "range": "stddev: 0.6570893290655915",
            "extra": "mean: 410.23088166666355 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1043.296600251716,
            "unit": "iter/sec",
            "range": "stddev: 0.0000646719407414647",
            "extra": "mean: 958.5001999994347 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 254.45122986722657,
            "unit": "iter/sec",
            "range": "stddev: 0.000077895739839282",
            "extra": "mean: 3.9300261999983377 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "781377f56cc96a7faace1e1e50c446459e0908aa",
          "message": "feat(map,cli): add fixed refinement tiers, TD halo provider, and refine/export CLI\n\nImplement the fixed tier ladder (truth, 90m, 30m), preserve-and-add-detail\nsynthesis with 3-sigma haloed high-pass filtering to eliminate tile-edge\nseams, TD subprocess tile provider backed by per-chart HDF5 caches, and\n`dreamulator region refine` / `dreamulator region export` commands.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-12T05:06:49+08:00",
          "tree_id": "4b5393a49a9e36eeb2db4cb818c84dc87fb8e9d1",
          "url": "https://github.com/fyabc/dreamulator/commit/781377f56cc96a7faace1e1e50c446459e0908aa"
        },
        "date": 1797023432722,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.122287668702193,
            "unit": "iter/sec",
            "range": "stddev: 0.19059382484474574",
            "extra": "mean: 320.2779840000005 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.320079942654297,
            "unit": "iter/sec",
            "range": "stddev: 0.682417751962271",
            "extra": "mean: 431.01963066666826 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1201.436726095671,
            "unit": "iter/sec",
            "range": "stddev: 0.0000708032620059539",
            "extra": "mean: 832.3367999992115 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 247.8570035615016,
            "unit": "iter/sec",
            "range": "stddev: 0.00004685874066064915",
            "extra": "mean: 4.034584400000085 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "afe04b2784a66c060e2a8b9d421db4af9bb76e6e",
          "message": "feat(frontend): default global-to-region zoom-in span to 120 km\n\nLand cross-scale zoom-in on a 120 km window (sweet spot for both local\nGPU and browser WebGPU refinement, aligned with the 4x4 tile store).\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-12T17:07:33+08:00",
          "tree_id": "b2645d2e2b57c0206bbee014c5aaf17e1fe33d5f",
          "url": "https://github.com/fyabc/dreamulator/commit/afe04b2784a66c060e2a8b9d421db4af9bb76e6e"
        },
        "date": 1797066487201,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 2.4062380962273395,
            "unit": "iter/sec",
            "range": "stddev: 0.2436423070514256",
            "extra": "mean: 415.58647150000104 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.6378066714923547,
            "unit": "iter/sec",
            "range": "stddev: 0.9698267275841703",
            "extra": "mean: 610.572674666668 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 855.1734659511628,
            "unit": "iter/sec",
            "range": "stddev: 0.00006589023339012513",
            "extra": "mean: 1.1693534000002614 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 197.46904712185537,
            "unit": "iter/sec",
            "range": "stddev: 0.00008368269344732078",
            "extra": "mean: 5.064084799998625 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "1a2078d3515b4b6347e917b28aa107660af557d3",
          "message": "feat(sky,api): wire galaxy star catalog into sky-background and enrich star inspector\n\n- Generate SkyBackground from GalaxyNeighborhood (neighbors + bright sky\n  stars + galactic band) as fallback/augmentation in GET /sky-background.\n- Display spectral class, distance, apparent/absolute magnitude,\n  temperature, mass, luminosity, and RA/Dec in SkyObjectInspector.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-12T20:03:25+08:00",
          "tree_id": "fe3e276f78d615fd93f3a9b4c6a7eb31434c49d2",
          "url": "https://github.com/fyabc/dreamulator/commit/1a2078d3515b4b6347e917b28aa107660af557d3"
        },
        "date": 1797077218952,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.243777675779296,
            "unit": "iter/sec",
            "range": "stddev: 0.18761579018856683",
            "extra": "mean: 308.28253350000523 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.235189918264725,
            "unit": "iter/sec",
            "range": "stddev: 0.7144984950859739",
            "extra": "mean: 447.38927633332537 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 936.7184840594783,
            "unit": "iter/sec",
            "range": "stddev: 0.00009583702641211369",
            "extra": "mean: 1.06755660000033 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 224.15306677728,
            "unit": "iter/sec",
            "range": "stddev: 0.0002907073147213061",
            "extra": "mean: 4.461237199996049 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "8c5ef20e180df1eace3560722d12099bbf244d05",
          "message": "feat(map,cli): add pure-Python Minecraft Java Anvil world exporter\n\nImplement zero-dependency NBT + Anvil 1.18+ (.mca + level.dat) exporter\nin minecraft_export.py and register `dreamulator region minecraft` to\nexport any refined region window directly into a playable MC Java save.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-12T20:51:57+08:00",
          "tree_id": "11dbdd7dca13efd00f69c8c2d7357e99741598c6",
          "url": "https://github.com/fyabc/dreamulator/commit/8c5ef20e180df1eace3560722d12099bbf244d05"
        },
        "date": 1797080965323,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 2.6369952697275685,
            "unit": "iter/sec",
            "range": "stddev: 0.24391937977256747",
            "extra": "mean: 379.21948949999876 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.7905626166249735,
            "unit": "iter/sec",
            "range": "stddev: 0.878547412972151",
            "extra": "mean: 558.4836803333341 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 766.573236720768,
            "unit": "iter/sec",
            "range": "stddev: 0.00008179526554183285",
            "extra": "mean: 1.3045067999996718 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 168.88023621619473,
            "unit": "iter/sec",
            "range": "stddev: 0.00007461711169259711",
            "extra": "mean: 5.921355999998923 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "589ef6674faa5aca2ff38a6a544a621f30697c4f",
          "message": "Merge feature/mc-exporter-biomes into main",
          "timestamp": "2026-12-13T02:51:46+08:00",
          "tree_id": "85bb25ff236831dc162a32a842acbcb6006472f1",
          "url": "https://github.com/fyabc/dreamulator/commit/589ef6674faa5aca2ff38a6a544a621f30697c4f"
        },
        "date": 1797101554634,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.6324350191974295,
            "unit": "iter/sec",
            "range": "stddev: 0.18631777760486024",
            "extra": "mean: 275.2974229999978 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.4565765498035868,
            "unit": "iter/sec",
            "range": "stddev: 0.6510723902727199",
            "extra": "mean: 407.0705633333323 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1049.2873345368519,
            "unit": "iter/sec",
            "range": "stddev: 0.000060035476401107843",
            "extra": "mean: 953.0277999985515 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 241.42431849768613,
            "unit": "iter/sec",
            "range": "stddev: 0.00045934359518687274",
            "extra": "mean: 4.142084800001555 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "e0cca3f353df39487d6fad801b8bcb9c5bda38a1",
          "message": "Merge feature/build-job-subprocess into main",
          "timestamp": "2026-12-13T03:29:06+08:00",
          "tree_id": "324b2b63ae1a26f2b84459d637cf8ee14e50266f",
          "url": "https://github.com/fyabc/dreamulator/commit/e0cca3f353df39487d6fad801b8bcb9c5bda38a1"
        },
        "date": 1797103776866,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 2.618135428249427,
            "unit": "iter/sec",
            "range": "stddev: 0.2436558728950247",
            "extra": "mean: 381.95121199999704 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.775066213978494,
            "unit": "iter/sec",
            "range": "stddev: 0.890865727648394",
            "extra": "mean: 563.3592663333266 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 671.4227569069242,
            "unit": "iter/sec",
            "range": "stddev: 0.0002046065499228479",
            "extra": "mean: 1.4893746000012698 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 167.280978179014,
            "unit": "iter/sec",
            "range": "stddev: 0.00010397183293154149",
            "extra": "mean: 5.977965999994694 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "6a786f1a25b33496c4cb15464dcdf1b14cfe0e06",
          "message": "Merge feature/draft-50k-grid into main",
          "timestamp": "2026-12-13T03:50:57+08:00",
          "tree_id": "6abe416e59f336dec952a7cf9409be1e38e748e8",
          "url": "https://github.com/fyabc/dreamulator/commit/6a786f1a25b33496c4cb15464dcdf1b14cfe0e06"
        },
        "date": 1797105094471,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.032864583134717,
            "unit": "iter/sec",
            "range": "stddev: 0.1948518910662969",
            "extra": "mean: 329.72128249999776 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.199003514227512,
            "unit": "iter/sec",
            "range": "stddev: 0.7232393185835013",
            "extra": "mean: 454.75143333333415 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1217.3506554227965,
            "unit": "iter/sec",
            "range": "stddev: 0.0000548157946576333",
            "extra": "mean: 821.4559999991877 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 246.76913804476658,
            "unit": "iter/sec",
            "range": "stddev: 0.00004926356953542573",
            "extra": "mean: 4.052370600000188 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "96c144572591c731411b41bedc75a8a330c6a958",
          "message": "Merge feature/sky-map-polish into main",
          "timestamp": "2026-12-13T05:26:25+08:00",
          "tree_id": "c88449a187beb144f7d1f64596d3aa51161d2620",
          "url": "https://github.com/fyabc/dreamulator/commit/96c144572591c731411b41bedc75a8a330c6a958"
        },
        "date": 1797110813644,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.735967812306045,
            "unit": "iter/sec",
            "range": "stddev: 0.1806270218278473",
            "extra": "mean: 267.6682590000006 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.6345458226585654,
            "unit": "iter/sec",
            "range": "stddev: 0.6081055681258601",
            "extra": "mean: 379.57206566666696 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1049.2501219237267,
            "unit": "iter/sec",
            "range": "stddev: 0.0000749055331956079",
            "extra": "mean: 953.0615999992165 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 267.7316388705404,
            "unit": "iter/sec",
            "range": "stddev: 0.00010328839795241172",
            "extra": "mean: 3.7350833999994393 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "4456423d3284e3e31a7cddabd57620fbb919123f",
          "message": "fix(frontend): use Earthlike atmosphere for heightmap worlds",
          "timestamp": "2026-12-13T06:10:11+08:00",
          "tree_id": "77e1f27901b756531d0881a72f3f34bef5382031",
          "url": "https://github.com/fyabc/dreamulator/commit/4456423d3284e3e31a7cddabd57620fbb919123f"
        },
        "date": 1797114355116,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.025187882205166,
            "unit": "iter/sec",
            "range": "stddev: 0.2032319408093573",
            "extra": "mean: 330.55798150000015 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.2920395044560524,
            "unit": "iter/sec",
            "range": "stddev: 0.6915591594176042",
            "extra": "mean: 436.29265466666567 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1219.0938377996433,
            "unit": "iter/sec",
            "range": "stddev: 0.000057699683950010726",
            "extra": "mean: 820.2813999986347 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 244.93016600083428,
            "unit": "iter/sec",
            "range": "stddev: 0.00010197553857150042",
            "extra": "mean: 4.082796400001598 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "0f8dea6b136eb0a66c4cdc61daa0c74399dc2b20",
          "message": "chore: bump version 1.4.0 → 1.5.0\n\nRelease the unified refinement repository, global-parity region map,\nshareable view URLs, tile-based runtime estimate and intra-tile progress,\ntogether with the TD source coordinate and conditioning-transform fixes.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-14T05:29:22+08:00",
          "tree_id": "ddde1c2efadd1dcfd59d7735058bd7b96cf81e62",
          "url": "https://github.com/fyabc/dreamulator/commit/0f8dea6b136eb0a66c4cdc61daa0c74399dc2b20"
        },
        "date": 1797197394220,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 2.5081788923329844,
            "unit": "iter/sec",
            "range": "stddev: 0.25855737261239314",
            "extra": "mean: 398.69564450000183 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.710572480764603,
            "unit": "iter/sec",
            "range": "stddev: 0.926370081168644",
            "extra": "mean: 584.5996069999989 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 969.5232311331495,
            "unit": "iter/sec",
            "range": "stddev: 0.00008535860568320723",
            "extra": "mean: 1.0314348000008522 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 197.6842554651189,
            "unit": "iter/sec",
            "range": "stddev: 0.00010223424668928911",
            "extra": "mean: 5.058571800000777 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "5cf9a791aabb294084282bfc89eaf6f2521960fe",
          "message": "chore: bump version 1.5.0 → 1.5.1\n\nPatch the region map loading state so the static site's large truth raster\nshows a loader instead of the missing-elevation message while downloading.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-14T05:59:05+08:00",
          "tree_id": "1b828496ac34b27e7ffc88e850448d5e6214bc08",
          "url": "https://github.com/fyabc/dreamulator/commit/5cf9a791aabb294084282bfc89eaf6f2521960fe"
        },
        "date": 1797199175098,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 2.4782786926990568,
            "unit": "iter/sec",
            "range": "stddev: 0.2640637906012948",
            "extra": "mean: 403.50587000000183 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.6959124871891782,
            "unit": "iter/sec",
            "range": "stddev: 0.9344668178489726",
            "extra": "mean: 589.6530673333326 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 978.8032329476084,
            "unit": "iter/sec",
            "range": "stddev: 0.00007591327167053355",
            "extra": "mean: 1.0216558000003317 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 198.43645566613495,
            "unit": "iter/sec",
            "range": "stddev: 0.0000913253540851765",
            "extra": "mean: 5.0393966000001456 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "1208337f3d268bd7b77d125164e1f7f80fc80934",
          "message": "docs: multi-end consistency principles and static capability matrix\n\nRecord six multi-end principles in the root agent rules (static flow\ncompleteness as a hard constraint, single core consumed across ends, explicit\ncapability tiers and degradation, one creation/template entry, IO vs physics\naccounting in profiles, cross-end reproducibility) and add the factual\nappendix: a three-end capability matrix, the static dead-end list, and the\ntwin-implementation inventory with convergence debt.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-15T02:13:56+08:00",
          "tree_id": "8a3e187e209eec2130f2b1d627e94a3cd650de1a",
          "url": "https://github.com/fyabc/dreamulator/commit/1208337f3d268bd7b77d125164e1f7f80fc80934"
        },
        "date": 1797272158537,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.1762076888541415,
            "unit": "iter/sec",
            "range": "stddev: 0.21105643655343237",
            "extra": "mean: 314.8408724999854 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.3183184881148273,
            "unit": "iter/sec",
            "range": "stddev: 0.6843320408821998",
            "extra": "mean: 431.34711866666936 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1209.8879789044279,
            "unit": "iter/sec",
            "range": "stddev: 0.0000670050489417405",
            "extra": "mean: 826.5227999913805 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 239.74910735407832,
            "unit": "iter/sec",
            "range": "stddev: 0.00030165416372576796",
            "extra": "mean: 4.171027000001004 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "de8cd30f1d6373e687069c45085c7fa2f82b85ea",
          "message": "docs: rectangular selection and TD refinement core unification\n\nRegister the shared td-core as unified in the capability matrix, add the\ntd-refinement-core pipeline reference, and document rectangular windows across\nregion-hydrology, minecraft-export, CLI and the map workflow.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-15T22:55:04+08:00",
          "tree_id": "9984082f5f71e620c5cca932bba8a9c7adcc44c2",
          "url": "https://github.com/fyabc/dreamulator/commit/de8cd30f1d6373e687069c45085c7fa2f82b85ea"
        },
        "date": 1797346679964,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 2.3824785343031945,
            "unit": "iter/sec",
            "range": "stddev: 0.2411002320101089",
            "extra": "mean: 419.7309590000025 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.6483088856040353,
            "unit": "iter/sec",
            "range": "stddev: 0.9619905156774359",
            "extra": "mean: 606.6824056666676 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 922.9248818503216,
            "unit": "iter/sec",
            "range": "stddev: 0.00009849617816972317",
            "extra": "mean: 1.0835118000017019 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 193.42890294355095,
            "unit": "iter/sec",
            "range": "stddev: 0.00004349051967071849",
            "extra": "mean: 5.169858200001443 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "90488734b42c43632f9c375678e9290524dc411a",
          "message": "docs: browser-local-3d pipeline, capability matrix row and proposal status\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-16T06:26:18+08:00",
          "tree_id": "f557c7aa4164203d35ac2dea0a70dd5012abb2bd",
          "url": "https://github.com/fyabc/dreamulator/commit/90488734b42c43632f9c375678e9290524dc411a"
        },
        "date": 1797373677944,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.7555169788434304,
            "unit": "iter/sec",
            "range": "stddev: 0.17566835420749125",
            "extra": "mean: 266.2749244999993 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.5049462355248275,
            "unit": "iter/sec",
            "range": "stddev: 0.6377474992241678",
            "extra": "mean: 399.2101650000019 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 1070.1218761794075,
            "unit": "iter/sec",
            "range": "stddev: 0.00007007937543334329",
            "extra": "mean: 934.4730000009349 usec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 254.33899786982252,
            "unit": "iter/sec",
            "range": "stddev: 0.00010391930060847807",
            "extra": "mean: 3.9317603999990074 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "85148dbcdedd13f5e9a08971120c4509c3c171b2",
          "message": "Build browser worlds with one shared columnar mesh",
          "timestamp": "2026-12-16T06:43:50+08:00",
          "tree_id": "b5544822054575f9a4c1aa4816f008290e1af1ba",
          "url": "https://github.com/fyabc/dreamulator/commit/85148dbcdedd13f5e9a08971120c4509c3c171b2"
        },
        "date": 1797378663514,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.9880547709711185,
            "unit": "iter/sec",
            "range": "stddev: 0.1848624585110768",
            "extra": "mean: 250.7488130000013 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.318702197770742,
            "unit": "iter/sec",
            "range": "stddev: 0.6829594891701328",
            "extra": "mean: 431.2757373333345 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 65.47494754343701,
            "unit": "iter/sec",
            "range": "stddev: 0.00026313548810282585",
            "extra": "mean: 15.273017199999828 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 11.18713029666754,
            "unit": "iter/sec",
            "range": "stddev: 0.0006493116054438022",
            "extra": "mean: 89.38842880000095 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "d955ce884135361d0b76f68707fab985e5e6157b",
          "message": "Explore P1: CesiumJS globe with custom terrain/imagery providers, view-window refinement, debug mode\n\nThe explore renderer moves from the R3F smooth heightfield to CesiumJS: the engine\nowns the quadtree, screen-space-error LOD, streaming, cross-fade, skirts, atmosphere\nand logarithmic depth, while world data enters through two custom providers backed\nby an explore tile worker. The worker keeps the exchange and truth rasters (truth\nstored as 16-bit samples to halve memory), the mesh cell channels and a smooth\nland-reflectance field, and serves one refinement window per camera view (double\nmargin, capped at 550 km) so every tile inside samples the same grid and coastlines\nregister across tile borders; above refinement scale the window is cleared and\ntruth alone is the surface. Land/sea colour and geometry read the same surface, and\nheights are footprint area-means (never finer than one source pixel) so parent and\nchild tiles agree and LOD boundaries cannot step. Provider images are created with\nimageOrientation flipY because Cesium treats provider ImageBitmaps as already\nflip-oriented; without the compensation every tile was vertically mirrored and\ncoastlines did not connect. Truth decode and new refinement windows replace both\nproviders so cached tiles recompose instead of lingering as stale patches.\n\nDebug mode links to the settings developer mode (?debug=1/0 overrides, hidden in\nclean capture): tile coordinate grid on by default, HUD with camera, frame rate,\ntile and timing counters, one-click copy of all readings and a grid toggle. A vite\nplugin serves Cesium static assets in dev and copies them into the build output.\nThe R3F heightfield, skirt geometry, ground sky and explore source hook are\nretired; atmosphereSky stays for atmosphere visibility and voxel-core for MC parity.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-18T03:27:44+08:00",
          "tree_id": "0a77660d1243f852a4dbe171318fea0797d3be76",
          "url": "https://github.com/fyabc/dreamulator/commit/d955ce884135361d0b76f68707fab985e5e6157b"
        },
        "date": 1797535748859,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.312936368176069,
            "unit": "iter/sec",
            "range": "stddev: 0.21876261424112192",
            "extra": "mean: 301.84702900000104 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.7184612589480601,
            "unit": "iter/sec",
            "range": "stddev: 0.9217843381037069",
            "extra": "mean: 581.9159406666756 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 52.66850899707368,
            "unit": "iter/sec",
            "range": "stddev: 0.00022585022578930822",
            "extra": "mean: 18.986677599997392 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 9.128125054232857,
            "unit": "iter/sec",
            "range": "stddev: 0.0006894520578448442",
            "extra": "mean: 109.55152279999538 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "a4da20b3991d154de522d0886bac824b546cfe7f",
          "message": "Style: format ephemeris and world snapshot tests\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-20T00:28:52+08:00",
          "tree_id": "c65210e247957f63c107bd4660dfab14d90cd0ed",
          "url": "https://github.com/fyabc/dreamulator/commit/a4da20b3991d154de522d0886bac824b546cfe7f"
        },
        "date": 1797697763598,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.520290102883023,
            "unit": "iter/sec",
            "range": "stddev: 0.20668046239744012",
            "extra": "mean: 284.0674975000006 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.8376830759834715,
            "unit": "iter/sec",
            "range": "stddev: 0.8553565290923054",
            "extra": "mean: 544.1634703333331 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 58.45040745371313,
            "unit": "iter/sec",
            "range": "stddev: 0.00016652089715926666",
            "extra": "mean: 17.108520599995813 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 9.94476039633335,
            "unit": "iter/sec",
            "range": "stddev: 0.0007617371305730494",
            "extra": "mean: 100.55546439999716 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "376ead6960033204a45934ce852101b83801d8d9",
          "message": "chore: bump version 1.5.1 → 1.6.0\n\nRelease the server handoff and explorer features: seamless explorer place info, ground detail and astronomy hand-off; shared fixed-grid terrain and 90 m conditioning; faster fast-climate and OurWebEPS paths; 200k browser climate trial and observed Köppen raster fixes.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-20T08:09:35+08:00",
          "tree_id": "1fc861d4b26bf8ac01e6a1599d5ac0b5d3c800f1",
          "url": "https://github.com/fyabc/dreamulator/commit/376ead6960033204a45934ce852101b83801d8d9"
        },
        "date": 1797726394350,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.261193887404747,
            "unit": "iter/sec",
            "range": "stddev: 0.22508127094034014",
            "extra": "mean: 306.63616899999727 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.687848279264163,
            "unit": "iter/sec",
            "range": "stddev: 0.9378630028216748",
            "extra": "mean: 592.470314000001 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 54.60296019901946,
            "unit": "iter/sec",
            "range": "stddev: 0.0001480081686135728",
            "extra": "mean: 18.314025399999423 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 9.27078275638495,
            "unit": "iter/sec",
            "range": "stddev: 0.005636497807548533",
            "extra": "mean: 107.86575699999901 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "e533a3e0e08b975588f510f44c48dc252ee8d9d6",
          "message": "chore: bump version 1.6.0 → 1.6.1\n\nPatch the terrain batch profile key for environments without navigator so the Node 20 frontend CI job passes.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-20T08:33:12+08:00",
          "tree_id": "1172253813b946142c0dd2328abe72495adb250e",
          "url": "https://github.com/fyabc/dreamulator/commit/e533a3e0e08b975588f510f44c48dc252ee8d9d6"
        },
        "date": 1797726829445,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.088644670326591,
            "unit": "iter/sec",
            "range": "stddev: 0.1771757248456473",
            "extra": "mean: 244.57982550000423 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.361435515610919,
            "unit": "iter/sec",
            "range": "stddev: 0.6689163208189847",
            "extra": "mean: 423.47122899999806 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 65.5555817195191,
            "unit": "iter/sec",
            "range": "stddev: 0.0001702387296451638",
            "extra": "mean: 15.254231199999424 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 10.954688817363127,
            "unit": "iter/sec",
            "range": "stddev: 0.0011718502188771086",
            "extra": "mean: 91.28511239999852 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "d7d488d7c243a5dbacd70a5783dc5de7c3a93366",
          "message": "docs(map): keep 30m withdrawal guard and tighten canvas seam limits\n\nKeep the 30m unavailable guard with clearer copy, and tighten window continuity and canvas seam documentation.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-22T03:18:56+08:00",
          "tree_id": "77129f599843d0e84fb72cced5c019642e2b8982",
          "url": "https://github.com/fyabc/dreamulator/commit/d7d488d7c243a5dbacd70a5783dc5de7c3a93366"
        },
        "date": 1797880794188,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.986146848190957,
            "unit": "iter/sec",
            "range": "stddev: 0.1782602293651939",
            "extra": "mean: 250.868831 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.2767058178687725,
            "unit": "iter/sec",
            "range": "stddev: 0.7024438772057555",
            "extra": "mean: 439.2310996666673 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 66.07581234760363,
            "unit": "iter/sec",
            "range": "stddev: 0.00019423725506323737",
            "extra": "mean: 15.134130999999229 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 11.251797283335442,
            "unit": "iter/sec",
            "range": "stddev: 0.0005351894096580266",
            "extra": "mean: 88.87469040000013 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "769d2eb3ad61cd549e334d36a63f4bb517d1ef9a",
          "message": "chore: bump version 1.6.1 → 1.7.0\n\nRelease settlements phase 1A/1B with global and region overlays, explorer real sky and ground detail core, settings search with parameter panel and tutorial expansion, unified multi-end sky/galaxy/settlement artifacts and browser five-layer builds, contract verification gates, and the interlude cleanup.\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>",
          "timestamp": "2026-12-22T04:02:47+08:00",
          "tree_id": "236169eff4e2755ccd530b25196200e0a2c52eaf",
          "url": "https://github.com/fyabc/dreamulator/commit/769d2eb3ad61cd549e334d36a63f4bb517d1ef9a"
        },
        "date": 1797883434490,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.572751241031622,
            "unit": "iter/sec",
            "range": "stddev: 0.1607990978522355",
            "extra": "mean: 218.6867264999961 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.4868953051893,
            "unit": "iter/sec",
            "range": "stddev: 0.6433858802623377",
            "extra": "mean: 402.10780000000074 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 77.18619635403357,
            "unit": "iter/sec",
            "range": "stddev: 0.0001223273768679064",
            "extra": "mean: 12.955684400009204 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 13.070532091454435,
            "unit": "iter/sec",
            "range": "stddev: 0.00019757510229603586",
            "extra": "mean: 76.50797939999734 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "475297257c7ef5208a8b73043c8fb3dadf5d3026",
          "message": "feat(city): add road-graph city generation, balanced land use and map export",
          "timestamp": "2026-12-23T07:55:57+08:00",
          "tree_id": "fa3517b4dcfeb85354412f139d4c9ad46bf1e801",
          "url": "https://github.com/fyabc/dreamulator/commit/475297257c7ef5208a8b73043c8fb3dadf5d3026"
        },
        "date": 1797983818293,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.577429251602671,
            "unit": "iter/sec",
            "range": "stddev: 0.16038425527426783",
            "extra": "mean: 218.4632344999926 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.714331279377124,
            "unit": "iter/sec",
            "range": "stddev: 0.587240855237783",
            "extra": "mean: 368.4148680000021 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 76.25802831176779,
            "unit": "iter/sec",
            "range": "stddev: 0.00029689721865575725",
            "extra": "mean: 13.113373400000228 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 13.113538262687966,
            "unit": "iter/sec",
            "range": "stddev: 0.0024465357720052715",
            "extra": "mean: 76.25706959999548 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "ac3edcea07efd70bfda1827d93ddcb8f7cb40641",
          "message": "perf(map): reduce map interaction stalls and explorer startup time\n\nReuse mesh and layer data, skip unused picking and decode elevation alongside mesh assembly. Avoid redundant terrain and palette work and share imagery samples.\n\nMatch collision clearance to eye height, wait for local street refinement and warm terrain shaders before the first turn. Reload only when coarse terrain was served.",
          "timestamp": "2026-12-24T20:58:43+08:00",
          "tree_id": "67e8b894f2db4eb206be38c9057b7c23637383e2",
          "url": "https://github.com/fyabc/dreamulator/commit/ac3edcea07efd70bfda1827d93ddcb8f7cb40641"
        },
        "date": 1798117370563,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 2.973601367674661,
            "unit": "iter/sec",
            "range": "stddev: 0.24965303854641976",
            "extra": "mean: 336.2925544999982 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.5965203833986548,
            "unit": "iter/sec",
            "range": "stddev: 0.9955273940067358",
            "extra": "mean: 626.3621876666624 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 46.84842888874846,
            "unit": "iter/sec",
            "range": "stddev: 0.0024261938771623025",
            "extra": "mean: 21.345432999999048 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 8.316880395383887,
            "unit": "iter/sec",
            "range": "stddev: 0.0011593659192567498",
            "extra": "mean: 120.23739099999915 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "441bd56eb9fb45e33b2f5daf60aef36b1132beab",
          "message": "feat(map): simulate multi-origin migration and staged sea crossings in the experiment lab",
          "timestamp": "2026-12-26T23:45:03+08:00",
          "tree_id": "d899a4d9ed4de9d29646e52dbccbab7b51f42db7",
          "url": "https://github.com/fyabc/dreamulator/commit/441bd56eb9fb45e33b2f5daf60aef36b1132beab"
        },
        "date": 1798299959408,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.739304350973896,
            "unit": "iter/sec",
            "range": "stddev: 0.15236778498886344",
            "extra": "mean: 211.00143099999613 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.645680531356076,
            "unit": "iter/sec",
            "range": "stddev: 0.6054524209027647",
            "extra": "mean: 377.9745846666671 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 79.48180280816351,
            "unit": "iter/sec",
            "range": "stddev: 0.00011860215380900485",
            "extra": "mean: 12.581496199999265 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 13.391524650283957,
            "unit": "iter/sec",
            "range": "stddev: 0.001986550698088677",
            "extra": "mean: 74.67409620000183 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "58b95ca09491e3aa75b2a55674e20f13c24f55ad",
          "message": "refactor(earth): share reference data under the configurable work directory",
          "timestamp": "2026-12-27T01:08:03+08:00",
          "tree_id": "c60fcad2a6f08945c434e3a91c7fd7dddb784a6a",
          "url": "https://github.com/fyabc/dreamulator/commit/58b95ca09491e3aa75b2a55674e20f13c24f55ad"
        },
        "date": 1798304922796,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 5.112215755851498,
            "unit": "iter/sec",
            "range": "stddev: 0.14394646071587733",
            "extra": "mean: 195.60989750000067 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 3.0501787839926173,
            "unit": "iter/sec",
            "range": "stddev: 0.5210331414253129",
            "extra": "mean: 327.84963466666755 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 87.79762759220809,
            "unit": "iter/sec",
            "range": "stddev: 0.00008986229073576303",
            "extra": "mean: 11.389829400000195 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 14.333220352201856,
            "unit": "iter/sec",
            "range": "stddev: 0.001369489623601124",
            "extra": "mean: 69.76799179999915 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "55e749a531b8d23d0bf895cb15638fc68ecb53fd",
          "message": "feat(worlds): 各端类地模板默认使用快速板块算法并支持选择 material",
          "timestamp": "2026-12-28T00:23:39+08:00",
          "tree_id": "92dc0f02b4222c0450ac9f8a87eb97e813d95eac",
          "url": "https://github.com/fyabc/dreamulator/commit/55e749a531b8d23d0bf895cb15638fc68ecb53fd"
        },
        "date": 1798388687204,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.3296704234957275,
            "unit": "iter/sec",
            "range": "stddev: 0.18612102372877573",
            "extra": "mean: 230.96446199999932 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.765624754507586,
            "unit": "iter/sec",
            "range": "stddev: 0.577191676552287",
            "extra": "mean: 361.58195300000057 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 85.76279315010879,
            "unit": "iter/sec",
            "range": "stddev: 0.0002700613654324401",
            "extra": "mean: 11.660067999997636 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 14.1544004349407,
            "unit": "iter/sec",
            "range": "stddev: 0.0028451480830596534",
            "extra": "mean: 70.64940720000124 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "e477dd1186c2f3d863ca8a9243c62f7ebced1f4d",
          "message": "feat(geology): 在全球地图实验台按高程推断候选板块并支持调整与导出\n\n浏览器工作线程复用 Python 推断服务，按需加载模型。平面和球面共用临时分区，滑条回放合并历史，下载包保留编号栅格、强度场与统计。",
          "timestamp": "2026-12-28T14:28:58+08:00",
          "tree_id": "7c99a2ff42a5792dde51e08657582400691e8fec",
          "url": "https://github.com/fyabc/dreamulator/commit/e477dd1186c2f3d863ca8a9243c62f7ebced1f4d"
        },
        "date": 1798439385426,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.2207391847324702,
            "unit": "iter/sec",
            "range": "stddev: 0.22977926647423255",
            "extra": "mean: 310.48773049999846 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.694442174597945,
            "unit": "iter/sec",
            "range": "stddev: 0.9345287010006943",
            "extra": "mean: 590.164725000001 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 49.49035867929545,
            "unit": "iter/sec",
            "range": "stddev: 0.0018384809443994382",
            "extra": "mean: 20.205955800000197 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 9.1365543696607,
            "unit": "iter/sec",
            "range": "stddev: 0.003129113469847389",
            "extra": "mean: 109.45045139999934 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "189673104ad29161556b1738a26b966010a914c0",
          "message": "fix(terrain): 在南北纬 25° 逐像元融合两档 TD 的相邻纬带\n\n按球面位置混合重叠区域的模型高程，再提取短波。保留各纬带的条件摘要，不因计算外围跨带而拒绝细化。",
          "timestamp": "2026-12-28T15:11:47+08:00",
          "tree_id": "c4be804e9dc957941bf218b72673ce3fb0965375",
          "url": "https://github.com/fyabc/dreamulator/commit/189673104ad29161556b1738a26b966010a914c0"
        },
        "date": 1798447392930,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.8282824665294823,
            "unit": "iter/sec",
            "range": "stddev: 0.18198758719873107",
            "extra": "mean: 261.21374499999916 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.2316356432229822,
            "unit": "iter/sec",
            "range": "stddev: 0.7113006126406582",
            "extra": "mean: 448.1018230000018 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 66.18541136134357,
            "unit": "iter/sec",
            "range": "stddev: 0.00019157332436127138",
            "extra": "mean: 15.109069799996178 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 10.752237849823262,
            "unit": "iter/sec",
            "range": "stddev: 0.004829695834500822",
            "extra": "mean: 93.00389500000108 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "988faca90b47712df62b5970c514e09968fe4434",
          "message": "feat(astronomy): edit stellar constraints, planetary orbits and system structure with live 3D previews",
          "timestamp": "2026-12-29T19:56:27+08:00",
          "tree_id": "a9bcbed38dff1d5918828aaa1774c0bdde6ec2bf",
          "url": "https://github.com/fyabc/dreamulator/commit/988faca90b47712df62b5970c514e09968fe4434"
        },
        "date": 1798565850548,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.1039798114397765,
            "unit": "iter/sec",
            "range": "stddev: 0.17470192237827184",
            "extra": "mean: 243.66591600000476 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.363701911812215,
            "unit": "iter/sec",
            "range": "stddev: 0.6683032292047549",
            "extra": "mean: 423.065190666667 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 66.17569857085505,
            "unit": "iter/sec",
            "range": "stddev: 0.00012580934109252142",
            "extra": "mean: 15.111287400000606 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 11.176392169407809,
            "unit": "iter/sec",
            "range": "stddev: 0.0006222587388274187",
            "extra": "mean: 89.47431200000437 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "f2ddc35e3c29a61410c2766228bbae6c50e82a34",
          "message": "feat(worlds): 默认用 Material 创建类地世界和演示卫星，保留 Cortial 快速选项",
          "timestamp": "2026-12-30T03:00:31+08:00",
          "tree_id": "c51144e661dae6f77ca9edb38309c45ace7d919c",
          "url": "https://github.com/fyabc/dreamulator/commit/f2ddc35e3c29a61410c2766228bbae6c50e82a34"
        },
        "date": 1798571089478,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.500246875912276,
            "unit": "iter/sec",
            "range": "stddev: 0.20943240814562483",
            "extra": "mean: 285.69413400001054 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.9373512288214088,
            "unit": "iter/sec",
            "range": "stddev: 0.8236842972399981",
            "extra": "mean: 516.1686663333379 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 56.91209518269416,
            "unit": "iter/sec",
            "range": "stddev: 0.00005662165767982519",
            "extra": "mean: 17.570957400002385 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 9.657920157351901,
            "unit": "iter/sec",
            "range": "stddev: 0.0009806360325842478",
            "extra": "mean: 103.54196180000201 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "6fd8d88accf837a0ce0cd19996aea5e832f51c4b",
          "message": "fix(release): 校验地球观测来源并在打包前复核正式城市的选址水文",
          "timestamp": "2026-12-30T06:36:20+08:00",
          "tree_id": "488b7bf97e88959f338b99873bc0ccfce9cea7ab",
          "url": "https://github.com/fyabc/dreamulator/commit/6fd8d88accf837a0ce0cd19996aea5e832f51c4b"
        },
        "date": 1798583827802,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.109801065948063,
            "unit": "iter/sec",
            "range": "stddev: 0.23380280446834611",
            "extra": "mean: 321.5639775000003 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.6567560321588357,
            "unit": "iter/sec",
            "range": "stddev: 0.9562085271483505",
            "extra": "mean: 603.5891709999994 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 54.45695545799657,
            "unit": "iter/sec",
            "range": "stddev: 0.0003078300091978456",
            "extra": "mean: 18.363127200001372 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 9.135400067168737,
            "unit": "iter/sec",
            "range": "stddev: 0.004382403927299949",
            "extra": "mean: 109.46428100000247 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "838ff4b7a518091add800293e19c9e29478802a1",
          "message": "feat(worlds): 统一设定文档读写、正式决策保护与跨端工程备份",
          "timestamp": "2026-12-30T12:34:15+08:00",
          "tree_id": "9c21ed1655b182733caff1df7591ca5810cc3a5c",
          "url": "https://github.com/fyabc/dreamulator/commit/838ff4b7a518091add800293e19c9e29478802a1"
        },
        "date": 1798605297076,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.023963143153433,
            "unit": "iter/sec",
            "range": "stddev: 0.1768641820831454",
            "extra": "mean: 248.51122249999946 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.2935804926660763,
            "unit": "iter/sec",
            "range": "stddev: 0.6968458098459106",
            "extra": "mean: 435.99952266667214 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 67.59048713639486,
            "unit": "iter/sec",
            "range": "stddev: 0.00021332300188352092",
            "extra": "mean: 14.794981400001461 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 11.35289482220026,
            "unit": "iter/sec",
            "range": "stddev: 0.0013860370491832635",
            "extra": "mean: 88.0832612000006 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "e893fe6c62ec389e803638141a725bcec654b7cc",
          "message": "feat(build): 在逐月气候就绪后登记全球水文并供文明选址使用",
          "timestamp": "2026-12-30T12:51:09+08:00",
          "tree_id": "9cc77caba1b72f6fea1771ba66a6d2c7c71b4782",
          "url": "https://github.com/fyabc/dreamulator/commit/e893fe6c62ec389e803638141a725bcec654b7cc"
        },
        "date": 1798608265225,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 5.415531688561285,
            "unit": "iter/sec",
            "range": "stddev: 0.13303097849259968",
            "extra": "mean: 184.6540759999993 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 3.1825659782553224,
            "unit": "iter/sec",
            "range": "stddev: 0.4939223170789791",
            "extra": "mean: 314.2118676666677 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 717.9313697812577,
            "unit": "iter/sec",
            "range": "stddev: 0.00009423454433499692",
            "extra": "mean: 1.3928908000004014 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 137.32838072260307,
            "unit": "iter/sec",
            "range": "stddev: 0.000006900852593266302",
            "extra": "mean: 7.281816000000418 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "4c4804198c239abfa7600e20e8c13b2ee3920753",
          "message": "fix(release): 按精选窗口清单登记的网格来源校验已发布世界",
          "timestamp": "2026-12-30T17:50:21+08:00",
          "tree_id": "c770589205467049257cd8573d6e77f4ce8d6312",
          "url": "https://github.com/fyabc/dreamulator/commit/4c4804198c239abfa7600e20e8c13b2ee3920753"
        },
        "date": 1798624290792,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 4.0481982532227425,
            "unit": "iter/sec",
            "range": "stddev: 0.17709571500625124",
            "extra": "mean: 247.02347499999712 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.3665148747213554,
            "unit": "iter/sec",
            "range": "stddev: 0.6677828536539635",
            "extra": "mean: 422.5623133333336 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 494.52858518633064,
            "unit": "iter/sec",
            "range": "stddev: 0.00013053354771522924",
            "extra": "mean: 2.0221278000001064 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 88.60696279892936,
            "unit": "iter/sec",
            "range": "stddev: 0.0003730659099150532",
            "extra": "mean: 11.28579480000056 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "bb8c763477576d20b5e5babba1dcbeb1a95a95da",
          "message": "fix(map): 让 Node 直接加载六面网格定义与投影模块",
          "timestamp": "2026-12-30T18:29:33+08:00",
          "tree_id": "95e43ffaf0ada6f9720402ef8eb97fcc0dd4b9e0",
          "url": "https://github.com/fyabc/dreamulator/commit/bb8c763477576d20b5e5babba1dcbeb1a95a95da"
        },
        "date": 1798626906258,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cvt_mesh.py::test_cvt_mesh_4096",
            "value": 3.2615038798630014,
            "unit": "iter/sec",
            "range": "stddev: 0.22240593879767678",
            "extra": "mean: 306.60702449999985 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 1.6874925066895239,
            "unit": "iter/sec",
            "range": "stddev: 0.9323627066179165",
            "extra": "mean: 592.5952240000001 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 376.87495289065845,
            "unit": "iter/sec",
            "range": "stddev: 0.00016428281850150298",
            "extra": "mean: 2.653399999999806 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 73.33085230616157,
            "unit": "iter/sec",
            "range": "stddev: 0.00004344362834133259",
            "extra": "mean: 13.636825000000385 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "a7b1706463a0cc6b25491fa3053d53ced2d2b9d7",
          "message": "refactor(map): 迁移高度图、观测导入与板块反演并退役生产用 CVT 生成器",
          "timestamp": "2026-12-31T02:05:59+08:00",
          "tree_id": "121b3b7c508effeb95a81907b9b011c295b9d9da",
          "url": "https://github.com/fyabc/dreamulator/commit/a7b1706463a0cc6b25491fa3053d53ced2d2b9d7"
        },
        "date": 1798662984097,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cube_grid.py::test_simulation_grid_160",
            "value": 2.450363450097493,
            "unit": "iter/sec",
            "range": "stddev: 0.4219636827683804",
            "extra": "mean: 408.1027244999973 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.4971752993504674,
            "unit": "iter/sec",
            "range": "stddev: 0.623057189379298",
            "extra": "mean: 400.4524633333138 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 405.4512104351191,
            "unit": "iter/sec",
            "range": "stddev: 0.00012931680426145063",
            "extra": "mean: 2.466387999993458 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 73.29114440987473,
            "unit": "iter/sec",
            "range": "stddev: 0.0000319834877825777",
            "extra": "mean: 13.644213199995647 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "33783af96e489aa10bfa8174ee0d5b2128a08297",
          "message": "fix(release): 按六面根图的面积分摊规则校验精选水文包",
          "timestamp": "2026-12-31T04:00:33+08:00",
          "tree_id": "87a60971de2e06f781bd8b54debd7e21c2744488",
          "url": "https://github.com/fyabc/dreamulator/commit/33783af96e489aa10bfa8174ee0d5b2128a08297"
        },
        "date": 1798662985089,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cube_grid.py::test_simulation_grid_160",
            "value": 2.3895484315366837,
            "unit": "iter/sec",
            "range": "stddev: 0.4239110194884736",
            "extra": "mean: 418.48911149999776 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.3199362728353616,
            "unit": "iter/sec",
            "range": "stddev: 0.6636610283050708",
            "extra": "mean: 431.0463229999968 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 366.88628234929007,
            "unit": "iter/sec",
            "range": "stddev: 0.0001359286376088789",
            "extra": "mean: 2.725640200000612 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 69.2205659063679,
            "unit": "iter/sec",
            "range": "stddev: 0.00021712936874321593",
            "extra": "mean: 14.446573600000079 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "5f7f607105ac4a686aadfa00c302070f748a3226",
          "message": "merge: 合并 B45-D 地形一致性修复与 42f 道路政区优化",
          "timestamp": "2026-12-31T05:24:20+08:00",
          "tree_id": "37e0c6f8a08398222451e153549a5a25156c973a",
          "url": "https://github.com/fyabc/dreamulator/commit/5f7f607105ac4a686aadfa00c302070f748a3226"
        },
        "date": 1798665929955,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cube_grid.py::test_simulation_grid_160",
            "value": 2.2325633016365938,
            "unit": "iter/sec",
            "range": "stddev: 0.45833417755692224",
            "extra": "mean: 447.91563100000076 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.2624226693279708,
            "unit": "iter/sec",
            "range": "stddev: 0.6777227905634052",
            "extra": "mean: 442.00405766666034 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 350.7787779972066,
            "unit": "iter/sec",
            "range": "stddev: 0.00009903526894283351",
            "extra": "mean: 2.85079959999166 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 67.01145669420762,
            "unit": "iter/sec",
            "range": "stddev: 0.00003399119153610487",
            "extra": "mean: 14.922821399977693 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "00acc020f707f7174a044215bd6ea96a80ff269a",
          "message": "feat(release): 采用 GPL 第三版并随网页提供对应源码和第三方声明\n\n从网页和后台线程的实际依赖收集许可，提供同版源码 ZIP、校验值和离线构建说明。保留早期 MIT 版权声明与 conlang 的独立许可，随世界数据附带来源说明。",
          "timestamp": "2027-01-01T19:52:37+08:00",
          "tree_id": "28918d32adc667fd6c33de6e69e214041307f9c8",
          "url": "https://github.com/fyabc/dreamulator/commit/00acc020f707f7174a044215bd6ea96a80ff269a"
        },
        "date": 1798804577089,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cube_grid.py::test_simulation_grid_160",
            "value": 3.40539309141209,
            "unit": "iter/sec",
            "range": "stddev: 0.3157091396088785",
            "extra": "mean: 293.65185549998785 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 3.634648148522072,
            "unit": "iter/sec",
            "range": "stddev: 0.4259811375241254",
            "extra": "mean: 275.129794999998 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 658.1100947081499,
            "unit": "iter/sec",
            "range": "stddev: 0.00010385737549262101",
            "extra": "mean: 1.519502600007172 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 126.83116939908791,
            "unit": "iter/sec",
            "range": "stddev: 0.000023750093556796175",
            "extra": "mean: 7.884497200001306 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "a7133460239748d0d089c64ed66296a81e3eded1",
          "message": "fix(map): smooth lake shores across regional maps and explorer while preserving water levels",
          "timestamp": "2027-01-01T21:56:38+08:00",
          "tree_id": "6686c6afc8b59dff79c1db16fcd4468e31ed969e",
          "url": "https://github.com/fyabc/dreamulator/commit/a7133460239748d0d089c64ed66296a81e3eded1"
        },
        "date": 1798812073538,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cube_grid.py::test_simulation_grid_160",
            "value": 3.6087857093426026,
            "unit": "iter/sec",
            "range": "stddev: 0.29056194759611403",
            "extra": "mean: 277.1015185000181 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 3.8408489738826828,
            "unit": "iter/sec",
            "range": "stddev: 0.40098505282938146",
            "extra": "mean: 260.3591046666717 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 690.1438894790688,
            "unit": "iter/sec",
            "range": "stddev: 0.000030995383270061945",
            "extra": "mean: 1.4489732000015465 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 128.83475355648164,
            "unit": "iter/sec",
            "range": "stddev: 0.0000588070028513291",
            "extra": "mean: 7.761880799978371 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "c73e159a6ad0dc960727a18c16a08d21a41712a5",
          "message": "merge(terrain): 合并 D11 区域细化与浏览器完整构建\n\n保留六面原生地形、eac-d8-v3 全球水文及选址校验，合入父面引导、E3 细化、湖海处理与无损存储优化。统一区域能力说明并重建静态能力矩阵。",
          "timestamp": "2027-01-02T07:26:44+08:00",
          "tree_id": "f7de69ae18df31a428563b05c58c9bd6e5754923",
          "url": "https://github.com/fyabc/dreamulator/commit/c73e159a6ad0dc960727a18c16a08d21a41712a5"
        },
        "date": 1798847240256,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cube_grid.py::test_simulation_grid_160",
            "value": 2.318059532059413,
            "unit": "iter/sec",
            "range": "stddev: 0.4326638474413616",
            "extra": "mean: 431.39530550001837 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.0351961614050635,
            "unit": "iter/sec",
            "range": "stddev: 0.7626295182727706",
            "extra": "mean: 491.3531280000143 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 385.16587553714356,
            "unit": "iter/sec",
            "range": "stddev: 0.00004432231538880453",
            "extra": "mean: 2.5962839999920106 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 67.93106947415424,
            "unit": "iter/sec",
            "range": "stddev: 0.0024378705817317443",
            "extra": "mean: 14.720804600028714 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "e3185dab6c2b56744c1100732c08407e98954eb0",
          "message": "feat(storage): 让浏览器直接续作原生世界工程并取消单工程固定容量上限\n\n按摘要复用私有存储的大文件，分段校验备份。工作文件夹按修订检查冲突，使用回滚副本恢复中断的写入。",
          "timestamp": "2027-01-02T14:17:32+08:00",
          "tree_id": "6b557feef72f9ec9a07ed32cc4b8acfdfc39825b",
          "url": "https://github.com/fyabc/dreamulator/commit/e3185dab6c2b56744c1100732c08407e98954eb0"
        },
        "date": 1798871132514,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cube_grid.py::test_simulation_grid_160",
            "value": 2.492382789066384,
            "unit": "iter/sec",
            "range": "stddev: 0.4150135316303192",
            "extra": "mean: 401.22247850001713 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 2.5542882398637827,
            "unit": "iter/sec",
            "range": "stddev: 0.6051611992183478",
            "extra": "mean: 391.498494333329 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 393.0402940169115,
            "unit": "iter/sec",
            "range": "stddev: 0.00005370117042298989",
            "extra": "mean: 2.544268400015426 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 64.87083690915213,
            "unit": "iter/sec",
            "range": "stddev: 0.0024084063115268318",
            "extra": "mean: 15.415247400005683 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "35879c39d9a44315370b1dd402037188bf7a2454",
          "message": "perf(map): 加速浏览器地形与全球水文计算，固定 E3 裁窗推理并验证存档回滚",
          "timestamp": "2027-01-02T15:34:25+08:00",
          "tree_id": "c07382bee2927bd96defa1960f88eaffd6dd4bad",
          "url": "https://github.com/fyabc/dreamulator/commit/35879c39d9a44315370b1dd402037188bf7a2454"
        },
        "date": 1798875381338,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cube_grid.py::test_simulation_grid_160",
            "value": 3.2018148193770886,
            "unit": "iter/sec",
            "range": "stddev: 0.31939643630770875",
            "extra": "mean: 312.32287199999575 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 3.407938359828218,
            "unit": "iter/sec",
            "range": "stddev: 0.45731910551234933",
            "extra": "mean: 293.4325373333356 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 531.6886431311872,
            "unit": "iter/sec",
            "range": "stddev: 0.0000432217006543219",
            "extra": "mean: 1.880799999997862 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 97.1865334374963,
            "unit": "iter/sec",
            "range": "stddev: 0.00003384183380555184",
            "extra": "mean: 10.289491399990425 msec\nrounds: 5"
          }
        ]
      },
      {
        "commit": {
          "author": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "committer": {
            "email": "fyabc@mail.ustc.edu.cn",
            "name": "fyabc",
            "username": "fyabc"
          },
          "distinct": true,
          "id": "736196c798e0e6ac61707b4dc146c26b798437b8",
          "message": "docs(matrix): 按共享创建规则列出各端构建档位、默认精度和对照条件",
          "timestamp": "2027-01-03T03:04:57+08:00",
          "tree_id": "42f999c9de972512025a2afbe8dc1257adce7aa1",
          "url": "https://github.com/fyabc/dreamulator/commit/736196c798e0e6ac61707b4dc146c26b798437b8"
        },
        "date": 1798916852127,
        "tool": "pytest",
        "benches": [
          {
            "name": "benchmarks/micro/test_cube_grid.py::test_simulation_grid_160",
            "value": 2.897433868860729,
            "unit": "iter/sec",
            "range": "stddev: 0.3490896305445974",
            "extra": "mean: 345.13298499999934 msec\nrounds: 2"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_scalar_noise_50k",
            "value": 3.011723313701975,
            "unit": "iter/sec",
            "range": "stddev: 0.5109098961832648",
            "extra": "mean: 332.0358133333343 msec\nrounds: 3"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_noise_100k",
            "value": 508.24479793763174,
            "unit": "iter/sec",
            "range": "stddev: 0.000024063593466154976",
            "extra": "mean: 1.967555799996035 msec\nrounds: 5"
          },
          {
            "name": "benchmarks/micro/test_noise.py::test_kernel_fbm_100k_6oct",
            "value": 90.32000903053694,
            "unit": "iter/sec",
            "range": "stddev: 0.00003307508384958116",
            "extra": "mean: 11.07174380000231 msec\nrounds: 5"
          }
        ]
      }
    ]
  }
}