#!/usr/bin/env bash
# analyze-run.sh <run_dir>: per-run receipt facts from the timestamped CI output and the
# process sampler: runtime, worker concurrency, test rows in completion order with
# reconstructed start times (end stamp minus the reported duration), overlaps for the
# CI-red verbatim case, totals, failures.
set -uo pipefail
run_dir=$1
ts_log="$run_dir/ci-output.ts.log"
samples="$run_dir/process-samples.txt"
echo "## run $run_dir"
grep -E '^(label|head|groups=|groups_sha256|scope|started_utc|ended_utc|rc=|vitest_results_cache)' "$run_dir/receipt.txt"
grep -E '^(node=|cgroup=)' "$run_dir/env.txt"
echo "## runtime + worker concurrency (process sampler, pid namespace = this run only)"
awk '
  /^--- /{ if (n>0){ if (w>max) max=w; if (w==2) two++; samples++ }; w=0; n=1; next }
  /experimental-import-meta-resolve/ && /vitest/ { w++ }
  /\/bun\b/ { bun++ }
  /node\/v26\.12\.1\/bin\/node/ { n2612++ }
  END { if (n>0){ if (w>max) max=w; if (w==2) two++; samples++ }
        printf "samples=%d max_concurrent_vitest_fork_workers=%d samples_with_2_workers=%d node_v26.12.1_proc_lines=%d bun_lines=%d\n", samples, max, two, n2612, bun+0 }
' "$samples"
# rows: end_rel status dur start_rel file :: case   (shared parser)
rows() {
  awk '
    { t=$1; sub(/^[0-9.]+ /,""); line=$0 }
    !t0 && /\[shard:/ { t0=t }
    /\[shard:[^]]*\] +(✓|×) / {
      status = (line ~ / × /) ? "FAIL" : "ok"
      s=line; sub(/.*\((gateway-server-parallel|gateway-server-native)\)\|? +/,"",s)
      dur=0; if (match(s, /[0-9]+ms$/)) { dur=substr(s, RSTART, RLENGTH-2)+0 }
      sub(/ [0-9]+ms$/,"",s)
      n=index(s," > "); file=substr(s,1,n-1); name=substr(s,n+3)
      sub(/^src\/gateway\/server\./,"",file)
      rel=t-t0; st=rel-dur/1000
      printf "%8.2f\t%s\t%d\t%8.2f\t%s\t%s\n", rel, status, dur, st, file, name
    }' "$ts_log"
}
echo "## test rows (completion order): end_rel_s status duration_ms start_rel_s file :: case"
rows | awk -F'\t' '{ printf "%s %-4s %6d %s %s :: %s\n", $1, $2, $3, $4, $5, $6 }'
echo "## overlap with the CI-red case (keeps a child result from closing or reopening ...)"
rows | awk -F'\t' '
  { k++; E[k]=$1+0; S[k]=$4+0; F[k]=$2; N[k]=$5 " :: " $6 }
  END {
    for (i=1;i<=k;i++) if (N[i] ~ /keeps a child result from closing/) {
      printf "target: [%.2f, %.2f] %s %s\n", S[i], E[i], F[i], N[i]
      for (j=1;j<=k;j++) if (j!=i && S[j] < E[i] && E[j] > S[i]) printf "  overlaps [%.2f, %.2f] %s %s\n", S[j], E[j], F[j], N[j]
    }
  }'
echo "## totals"
grep -E '^\[shard:[^]]*\] +(Test Files|Tests) ' "$run_dir/ci-output.log" | sed -E 's/\[shard:[^]]*\] +//'
grep -E '^=== RESULT' "$run_dir/ci-output.log"
echo "## failures: first error line per FAIL block"
grep -nE -A1 '^\[shard:[^]]*\] +FAIL ' "$run_dir/ci-output.log" | grep -vE '\] +FAIL |^--$' | sed -E 's/^[0-9]+-\[shard:[^]]*\] +//' | sort | uniq -c | head -10
grep -nE 'Errors  [0-9]+ error|Worker exited unexpectedly|Failed Suites|Unhandled|memory pressure|ETIMEDOUT|EADDRINUSE' "$run_dir/ci-output.log" | head -10
