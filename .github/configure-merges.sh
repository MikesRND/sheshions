#!/usr/bin/env bash
set -euo pipefail

repo=repos/MikesRND/sheshions
gh api --method PATCH "$repo" --silent \
  -F allow_squash_merge=true -F allow_merge_commit=false -F allow_rebase_merge=false \
  -f squash_merge_commit_title=PR_TITLE -f squash_merge_commit_message=BLANK
echo 'Squash-only merging is enabled. The PR title supplies the commit subject.'

rulesets="$repo/rulesets"
id=$(gh api --paginate "$rulesets?includes_parents=false" \
  --jq '.[] | select(.name == "Sheshions pull requests") | .id')
method=POST
endpoint=$rulesets
if [[ -n $id ]]; then
  method=PUT
  endpoint="$rulesets/$id"
fi

gh api --method "$method" "$endpoint" --input - --jq '.name + " ruleset: " + .enforcement' <<'JSON'
{
  "name": "Sheshions pull requests",
  "target": "branch",
  "enforcement": "active",
  "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
  "rules": [
    {
      "type": "pull_request",
      "parameters": {
        "allowed_merge_methods": ["squash"],
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "required_status_checks": [
          {"context": "Conventional PR title"},
          {"context": "Verify on Node 22.x"},
          {"context": "Verify on Node 24.x"},
          {"context": "Verify on Node 26.x"}
        ],
        "strict_required_status_checks_policy": false
      }
    }
  ]
}
JSON
