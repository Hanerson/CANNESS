#!/usr/bin/env python3
"""Real CANNESS evaluation runner (build contract v1).

What it does for one package:

  1. finds ``<inbox>/<generation>/manifest.json`` (or one generation named by
     ``--generation``);
  2. runs the package's own ``build.sh`` (the last stdout line is the
     executable path) — a missing script is a ``compile_fail``, never guessed;
  3. runs the package's own ``run_once.sh`` and reads its
     ``CANNESS_RESULT {...}`` line for maxAbsErr / maxRelErr / badCount and
     an optional ``CANNESS_TILING_REPORT {...}`` line for kernel diagnostics;
  4. profiles the executable with the host's real ``msprof`` for ``--runs``
     iterations, pre-creating the output directory and reading the CSV under
     ``mindstudio_profiler_output/``;
  5. writes ``<outbox>/<generation>/results.json`` with
     ``analysis.source = "msprof"`` and a ``runRecord`` trace.

Hard rules:

  * ``kernelTimeUs`` is the average ``Task Duration(us)`` from the msprof CSV.
    The manifest's ``performanceTargetUs`` is never written into it, and a
    missing CSV is an ``error`` — never a ``pass``.
  * The NPU is shared with other jobs: ``run_once.sh`` and ``msprof`` run under
    ``flock`` on the configured lock file (default ``/tmp/canness/davinci7.lock``)
    and with ``ASCEND_VISIBLE_DEVICES`` set (default ``7``).
  * ``set_env.sh`` is sourced, but its library order is left untouched: do not
    prepend CANN's ``lib64`` or ``npu-smi`` breaks with an undefined symbol.

Exit status is 0 when every requested generation produced a results.json,
1 when at least one generation could not even be attempted. A report with
``status: "compile_fail"`` / ``"accuracy_fail"`` / ``"perf_fail"`` / ``"error"``
is still a successfully written report and exits 0.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import math
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

SYSTEM_SET_ENV = '/usr/local/Ascend/ascend-toolkit/set_env.sh'
DEFAULT_LOCK = '/tmp/canness/davinci7.lock'
DEFAULT_DEVICE = '7'
DEFAULT_RUNS = 20
DEFAULT_MAX_ABS_ERR = 1e-3
CONTRACT_ERROR = 'package does not implement build contract v1'
LOG_LIMIT = 20000
TILING_REPORT_LIMIT = 16 * 1024
MAX_LAUNCH_BLOCKS = 128
MAX_SAFE_INTEGER = (1 << 53) - 1
CSV_DIR = 'mindstudio_profiler_output'
KERNEL_ENTRY = 'canness_kernel'
# The CANNBench export renames the entry for each of these exact variants.
EXPORTED_KERNEL_ENTRIES = {f'{KERNEL_ENTRY}_{variant}' for variant in
                           ('default', 'float32', 'float16', 'bfloat16', 'int32', 'int64')}
DEVICE_UNAVAILABLE = re.compile(r'no visible (?:npu )?devices?|\b(?:npu )?device (?:is )?busy\b|no npu devices? (?:found|available)', re.I)
RUN_FAILURE_SIGNAL = re.compile(
    r'CANNESS_ERROR|vector core exception|aivec error|aicore exception|GM address accessed by scalar exceeds', re.I,
)
PROFILE_APPLICATION_FAILURE = re.compile(
    r'\b(?:application|process)\b[^\n]*(?:failed|exited (?:with (?:code )?)?[1-9]|abnormal)|\bsegmentation fault\b', re.I,
)
PROFILE_TOOL_FAILURE = re.compile(
    r'\b(?:failed to (?:initialize|start) (?:the )?(?:profiling|profiler|collector)\b|'
    r'profil(?:ing|er) (?:initialization|export) failed\b)|^flock: cannot open lock file', re.I | re.M,
)
# The published Ascend 910 memory hierarchy lists GM->UB at 1.2 TB/s.
# This is for the original 910, not 910B. Unknown chips stay null until an
# authoritative chip-specific bandwidth is available.
# https://edu.hicomputing.huawei.com/cloud_resource/edu_public/courseReviewAttachment/1754290511519-Low_Bit_NPUs_and_CPUs_for_HPL_MxP--%E8%8E%B7%E5%A5%96%E8%AE%BA%E6%96%87%EF%BC%88%E8%96%9B%E4%BC%9F%E8%AF%9A%EF%BC%89.pdf
PEAK_BW_GBPS = {'Ascend910': 1200.0}


def truncate(text: str, limit: int = LOG_LIMIT) -> str:
    if len(text) <= limit:
        return text
    return text[-limit:]


def first_line(text: str) -> str:
    for line in text.splitlines():
        line = line.strip()
        if line:
            return line
    return ''


def last_nonempty_line(text: str) -> str:
    for line in reversed(text.splitlines()):
        line = line.strip()
        if line:
            return line
    return ''


def load_json(path: Path) -> dict:
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError(f'{path} is not a JSON object')
    return data


def number(value) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        try:
            result = float(value)
        except OverflowError:
            return None
        return result if math.isfinite(result) else None
    if isinstance(value, str):
        try:
            result = float(value.strip())
            return result if math.isfinite(result) else None
        except ValueError:
            return None
    return None


def correctness_threshold(manifest: dict, config: dict) -> float:
    """Read the absolute-error budget from the package, never invent one."""
    for source in (config, manifest):
        for key in ('maxAbsErr', 'max_abs_err', 'maxAbsError'):
            value = number(source.get(key))
            if value is not None and value >= 0:
                return value
        tolerance = source.get('tolerance')
        if isinstance(tolerance, dict):
            for key in ('maxAbsErr', 'max_abs_err', 'maxAbsError'):
                value = number(tolerance.get(key))
                if value is not None and value >= 0:
                    return value
    return DEFAULT_MAX_ABS_ERR


def run_params(manifest: dict, config: dict) -> dict:
    params: dict = {}
    for source in (config.get('params'), manifest.get('params')):
        if isinstance(source, dict):
            params.update(source)
    for key in ('blockDim', 'block_dim', 'tileSize', 'tile_size', 'approximation', 'approxType', 'approx'):
        for source in (config, manifest):
            if key in source and key not in params:
                params[key] = source[key]
    for key in ('launch', 'requestedLaunch', 'tiling', 'kernelBudget', 'failureKind'):
        params.pop(key, None)
    launch = launch_fields(config.get('launch'))
    for key, aliases in {'block_dim': ('blockDim', 'block_dim'),
                         'tile_length': ('tileSize', 'tile_size')}.items():
        if key not in launch:
            for source in (config, config.get('params'), manifest, manifest.get('params')):
                if isinstance(source, dict):
                    value = next((source[name] for name in aliases if count(source.get(name), minimum=1)), None)
                    if value is not None:
                        launch[key] = value
                        break
    if launch:
        params['launch'] = launch
    requested = launch_fields(config.get('requestedLaunch'))
    if requested:
        params['requestedLaunch'] = requested
    return params


def count(value, minimum: int = 0) -> bool:
    return type(value) is int and minimum <= value <= MAX_SAFE_INTEGER


def launch_fields(raw) -> dict:
    if not isinstance(raw, dict):
        return {}
    return {key: raw[key] for key, minimum in (('block_dim', 1), ('tile_length', 1), ('workspace_bytes', 0))
            if count(raw.get(key), minimum)}


def tensor_bytes(manifest: dict) -> int | None:
    tensors = manifest.get('tensorSpecs')
    if not isinstance(tensors, dict):
        return None
    sizes = {'float16': 2, 'fp16': 2, 'half': 2, 'bfloat16': 2, 'bf16': 2,
             'float32': 4, 'fp32': 4, 'float': 4, 'int32': 4, 'i32': 4,
             'int64': 8, 'i64': 8}
    total = 0
    for kind in ('inputs', 'outputs'):
        group = tensors.get(kind)
        if not isinstance(group, list):
            return None
        for tensor in group:
            if not isinstance(tensor, dict) or not isinstance(tensor.get('shape'), list):
                return None
            size = sizes.get(str(tensor.get('dtype', '')).lower())
            if size is None:
                return None
            elements = 1
            for dim in tensor['shape']:
                if not str(dim).isdigit() or int(dim) <= 0:
                    return None
                elements *= int(dim)
            total += elements * size
    return total


def read_version_file(path: Path) -> str | None:
    try:
        for line in path.read_text(encoding='utf-8', errors='replace').splitlines():
            name, _, value = line.partition('=')
            if name.strip().lower() in ('version', 'cann_version') and value.strip():
                return value.strip()
    except OSError:
        pass
    return None


def compiler_version(compiler: str, env_prefix: str, bash_exe: str,
                     deadline: float | None = None) -> str | None:
    argv = [bash_path(compiler), '--version']
    try:
        done = run_command(argv, env_prefix, remaining_timeout(argv, 15, deadline), bash_exe=bash_exe)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return (first_line(done.stdout) or first_line(done.stderr) or None) if done.returncode == 0 else None


def bash_path(value) -> str:
    """Forward slashes for bash arguments; Windows dev boxes cannot pass `C:\\`."""
    return str(value).replace('\\', '/') if os.name == 'nt' else str(value)


def local_path(text: str) -> Path:
    """Turn ``/c/Users/...`` from Git Bash back into ``C:/Users/...`` for Python I/O."""
    if os.name == 'nt':
        match = re.match(r'^/([A-Za-z])/(.*)$', text)
        if match:
            return Path(f'{match.group(1).upper()}:/{match.group(2)}')
        if text == '/tmp' or text.startswith('/tmp/'):
            return Path(tempfile.gettempdir()) / text[len('/tmp/'):]
    return Path(text)


def discover_set_env(explicit: str, home: Path | None = None,
                     toolkit_home: str | None = None) -> tuple[str | None, list[str]]:
    """Choose an existing CANN environment script and retain the search trace."""
    home = home or Path.home()
    toolkit_home = toolkit_home if toolkit_home is not None else os.environ.get('ASCEND_TOOLKIT_HOME', '')
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit).expanduser())
    if toolkit_home:
        candidates.append(Path(toolkit_home).expanduser() / 'set_env.sh')
    candidates.append(home / 'Ascend' / 'ascend-toolkit' / 'set_env.sh')
    versioned = list((home / 'Ascend').glob('cann-*/set_env.sh'))
    def version_key(path: Path) -> tuple[int, ...]:
        return tuple(int(part) for part in re.findall(r'\d+', path.parent.name))
    candidates.extend(sorted(versioned, key=version_key, reverse=True))
    candidates.append(Path(SYSTEM_SET_ENV))
    ascend_home = os.environ.get('ASCEND_HOME_PATH', '')
    if ascend_home:
        candidates.append(Path(ascend_home).expanduser() / 'set_env.sh')
    candidates.extend(Path(path) for path in (
        '/home/developer/Ascend/ascend-toolkit/set_env.sh',
        '/usr/local/Ascend/ascend-toolkit/latest/set_env.sh',
        '/opt/Ascend/ascend-toolkit/set_env.sh',
    ))
    searched: list[str] = []
    for path in candidates:
        name = str(path)
        if name in searched:
            continue
        searched.append(name)
        if path.is_file():
            return name, searched
    searched.insert(searched.index(str(Path(SYSTEM_SET_ENV))), str(home / 'Ascend' / 'cann-*' / 'set_env.sh'))
    return None, searched


def shell_env_prefix(set_env: str | None, device: str) -> str:
    prefix = ''
    if set_env:
        prefix += f'source {shlex.quote(bash_path(set_env))}; '
    prefix += f'export ASCEND_VISIBLE_DEVICES={shlex.quote(device)}; '
    return prefix


def resolve_device_settings(device: str | None = None, lock: str | None = None) -> tuple[str, str]:
    if device is None:
        device = os.environ.get('CANNESS_ASCEND_VISIBLE_DEVICES', DEFAULT_DEVICE)
    if lock is None:
        device_id = (device.lstrip('0') or '0') if re.fullmatch(r'[0-9]+', device) else None
        default_lock = f'/tmp/canness/davinci{device_id}.lock' if device_id is not None else DEFAULT_LOCK
        lock = os.environ.get('CANNESS_DAVINCI_LOCK', default_lock)
    return device, lock


def remaining_timeout(argv: list[str], timeout: float, deadline: float | None) -> float:
    if deadline is None:
        return timeout
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise subprocess.TimeoutExpired(argv, 0)
    return min(timeout, remaining)


def run_command(
    argv: list[str],
    env_prefix: str,
    timeout: float,
    cwd: Path | None = None,
    lock: str = '',
    bash_exe: str = 'bash',
) -> subprocess.CompletedProcess:
    inner = ' '.join(shlex.quote(part) for part in argv)
    if lock and shutil.which('flock'):
        command = f'{env_prefix}exec flock {shlex.quote(lock)} -c {shlex.quote(inner)}'
    else:
        command = f'{env_prefix}exec {inner}'
    return subprocess.run(
        [bash_exe, '-c', command],
        cwd=str(cwd) if cwd is not None else None,
        capture_output=True,
        encoding='utf-8',
        errors='replace',
        timeout=timeout,
    )


def inspect_environment(args: argparse.Namespace, deadline: float | None = None) -> dict:
    """Inspect the environment selected for evaluation without running the package."""
    selected, searched = discover_set_env(args.set_env)
    issues = []
    if args.set_env and not Path(args.set_env).expanduser().is_file():
        issues.append(f'configured set_env.sh does not exist: {args.set_env}')
    prefix = shell_env_prefix(selected, args.device)
    try:
        command = (prefix + 'printf "%s\\n%s\\n%s\\n%s\\n" '
                   '"${ASCEND_TOOLKIT_HOME:-${ASCEND_HOME_PATH:-}}" '
                   '"$(command -v "${CANNESS_BISHENG:-bisheng}")" "$(command -v "$1")" "${SOC_VERSION:-}"')
        argv = [args.bash, '-c', command, 'canness', args.msprof]
        inspected = subprocess.run(
            argv, capture_output=True, encoding='utf-8', errors='replace',
            timeout=remaining_timeout(argv, 10, deadline),
        )
        if inspected.returncode != 0:
            raise ValueError(first_line(inspected.stderr) or f'exit {inspected.returncode}')
        toolkit, compiler, profiler, soc_env = inspected.stdout.splitlines()[-4:]
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        toolkit, compiler, profiler, soc_env = '', '', '', ''
        issues.append(f'CANN inspection failed: {error}')
    if not compiler:
        issues.append('bisheng is missing from the selected environment')
    if not profiler:
        issues.append('msprof is missing from the selected environment')
    home = local_path(toolkit) if toolkit else None
    legacy_version = read_version_file(home / 'version.cfg') if home else None
    cann_version = (read_version_file(home / 'compiler' / 'version.info') or legacy_version) if home else None
    banner = compiler_version(compiler, prefix, args.bash, deadline) if compiler else None
    return {
        'ready': not issues,
        'toolchain': (f'CANN {legacy_version}' if legacy_version else
                      banner or (f'CANN {cann_version}' if cann_version else 'CANN (version unknown)')),
        'cannVersion': cann_version,
        'compilerVersion': banner,
        'toolkitHome': toolkit or None,
        'socVersionEnv': soc_env or None,
        'setEnv': selected,
        'searchedEnv': searched,
        'compiler': compiler or None,
        'msprof': profiler or None,
        'issues': issues,
    }


def preflight(args: argparse.Namespace) -> int:
    facts = inspect_environment(args)
    if os.name == 'posix':
        facts['runtime'] = 'container' if any(Path(marker).is_file() for marker in ('/.dockerenv', '/run/.containerenv')) else 'unknown'
    else:
        facts['runtime'] = 'unknown'
    detected_soc = detect_soc(args, facts['setEnv'])
    facts['detectedSoc'] = detected_soc
    soc_env = facts['socVersionEnv']
    if soc_env and detected_soc and normalized_soc(soc_env) != normalized_soc(detected_soc):
        facts['issues'].append(f'SOC_VERSION={soc_env} differs from npu-smi chip {detected_soc}')
    print(json.dumps(facts))
    return 0


def normalized_soc(name: str) -> str:
    return re.sub(r'^ascend\s*', '', name.strip().lower())


def detect_soc(args: argparse.Namespace, set_env: str | None) -> str | None:
    if not re.fullmatch(r'[0-9]+', args.device):
        return None
    prefix = shell_env_prefix(set_env, args.device)
    product = r'(?:Ascend[ \t]*)?(910(?:B[0-9A-Z]*|_[0-9]{4})?|950[0-9A-Z_]*)'

    def npu_smi(*options: str) -> str:
        try:
            inspected = run_command(['npu-smi', 'info', *options], prefix, 5, bash_exe=args.bash)
        except (OSError, subprocess.TimeoutExpired):
            return ''
        return (inspected.stdout or '') if inspected.returncode == 0 else ''

    board = npu_smi('-t', 'board', '-i', args.device)
    names = set(re.findall(rf'^[ \t]*(?:Chip Name|SoC Version|NPU Name)[ \t]*:[ \t]*{product}[ \t]*$',
                           board.upper(), re.MULTILINE | re.IGNORECASE))
    # Board output can split a CANN SoC name across its Chip Name and NPU Name fields.
    suffixes = re.findall(r'^[ \t]*NPU NAME[ \t]*:[ \t]*([0-9]{4})[ \t]*$', board.upper(), re.MULTILINE)
    if len(names) == 1:
        name = next(iter(names))
        return 'Ascend' + (f'{name}_{suffixes[0]}' if len(suffixes) == 1 and '_' not in name else name)
    device_id = args.device.lstrip('0') or '0'
    summary = npu_smi().upper()
    names = set(re.findall(rf'^\|[ \t]*{device_id}[ \t]+{product}[ \t]*\|',
                           summary, re.MULTILINE | re.IGNORECASE))
    names = {'Ascend' + name for name in names}
    return next(iter(names)) if len(names) == 1 else None


def parse_canness_result(stdout: str) -> dict | None:
    for line in reversed(stdout.splitlines()):
        line = line.strip()
        if not line.startswith('CANNESS_RESULT '):
            continue
        try:
            data = json.loads(line[len('CANNESS_RESULT '):])
        except json.JSONDecodeError:
            return None
        return data if isinstance(data, dict) else None
    return None


def unique_object(pairs: list[tuple]) -> dict:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError('duplicate JSON key')
    return obj


def parse_kernel_budget(raw, configured_blocks: int | None) -> dict | None:
    if not isinstance(raw, dict) or raw.keys() != {'elementBasis', 'blocks'}:
        return None
    basis = raw['elementBasis']
    blocks = raw['blocks']
    if (not isinstance(basis, str) or not 1 <= len(basis) <= 96 or not basis.isprintable()
            or not basis.strip() or not isinstance(blocks, list) or not 1 <= len(blocks) <= MAX_LAUNCH_BLOCKS
            or (configured_blocks is not None and len(blocks) != configured_blocks)):
        return None
    metrics = ('level2Calls', 'elements', 'callElements')
    for block in blocks:
        if (not isinstance(block, dict) or block.keys() != {'blockIndex', *metrics}
                or not all(count(value) for value in block.values())
                or (block['level2Calls'] == 0 and block['callElements'] != 0)):
            return None
    blocks = sorted(blocks, key=lambda block: block['blockIndex'])
    if any(index != block['blockIndex'] for index, block in enumerate(blocks)):
        return None
    totals = {key: sum(block[key] for block in blocks) for key in metrics}
    if not all(count(value) for value in totals.values()):
        return None
    calls = totals['level2Calls']
    elements = totals['elements']
    return {
        'source': 'correctness-stdout', 'elementBasis': basis.strip(), 'blocks': blocks, **totals,
        'perElementCalls': calls / elements if elements else None,
        'averageElementsPerCall': totals['callElements'] / calls if calls else None,
    }


def parse_tiling_report(stdout: str, configured_blocks: int | None) -> dict | None:
    prefix = 'CANNESS_TILING_REPORT '
    payload = None
    for line in io.StringIO(stdout):
        if not line.startswith(prefix):
            continue
        if payload is not None or len(line) > TILING_REPORT_LIMIT:
            return None
        payload = line[len(prefix):]
        if len(payload.encode('utf-8', 'replace')) > TILING_REPORT_LIMIT:
            return None
    if payload is None:
        return None
    try:
        raw = json.loads(payload, object_pairs_hook=unique_object)
    except (ValueError, RecursionError):
        return None
    if not isinstance(raw, dict) or not raw or raw.keys() - {'geometry', 'kernelBudget'}:
        return None
    result = {}
    if 'geometry' in raw:
        geometry = raw['geometry']
        if not isinstance(geometry, dict) or not 1 <= len(geometry) <= 32:
            return None
        for key, value in geometry.items():
            if (not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,47}', key)
                    or type(value) not in (int, float)
                    or not -MAX_SAFE_INTEGER <= value <= MAX_SAFE_INTEGER):
                return None
        result['tiling'] = geometry
    if 'kernelBudget' in raw:
        budget = parse_kernel_budget(raw['kernelBudget'], configured_blocks)
        if budget is None:
            return None
        result['kernelBudget'] = budget
    return result


def normalized_header(value: str) -> str:
    return re.sub(r'[^a-z0-9]', '', value.lower())


COLUMNS = {
    'duration': ('taskdurationus', 'taskduration'),
    'wait': ('taskwaittimeus', 'taskwaittime'),
    'blockDim': ('blockdim',),
    'opName': ('opname',),
    'opType': ('optype',),
    'taskType': ('tasktype',),
    'aicore': ('aicoretimeus', 'aicoretime'),
    'mac': ('aicmacratio',),
    'mte2': ('aicmte2ratio',),
    'scalar': ('aicscalarratio',),
    'cube': ('cubeutilization',),
    'aivMte2': ('aivmte2ratio',),
    'aivScalar': ('aivscalarratio',),
}

# op_statistic has no per-run rows; its aggregate columns are named Avg/Min/Max.
AVG_COLUMNS = (
    'avg',
    'avgtimeus',
    'avgtaskdurationus',
    'averagetimeus',
    'averagetaskdurationus',
    'avgdurationus',
)


def column_map(fieldnames: list[str]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    normalized = {normalized_header(name): name for name in fieldnames if name}
    for target, aliases in COLUMNS.items():
        for alias in aliases:
            if alias in normalized:
                mapping[target] = normalized[alias]
                break
    return mapping


def row_value(row: dict, mapping: dict, key: str):
    column = mapping.get(key)
    return None if column is None else row.get(column)


def row_matches(row: dict, mapping: dict, operator_names: set[str]) -> bool:
    return any(row_value(row, mapping, key) in operator_names for key in ('opName', 'opType'))


def read_csv_rows(path: Path) -> tuple[list[dict], dict[str, str]]:
    try:
        with path.open('r', encoding='utf-8-sig', newline='') as handle:
            reader = csv.DictReader(handle)
            if reader.fieldnames is None:
                return [], {}
            return list(reader), column_map(list(reader.fieldnames))
    except (OSError, csv.Error, UnicodeDecodeError):
        return [], {}


def summary_durations(parsed: list[tuple[list[dict], dict[str, str]]],
                      operator_names: set[str]) -> tuple[list[float], list[dict], dict[str, str]]:
    """Per-run rows: every positive Task Duration(us) of a matching operator."""
    durations: list[float] = []
    rows: list[dict] = []
    mapping: dict[str, str] = {}
    for file_rows, candidate in parsed:
        if 'duration' not in candidate:
            continue
        for row in file_rows:
            if not row_matches(row, candidate, operator_names):
                continue
            value = number(row_value(row, candidate, 'duration'))
            if value is not None and value > 0:
                durations.append(value)
                rows.append(row)
        if durations and not mapping:
            mapping = candidate
    return durations, rows, mapping


def statistic_durations(parsed: list[tuple[list[dict], dict[str, str]]],
                        operator_names: set[str]) -> tuple[list[float], list[dict], dict[str, str]]:
    """Aggregate rows: only the Avg column, never Min/Max, never summed."""
    durations: list[float] = []
    rows: list[dict] = []
    mapping: dict[str, str] = {}
    for file_rows, candidate in parsed:
        if not file_rows:
            continue
        normalized = {normalized_header(name): name for name in file_rows[0] if name}
        average_column = next((normalized[alias] for alias in AVG_COLUMNS if alias in normalized), None)
        column = average_column or candidate.get('duration')
        if column is None:
            continue
        for row in file_rows:
            if not row_matches(row, candidate, operator_names):
                continue
            value = number(row.get(column))
            if value is not None and value > 0:
                durations.append(value)
                rows.append(row)
        if durations and not mapping:
            mapping = candidate
    return durations, rows, mapping


def build_profile(
    durations: list[float],
    rows: list[dict],
    mapping: dict[str, str],
    operator_name: str,
    source_label: str,
) -> dict:
    mean = sum(durations) / len(durations)
    first = rows[0]

    def average_ratio(key: str) -> float | None:
        """Mean of one aic-metrics column across the rows, ignoring empties."""
        values = [v for v in (number(row_value(row, mapping, key)) for row in rows) if v is not None]
        return sum(values) / len(values) if values else None

    aic = {key: average_ratio(key) for key in ('mac', 'mte2', 'scalar')}
    aiv_mte2 = average_ratio('aivMte2')
    aiv_scalar = average_ratio('aivScalar')
    vector_task = 'VECTOR' in str(row_value(first, mapping, 'taskType') or '').upper()
    # CANN 9.0 can label an AIV-only kernel AI_CORE. Positive AIV counters
    # with no positive AIC counters identify that case without guessing from zeros.
    aiv_only = not any((value or 0) > 0 for value in aic.values()) and (
        (aiv_mte2 or 0) > 0 or (aiv_scalar or 0) > 0
    )
    ratios = {
        'mac': None,
        'mte2': aiv_mte2 if aiv_mte2 is not None else aic['mte2'],
        'scalar': aiv_scalar if aiv_scalar is not None else aic['scalar'],
    } if vector_task or aiv_only else aic
    # Columns that exist but are filled with 0 mean the metrics were not
    # collected for this run (CANN 9.0.0 only writes them with the matching
    # --aic-metrics level). Treating those zeros as data made every AIV kernel
    # look cube-bound, because max() over three equal zeros picks the first key.
    collected = {key: value for key, value in ratios.items() if value is not None and value > 0}
    if collected:
        bottleneck = max(collected, key=lambda key: collected[key])
        bottleneck = {'mac': 'cube', 'mte2': 'memory', 'scalar': 'scalar'}[bottleneck]
    else:
        bottleneck = 'unknown'
    op = {
        'opName': str(row_value(first, mapping, 'opName') or operator_name),
        'opType': str(row_value(first, mapping, 'opType') or ''),
        'taskType': str(row_value(first, mapping, 'taskType') or ''),
        'taskDurationUs': mean,
        'taskWaitTimeUs': number(row_value(first, mapping, 'wait')),
        'blockDim': number(row_value(first, mapping, 'blockDim')),
        'aicoreTimeUs': number(row_value(first, mapping, 'aicore')),
        'aicMacRatio': ratios['mac'],
        'aicMte2Ratio': ratios['mte2'],
        'aicScalarRatio': ratios['scalar'],
        'cubeUtilizationPct': number(row_value(first, mapping, 'cube')),
    }
    missing = '' if collected else ' aic-metrics were not collected for this run (all aic_* ratios are zero); no bottleneck can be named.'
    summary = (
        f'msprof {source_label}: Task Duration avg {mean:.3f}us '
        f'(min {min(durations):.3f}us, max {max(durations):.3f}us) over {len(durations)} rows; '
        f'aic_mac_ratio {op["aicMacRatio"]}, aic_mte2_ratio {op["aicMte2Ratio"]}, '
        f'aic_scalar_ratio {op["aicScalarRatio"]}.'
        f'{missing}'
    )
    if len(durations) < 10:
        summary += ' low_sample_count: fewer than 10 task-duration rows.'
    if not collected:
        for key in ('aicMacRatio', 'aicMte2Ratio', 'aicScalarRatio'):
            op[key] = None
    if op['aicoreTimeUs'] == 0:
        op['aicoreTimeUs'] = None
    return {'bottleneck': bottleneck, 'summary': summary, 'op': op,
            'notCollected': [key for key, value in op.items() if value is None or value == '']}


def enrich_launch_metadata(profile: dict, package: Path, params: dict) -> None:
    """Keep measured labels separate from explicit package launch metadata."""
    op = profile['op']
    block_dim = number(op.get('blockDim'))
    if block_dim is not None and block_dim.is_integer() and block_dim > 0:
        op['blockDimSource'] = 'msprof'
    else:
        configured = number(params.get('launch', {}).get('block_dim', params.get('blockDim', params.get('block_dim'))))
        valid = configured is not None and configured.is_integer() and configured > 0
        op['blockDim'] = int(configured) if valid else None
        op['blockDimSource'] = 'launch-config' if valid else None

    op['kernelTaskType'] = None
    op['kernelTaskTypeSource'] = None
    source_path = package / 'op_kernel' / 'kernel.cpp'
    try:
        source = source_path.read_text(encoding='utf-8', errors='replace')
        # Declarations inside comments or strings are documentation, not evidence.
        source = re.sub(r'/\*.*?\*/|//[^\n]*|"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'', '', source, flags=re.DOTALL)
        declarations = set(re.findall(
            r'\bKERNEL_TASK_TYPE_DEFAULT\s*\(\s*(KERNEL_TYPE_[A-Z0-9_]+)\s*\)', source))
        task_types = {'KERNEL_TYPE_AIV_ONLY': 'AIV', 'KERNEL_TYPE_AIC_ONLY': 'AIC'}
        if len(declarations) == 1:
            declaration = next(iter(declarations))
            if declaration in task_types:
                op['kernelTaskType'] = task_types[declaration]
                op['kernelTaskTypeSource'] = f'op_kernel/kernel.cpp:KERNEL_TASK_TYPE_DEFAULT({declaration})'
    except OSError:
        pass
    profile['notCollected'] = [key for key, value in op.items() if value is None or value == '']


def profile_from_csv(outdir: Path, operator_name: str,
                     warmup: int = 0) -> tuple[dict | None, str]:
    """Return (profile, error).

    ``kernelTimeUs`` is the arithmetic mean of matching ``Task Duration(us)``
    rows in ``op_summary``. Use the ``Avg`` column of matching ``op_statistic``
    rows only if the summary has no usable matches.

    The msprof export layout is version dependent: newer toolchains put
    ``mindstudio_profiler_output/`` directly under ``--output``, while CANN 9.0.0
    nests it under ``PROF_<timestamp>/``. Search the whole ``--output`` tree so
    both layouts resolve instead of reporting "no CSV" for a real profile.
    """
    root = outdir / CSV_DIR
    if root.is_dir():
        paths = sorted(root.rglob('*.csv'))
    else:
        paths = sorted(outdir.rglob('*.csv'))
    if not paths:
        return None, f'no CSV under {outdir} (no {CSV_DIR}/ and no *.csv anywhere below it)'
    summary_rows = [read_csv_rows(path) for path in paths if 'op_summary' in path.name.lower()]
    statistic_rows = [read_csv_rows(path) for path in paths if 'op_statistic' in path.name.lower()]
    operator_names = ({operator_name, KERNEL_ENTRY} | EXPORTED_KERNEL_ENTRIES) - {''}
    statistic_evidence = [row for rows, mapping in statistic_rows for row in rows
                          if row_matches(row, mapping, operator_names)]

    # Record where the CSVs actually landed: the profiler output sits either
    # directly under --output or nested under PROF_<timestamp>/, and the report
    # is the only place a caller can learn the real path (CAN-109).
    csv_dir = paths[0].parent if len({path.parent for path in paths}) == 1 else root
    durations, rows, mapping = summary_durations(summary_rows, operator_names)
    if durations:
        excluded = min(warmup, max(0, len(durations) - 1))
        profile = build_profile(durations[excluded:], rows[excluded:], mapping,
                                operator_name, 'op_summary')
        profile['csvDir'] = str(csv_dir)
        if excluded:
            profile['summary'] += f' Excluded {excluded} warmup rows.'
        profile['opStatistic'] = statistic_evidence
        return profile, ''

    durations, rows, mapping = statistic_durations(statistic_rows, operator_names)
    if durations:
        profile = build_profile(durations, rows, mapping, operator_name, 'op_statistic (Avg Time)')
        profile['csvDir'] = str(csv_dir)
        profile['opStatistic'] = statistic_evidence
        return profile, ''

    searched = ', '.join(path.name for path in paths)
    observed = sorted({value for rows, mapping in summary_rows + statistic_rows for row in rows
                       for key in ('opName', 'opType') if (value := row_value(row, mapping, key))})
    return None, (f'no Task Duration rows matching {", ".join(sorted(operator_names))} in {CSV_DIR}/; '
                  f'Op Name/Op Type seen: {", ".join(observed) or "none"} (searched {root}: {searched})')


def profile_executable(
    executable: Path,
    package: Path,
    args: argparse.Namespace,
    env_prefix: str,
    operator_name: str,
    runs: int,
    deadline: float | None = None,
) -> tuple[dict | None, str, str, str | None]:
    """Return the profile, diagnostic, command log and any infrastructure failure kind."""
    outdir = package / f'.msprof-{uuid.uuid4().hex}'
    msprof = args.msprof or shutil.which('msprof') or 'msprof'
    argv = [bash_path(msprof), f'--application={bash_path(executable)} {runs}',
            f'--output={bash_path(outdir)}', '--aic-metrics=PipeUtilization']
    try:
        outdir.mkdir(parents=True, exist_ok=True)
        done = run_command(argv, env_prefix, remaining_timeout(argv, args.msprof_timeout, deadline),
                           cwd=package, lock=args.lock, bash_exe=args.bash)
    except OSError as error:
        return None, f'could not start msprof: {error}', '', 'infrastructure'
    output = (done.stdout or '') + '\n' + (done.stderr or '')
    log = truncate(output)
    candidate_failure = next((line for line in output.splitlines()
                              if not DEVICE_UNAVAILABLE.search(line)
                              and (RUN_FAILURE_SIGNAL.search(line) or PROFILE_APPLICATION_FAILURE.search(line))), None)
    kind = None
    if not candidate_failure and DEVICE_UNAVAILABLE.search(output):
        kind = 'device_unavailable'
    if done.returncode != 0:
        environment = getattr(args, 'environment_facts', {})
        missing_profiler = done.returncode in (126, 127) and 'msprof' in environment and not environment['msprof']
        # A nonzero msprof exit can originate in the profiled executable.
        if not (candidate_failure or kind) and (missing_profiler or PROFILE_TOOL_FAILURE.search(output)):
            kind = 'infrastructure'
        return None, f'msprof exited {done.returncode}: {first_line(done.stderr or done.stdout)}', log, kind
    if candidate_failure or kind:
        signal = candidate_failure or next(line for line in output.splitlines() if DEVICE_UNAVAILABLE.search(line))
        return None, f'msprof application: {signal.strip()[:2000]}', log, kind
    profile, error = profile_from_csv(outdir, operator_name, min(5, runs // 5))
    return profile, error, log, 'infrastructure' if profile is None else None


def make_report(
    generation: str,
    target: float | None,
    status: str = 'error',
    compile_ok: bool = False,
    compile_log: str = '',
    correctness_ok: bool = False,
    max_relative_error: float | None = None,
    kernel_time_us: float | None = None,
    analysis: dict | None = None,
    summary: str = '',
) -> dict:
    return {
        'generationId': generation,
        'status': status,
        'compile': {'ok': compile_ok, 'log': truncate(compile_log)},
        'correctness': {'ok': correctness_ok, 'maxRelativeError': max_relative_error},
        'performance': {'kernelTimeUs': kernel_time_us, 'targetUs': target},
        'analysis': analysis,
        'summary': summary,
    }


def build_evidence(script: Path, declared) -> dict:
    try:
        digest = hashlib.sha256(script.read_bytes()).hexdigest()
    except OSError:
        return {'source': 'unknown', 'scriptSha256': None}
    baseline = declared.get('defaultSha256') if isinstance(declared, dict) else None
    source = 'unknown'
    if isinstance(baseline, str) and re.fullmatch(r'[0-9a-f]{64}', baseline):
        source = 'template' if digest == baseline else 'override'
    return {'source': source, 'scriptSha256': digest}


def evaluate(package: Path, generation: str, args: argparse.Namespace) -> dict:
    started = time.time()
    budget_sec = getattr(args, 'budget_sec', None)
    deadline = time.monotonic() + budget_sec if budget_sec is not None else None
    metadata_path = package / 'manifest.json'
    config: dict = {}
    try:
        manifest = load_json(metadata_path)
        metadata_path = package / 'config.json'
        if metadata_path.exists():
            config = load_json(metadata_path)
    except (OSError, ValueError) as error:
        report = make_report(generation, None, summary=f'malformed {metadata_path.name}: {error}')
        report['runRecord'] = record(started, {'failureKind': 'infrastructure'}, args)
        return report

    generation = str(manifest.get('generationId') or generation)
    target = number(manifest.get('performanceTargetUs'))
    operator_name = manifest.get('operatorName') if isinstance(manifest.get('operatorName'), str) else generation
    params = run_params(manifest, config)
    compile_only = getattr(args, 'compile_only', False)
    accuracy_only = getattr(args, 'accuracy_only', False)
    if args.runs < 1 or args.runs > 100_000:
        report = make_report(generation, target, summary='--runs must be in 1..100000')
        report['runRecord'] = record(started, params, args)
        return report
    runs = args.runs
    params['device'] = args.device
    params['lockPath'] = args.lock or None
    if not accuracy_only:
        params['runs'] = runs
        params['requestedRuns'] = args.runs
        params['samplingBasis'] = 'fixed-requested-runs'
        params['warmupRuns'] = min(5, runs // 5)
        params['metricBasis'] = 'msprof-task-duration-us'
    params['phase'] = 'compile-only' if compile_only else 'accuracy-only' if accuracy_only else 'evaluation'
    params['phaseTimingsMs'] = {'buildMs': None, 'accuracyMs': None, 'profileMs': None}
    args.environment_facts = inspect_environment(args, deadline)
    selected_env, searched_env = discover_set_env(args.set_env)
    params['setEnv'] = selected_env

    build = package / 'build.sh'
    run_once = package / 'run_once.sh'
    if not build.is_file() or (not compile_only and not run_once.is_file()):
        report = make_report(generation, target, status='compile_fail', summary=CONTRACT_ERROR)
        report['runRecord'] = record(started, params, args)
        return report

    env_prefix = shell_env_prefix(selected_env, args.device)
    env_warning = '' if selected_env else (
        'set_env.sh not found; searched: ' + ', '.join(searched_env) + '; PATH may lack bisheng\n'
    )
    phase_started = time.perf_counter()
    # The self-check validates the plugin's own contract template, not the
    # user's kernel. Treat it as a soft diagnostic: a broken template must be
    # visible in the report, but it must not prevent the user's build from
    # running (CAN-102). The user build below is the authoritative compile.
    selfcheck_result = {'ok': True, 'summary': ''}
    selfcheck_log = ''
    selfcheck = package / '.contract-selfcheck' / 'build.sh'
    if selfcheck.is_file():
        argv = [args.bash, bash_path(selfcheck)]
        try:
            checked = run_command(argv, env_prefix, remaining_timeout(argv, args.build_timeout, deadline),
                                  cwd=selfcheck.parent, bash_exe=args.bash)
        except subprocess.TimeoutExpired:
            selfcheck_result = {'ok': False, 'summary': 'contract self-check timed out (template issue)'}
            selfcheck_log = selfcheck_result['summary'] + '\n'
        else:
            if checked.returncode != 0:
                diagnostic = truncate((checked.stdout or '') + (checked.stderr or ''))
                selfcheck_result = {'ok': False, 'summary': 'contract self-check failed (template issue)'}
                selfcheck_log = f"{selfcheck_result['summary']}:\n{diagnostic}\n"
    params['contractSelfCheck'] = selfcheck_result
    selfcheck_suffix = '' if selfcheck_result['ok'] else '; ' + selfcheck_result['summary']
    params['build'] = build_evidence(build, manifest.get('buildScript'))
    argv = [args.bash, bash_path(build)]
    try:
        built = run_command(argv, env_prefix, remaining_timeout(argv, args.build_timeout, deadline),
                            cwd=package, bash_exe=args.bash)
    except subprocess.TimeoutExpired as error:
        status = 'timeout' if deadline is not None and time.monotonic() >= deadline else 'compile_fail'
        report = make_report(generation, target, status=status,
                             summary=f'build.sh timed out after {error.timeout:g}s{selfcheck_suffix}')
        report['runRecord'] = record(started, params, args)
        return report
    params['phaseTimingsMs']['buildMs'] = (time.perf_counter() - phase_started) * 1000
    for line in (built.stdout or '').splitlines():
        match = re.fullmatch(r'CANNESS_BUILD (dialect|soc|npu_arch|flags)=(.*)', line)
        if match:
            params['build'][match[1]] = match[2]
    compile_log = truncate(env_warning + selfcheck_log + (built.stdout or '') + (built.stderr or ''))
    if built.returncode != 0:
        report = make_report(
            generation, target, status='compile_fail', compile_log=compile_log,
            summary=f'build.sh exited {built.returncode}: {first_line(built.stderr or built.stdout)}{selfcheck_suffix}',
        )
        report['runRecord'] = record(started, params, args)
        return report
    executable_text = last_nonempty_line(built.stdout or '')
    if executable_text == '':
        report = make_report(generation, target, status='compile_fail', compile_log=compile_log,
                             summary=f'build.sh did not print the executable path on its last stdout line{selfcheck_suffix}')
        report['runRecord'] = record(started, params, args)
        return report
    executable = local_path(executable_text)
    if not executable.is_absolute():
        executable = package / executable
    if not executable.exists():
        report = make_report(generation, target, status='compile_fail', compile_log=compile_log,
                             summary=f'build.sh reported a missing executable: {executable}{selfcheck_suffix}')
        report['runRecord'] = record(started, params, args)
        return report

    if compile_only:
        report = make_report(generation, target, status='pass', compile_ok=True, compile_log=compile_log,
                             summary='compile-only passed; correctness and performance were not evaluated'
                                     + selfcheck_suffix)
        report['runRecord'] = record(started, params, args)
        return report

    phase_started = time.perf_counter()
    argv = [args.bash, bash_path(run_once)]
    try:
        correctness_run = run_command(argv, env_prefix, remaining_timeout(argv, args.run_timeout, deadline),
                                      cwd=package, lock=args.lock, bash_exe=args.bash)
    except subprocess.TimeoutExpired as error:
        params['phaseTimingsMs']['accuracyMs'] = (time.perf_counter() - phase_started) * 1000
        report = make_report(generation, target, status='timeout', compile_ok=True, compile_log=compile_log,
                             summary=f'run_once.sh timed out after {error.timeout:g}s')
        report['runRecord'] = record(started, params, args)
        return report
    params['phaseTimingsMs']['accuracyMs'] = (time.perf_counter() - phase_started) * 1000
    correctness_output = (correctness_run.stdout or '') + (correctness_run.stderr or '')
    correctness_log = truncate(correctness_output)
    result = parse_canness_result(correctness_run.stdout or '')
    if correctness_run.returncode != 0:
        if DEVICE_UNAVAILABLE.search(correctness_output):
            params['failureKind'] = 'device_unavailable'
        signal = next((line for line in correctness_output.splitlines()
                       if RUN_FAILURE_SIGNAL.search(line) or DEVICE_UNAVAILABLE.search(line)), '')
        if signal and signal not in correctness_log:
            correctness_log += '\n' + signal[:2000]
        report = make_report(generation, target, status='error', compile_ok=True,
                             compile_log=f'{compile_log}\n{correctness_log}'.strip(),
                             summary=f'run_once.sh exited {correctness_run.returncode}')
        report['runRecord'] = record(started, params, args)
        return report
    if result is None:
        report = make_report(generation, target, status='error', compile_ok=True,
                             compile_log=f'{compile_log}\n{correctness_log}'.strip(),
                             summary='run_once.sh did not print a CANNESS_RESULT line')
        report['runRecord'] = record(started, params, args)
        return report
    bad_count = number(result.get('badCount'))
    total = number(result.get('total'))
    max_abs_err = number(result.get('maxAbsErr'))
    max_rel_err = number(result.get('maxRelErr'))
    nonfinite_mismatches = number(result.get('nonfiniteMismatches', 0))
    golden = result.get('golden') if isinstance(result.get('golden'), str) else None
    if golden:
        params['golden'] = golden
    if bad_count is None or not bad_count.is_integer() or max_abs_err is None or max_abs_err < 0:
        report = make_report(generation, target, status='error', compile_ok=True, compile_log=compile_log,
                             summary='run_once.sh printed CANNESS_RESULT without badCount / maxAbsErr')
        report['runRecord'] = record(started, params, args)
        return report
    per_element = config.get('accuracyComparison') == 'per-element'
    if per_element:
        if (result.get('comparison') != 'per-element' or max_rel_err is None or max_rel_err < 0
                or total is None or not total.is_integer() or total <= 0 or bad_count > total
                or nonfinite_mismatches is None or not nonfinite_mismatches.is_integer()
                or not 0 <= nonfinite_mismatches <= total
                or (bad_count >= 0 and nonfinite_mismatches > bad_count)):
            report = make_report(generation, target, status='error', compile_ok=True, compile_log=compile_log,
                                 summary='run_once.sh printed an invalid per-element accuracy result')
            report['runRecord'] = record(started, params, args)
            return report
        params['nonfiniteMismatches'] = int(nonfinite_mismatches)
    threshold = correctness_threshold(manifest, config)
    correctness_ok = (bad_count == 0 and golden not in ('placeholder', 'shape_error')
                      and (per_element or max_abs_err <= threshold))
    params['badCount'] = int(bad_count)
    params['maxAbsErr'] = max_abs_err
    if total is not None and total.is_integer() and total > 0:
        params['total'] = int(total)
    if not correctness_ok:
        placeholder = golden == 'placeholder' or int(bad_count) == -1
        shape_error = first_line(correctness_log.split('CANNESS_GOLDEN_ERROR ', 1)[-1]) if golden == 'shape_error' else ''
        errors = (f'maxAbsErr {max_abs_err:g}, maxRelErr {max_rel_err:g}, '
                  f'nonfinite mismatches {int(nonfinite_mismatches)}' if per_element else
                  f'maxAbsErr {max_abs_err:g} > {threshold:g}' if max_abs_err > threshold else
                  f'maxAbsErr {max_abs_err:g} (budget {threshold:g})')
        summary = (
            'golden not implemented: fill golden.h in the package, then re-run build_test_package and run_evaluation'
            if placeholder else
            f'golden validation failed: {shape_error or "shape assertion failed"}'
            if golden == 'shape_error' else
            f'correctness failed: badCount {int(bad_count)}/{int(total) if total is not None else "?"}, {errors}'
        )
        report = make_report(
            generation, target, status='accuracy_fail', compile_ok=True,
            compile_log=f'{compile_log}\n{correctness_log}'.strip(),
            max_relative_error=max_rel_err, summary=summary,
        )
        report['runRecord'] = record(started, params, args)
        return report

    tiling_report = parse_tiling_report(correctness_run.stdout or '', params.get('launch', {}).get('block_dim'))
    if tiling_report is not None:
        params.update(tiling_report)

    if accuracy_only:
        report = make_report(generation, target, status='pass', compile_ok=True,
                             compile_log=f'{compile_log}\n{correctness_log}'.strip(), correctness_ok=True,
                             max_relative_error=max_rel_err,
                             summary='accuracy-only passed; profiling was skipped' + selfcheck_suffix)
        report['runRecord'] = record(started, params, args)
        return report

    sample_us = number(result.get('sampleUs'))
    if sample_us is not None and 0 < sample_us < float('inf'):
        params['sampleUs'] = sample_us
        params['wallTimeBasis'] = 'measured-launch-wall-time'

    phase_started = time.perf_counter()
    try:
        profile, perf_error, msprof_log, failure_kind = profile_executable(
            executable, package, args, env_prefix, str(operator_name), runs, deadline)
    except subprocess.TimeoutExpired as error:
        params['phaseTimingsMs']['profileMs'] = (time.perf_counter() - phase_started) * 1000
        report = make_report(generation, target, status='timeout', compile_ok=True, correctness_ok=True,
                             compile_log=f'{compile_log}\n{correctness_log}'.strip(),
                             max_relative_error=max_rel_err, summary=f'msprof timed out after {error.timeout:g}s')
        report['runRecord'] = record(started, params, args)
        return report
    params['phaseTimingsMs']['profileMs'] = (time.perf_counter() - phase_started) * 1000

    if profile is None:
        if failure_kind is not None:
            params['failureKind'] = failure_kind
        report = make_report(
            generation, target, status='error', compile_ok=True,
            compile_log=f'{compile_log}\n{correctness_log}\n{msprof_log}'.strip(),
            correctness_ok=True, max_relative_error=max_rel_err,
            summary=perf_error,
        )
        report['runRecord'] = record(started, params, args)
        return report

    enrich_launch_metadata(profile, package, params)
    params['opStatistic'] = profile.get('opStatistic', [])
    kernel_time_us = profile['op']['taskDurationUs']
    if sample_us is not None and sample_us > 0:
        params['wallTimeMinusKernelUs'] = sample_us - kernel_time_us
    byte_count = tensor_bytes(manifest)
    achieved_bw = (byte_count / (kernel_time_us * 1000)
                   if byte_count is not None and kernel_time_us > 0 else None)
    chip = str(manifest.get('chip') or '')
    peak_bw = PEAK_BW_GBPS.get(chip)
    roofline_us = byte_count / (peak_bw * 1000) if byte_count is not None and peak_bw else None
    analysis = {
        'source': 'msprof',
        'bottleneck': profile['bottleneck'],
        'summary': profile['summary'],
        'op': profile['op'],
        'achievedBandwidthGBps': achieved_bw,
        'rooflineUs': roofline_us,
        'baselineUs': None,
        'notCollected': [f'op.{key}' for key in profile.get('notCollected', [])] + ['baselineUs']
                        + (['rooflineUs'] if roofline_us is None else [])
                        + (['achievedBandwidthGBps'] if achieved_bw is None else []),
    }
    if peak_bw is None:
        analysis['summary'] += f' Roofline unavailable because peak bandwidth is not configured for {chip or "the unspecified chip"}.'
    if 'kernelBudget' in params:
        budget = params['kernelBudget']
        analysis['kernelBudget'] = budget
        if (analysis['bottleneck'] == 'scalar' and budget['perElementCalls'] is not None
                and budget['level2Calls'] > 0):
            analysis['summary'] += (
                f" Correctness run reported {budget['perElementCalls']:.4g} Level-2 calls per "
                f"element ({budget['elementBasis']}), with {budget['averageElementsPerCall']:.4g} "
                'elements processed per call on average. Check whether grouping more elements per Level-2 call '
                'reduces scalar overhead.'
            )
    if target is not None and kernel_time_us > target:
        status = 'perf_fail'
        summary = f'kernel {kernel_time_us:.3f}us exceeds target {target:g}us'
    else:
        status = 'pass'
        summary = f'kernel {kernel_time_us:.3f}us' + ('' if target is None else f' <= target {target:g}us')
    summary += f'; measured={kernel_time_us:.3f}us, baseline=null, target={target if target is not None else "null"}us'
    report = make_report(
        generation, target, status=status, compile_ok=True, compile_log=compile_log,
        correctness_ok=True, max_relative_error=max_rel_err, kernel_time_us=kernel_time_us,
        analysis=analysis, summary=summary,
    )
    report['runRecord'] = record(started, params, args)
    return report


def record(started: float, params: dict, args: argparse.Namespace) -> dict:
    return {
        'timestamp': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
        'host': socket.gethostname(),
        'params': params,
        'toolchain': getattr(args, 'environment_facts', {}).get('toolchain', 'CANN (version not collected)'),
        'durationMs': int((time.time() - started) * 1000),
    }


def write_report(outbox: Path, generation: str, report: dict) -> Path:
    destination = outbox / generation / 'results.json'
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(f'.results-{uuid.uuid4().hex}.tmp')
    temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    os.replace(temporary, destination)
    return destination


def generations_to_run(inbox: Path, outbox: Path, only: str) -> list[tuple[str, Path, Path]]:
    pairs: list[tuple[str, Path, Path]] = []
    if only:
        manifest = inbox / only / 'manifest.json'
        if manifest.is_file():
            pairs.append((only, manifest, outbox / only / 'results.json'))
        return pairs
    if not inbox.is_dir():
        return pairs
    for manifest in sorted(inbox.glob('*/manifest.json')):
        generation = manifest.parent.name
        pairs.append((generation, manifest, outbox / generation / 'results.json'))
    return pairs


def scan(inbox: Path, outbox: Path, only: str, args: argparse.Namespace) -> int:
    failures = 0
    for generation, _manifest, result_path in generations_to_run(inbox, outbox, only):
        if result_path.exists():
            continue
        package = inbox / generation
        try:
            report = evaluate(package, generation, args)
            write_report(outbox, generation, report)
            print(f'[{generation}] {report["status"]}: {report["summary"]}', flush=True)
        except Exception as error:  # one bad package must not kill the sweep
            failures += 1
            report = make_report(generation, None, summary=f'runner error: {error}')
            report['runRecord'] = record(time.time(), {}, args)
            try:
                write_report(outbox, generation, report)
            except OSError:
                pass
            print(f'[{generation}] runner error: {error}', file=sys.stderr, flush=True)
    return 1 if failures else 0


def main() -> int:
    # Remote logs are UTF-8; a Windows dev box must not fail printing them.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except (AttributeError, OSError):
            pass
    parser = argparse.ArgumentParser(description='CANNESS remote evaluation runner (build contract v1)')
    parser.add_argument('--inbox')
    parser.add_argument('--outbox')
    parser.add_argument('--generation', default='', help='only this generation (default: every pending manifest)')
    parser.add_argument('--once', action='store_true', help='scan once and exit (the default)')
    parser.add_argument('--loop', action='store_true', help='manual batch mode: keep scanning until killed; the plugin uses --once')
    parser.add_argument('--interval', type=int, default=2000, help='loop interval in milliseconds')
    parser.add_argument('--runs', type=int, default=DEFAULT_RUNS, help='msprof application iterations')
    parser.add_argument('--device', help='ASCEND_VISIBLE_DEVICES (default: environment or 7)')
    parser.add_argument('--lock', help='shared flock file (default: environment or per-device lock); empty disables locking')
    parser.add_argument('--set-env', default=os.environ.get('CANNESS_SET_ENV', ''),
                        help='explicit set_env.sh path (default: auto-detect)')
    parser.add_argument('--msprof', default=os.environ.get('CANNESS_MSPROF', 'msprof'))
    parser.add_argument('--bash', default=os.environ.get('CANNESS_BASH', 'bash'),
                        help='shell used to run package scripts (default: bash on PATH)')
    parser.add_argument('--build-timeout', type=int, default=1800)
    parser.add_argument('--run-timeout', type=int, default=600)
    parser.add_argument('--msprof-timeout', type=int, default=1800)
    parser.add_argument('--budget-sec', type=float, help='total time budget for a single evaluation')
    phases = parser.add_mutually_exclusive_group()
    phases.add_argument('--compile-only', action='store_true', help='build only; skip accuracy and profiling')
    phases.add_argument('--accuracy-only', action='store_true', help='build and check accuracy; skip profiling')
    parser.add_argument('--preflight', action='store_true', help='check the remote CANN toolchain without evaluating')
    args = parser.parse_args()
    if args.budget_sec is not None and (not math.isfinite(args.budget_sec) or args.budget_sec <= 0):
        parser.error('--budget-sec must be a finite positive number')
    args.device, args.lock = resolve_device_settings(args.device, args.lock)
    if args.preflight:
        return preflight(args)
    if args.inbox is None or args.outbox is None:
        parser.error('--inbox and --outbox are required for evaluation')

    inbox = Path(args.inbox)
    outbox = Path(args.outbox)
    if args.lock:
        try:
            Path(args.lock).parent.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
    interval = max(args.interval, 0) / 1000
    while True:
        status = scan(inbox, outbox, args.generation, args)
        if args.once or not args.loop:
            return status
        time.sleep(interval)


if __name__ == '__main__':
    sys.exit(main())
