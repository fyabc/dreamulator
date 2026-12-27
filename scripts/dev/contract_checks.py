#!/usr/bin/env python3
"""Lightweight cross-file contract checks shared by verify_contracts and tests."""

from __future__ import annotations

import json
import re
from json import JSONDecodeError
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
LOCALES = Path("frontend/src/i18n/locales")
PLURAL_SUFFIX = re.compile(r"_(zero|one|two|few|many|other)$")
_CALL_KEY = re.compile(r"(?<![\w$])((?:i18n\.)?t)\(\s*(['\"])([A-Za-z0-9_.:-]+)\2")
_CLIENT = Path("frontend/src/api/client.ts")
_STATIC_CLIENT = Path("frontend/src/api/staticClient.ts")


def _leaves(document: Any, prefix: str = "") -> dict[str, Any]:
    if isinstance(document, dict):
        result: dict[str, Any] = {}
        for key, value in document.items():
            child = f"{prefix}.{key}" if prefix else key
            result.update(_leaves(value, child))
        return result
    return {prefix: document}


def _shape(value: Any) -> Any:
    if isinstance(value, str):
        return "str"
    if isinstance(value, list):
        return ("list", len(value), tuple(_shape(item) for item in value))
    if isinstance(value, dict):
        return ("dict", tuple((key, _shape(item)) for key, item in sorted(value.items())))
    if isinstance(value, bool):
        return ("bool",)
    if isinstance(value, (int, float)):
        return ("number",)
    if value is None:
        return ("null",)
    return type(value).__name__


def _base_key(key: str) -> str:
    return PLURAL_SUFFIX.sub("", key)


def i18n_issues(root: Path = ROOT) -> list[str]:
    """Compare zh-CN and en key sets (normalising i18next plural suffixes) and leaf shapes."""
    root = root.resolve()
    issues: list[str] = []
    zh_dir = root / LOCALES / "zh-CN"
    en_dir = root / LOCALES / "en"
    names = sorted(
        {path.name for path in zh_dir.glob("*.json")}
        | {path.name for path in en_dir.glob("*.json")}
    )
    for name in names:
        zh_path, en_path = zh_dir / name, en_dir / name
        if not zh_path.is_file() or not en_path.is_file():
            issues.append(f"i18n {name}: 缺少对应的 zh-CN 或 en 文件")
            continue
        try:
            zh = _leaves(json.loads(zh_path.read_text(encoding="utf-8")))
            en = _leaves(json.loads(en_path.read_text(encoding="utf-8")))
        except JSONDecodeError as error:
            issues.append(f"i18n {name}: JSON 无法解析（{error}）")
            continue
        zh_keys: dict[str, list[Any]] = {}
        en_keys: dict[str, list[Any]] = {}
        for key, value in zh.items():
            zh_keys.setdefault(_base_key(key), []).append(value)
        for key, value in en.items():
            en_keys.setdefault(_base_key(key), []).append(value)
        for key in sorted(set(zh_keys) - set(en_keys)):
            issues.append(f"i18n {name}: zh-CN 有、en 缺少 {key}")
        for key in sorted(set(en_keys) - set(zh_keys)):
            issues.append(f"i18n {name}: en 有、zh-CN 缺少 {key}")
        for key in sorted(set(zh_keys) & set(en_keys)):
            zh_shapes = {_shape(value) for value in zh_keys[key]}
            en_shapes = {_shape(value) for value in en_keys[key]}
            if zh_shapes != en_shapes:
                issues.append(f"i18n {name}: {key} 的中英文值结构不一致")
    return issues


def literal_i18n_issues(root: Path = ROOT) -> list[str]:
    """Check literal t('...') / i18n.t('...') keys in frontend source against the locale leaves."""
    root = root.resolve()
    locale_dir = root / LOCALES / "zh-CN"
    exact: dict[str, set[str]] = {}
    all_paths: set[str] = set()
    for path in sorted(locale_dir.glob("*.json")):
        try:
            leaves = _leaves(json.loads(path.read_text(encoding="utf-8")))
        except JSONDecodeError:
            continue
        namespace = path.stem
        exact[namespace] = {_base_key(key) for key in leaves}
        all_paths.update(exact[namespace])
    issues: list[str] = []
    source_root = root / "frontend/src"
    for path in sorted(source_root.rglob("*")):
        if path.suffix not in {".ts", ".tsx"} or not path.is_file():
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            continue
        relative = path.relative_to(root).as_posix()
        for line_no, line in enumerate(text.splitlines(), start=1):
            for match in _CALL_KEY.finditer(line):
                key = match.group(3)
                if not key or "${" in key or key.endswith(".") or key.startswith("."):
                    continue
                if ":" in key:
                    namespace, leaf = key.split(":", 1)
                    if namespace not in exact:
                        issues.append(f"{relative}:{line_no}: i18n 命名空间不存在 {namespace}")
                    elif _base_key(leaf) not in exact[namespace]:
                        issues.append(f"{relative}:{line_no}: i18n key 不存在 {key}")
                    continue
                base = _base_key(key)
                if base in all_paths or any(item.endswith(f".{base}") for item in all_paths):
                    continue
                issues.append(f"{relative}:{line_no}: i18n key 不存在 {key}")
    return issues


def parameter_registry_issues(root: Path = ROOT) -> list[str]:
    """Validate the shared parameter registry has bilingual labels/help in map.json."""
    root = root.resolve()
    issues: list[str] = []
    registry_path = root / "src/dreamulator/parameter_registry.json"
    try:
        registry = json.loads(registry_path.read_text(encoding="utf-8"))
    except (FileNotFoundError, JSONDecodeError) as error:
        return [f"parameter_registry.json 无法读取（{error}）"]
    parameters = registry.get("parameters", [])
    if not isinstance(parameters, list) or not parameters:
        return ["parameter_registry.json 没有 parameters"]
    creation = registry.get("creation_only", [])
    if not isinstance(creation, list):
        return ["parameter_registry.json 的 creation_only 应为数组"]
    parameters = [*parameters, *creation]
    for locale in ("zh-CN", "en"):
        map_path = root / LOCALES / locale / "map.json"
        try:
            document = json.loads(map_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, JSONDecodeError) as error:
            issues.append(f"i18n map.json [{locale}] 无法读取（{error}）")
            continue
        for parameter in parameters:
            parameter_id = parameter.get("id") if isinstance(parameter, dict) else None
            if not isinstance(parameter_id, str):
                issues.append("parameter_registry.json 存在缺少 id 的参数")
                continue
            for field in ("label", "help"):
                node: Any = document
                for part in ("parameterLab", "params", *parameter_id.split("."), field):
                    node = node.get(part) if isinstance(node, dict) else None
                if not isinstance(node, str) or not node.strip() or "parameterLab" in node:
                    issues.append(f"参数词条缺失或非法：{locale} {parameter_id}.{field}")
    return issues


def static_client_issues(root: Path = ROOT) -> list[str]:
    """Ensure every staticApi method called by client.ts is defined in staticClient.ts."""
    root = root.resolve()
    client_path, static_path = root / _CLIENT, root / _STATIC_CLIENT
    if not client_path.is_file() or not static_path.is_file():
        return ["client.ts 或 staticClient.ts 缺失"]
    client_ts = client_path.read_text(encoding="utf-8")
    static_ts = static_path.read_text(encoding="utf-8")
    delegated = set(re.findall(r"staticApi\.(\w+)", client_ts))
    method = re.compile(r"^  (?:async )?(\w+)(?:\(|:\s*(?:async )?(?:\(|\w+,\s*$))", re.M)
    defined = set(method.findall(static_ts))
    missing = sorted(delegated - defined)
    if not missing:
        return []
    return [f"client.ts 委托的静态方法未在 staticClient.ts 定义：{', '.join(missing)}"]
