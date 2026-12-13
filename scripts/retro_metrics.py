"""Gate, cache-rewrite, asks and idle metrics for retro-extract.py (the `retro_*` keys of summary.json).

Pure functions over the per-run inputs `scan()` collects; the only I/O is `read_gate_runs`.

- Gate runs: `retro_gate_runs`, `retro_gate_runs_cached`, `retro_gate_runs_bad_lines` read the gate runner's log
  (`GATE_RUNS`); `retro_gate_launches_transcript` counts Bash calls that launch a `*gate*.sh` with a `.log` target;
  `retro_gate_wall_h` is the union of runner intervals and transcript intervals (launch → last tool result in the same
  transcript naming the same `.log` basename).
- Cache rewrites: `retro_cache_rewrites`, `retro_cache_rewrite_usd`, `retro_unpriced_models` count messages that wrote
  over 20,000 cache tokens after a gap longer than the cache TTL (300 s for agents, 3,600 s for main), priced at
  write − read per token.
- Asks: `retro_asks_main`, `retro_asks_agents` count AskUserQuestion calls (unique tool ids).
- Idle: `retro_idle_h` is the window minus active time (record bursts with gaps ≤ 10 min, plus gate intervals);
  `retro_idle_after_limit_h` is the part of it in idle stretches that start within 15 min after a limit message.
- Dollars per merged PR (`prs_metrics`, only with --prs): `retro_usd` sums main-session `cost_usd`; each main's repo is
  its cwd's `origin` GitHub remote; `retro_merged_prs` counts PRs merged in the window per repo (`gh pr list`).
  Its `git` and `gh` calls are read-only.
"""
import datetime as dt, json, os, re, shlex, subprocess
from pathlib import Path

GATE_RUNS = Path(os.environ["GATE_RUNS_FILE"]) if os.environ.get("GATE_RUNS_FILE") else Path.home() / ".claude" / "state" / "gate-runs.jsonl"
LIMIT_RE = re.compile(r"hit your .* limit|weekly limit|usage limit|payment (is )?past due", re.I)
# $ per million tokens; skill:claude-api (cached 2026-11-03): writes are 1.25x (5 min) and 2x (1 h) base input.
PRICES = {
    "opus": {"read": 0.20, "write_5m": 5.00, "write_1h": 8.00},  # Opus 5.5
    "fable": {"read": 0.20, "write_5m": 10.00, "write_1h": 16.00},  # Fable 5.2, Mythos 5.2
    "sonnet": {"read": 0.10, "write_5m": 2.50, "write_1h": 4.00},  # Sonnet 5.5
    "haiku": {"read": 0.01, "write_5m": 0.125, "write_1h": 0.20},  # Haiku 5.5, prompts ≤100K; read at 0.1x is inferred
}
FAMILY_ALIASES = {"mythos": "fable"}
REWRITE_MIN_TOKENS = 20_000
LIMIT_LEAD_S = 15 * 60
SEPARATORS = {";", "&&", "||", "|", "&"}
WRAPPERS = {"bash", "sh", "zsh", "nohup", "setsid", "env"}
READERS = re.compile(r"^(cat|sed|head|tail|grep|less|ls)\b")
GATE_SCRIPT = re.compile(r"(^|/)[\w.-]*gate[\w.-]*\.sh$")
GITHUB_REMOTE = re.compile(r"github\.com[:/]([^/\s:]+)/([^/\s]+?)(?:\.git)?/?$")
PRS_KEYS = ("retro_usd", "retro_merged_prs", "retro_usd_per_pr", "retro_by_repo")
DEFINITIONS = {
    "retro_gate_runs": "gate runs whose start is in the window, from the gate runner's log",
    "retro_gate_runs_cached": "of retro_gate_runs, runs the runner served from its cache",
    "retro_gate_runs_bad_lines": "unparseable lines in the gate runner's log",
    "retro_gate_launches_transcript": "Bash calls that launch a *gate*.sh with a .log target",
    "retro_gate_wall_h": "hours in the union of runner and transcript gate intervals",
    "retro_cache_rewrites": "messages writing > 20k cache tokens after a gap longer than the cache TTL",
    "retro_cache_rewrite_usd": "$ of those rewrites, priced at cache write − cache read per token",
    "retro_unpriced_models": "models in rewrites with no price entry (priced as Opus)",
    "retro_asks_main": "AskUserQuestion calls in main sessions",
    "retro_asks_agents": "AskUserQuestion calls in subagent and workflow runs",
    "retro_idle_h": "hours in the window with no transcript activity and no gate running",
    "retro_idle_after_limit_h": "of retro_idle_h, stretches starting within 15 min after a limit message",
    "retro_usd": "main-session spend in the window (sum of each transcript's max totalCostUSD)",
    "retro_merged_prs": "PRs merged in the window, over every GitHub repo worked in that gh could read",
    "retro_usd_per_pr": "retro_usd / retro_merged_prs (all spend over all measured PRs)",
    "retro_by_repo": "per repo: usd (main spend), prs (merged in window), usd_per_pr",
}


def log_name(path: str) -> str:
    return re.split(r"[\\/]", path)[-1]


def tokens_of(line: str) -> list:
    try:
        lexer = shlex.shlex(line, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        return list(lexer)
    except ValueError:
        return line.split()


def parts_of(command: str) -> list:
    parts = []
    for line in command.split("\n"):
        part = []
        for token in tokens_of(line):
            if token in SEPARATORS:
                parts.append(part)
                part = []
            else:
                part.append(token)
        parts.append(part)

    return [p for p in parts if p]


def strip_prefixes(part: list) -> list:
    """Drop leading `cd X`, `VAR=val`, shells, nohup/setsid/env, `nice [-n N]`, `timeout N` and `cpu-lock gate|bench`."""
    i = 0
    while i < len(part):
        word = part[i]
        if word == "cd" or word == "timeout":
            i += 2
        elif re.match(r"^\w+=", word) or word in WRAPPERS:
            i += 1
        elif word == "nice":
            flag = part[i + 1] if i + 1 < len(part) else ""
            i += 3 if flag == "-n" else 2 if re.match(r"^-\d+$", flag) else 1
        elif log_name(word) == "cpu-lock" and part[i + 1:i + 2] in (["gate"], ["bench"]):
            i += 2
        else:
            break

    return part[i:]


def gate_launches(command: str) -> list:
    """The `.log` path of each part that runs a `*gate*.sh` script with a `.log` argument or redirect target."""
    logs = []
    for part in parts_of(command):
        words = strip_prefixes(part)
        if not words or READERS.match(log_name(words[0])) or not GATE_SCRIPT.search(words[0]):
            continue
        log = next((w for w in words[1:] if w.endswith(".log")), None)
        if log:
            logs.append(log)

    return logs


def parse_time(value):
    try:
        when = dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None

    return when if when.tzinfo else when.replace(tzinfo=dt.timezone.utc)


def read_gate_runs(path: Path, since: dt.datetime, until):
    """Runs whose `start` is in [since, until), plus the count of unparseable lines; None when the file is missing."""
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except FileNotFoundError:
        return None
    runs, bad = [], 0
    for line in filter(str.strip, lines):
        try:
            run = json.loads(line)
        except ValueError:
            run = None
        start = parse_time(run.get("start")) if isinstance(run, dict) else None
        if start is None:
            bad += 1
        elif start >= since and not (until and start >= until):
            runs.append({**run, "start": start, "end": parse_time(run.get("end")) if run.get("end") else None})

    return runs, bad


def merged(intervals: list) -> list:
    out = []
    for start, end in sorted(intervals):
        if out and start <= out[-1][1]:
            out[-1][1] = max(out[-1][1], end)
        else:
            out.append([start, end])

    return out


def union_hours(intervals: list) -> float:
    return sum((end - start).total_seconds() for start, end in merged(intervals)) / 3600


def active_spans(times: list, gap_s: int = 600) -> list:
    spans = []
    for when in sorted(times):
        if spans and (when - spans[-1][1]).total_seconds() <= gap_s:
            spans[-1] = (spans[-1][0], when)
        else:
            spans.append((when, when))

    return spans


def prices_of(model):
    low = str(model or "").lower()
    family = next((f for f in ("fable", "mythos", "opus", "sonnet", "haiku") if f in low), None)
    family = FAMILY_ALIASES.get(family, family)

    return PRICES.get(family, PRICES["opus"]), family is not None


def cache_rewrites(calls: list, ttl_s: int) -> tuple:
    """Count and $ of messages writing > 20k cache tokens after a gap longer than the TTL; unknown models price as Opus."""
    count, usd, unpriced = 0, 0.0, set()
    write = "write_1h" if ttl_s >= 3600 else "write_5m"
    for (before, _, _), (when, model, tokens) in zip(calls, calls[1:]):
        if (when - before).total_seconds() <= ttl_s or tokens <= REWRITE_MIN_TOKENS:
            continue
        price, known = prices_of(model)
        count += 1
        usd += tokens * (price[write] - price["read"]) / 1e6
        if not known:
            unpriced.add(model)

    return count, usd, unpriced


def idle_hours(active: list, window: tuple, limit_times: list) -> tuple:
    """Idle hours in the window, and the part in idle stretches starting within 15 min after a limit message."""
    lo, hi = window
    idle = after_limit = 0.0
    cursor = lo
    for start, end in merged(active) + [[hi, hi]]:
        start, end = min(max(start, lo), hi), min(end, hi)
        if start > cursor:
            hours = (start - cursor).total_seconds() / 3600
            idle += hours
            if any(0 <= (cursor - t).total_seconds() <= LIMIT_LEAD_S for t in limit_times):
                after_limit += hours
        cursor = max(cursor, end)

    return idle, after_limit


def transcript_gate_intervals(run: dict) -> list:
    last = {}
    for name, when in run["gate_results"]:
        last[name] = max(last.get(name, when), when)

    return [(when, max(when, last.get(name, when))) for when, name in run["gate_launches"] if when]


def retro_metrics(runs: list, since: dt.datetime, until, gate_runs_path: Path) -> tuple:
    """(`retro_*` values, `unmeasurable_retro` reasons) over main, subagent and workflow runs."""
    reasons = {}
    gate = read_gate_runs(gate_runs_path, since, until)
    runner = gate[0] if gate else []
    runner_iv = [(g["start"], g["end"]) for g in runner if g["end"] and g["end"] > g["start"]]
    transcript_iv = [iv for r in runs for iv in transcript_gate_intervals(r)]
    if gate is None:
        reasons["retro_gate_runs"] = f"no {gate_runs_path}: gate runner (section C) not landed in this window"
    rewrites, usd, unpriced = 0, 0.0, set()
    for r in runs:
        n, cost, models = cache_rewrites(sorted(r["calls"], key=lambda c: c[0]), 3600 if r["kind"] == "main" else 300)
        rewrites, usd, unpriced = rewrites + n, usd + cost, unpriced | models
    times = [t for r in runs for t in r["times"]]
    hi = until or max(times, default=since)
    active = active_spans(times) + runner_iv + transcript_iv
    idle, after_limit = idle_hours(active, (since, hi), [t for r in runs for t in r["limits"]])
    values = {
        "retro_gate_runs": None if gate is None else len(runner),
        "retro_gate_runs_cached": None if gate is None else sum(bool(g.get("cached")) for g in runner),
        "retro_gate_runs_bad_lines": None if gate is None else gate[1],
        "retro_gate_launches_transcript": sum(len(r["gate_launches"]) for r in runs),
        "retro_gate_wall_h": union_hours(runner_iv + transcript_iv),
        "retro_cache_rewrites": rewrites,
        "retro_cache_rewrite_usd": usd,
        "retro_unpriced_models": sorted(map(str, unpriced)),
        "retro_asks_main": sum(r["asks"] for r in runs if r["kind"] == "main"),
        "retro_asks_agents": sum(r["asks"] for r in runs if r["kind"] != "main"),
        "retro_idle_h": idle,
        "retro_idle_after_limit_h": after_limit,
    }

    return values, reasons


def run_cmd(cmd: list) -> tuple:
    """(exit code, stdout); stderr is appended on failure so a reason can quote it."""
    try:
        done = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as e:
        return -1, str(e)

    return done.returncode, done.stdout if done.returncode == 0 else done.stdout + done.stderr


def failure(cmd: list, code: int, out: str) -> str:
    return f"{' '.join(cmd[:3])} exit {code}: {out.strip()[:80]}"


def repo_of(cwd, run) -> tuple:
    """(`owner/repo`, None) for a GitHub `origin`, else (cwd, reason)."""
    if not cwd:
        return "(no cwd)", "no GitHub remote: transcript has no cwd"
    cmd = ["git", "-C", cwd, "remote", "get-url", "origin"]
    code, out = run(cmd)
    found = GITHUB_REMOTE.search(out.strip()) if code == 0 else None
    if not found:
        return cwd, "no GitHub remote" + ("" if code == 0 else f": {failure(cmd, code, out)}")

    return f"{found.group(1)}/{found.group(2)}", None


def merged_prs(repo: str, since: str, until, run) -> tuple:
    """(count of PRs merged in [since, until), None) or (None, reason)."""
    last = (dt.date.fromisoformat(until) - dt.timedelta(days=1)).isoformat() if until else None
    window = f"merged:{since}..{last}" if last else f"merged:>={since}"
    cmd = ["gh", "pr", "list", "-R", repo, "--state", "merged", "--search", window, "--limit", "1000", "--json", "number"]
    code, out = run(cmd)
    try:
        prs = json.loads(out) if code == 0 else None
    except ValueError:
        prs = None
    if not isinstance(prs, list):
        return None, failure(cmd, code, out)

    return len(prs), None


def prs_metrics(mains: list, since: str, until, run=None) -> tuple:
    """(`retro_usd`, `retro_merged_prs`, `retro_usd_per_pr`, `retro_by_repo`, reasons keyed `retro_by_repo/<repo>`)."""
    run = run or run_cmd
    repos, usd, reasons = {}, {}, {}
    for m in mains:
        cwd = m.get("project")
        if cwd not in repos:
            repos[cwd] = repo_of(cwd, run)
        repo, reason = repos[cwd]
        usd[repo] = usd.get(repo, 0.0) + (m.get("cost_usd") or 0.0)
        if reason:
            reasons[f"retro_by_repo/{repo}"] = reason
    by_repo = {}
    for repo, spend in usd.items():
        prs = None
        if f"retro_by_repo/{repo}" not in reasons:
            prs, reason = merged_prs(repo, since, until, run)
            if reason:
                reasons[f"retro_by_repo/{repo}"] = reason
        by_repo[repo] = {"usd": spend, "prs": prs, "usd_per_pr": spend / prs if prs else None}
    total_usd = sum(usd.values())
    total_prs = sum(r["prs"] or 0 for r in by_repo.values())
    values = {"retro_usd": total_usd, "retro_merged_prs": total_prs,
              "retro_usd_per_pr": total_usd / total_prs if total_prs else None, "retro_by_repo": by_repo}

    return values, reasons


def sig3(value):
    """Floats to 3 significant figures, recursively; whole numbers ≥ 1000 without an exponent."""
    if isinstance(value, float):
        rounded = float(f"{value:.3g}")
        return int(rounded) if rounded.is_integer() and abs(rounded) >= 1000 else rounded
    if isinstance(value, dict):
        return {k: sig3(v) for k, v in value.items()}
    if isinstance(value, list):
        return [sig3(v) for v in value]

    return value


def table_md(summary: dict) -> str:
    """Markdown table: one row per `retro_*` key, sorted, with its value and definition."""
    rows = ["| Metric | Value | Definition |", "|---|---|---|"]
    for key in sorted(k for k in summary if k.startswith("retro_")):
        value = json.dumps(sig3(summary[key]), separators=(",", ":"), ensure_ascii=False).replace("|", "\\|")
        rows.append(f"| {key} | {value} | {DEFINITIONS.get(key, '')} |")

    return "\n".join(rows) + "\n"
