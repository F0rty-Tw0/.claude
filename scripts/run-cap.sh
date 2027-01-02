# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154 # shared with build-slot, which sources this file and sets its settings first
# run-cap.sh — the hard memory cap of one heavy run, what a run is expected to need, the room that the running runs
# leave (also for `build-slot --room`), and the hold of the newest run when memory gets tight.
# A run gets its own slice, build-run<pid>x<start in ms>.slice, below build.slice. Everything CMD starts counts
# toward its MemoryMax, so a run that grows too large kills only itself. No dash after "run": a dash means a child slice.
NORMAL_CAP_MB=8192 # a first incremental build of the seamboard tests takes up to 6.8 GB
BIG_CAP_MB=11264
slices= # cgroup folder of build.slice
slice=  # slice of this run, from its reservation until it runs without a cap
key=    # what the history knows this run by; empty: no history
peak=0  # highest real use seen, MiB
held_at= # start of the hold, ms; empty: not on hold
held_ms=0 # length of the holds that are over
hit_cap=
HOLD_GAP_MS=10000 # one hold, one go-on or one stop needs time to show in MemAvailable before the next
CPU_WINDOW_MS=5000
cpu_log=() # "ms idle all" of the last CPU_WINDOW_MS, oldest first

# Milliseconds, not whole seconds: a seconds clock lets a 2 s gap pass after 1.01 s.
now_ms() { local us=${EPOCHREALTIME//[!0-9]/}; echo $((us / 1000)); }

# On only with a user systemd that has the memory controller, and a systemd-run that can leave $x in CMD alone (254+).
# BUILD_CAPS=off comes last: a run without a cap still reads how far the capped ones beside it can grow.
caps_ready() {
  local tool manager
  for tool in busctl systemctl systemd-run; do command -v "$tool" >/dev/null || return 1; done
  [[ $(systemd-run --help 2>/dev/null) == *--expand-environment* ]] || return 1
  manager=$(systemctl --user show -p ControlGroup --value -- -.slice 2>/dev/null) || return 1
  [ -n "$manager" ] && [ -r "/sys/fs/cgroup$manager/memory.current" ] || return 1
  slices="/sys/fs/cgroup$manager/build.slice"
  [ "${BUILD_CAPS:-}" != off ]
}

# Prints normal or big, a space, and the shape of CMD: what decides how much memory it takes. Big: cargo with --workspace, --all or three -p/--package in one command; nx; turbo.
# Reads the words of CMD, and those of a `bash -c` text with its quotes, comments and separators.
# RUN_SIZE wins over the rule: first one set inside CMD (big wins over normal), then the one of the environment.
# Shape: the commands without wrappers, settings and output filters. Of cargo only the words that decide what is built and
# how much at once: subcommand, packages, features, profile, platform, targets (--lib, --test x), --no-run, jobs and nextest's
# threads, each in one form (--test=x, -j=4). A test filter and what follows -- do not change it. Of all others every word,
# so a doubt means no history.
run_size() {
  # shellcheck disable=SC2016 # $ belongs to awk
  local rule='
    function start_command(d) {
      cargo[d] = shell[d] = text[d] = packages[d] = words[d] = named[d] = tested[d] = 0
      program[d] = wrapper[d] = option[d] = ""
    }
    function end_command(d,    i, j, w) {
      if (program[d] == "cargo")
        for (i = 2; i <= words[d]; i++) {
          w = word_of[d, i]
          for (j = i - 1; j > 0 && word_of[d, j] > w; j--) word_of[d, j + 1] = word_of[d, j]
          word_of[d, j + 1] = w
        }
      if (program[d] != "" && program[d] !~ /^(tail|head|grep|rg|tee|echo|set|export)$/ && (words[d] || !shell[d])) {
        shape = shape ";" program[d]
        for (i = 1; i <= words[d]; i++) shape = shape " " word_of[d, i]
      }
      start_command(d)
    }
    function keep(w, d) { word_of[d, ++words[d]] = w }
    function note(w, name, d) {
      if (program[d] == "") {
        if (w ~ /^[A-Za-z_][A-Za-z0-9_]*=/) return
        if (wrapper[d] != "" && w ~ /^(-.*|[0-9.]+[smhd]?|gate|bench)$/) return
        if (wrapper[d] == "flock") wrapper[d] = "its lock file"
        else if (name ~ /^(cpu-lock|build-slot|nice|flock|env|rtk|timeout|time|exec|command|nohup|setsid)$/) wrapper[d] = name
        else program[d] = name
        return
      }
      if (program[d] != "cargo") { keep(w, d); return }
      if (w == "--") tested[d] = 1
      if (tested[d]) return
      if (option[d] != "") { keep(option[d] "=" w, d); option[d] = ""; return }
      sub(/^--package/, "-p", w)
      sub(/^--jobs/, "-j", w)
      if (w ~ /^(-p|-j|-F|--features|--profile|--cargo-profile|--manifest-path|--exclude|--target|--build-jobs|--test-threads|--bin|--test|--bench|--example)$/) { option[d] = w; return }
      if (w ~ /^-[pj][^=]/) w = substr(w, 1, 2) "=" substr(w, 3)
      if (w ~ /^(-p=|-j=|-F|--features=|--profile=|--cargo-profile=|--manifest-path=|--exclude=|--target=|--build-jobs=|--test-threads=|--no-default-features$|--workspace$|--all|--release$|-r$)/) keep(w, d)
      else if (w ~ /^(--(bin|test|bench|example)=|--(lib|bins|tests|benches|examples|doc|no-run)$)/) keep(w, d)
      else if (!named[d] && w !~ /^[-+]/) { named[d] = 1; keep(w, d) }
    }
    function take(w, d,    name) {
      if (text[d]) { text[d] = 0; scan(w, d + 1); return }
      if (w ~ /^RUN_SIZE=(normal|big)$/) { if (asked != "big") asked = substr(w, 10); return }
      name = w
      sub(/.*\//, "", name)
      if (!(shell[d] && w ~ /^-[a-z]*c$/)) note(w, name, d)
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
          if (c !~ /[ \t]/) end_command(d)
        }
        else { word = word c; open = 1 }
      }
      if (open) take(word, d)
      end_command(d)
    }
    BEGIN {
      size = "normal"
      if (ENVIRON["RUN_SIZE"] ~ /^(normal|big)$/) preset = ENVIRON["RUN_SIZE"]
      for (n = 1; n < ARGC; n++) take(ARGV[n], 0)
      end_command(0)
      print (asked != "" ? asked : preset != "" ? preset : size) " " shape
    }'
  awk "$rule" "$@" 2>/dev/null || echo normal
}

# Sets size and cap (MiB) of this run from what run_size prints.
read_cap() {
  size=${1%% *}
  cap=$NORMAL_CAP_MB
  if [ "$size" = big ]; then cap=$BIG_CAP_MB; fi
  cap=$(positive_or "${BUILD_CAP_MB:-}" "$cap")
}

# MiB as GB, one decimal, rounded down.
gb() { echo "$(($1 / 1024)).$(($1 % 1024 * 10 / 1024))"; }

# read_key TEXT — sets key from what run_size prints. A checksum, since the words of CMD can hold secrets. The common git
# folder: worktrees share it. The folder inside the repo: cargo builds other packages there. The cap: a run that hit a
# small one says nothing about a larger one.
read_key() {
  local repo=${PWD##*/} common='' prefix='' sum
  key=
  [[ $1 == *" ;"* ]] || return 0
  { read -r common; read -r prefix; } < <(git rev-parse --path-format=absolute --git-common-dir --show-prefix 2>/dev/null) || true
  if [[ $common == /*/* ]]; then repo=${common%/*} repo=${repo##*/}; else common=; fi
  sum=$(printf '%s\n' "$repo" "$common" "$prefix" "$cap" "${1#* }" | cksum)
  key=${repo//[^A-Za-z0-9._-]/_}:${sum%% *}
}

# Prints the MiB this run is expected to need: the highest use of the last 5 runs with its key plus 20%, at most the cap.
expected_need() {
  local most=''
  # shellcheck disable=SC2016 # $ belongs to awk
  local rule='$2 == key { last[n++ % 5] = $1 } END { for (i in last) if (last[i] + 0 > most) most = last[i] + 0; print most }'
  if [ -n "$key" ]; then most=$(awk -v key="$key" "$rule" "$dir/history" 2>/dev/null) || true; fi
  if [[ $most =~ ^[1-9][0-9]{0,6}$ ]] && [ $(((most * 6 + 4) / 5)) -lt "$cap" ]; then echo $(((most * 6 + 4) / 5)); else echo "$cap"; fi
}

# After CMD ended by itself, or was stopped to free memory: a stopped one that outgrew its estimate would else start again
# with the same low one. A run that failed or was stopped may have ended early, so it only ever raises the estimate.
record_use() {
  local used=$peak
  if [ -n "$hit_cap" ]; then used=$cap
  elif [ "$rc" -ne 0 ] && [ "$used" -le "$expect" ]; then return 0; fi
  if [ -z "$key" ] || [ "$used" -eq 0 ]; then return 0; fi
  (
    flock -w 5 9 || exit 0
    echo "$used $key" >> "$dir/history"
    [ "$(wc -l < "$dir/history")" -le 1000 ] || { tail -n 500 "$dir/history" > "$dir/history.new" && mv -f "$dir/history.new" "$dir/history"; }
  ) 9>"$dir/history.lock" 2>/dev/null || true
}

name_slice() { slice="build-run$$x$(now_ms).slice"; }

make_slice() {
  local manager=(org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager)
  # Inside another run the address of the bus is off (wrap_run); without one busctl takes the bus of the user.
  local on_bus=() error
  [ "${DBUS_SESSION_BUS_ADDRESS:-}" != disabled: ] || on_bus=(env -u DBUS_SESSION_BUS_ADDRESS)
  if error=$(${on_bus[@]+"${on_bus[@]}"} busctl --user call "${manager[@]}" StartTransientUnit 'ssa(sv)a(sa(sv))' "$slice" fail \
    2 MemoryMax t $((cap * 1048576)) MemorySwapMax t 0 0 2>&1 >/dev/null); then return 0; fi
  tell "could not make a memory cap, running without one${error:+ ($error)}"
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

# use_mb SLICE — sets use, the MiB a run holds; empty when unreadable. Page cache is no use: MemAvailable already counts
# it as free.
use_mb() {
  local current file='' shmem='' name value
  use=
  { read -r current < "$slices/$1/memory.current"; } 2>/dev/null || return 0
  { while read -r name value; do
    case $name in file) file=$value ;; shmem) shmem=$value ;; esac
  done < "$slices/$1/memory.stat"; } 2>/dev/null || true
  if [ -z "$file" ] || [ -z "$shmem" ]; then return 0; fi
  use=$(((current - file + shmem + 1048575) / 1048576))
  if [ "$use" -lt 0 ]; then use=0; fi
}

# growth_mb CAP SLICE [NEED] — how far a run is still expected to grow: to its need, and once above that to its cap.
growth_mb() {
  local use left
  use_mb "$2"
  if [ -z "$use" ]; then echo "$1"; return; fi
  left=$((${3:-$1} - use))
  if [ "$left" -lt 0 ]; then left=$(($1 - use)); fi
  if [ "$left" -lt 0 ]; then left=0; fi
  echo "$left"
}

is_frozen() {
  local state=
  { read -r state < "$slices/$1/cgroup.freeze"; } 2>/dev/null || true
  [ "$state" = 1 ]
}

# Sets busy, going (not on hold) and growth (MiB) from every held slot file, and who is oldest and newest, as
# "<start> <slice>". A slot without a valid reservation counts as a normal run. Only a run with an info file of its own
# watches itself, so only such a run can be the newest; one of the version before has none.
# flock -s: the probes of two runs at once must not take each other for a busy slot.
read_runs() {
  local file held name start need of
  busy=0 going=0 growth=0 oldest='' newest='' newest_going='' oldest_held=''
  for file in "$dir"/slot.*.lock; do
    [ -e "$file" ] || continue
    if flock -n -s "$file" true; then continue; fi
    busy=$((busy + 1))
    held='' name='' start='' need='' of=''
    read -r held name < "$file" || true
    [[ "$held $name" =~ ^[1-9][0-9]*\ build-run[0-9]+x[0-9]+\.slice$ ]] || { held=$NORMAL_CAP_MB; name=none; }
    { read -r start need of < "${file%.lock}.info"; } 2>/dev/null || true
    if [ "$of" != "$name" ] || ! [[ "$start $need" =~ ^[0-9]+\ [1-9][0-9]*$ ]]; then
      need=$held of=none start=${name##*x} start=${start%.slice}
      [ "$name" != none ] || start=0
    fi
    growth=$((growth + $(growth_mb "$held" "$name" "$need")))
    if [ -z "$oldest" ] || [ "$start" -lt "${oldest% *}" ]; then oldest="$start $name"; fi
    if is_frozen "$name"; then
      if [ -z "$oldest_held" ] || [ "$start" -lt "${oldest_held% *}" ]; then oldest_held="$start $name"; fi
    else
      going=$((going + 1))
      if [ "$of" != none ] && { [ -z "$newest_going" ] || [ "$start" -gt "${newest_going% *}" ]; }; then newest_going="$start $name"; fi
    fi
    if [ "$of" != none ] && { [ -z "$newest" ] || [ "$start" -gt "${newest% *}" ]; }; then newest="$start $name"; fi
  done
}

# Sets avail and total in MiB, or na. No number behind a name: na too, 0 would hold back every run.
read_memory() {
  local key kb rest
  avail=na total=na
  [ -r "$meminfo" ] || return 0
  while read -r key kb rest; do
    [[ $kb =~ ^[0-9]+$ ]] || continue
    case $key in MemAvailable:) avail=$((kb / 1024)) ;; MemTotal:) total=$((kb / 1024)) ;; esac
  done < "$meminfo"
}

# Sets cores and, once the log covers CPU_WINDOW_MS, idle: the idle cores over that time, in tenths. No file or no numbers: no idle.
read_cpu() {
  local name user nice system rest irq softirq steal waiting unused now count=0 at was_unused was_all all
  idle=
  [ -r "$cpustat" ] || return 0
  while read -r name user nice system unused waiting irq softirq steal rest; do
    case $name in
      cpu) [[ $user$nice$system$unused$waiting$irq$softirq$steal =~ ^[0-9]+$ ]] || return 0
        unused=$((unused + waiting)) all=$((user + nice + system + unused + irq + softirq + steal))
        now=$(now_ms)
        cpu_log+=("$now $unused $all") ;;
      cpu*) count=$((count + 1)) ;;
      *) break ;;
    esac
  done < "$cpustat"
  if [ "$count" -eq 0 ] || [ -z "${now:-}" ]; then return 0; fi
  cores=$count
  while [ "${#cpu_log[@]}" -gt 1 ] && [ $((now - ${cpu_log[1]%% *})) -ge "$CPU_WINDOW_MS" ]; do cpu_log=("${cpu_log[@]:1}"); done
  read -r at was_unused was_all <<< "${cpu_log[0]}"
  read -r now unused all <<< "${cpu_log[${#cpu_log[@]} - 1]}"
  if [ $((now - at)) -lt "$CPU_WINDOW_MS" ] || [ "$all" -le "$was_all" ]; then return 0; fi
  idle=$(((unused - was_unused) * cores * 10 / (all - was_all)))
  # The time a core waits for a disk can go down.
  if [ "$idle" -lt 0 ]; then idle=0; fi
}

# stamp_ms NAME — the time in $dir/NAME, 0 without one.
stamp_ms() {
  local last=
  { read -r last < "$dir/$1"; } 2>/dev/null || true
  whole_or "$last" 0
}

# Each sets why, in words that a wait and --room share. short_of_memory takes the MiB needed, short_of_cores the idle cores.
short_of_memory() { why="avail $((avail / 1024))G < $((($1 + 1023) / 1024))G"; }
short_of_cores() { why="cpu $((idle / 10)).$((idle % 10)) of $cores cores idle, needs $1"; }
short_of_slots() { why="busy $busy, one run per core"; }

# Sets why, the reason to wait; empty admits. alone: this machine can never cover the need plus reserve.
check_room() {
  local need=$((expect + growth))
  why='' alone=''
  if [ "$caps" = on ]; then
    need=$((need + reserve_gb * 1024))
    if [ "$total" != na ] && [ "$total" -lt $((expect + reserve_gb * 1024)) ] && [ "$busy" -eq 0 ]; then alone=1; fi
  fi
  if [ "$busy" -ge "$cores" ]; then short_of_slots
  elif [ -z "$alone" ] && [ "$avail" != na ] && [ "$avail" -lt "$need" ]
    then short_of_memory "$need"
  elif [ "$busy" -eq 0 ]; then return 0
  elif [ -n "$idle" ] && [ "$idle" -lt $((BUILD_JOBS * 10)) ]
    then short_of_cores "$BUILD_JOBS"
  elif [ -z "$idle" ] && [ "${#cpu_log[@]}" -gt 0 ]; then why="measuring idle cores, busy $busy"
  elif [ $(($(now_ms) - $(stamp_ms last-admit))) -lt "$gap_ms" ]; then why="start gap, busy $busy"; fi
}

# Prints how many more normal runs without a history fit now, and why one more than that does not; 3 without any number.
# Unlike check_room it measures the CPU also when no run is busy: anything else may use the cores.
# The CPU comes first, since it takes 5 s and the memory should be read last. A file that never gives a number costs 6 s.
print_room() {
  local need=$((floor * 1024)) taken=0 count='' fits tick
  if [ "$caps" = on ]; then need=$NORMAL_CAP_MB taken=$((reserve_gb * 1024)); fi
  read_cpu
  for ((tick = 0; tick < 12; tick++)); do
    if [ -n "$idle" ] || [ "${#cpu_log[@]}" -eq 0 ]; then break; fi
    sleep 0.5
    read_cpu
  done
  read_runs
  read_memory
  taken=$((taken + growth))
  # A floor of 0 GB: the memory sets no limit.
  if [ "$avail" != na ] && [ "$need" -gt 0 ]; then
    count=$(((avail - taken) / need))
    if [ "$count" -lt 0 ]; then count=0; fi
    short_of_memory $((taken + (count + 1) * need))
  fi
  if [ -n "$idle" ]; then
    fits=$((idle / (BUILD_JOBS * 10)))
    if [ -z "$count" ] || [ "$fits" -lt "$count" ]; then count=$fits; short_of_cores $(((count + 1) * BUILD_JOBS)); fi
  fi
  [ -n "$count" ] || return 3
  fits=$((cores - busy))
  if [ "$fits" -lt 0 ]; then fits=0; fi
  if [ "$fits" -lt "$count" ]; then count=$fits; short_of_slots; fi
  echo "$count $why"
}

# <> and not >: opening must not wipe the reservation of a busy slot. The slot taken is emptied, whoever left it.
take_slot() {
  local i
  for ((i = 1; i <= cores; i++)); do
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
thaw() { { echo 0 > "$slices/$1/cgroup.freeze"; } 2>/dev/null || true; }

# signal_slice SIGNAL — to every process of this run, also one in a scope of its own. CMD itself while the slice has none yet.
signal_slice() {
  local pids
  mapfile -t pids < <(grep -rhs --include=cgroup.procs '^[1-9]' "$slices/$slice")
  kill "-$1" "${pids[@]:-$pid}" 2>/dev/null || true
}

# go_on WHY — ends the hold of this run.
go_on() {
  local ms=$(($(now_ms) - held_at))
  thaw "$slice"
  held_ms=$((held_ms + ms)) held_at=
  tell "goes on after $((ms / 1000)) s, $1"
}

# Slices that outlived their build-slot: it was killed, or left a child. An empty one whose process lives may be about to start CMD.
# One on hold goes on: nobody else would ever let it.
sweep_slices() {
  local path name
  for path in "$slices"/build-run*.slice; do
    name=${path##*/}
    [[ $name =~ ^build-run([0-9]+)x[0-9]+\.slice$ ]] || continue
    [ ! -d "/proc/${BASH_REMATCH[1]}" ] || continue
    if is_frozen "$name"; then thaw "$name"; fi
    if is_empty "$name"; then remove_slice "$name"; fi
  done
}

# For every line written while admit.lock or hold.lock is held. At most 1 s: a full pipe that nobody reads would else keep
# the lock, and with it every other run, for good. Without the locks: what outlives a killed build-slot must not hold them.
# In a subshell: a reader of stderr that went away must not kill build-slot, least of all while its CMD is on hold.
# 127: no `timeout`, as on macOS.
tell() {
  (
    for fd in ${afd:-} ${lfd:-} ${sfd:-}; do exec {fd}>&-; done
    timeout -s KILL 1 printf 'build-slot: %s\n' "$*" || [ "$?" -ne 127 ] || echo "build-slot: $*"
  ) >&2 2>/dev/null || true
}

# Once a second while CMD runs: measures it, and decides on a hold. One run decides at a time (hold.lock).
# The oldest run is never on hold, so something always moves: it may wait for a lock that another one on hold has. One that
# becomes the oldest while on hold goes on. Of those on hold the oldest goes on first, and the next one a gap later: what
# the first is about to take does not show in MemAvailable yet.
# Without hold.lock there is no decision, but CMD does not stay on hold for good: it goes on when the lock cannot be opened,
# and a hold ends at its limit also when the lock never comes free. Errors of a write to $dir are dropped: a reader of
# stderr that went away would make them kill build-slot.
watch_run() {
  local self="$admitted $slice" now lfd stop=
  use_mb "$slice"
  if [ "${use:-0}" -gt "$peak" ]; then peak=$use; fi
  sweep_slices
  read_memory
  if [ "$avail" = na ] || { [ -z "$held_at" ] && [ "$avail" -ge "$hold_mb" ]; }; then return 0; fi
  if ! { exec {lfd}>"$dir/hold.lock"; } 2>/dev/null; then
    [ -z "$held_at" ] || go_on "cannot open $dir/hold.lock"
    return 0
  fi
  if flock -w 1 "$lfd"; then
    read_runs
    now=$(now_ms)
    if [ -z "$held_at" ]; then
      if [ "$newest_going" = "$self" ] && [ "$oldest" != "$self" ] && [ "$going" -gt 1 ] \
        && [ $((now - $(stamp_ms last-hold))) -ge "$HOLD_GAP_MS" ] && [ -w "$slices/$slice/cgroup.freeze" ]; then
        { echo "$now" > "$dir/last-hold"; } 2>/dev/null
        held_at=$now # before the freeze, so that the EXIT trap always knows of it
        if { echo 1 > "$slices/$slice/cgroup.freeze"; } 2>/dev/null; then
          tell "on hold, only $(gb "$avail") GB of memory free; goes on when there is room"
        else held_at=; fi
      fi
    elif [ "$oldest_held" = "$self" ] \
      && { [ "$going" -eq 0 ] || [ "$oldest" = "$self" ] \
        || { [ "$avail" -ge $(($(growth_mb "$cap" "$slice" "$expect") + reserve_gb * 1024)) ] \
          && [ $((now - $(stamp_ms last-go-on))) -ge "$HOLD_GAP_MS" ]; }; }; then
      { echo "$now" > "$dir/last-go-on"; } 2>/dev/null
      go_on "$(gb "$avail") GB of memory free"
    elif [ "$avail" -lt "$stop_mb" ] && [ "$newest" = "$self" ] && [ $((now - $(stamp_ms last-stop))) -ge "$HOLD_GAP_MS" ]; then
      { echo "$now" > "$dir/last-stop"; } 2>/dev/null
      stop=1
    fi
  fi
  exec {lfd}>&-
  now=$(now_ms)
  if [ -n "$held_at" ] && [ $((now - held_at)) -gt "$hold_max_ms" ]; then stop=1; fi
  [ -n "$stop" ] || return 0
  tell "stopped to free memory ($(gb "$avail") GB free, on hold for $(((now - held_at) / 1000)) s); not a test failure. Run it again"
  end_cmd all
  rc=75
  record_use
  exit "$rc"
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
    hit_cap=1
    if [ "$rc" -eq 0 ]; then rc=137; fi
  fi
  drop_own_slice
}

# After finish_run: a run that was on hold and failed by itself ends with 75, unless it hit its own cap.
blame_hold() {
  [ -z "$held_at" ] || held_ms=$((held_ms + $(now_ms) - held_at))
  if [ "$rc" -eq 0 ] || [ "$held_ms" -eq 0 ] || [ -n "$hit_cap" ]; then return 0; fi
  tell "failed with exit code $rc, but it was on hold for $((held_ms / 1000)) s, so the failure may come from the pause. Run it again"
  rc=75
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
