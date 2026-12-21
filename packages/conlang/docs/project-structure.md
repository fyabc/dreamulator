# 项目结构

```
packages/conlang/
├── pyproject.toml                 # 独立包配置（hatchling 构建）
├── README.md                      # 项目简介
├── examples/                      # 综合示例
│   └── vhaklik/                   #   瓦克里克语（Vha'Klik）完整示例
│       ├── README.md              #     示例文档（ASCIIPA、IPA、TTS、SCA）
│       ├── run_example.py         #     可运行的 Python 演示脚本
│       ├── highland_lexicon.yaml  #     高原语词汇表
│       └── lowland_rules.sca      #     音变规则（高原 → 平原方言）
├── docs/                          # 文档
│   ├── asciipa-reference.md       #   ASCIIPA 语法速查表
│   ├── asciipa-vs-xsampa.md       #   ASCIIPA 与 X-SAMPA 对比
│   ├── sca-guide.md               #   SCA 引擎开发指南
│   ├── cli.md                     #   命令行工具参考
│   ├── project-structure.md       #   项目结构（本文件）
│   ├── development.md             #   开发指南
│   ├── roadmap.md                 #   路线图
│   ├── design/                    #   设计稿
│   │   └── feature-rules.md       #     特征矩阵音变规则设计
│   └── knowledge/                 #   领域知识库
│       ├── sca.md                 #     SCA 音变理论与规则语法
│       ├── comparative-method.md  #     历史比较法
│       ├── conlang-tools.md       #     人造语言工具
│       ├── phonology-typology.md  #     音系类型学
│       ├── sound-change-library.md #    音变库
│       └── tonogenesis.md         #     声调发生
├── src/conlang/
│   ├── __init__.py                # 包入口 + 版本号
│   ├── cli.py                     # 独立 CLI 入口（Typer）
│   ├── py.typed                   # 类型标记
│   ├── phonology/                 # 语音学模块
│   │   ├── __init__.py
│   │   ├── asciipa.py             #   ASCIIPA 词法分析器 + IPA 互转
│   │   ├── charinfo.py            #   字符信息与转写辅助
│   │   ├── espeak_ng.py           #   eSpeak-NG TTS 后端
│   │   ├── ipa_table.py           #   IPA 音标映射表（~100 音素）
│   │   ├── sca.py                 #   SCA 音变引擎
│   │   ├── features.py            #   音素特征矩阵
│   │   └── xsampa.py              #   IPA → X-SAMPA 转换
│   ├── morphology/                # 形态学模块
│   │   ├── __init__.py
│   │   ├── fst.py                 #   有限状态转换器引擎
│   │   ├── affix.py               #   词缀规则工厂函数
│   │   └── harmony.py             #   元音和谐 + 辅音突变
│   ├── lexicon/                   # 词汇学模块
│   │   ├── __init__.py
│   │   ├── entry.py               #   词典条目 Pydantic 模型
│   │   ├── database.py            #   YAML 持久化数据库
│   │   └── etymology.py           #   词源追踪链
│   └── utils/                     # 通用工具
│       ├── __init__.py
│       └── logging.py             #   日志配置
└── tests/                         # 测试套件
    ├── test_asciipa.py            #   ASCIIPA tokenizer + 编解码
    ├── test_sca.py                #   SCA 引擎（含瓦克里克语集成测试）
    ├── test_morphology.py         #   FST（含环缀）+ 元音和谐
    ├── test_lexicon.py            #   词典数据库 + 词源追踪
    └── test_xsampa.py             #   X-SAMPA 转换
```

## 模块说明

### phonology（语音学）

| 文件 | 职责 |
|:---|:---|
| `asciipa.py` | ASCIIPA 正则词法分析器，将字符串拆解为不可分割的 Token；IPA ↔ ASCIIPA 双向转换 |
| `charinfo.py` | 字符信息查询与转写辅助 |
| `espeak_ng.py` | eSpeak-NG TTS 后端封装 |
| `ipa_table.py` | 完整的 IPA ↔ ASCIIPA 映射表，覆盖肺部气流辅音、非肺部气流辅音（搭嘴音、内爆音、挤喉音）、元音、附加符号 |
| `sca.py` | Token-aware SCA 引擎。支持音类定义、环境匹配（左右上下文 + 词边界 `#`）、概率规则 `[0.X]`、词频加权、多代模拟 |
| `features.py` | 音素特征矩阵数据库。支持 `[+voice]` `[manner:stop]` 式特征查询，为特征音变规则提供基础 |
| `xsampa.py` | IPA → X-SAMPA 转换。`to_xsampa()` 接受 ASCIIPA、IPA 或 X-SAMPA 输入：ASCIIPA 经 IPA 中转，X-SAMPA 原样返回 |

### morphology（形态学）

| 文件 | 职责 |
|:---|:---|
| `fst.py` | 规则式有限状态转换器，支持前缀、后缀、中缀与环缀的附着与解析 |
| `affix.py` | 词缀规则工厂函数：`suffix_rule()`、`prefix_rule()`、`circumfix_rule()`、`agglutinative_chain()` |
| `harmony.py` | 元音和谐引擎（前/后元音分类 + 后缀交替）和辅音突变引擎（凯尔特语风格） |

### lexicon（词汇学）

| 文件 | 职责 |
|:---|:---|
| `entry.py` | Pydantic 模型：`LexemeEntry`（含 POS、Register、频率、语义场）、`CognateSet` |
| `database.py` | 内存词典数据库 + YAML 持久化。支持按词性/语域/语义场/标签过滤和全文搜索 |
| `etymology.py` | 词源追踪链：音变、借用、复合、语义漂移等派生类型的记录和追溯 |

### utils（通用工具）

| 文件 | 职责 |
|:---|:---|
| `logging.py` | 包内日志配置 |
