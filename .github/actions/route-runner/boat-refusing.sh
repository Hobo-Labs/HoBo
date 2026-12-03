#!/usr/bin/env bash
set -uo pipefail
label="${BOAT_LABEL:-boat}"
window="${BOAT_REFUSAL_WINDOW_MINUTES:-1440}"
start_limit="${FAILED_AT_START_SECONDS:-60}"
refusal_limit="${FAILED_AT_START_LIMIT:-2}"
now="$(date -u +%s)"
since="$(date -u -d "@$((now - window * 60))" +%Y-%m-%dT%H:%M:%SZ)"
runs="$(gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/hobo-ci.yml/runs?event=merge_group&created=%3E%3D${since}&per_page=40" --jq '.workflow_runs[].id')" || exit 0
jobs=""
for run in $runs; do
  jobs+="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${run}/jobs?per_page=100" | jq -r --arg label "$label" \
    '.jobs[] | select((.labels | length) == 1 and (.labels[0] | ascii_downcase) == $label and (.runner_name // "") != "" and .started_at != null) | [(.started_at | fromdateiso8601), ((.completed_at // "") | if . == "" then 0 else fromdateiso8601 end), (.conclusion // "")] | @tsv' 2>/dev/null)"$'\n'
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
