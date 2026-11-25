#!/usr/bin/env bash
# One benchmark run on a quiet machine (test/speed/README.md). It waits up to WAIT_MINUTES (default
# 40) for WSL's one-minute load average to fall below 1 and Windows' CPU load below 30 % (two readings 10 s apart),
# says whether they did, reads the load at that moment and passes it to bench.js (LIVEMD2TEX_SPEED_START_LOAD:
# wslLoad, windowsCpuPct, power), and runs bench.js with the label and the remaining arguments. bench.js records what
# it was given, so compare.js fails a run that started busy. It refuses to start on battery. WSL's load is read
# without starting WSL's virtual machine: a WSL that is not running has load 0, and reading /proc/loadavg would start it and take memory (about
# 1.7 GB on the laptop of the first measurements) that the benchmark then misses at its start. The whole output also
# goes to OUT/<label>.log (OUT: the --out given to bench.js, else ../speed_runs). Variables the run needs
# (LIVEMD2TEX_SPEED_STANDBY, LIVEMD2TEX_SPEED_EARLY) pass through the environment. Run from the repository root, after
#   node scripts/build.mjs --speed-probe && node scripts/stage-engine.mjs --data && npx tsc -p tsconfig.json
# Usage:
#   bash test/speed/measure.sh LABEL [bench.js options...]
set -u
if [ "$#" -lt 1 ]; then
  echo "usage: bash test/speed/measure.sh LABEL [bench.js options...]" >&2
  exit 2
fi
LABEL="$1"
shift
CODE="${CODE:-$LOCALAPPDATA/Programs/Microsoft VS Code/Code.exe}"
OUT=../speed_runs
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  if [ "${args[$i]}" = "--out" ] && [ $((i + 1)) -lt ${#args[@]} ]; then
    OUT="${args[$((i + 1))]}"
  fi
done

# A WSL that is not running has load 0 (listing the running distributions does not start it).
wslup() {
  [ -n "$(MSYS_NO_PATHCONV=1 wsl -l --running -q 2>/dev/null | tr -d '\0\r' | grep -i ubuntu)" ]
}
wslload() {
  if wslup; then wsl -d Ubuntu -- cat /proc/loadavg 2>/dev/null | cut -d' ' -f"${1:-1}"; else echo 0; fi
}
winload() {
  powershell -NoProfile -Command '(Get-CimInstance Win32_Processor).LoadPercentage' | tr -d '\r'
}
power() {
  # LIVEMD2TEX_SPEED_POWER_OVERRIDE (mains, battery, no battery) stands in for the reading, for the dry run.
  if [ -n "${LIVEMD2TEX_SPEED_POWER_OVERRIDE:-}" ]; then echo "$LIVEMD2TEX_SPEED_POWER_OVERRIDE"; return; fi
  powershell -NoProfile -Command '$b = Get-CimInstance Win32_Battery; if ($b) { if ($b.BatteryStatus -eq 2) { "mains" } else { "battery" } } else { "no battery" }' | tr -d '\r'
}
freegb() {
  powershell -NoProfile -Command '[math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory/1MB,1)' | tr -d '\r'
}

# A run on battery is refused before anything waits (fix 1g); bench.js reads the status again and stops at the first
# reading that is not mains.
refuse_battery() {
  if [ "$(power)" = "battery" ]; then
    echo "== refusing to measure: the machine is on battery; plug it in and start again" >&2
    exit 3
  fi
}
refuse_battery

waited=0
quiet=0
if [ "${QUICK:-}" = 1 ]; then
  # The second and later shard of a batch (ledgerQueue.ts): the hold has just seen a quiet machine, so one reading of the
  # load, not two 10 s apart (about 5 s of overhead in place of about 35 s). The reading is still recorded and compare.js still judges it.
  l="$(wslload)"
  w1="$(winload)"
  if awk "BEGIN { exit !($l < 1.0 && $w1 < 30) }"; then
    echo "== quiet (WSL $l, Windows $w1 %), quick check for a shard of the same batch"
    quiet=1
    waited="$(( ${WAIT_MINUTES:-40} * 60 ))"
  fi
  # Not quiet: the ordinary wait below runs.
fi
while [ "$waited" -lt "$(( ${WAIT_MINUTES:-40} * 60 ))" ]; do
  l="$(wslload)"
  w1="$(winload)"
  sleep 10
  w2="$(winload)"
  if awk "BEGIN { exit !($l < 1.0 && $w1 < 30 && $w2 < 30) }"; then
    echo "== quiet (WSL $l, Windows $w1 % and $w2 %) after ${waited} s"
    quiet=1
    break
  fi
  sleep 20
  waited=$(( waited + 30 ))
done
if [ "$quiet" = 0 ]; then
  echo "== still busy after ${WAIT_MINUTES:-40} minutes: the run below starts busy, and compare.js will fail it"
fi

refuse_battery
wsl="$(wslload)"
win="$(winload)"
pw="$(power)"
echo "== $(date -u +%H:%M:%S) load: windows ${win} % | free $(freegb) GB | wsl ${wsl} | power ${pw}"
echo "== run ${LABEL}: $*"
mkdir -p "$OUT"
LIVEMD2TEX_SPEED_START_LOAD="{\"wslLoad\":${wsl:-null},\"windowsCpuPct\":${win:-null},\"power\":\"${pw}\"}" \
ELECTRON_RUN_AS_NODE=1 "$CODE" out/test/speed/bench.js --label "$LABEL" "$@" 2>&1 | tee "$OUT/$LABEL.log"
exit "${PIPESTATUS[0]}"
