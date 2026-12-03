#!/usr/bin/env bash
set -euo pipefail

repo=${GITHUB_REPOSITORY:?}
bot=${BOT:-wasabi-factory[bot]}
cap=${REWORK_CAP:-3}
dry_run=${DRY_RUN:-false}
run_url=${RUN_URL:-local run}
if ! [[ $cap =~ ^[0-9]+$ ]]; then
  echo "REWORK_CAP must be a whole number, not '$cap'." >&2
  exit 1
fi

act() {
  if [ "$dry_run" = true ]; then
    printf 'Would run:'
    printf ' %q' "$@"
    echo
  else
    "$@"
  fi
}

pr=${PR:-}
if [ -z "$pr" ]; then
  pr=$(gh pr list --repo "$repo" --head "${BRANCH:?}" --state open --json number,isCrossRepository \
    --jq 'map(select(.isCrossRepository | not))[0].number // empty')
fi
if [ -z "$pr" ]; then
  echo "No open PR for ${BRANCH:-}."
  exit 0
fi

IFS=$'\t' read -r branch sha state < <(gh pr view "$pr" --repo "$repo" --json headRefName,headRefOid,state --jq '[.headRefName, .headRefOid, .state] | @tsv')
case "$branch" in
  factory/issue-*) issue=${branch#factory/issue-} ;;
  *) echo "PR #$pr is on $branch, not a factory branch."; exit 0 ;;
esac
if [ "$state" != OPEN ]; then
  echo "PR #$pr is $state."
  exit 0
fi

review=$(gh api "repos/$repo/commits/$sha/statuses" --jq 'map(select(.context == "factory/review"))[0].state // "none"')
IFS=$'\t' read -r ci_status ci_conclusion ci_attempt < <(
  gh run list --repo "$repo" --workflow CI --commit "$sha" --event pull_request --limit 1 \
    --json status,conclusion,attempt --jq '.[0] // {} | [.status // "none", .conclusion // "", .attempt // 0] | @tsv')
echo "PR #$pr (issue #$issue) at $sha: review $review, CI $ci_status $ci_conclusion (attempt $ci_attempt)"

if [ "$review" = pending ] || [ "$review" = none ] || [ "$ci_status" != completed ]; then
  echo "Waiting until both the review and CI finish on $sha."
  exit 0
fi

reasons=()
[ "$review" = failure ] && reasons+=("the factory review has findings")
case "$ci_conclusion" in
  success | skipped | neutral | cancelled) ;;
  failure | timed_out)
    if [ "$ci_attempt" -lt 2 ]; then
      echo "CI ended $ci_conclusion on its first attempt; its rerun decides."
      exit 0
    fi
    reasons+=("CI ended $ci_conclusion on a rerun too") ;;
  *) reasons+=("CI ended $ci_conclusion") ;;
esac
if [ "${#reasons[@]}" -eq 0 ]; then
  echo "Nothing to rework."
  exit 0
fi
printf -v why '%s and ' "${reasons[@]}"
why=${why% and }

labels=$(gh issue view "$issue" --repo "$repo" --json labels --jq '[.labels[].name] | join(",")')
case ",$labels," in
  *,factory:working,* | *,factory:rework,* | *,factory:blocked,* | *,factory:needs-human,*)
    echo "Issue #$issue is already labeled $labels."
    exit 0 ;;
esac

rounds=$(BOT=$bot gh api --paginate "repos/$repo/issues/$pr/comments" \
  --jq '.[] | select(.user.login == env.BOT and (.body | test("^Rework round [0-9]+ of [0-9]+ for [0-9a-f]{40}:"))) | .body | split("\n")[0]')
if grep -q "$sha" <<<"$rounds"; then
  echo "A rework already answered $sha."
  exit 0
fi
done_rounds=$(grep -c . <<<"$rounds" || true)

if [ "$done_rounds" -ge "$cap" ]; then
  act gh issue edit "$issue" --repo "$repo" --add-label factory:needs-human
  act gh pr comment "$pr" --repo "$repo" --body "The factory stopped after $done_rounds rework rounds: at $sha, $why. The newest factory review and the PR's checks list what's still open. Run: $run_url"
  exit 0
fi

round=$((done_rounds + 1))
act gh issue edit "$issue" --repo "$repo" --add-label factory:rework
act gh pr comment "$pr" --repo "$repo" --body "Rework round $round of $cap for $sha: $why. Run: $run_url"
