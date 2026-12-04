#!/usr/bin/env bash
set -uo pipefail
label="${BOAT_LABEL:-boat}"
window="${BOAT_REFUSAL_WINDOW_MINUTES:-120}"
start_limit="${FAILED_AT_START_SECONDS:-60}"
refusal_limit="${FAILED_AT_START_LIMIT:-2}"
now="$(date -u +%s)"
since="$(date -u -d "@$((now - window * 60))" +%Y-%m-%dT%H:%M:%SZ)"
runs="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs?event=merge_group&created=%3E%3D${since}&per_page=40" --jq '.workflow_runs[].id')" || exit 0
jobs=""
for run in $runs; do
  jobs+="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${run}/jobs?per_page=100" | node -e '
    const fs = require("node:fs");
    const { jobs } = JSON.parse(fs.readFileSync(0, "utf8"));
    for (const job of jobs) {
      if (!Array.isArray(job.labels) || job.labels.length !== 1 ||
          typeof job.labels[0] !== "string" || job.labels[0].toLowerCase() !== process.argv[1] ||
          !job.runner_name || !job.started_at) continue;
      const started = Date.parse(job.started_at);
      const completed = job.completed_at ? Date.parse(job.completed_at) : 0;
      if (!Number.isFinite(started) || !Number.isFinite(completed)) continue;
      process.stdout.write(Math.floor(started / 1000) + "\t" + Math.floor(completed / 1000) + "\t" + (job.conclusion ?? "") + "\n");
    }
  ' "$label" 2>/dev/null)"$'\n'
done
refused="$(printf '%s' "$jobs" | awk -F'\t' 'NF >= 2 && $1 != ""' | sort -t$'\t' -k1,1nr | awk -F'\t' -v now="$now" -v limit="$start_limit" '
  {
    started = $1; completed = $2; conclusion = $3
    if (completed > 0 && conclusion == "failure" && completed - started <= limit) { refused++; next }
    if (completed > 0 || now - started > limit) exit
  }
  END { print refused + 0 }')"
if [ "$refused" -ge "$refusal_limit" ]; then
  echo "::notice title=hobo-ci-boat-refusing::${refused} ${label} job(s) failed within ${start_limit}s of starting since its last sustained job; merge-group jobs stay on GitHub-hosted runners"
  echo "refusing=true" >> "$GITHUB_OUTPUT"
else
  echo "refusing=false" >> "$GITHUB_OUTPUT"
fi
