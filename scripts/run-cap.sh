# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154 # shared with build-slot, which sources this file and sets its settings first
# run-cap.sh — the hard memory cap of one heavy run, and the room that the caps of the running runs leave.
# A run gets its own slice, build-run<pid>x<start in ms>.slice, below build.slice. Everything CMD starts counts
# toward its MemoryMax, so a run that grows too large kills only itself. No dash after "run": a dash means a child slice.
NORMAL_CAP_MB=7168
BIG_CAP_MB=11264
slices= # cgroup folder of build.slice
slice=  # slice of this run, from its reservation until it runs without a cap

# Milliseconds, not whole seconds: a seconds clock lets a 2 s gap pass after 1.01 s.
now_ms() { local us=${EPOCHREALTIME//[!0-9]/}; echo $((us / 1000)); }

# On only with a user systemd that has the memory controller, and a systemd-run that can leave $x in CMD alone (254+).
caps_ready() {
  local tool manager
  [ "${BUILD_CAPS:-}" != off ] || return 1
  for tool in busctl systemctl systemd-run; do command -v "$tool" >/dev/null || return 1; done
  [[ $(systemd-run --help 2>/dev/null) == *--expand-environment* ]] || return 1
  manager=$(systemctl --user show -p ControlGroup --value -- -.slice 2>/dev/null) || return 1
  [ -n "$manager" ] && [ -r "/sys/fs/cgroup$manager/memory.current" ] || return 1
  slices="/sys/fs/cgroup$manager/build.slice"
}

# Prints normal or big. Big: cargo with --workspace, --all or three -p/--package in one command; nx; turbo.
# Reads the words of CMD, and those of a `bash -c` text with its quotes, comments and separators.
# RUN_SIZE wins over the rule: first one set inside CMD (big wins over normal), then the one of the environment.
run_size() {
  # shellcheck disable=SC2016 # $ belongs to awk
  local rule='
    function start_command(d) { cargo[d] = shell[d] = text[d] = packages[d] = 0 }
    function take(w, d,    name) {
      if (text[d]) { text[d] = 0; scan(w, d + 1); return }
      if (w ~ /^RUN_SIZE=(normal|big)$/) { if (asked != "big") asked = substr(w, 10); return }
      name = w
      sub(/.*\//, "", name)
      if (w ~ /^(.*\/\.bin\/)?(nx|turbo)$/) size = "big"
      else if (name ~ /^(ba|da|z)?sh$/) shell[d] = 1
      else if (shell[d] && w ~ /^-[a-z]*c$/) text[d] = 1
      else if (name == "cargo") cargo[d] = 1
      else if (cargo[d] && w == "--") cargo[d] = 0
      else if (cargo[d] && (w == "--workspace" || w == "--all")) size = "big"
      else if (cargo[d] && w ~ /^(-p|--package$|--package=)/ && ++packages[d] == 3) size = "big"
    }
    function scan(s, d,    i, c, last, quote, word, open) {
      start_command(d)
      for (i = 1; i <= length(s); i++) {
        last = c
        c = substr(s, i, 1)
        if (c == "\\" && quote != "\047") {
          c = substr(s, ++i, 1)
          if (c != "\n") { word = word c; open = 1 }
        }
        else if (quote != "") { if (c == quote) quote = ""; else word = word c }
        else if (c == "\"" || c == "\047") { quote = c; open = 1 }
        else if (c == "#" && !open) { while (i < length(s) && substr(s, i + 1, 1) != "\n") i++ }
        else if (c == "&" && (last == ">" || substr(s, i + 1, 1) == ">")) word = word c
        else if (c ~ /[ \t\n;&|()]/) {
          if (open) take(word, d)
          word = ""
          open = 0
          if (c !~ /[ \t]/) start_command(d)
        }
        else { word = word c; open = 1 }
      }
      if (open) take(word, d)
    }
    BEGIN {
      size = "normal"
      if (ENVIRON["RUN_SIZE"] ~ /^(normal|big)$/) preset = ENVIRON["RUN_SIZE"]
      for (n = 1; n < ARGC; n++) take(ARGV[n], 0)
      print asked != "" ? asked : preset != "" ? preset : size
    }'
  awk "$rule" "$@" 2>/dev/null || echo normal
}

# Sets size and cap (MiB) of this run.
read_cap() {
  size=$1
  cap=$NORMAL_CAP_MB
  if [ "$size" = big ]; then cap=$BIG_CAP_MB; fi
  cap=$(positive_or "${BUILD_CAP_MB:-}" "$cap")
}

# MiB as GB: whole, or one decimal rounded up, so a sum over the budget never reads as one that fits.
gb() {
  local tenths=$((($1 * 10 + 1023) / 1024))
  if [ $((tenths % 10)) -eq 0 ]; then echo $((tenths / 10)); else echo "$((tenths / 10)).$((tenths % 10))"; fi
}

name_slice() { slice="build-run$$x$(now_ms).slice"; }

make_slice() {
  local manager=(org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager)
  # Inside another run the address of the bus is off (wrap_run); without one busctl takes the bus of the user.
  local on_bus=()
  [ "${DBUS_SESSION_BUS_ADDRESS:-}" != disabled: ] || on_bus=(env -u DBUS_SESSION_BUS_ADDRESS)
  if ${on_bus[@]+"${on_bus[@]}"} busctl --user call "${manager[@]}" StartTransientUnit 'ssa(sv)a(sa(sv))' "$slice" fail \
    2 MemoryMax t $((cap * 1048576)) MemorySwapMax t 0 0 >/dev/null; then return 0; fi
  echo "build-slot: could not make a memory cap, running without one" >&2
  slice=
  return 1
}

# Wraps the array `run`. OOMPolicy=continue: the default stops all of CMD as soon as one child dies on the cap.
# --description: the default is the whole command line, which systemd writes to the journal, secrets included.
# The unit needs a name: systemd-run names a scope after its pid, which a nested systemd-run (cargo, its runner) keeps.
# No session bus for CMD: over it Chrome moves itself to a scope of its own, out of the cap. systemctl and
# `systemd-run --scope` do without it. A CMD that needs the bus (the keyring, so `gh` and git over HTTPS) sets the address itself.
wrap_run() {
  run=(systemd-run --user --scope --quiet --collect --expand-environment=no -p OOMPolicy=continue
    --description="build-slot $size"
    --unit="${slice%.slice}-cmd" --slice="$slice" -- env DBUS_SESSION_BUS_ADDRESS=disabled: "${run[@]}")
}

# growth_mb CAP SLICE — how far a run can still grow. Page cache is no use: MemAvailable already counts it as free.
growth_mb() {
  local current file='' shmem='' key value left
  { read -r current < "$slices/$2/memory.current"; } 2>/dev/null || { echo "$1"; return; }
  { while read -r key value; do
    case $key in file) file=$value ;; shmem) shmem=$value ;; esac
  done < "$slices/$2/memory.stat"; } 2>/dev/null || true
  if [ -z "$file" ] || [ -z "$shmem" ]; then echo "$1"; return; fi
  left=$(($1 - (current - file + shmem) / 1048576))
  if [ "$left" -lt 0 ]; then left=0; fi
  if [ "$left" -gt "$1" ]; then left=$1; fi
  echo "$left"
}

# Sets busy, used and growth (MiB) from every held slot file, not only 1..N, so shrinking N below a busy high slot
# still waits. A file without a valid reservation counts as a normal run.
read_runs() {
  local file held name
  busy=0 used=0 growth=0
  for file in "$dir"/slot.*.lock; do
    [ -e "$file" ] || continue
    if flock -n "$file" true; then continue; fi
    busy=$((busy + 1))
    [ "$caps" = on ] || continue
    held='' name=''
    read -r held name < "$file" || true
    [[ "$held $name" =~ ^[1-9][0-9]*\ build-run[0-9]+x[0-9]+\.slice$ ]] || { held=$NORMAL_CAP_MB; name=none; }
    used=$((used + held))
    growth=$((growth + $(growth_mb "$held" "$name")))
  done
}

# Sets avail and total in MiB, or na.
read_memory() {
  local key kb rest
  avail=na total=na
  [ -r "$meminfo" ] || return 0
  while read -r key kb rest; do
    case $key in MemAvailable:) avail=$((kb / 1024)) ;; MemTotal:) total=$((kb / 1024)) ;; esac
  done < "$meminfo"
}

last_admit() {
  local last=
  if [ -r "$dir/last-admit" ]; then read -r last < "$dir/last-admit" || true; fi
  whole_or "$last" 0
}

# Sets why, the reason to wait; empty admits. alone: this machine can never cover cap plus reserve.
# Without caps nothing says how far the busy runs still grow, so each of them needs the floor again.
# The budget counts only beside other runs: a cap above it would otherwise wait forever and hold up the whole queue.
check_room() {
  local need=$((floor * (busy + 1) * 1024))
  why='' alone=''
  if [ "$caps" = on ]; then
    need=$((cap + growth + reserve_gb * 1024))
    if [ "$total" != na ] && [ "$total" -lt $((cap + reserve_gb * 1024)) ] && [ "$busy" -eq 0 ]; then alone=1; fi
  fi
  if [ "$busy" -ge "$slots" ]; then why="busy $busy/$slots"
  elif [ "$caps" = on ] && [ "$busy" -gt 0 ] && [ $((used + cap)) -gt $((budget_gb * 1024)) ]
    then why="caps $(gb "$used")+$(gb "$cap") > $budget_gb GB"
  elif [ -z "$alone" ] && [ "$avail" != na ] && [ "$avail" -lt "$need" ]
    then why="avail $((avail / 1024))G < $(((need + 1023) / 1024))G"
  elif [ "$busy" -gt 0 ] && [ $(($(now_ms) - $(last_admit))) -lt "$gap_ms" ]
    then why="start gap or slot lock, busy $busy/$slots"; fi
}

# <> and not >: opening must not wipe the reservation of a busy slot. The slot taken is emptied, whoever left it.
take_slot() {
  local i
  for ((i = 1; i <= slots; i++)); do
    exec {sfd}<>"$dir/slot.$i.lock"
    if flock -n "$sfd"; then slot=$i; : > "$dir/slot.$i.lock"; return 0; fi
    exec {sfd}>&-
  done
  return 1
}

# Written before admit.lock frees, so the next call counts this run.
reserve() {
  name_slice
  echo "$cap $slice" > "$dir/slot.$slot.lock"
  make_slice
}

is_empty() { [[ $(cat "$slices/$1/cgroup.events" 2>/dev/null) == *"populated 0"* ]]; }
remove_slice() { systemctl --user stop "$1" 2>/dev/null || true; }

# Slices that outlived their build-slot: it was killed, or left a child. An empty one whose process lives may be about to start CMD.
sweep_slices() {
  local path name
  for path in "$slices"/build-run*.slice; do
    name=${path##*/}
    [[ $name =~ ^build-run([0-9]+)x[0-9]+\.slice$ ]] || continue
    if [ ! -d "/proc/${BASH_REMATCH[1]}" ] && is_empty "$name"; then remove_slice "$name"; fi
  done
}

# The kernel needs a few ms to clear killed processes out. A slice that keeps a child is left to sweep_slices.
drop_own_slice() {
  local tick
  [ -n "$slice" ] || return 0
  for ((tick = 0; tick < 10; tick++)); do
    if is_empty "$slice"; then remove_slice "$slice"; return 0; fi
    sleep 0.02
  done
}

# After CMD: says when the run hit its own cap, and turns exit 0 into 137 then. memory.events.local leaves out smaller
# limits inside the run: a test binary that hits its own is a leak in the test.
finish_run() {
  local key value ooms=0 limit hint=
  [ -n "$slice" ] || return 0
  { while read -r key value; do
    if [ "$key" = oom ]; then ooms=$value; fi
  done < "$slices/$slice/memory.events.local"; } 2>/dev/null || true
  if [ "$ooms" -gt 0 ]; then
    limit="$cap MB"
    if [ $((cap % 1024)) -eq 0 ]; then limit="$((cap / 1024)) GB"; fi
    if [ "$size" = normal ]; then hint=", or set RUN_SIZE=big"; fi
    echo "build-slot: hit its hard cap of $limit; not a test failure. Run fewer packages at once$hint" >&2
    if [ "$rc" -eq 0 ]; then rc=137; fi
  fi
  drop_own_slice
}

# In the foreground: CMD keeps the process group, the stdin and the signals of the caller.
run_bench() {
  [ "$caps" = on ] || exec "$@"
  read_cap big
  name_slice
  make_slice || exec "$@"
  run=(nice -n 0 "$@")
  wrap_run
  rc=0
  "${run[@]}" || rc=$?
  trap '' HUP INT TERM
  finish_run
  exit "$rc"
}
