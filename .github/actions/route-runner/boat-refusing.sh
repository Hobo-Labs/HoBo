#!/usr/bin/env bash
set -uo pipefail
label="${BOAT_LABEL:-boat}"
window="${BOAT_REFUSAL_WINDOW_MINUTES:-120}"
quota_window="${BOAT_QUOTA_WINDOW_MINUTES:-1440}"
start_limit="${FAILED_AT_START_SECONDS:-60}"
refusal_limit="${FAILED_AT_START_LIMIT:-2}"
now="$(date -u +%s)"
since="$(date -u -d "@$((now - quota_window * 60))" +%Y-%m-%dT%H:%M:%SZ)"
runs="$(gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/${BOAT_WORKFLOW:-hobo-ci.yml}/runs?event=merge_group&created=%3E%3D${since}&per_page=40" --jq '.workflow_runs[].id')" || exit 0
jobs=""
for run in $runs; do
  jobs+="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${run}/jobs?per_page=100" | jq -r --arg label "$label" \
    '.jobs[] | select((.labels | length) == 1 and (.labels[0] | ascii_downcase) == $label and (.runner_name // "") != "" and .started_at != null) | [(.started_at | fromdateiso8601), ((.completed_at // "") | if . == "" then 0 else fromdateiso8601 end), (.conclusion // ""), .id, (if any(.steps[]?; .name == "Set up runner" and .conclusion == "failure") then "setup" else "" end)] | @tsv' 2>/dev/null)"$'\n'
done
newest="$(printf '%s' "$jobs" | awk -F'\t' 'NF >= 2 && $1 != ""' | sort -t$'\t' -k1,1nr)"
read -r refused setup_job setup_completed < <(printf '%s\n' "$newest" | awk -F'\t' -v now="$now" -v limit="$start_limit" -v window="$((window * 60))" '
  $1 != "" {
    started = $1; completed = $2; conclusion = $3
    if (completed > 0 && conclusion == "failure" && $5 == "setup") {
      if (setup == "") { setup = $4; setup_at = completed }
      if (now - started <= window) refused++
      next
    }
    if (completed > 0 && conclusion == "failure" && completed - started <= limit) {
      if (now - started <= window) refused++
      next
    }
    if (completed > 0 || now - started > limit) exit
  }
  END { print refused + 0, (setup == "" ? "-" : setup), setup_at + 0 }')
reset=0
if [ "$setup_job" != "-" ]; then
  at="$(gh api "repos/${GITHUB_REPOSITORY}/actions/jobs/${setup_job}/logs" 2>/dev/null | grep -oE 'start again at [0-9]{2}:[0-9]{2} UTC' | tail -1 | grep -oE '[0-9]{2}:[0-9]{2}')"
  if [ -n "$at" ]; then
    reset="$(date -u -d "$(date -u -d "@${setup_completed}" +%Y-%m-%d) ${at}" +%s)"
    [ "$reset" -le "$setup_completed" ] && reset=$((reset + 86400))
  elif [ "$refused" -lt "$refusal_limit" ] && [ $((now - setup_completed)) -le $((window * 60)) ]; then
    refused="$refusal_limit"
  fi
fi
if [ "$reset" -gt "$now" ]; then
  echo "::notice title=hobo-ci-boat-refusing::${label} refused job ${setup_job} at runner setup and accepts new starts again at $(date -u -d "@${reset}" +%H:%MZ); merge-group jobs stay on GitHub-hosted runners"
  echo "refusing=true" >> "$GITHUB_OUTPUT"
elif [ "$refused" -ge "$refusal_limit" ]; then
  echo "::notice title=hobo-ci-boat-refusing::${refused} ${label} job(s) failed within ${start_limit}s of starting since its last sustained job; merge-group jobs stay on GitHub-hosted runners"
  echo "refusing=true" >> "$GITHUB_OUTPUT"
else
  echo "refusing=false" >> "$GITHUB_OUTPUT"
fi
