#!/usr/bin/env bash
# verify-published-version.sh
#
# POST-publish verification for a release target: assert that an npm registry
# actually serves the version we just released, and that the dist-tag we
# published under points at it.
#
# Why this exists (#593): release.yml's only `npm view` calls were PRE-publish
# idempotency probes that set `already_published=true` to SKIP publishing.
# Nothing verified that publication happened. The workflow therefore went
# green while publishing nothing for ~3 months — npm `latest` sat at 1.32.0
# (2026-06-09) while the repo shipped through 1.42.x. See
# `.instructions/shared/mirrored-release-workflow.md` and constitution CD-3
# ("post-deploy smoke, integrity, or readiness checks before they are treated
# as successful").
#
# Two assertions, both required, each retried:
#   1. Existence — `npm view <pkg>@<version> version` returns exactly <version>.
#   2. Pointer   — `npm view <pkg>@<dist-tag> version` returns exactly
#                  <version>. For `--dist-tag latest` this is identical to the
#                  bar stated in #593: "`npm view … version` equals the
#                  release". Assertion 1 can pass while 2 fails when an older
#                  release still owns the dist-tag, which is exactly the
#                  user-visible lag the issue reported.
#
# Usage:
#   bash scripts/ci/verify-published-version.sh \
#     --package @scope/name \
#     --version 1.2.3 \
#     --registry https://registry.npmjs.org \
#     [--dist-tag latest] \
#     [--label npmjs] \
#     [--attempts 10] \
#     [--delay-seconds 15]
#
# Bounded retry, never an unbounded wait: registry propagation is not
# instantaneous, so the default budget is 10 attempts x 15s = up to 150s of
# polling, then a hard failure naming what was expected and what was served.
#
# Exit codes:
#   0  verified
#   1  verification failed (registry does not serve the released version, or
#      the dist-tag points elsewhere)
#   2  usage error — a required argument was missing or empty. Deliberately
#      NOT a silent success: an empty `--version` or `--package` is how a
#      "gate" quietly stops gating (#579, #584).

set -uo pipefail

PACKAGE=""
VERSION=""
REGISTRY=""
DIST_TAG=""
LABEL=""
ATTEMPTS="10"
DELAY_SECONDS="15"

usage() {
  sed -n '3,45p' "$0" >&2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --package)       PACKAGE="${2:-}"; shift 2 ;;
    --version)       VERSION="${2:-}"; shift 2 ;;
    --registry)      REGISTRY="${2:-}"; shift 2 ;;
    --dist-tag)      DIST_TAG="${2:-}"; shift 2 ;;
    --label)         LABEL="${2:-}"; shift 2 ;;
    --attempts)      ATTEMPTS="${2:-}"; shift 2 ;;
    --delay-seconds) DELAY_SECONDS="${2:-}"; shift 2 ;;
    -h|--help)       usage; exit 0 ;;
    *)
      echo "verify-published-version: unknown argument '$1'" >&2
      usage
      exit 2
      ;;
  esac
done

LABEL="${LABEL:-$REGISTRY}"

# ---------------------------------------------------------------------------
# Input validation. An empty input must be a loud failure, not a skipped check.
# ---------------------------------------------------------------------------
fail_usage() {
  echo "::error::verify-published-version [$LABEL]: $1" >&2
  exit 2
}

[ -n "$PACKAGE" ]  || fail_usage "--package is required and must not be empty."
[ -n "$VERSION" ]  || fail_usage "--version is required and must not be empty."
[ -n "$REGISTRY" ] || fail_usage "--registry is required and must not be empty."

case "$ATTEMPTS" in
  ''|*[!0-9]*) fail_usage "--attempts must be a positive integer, got '$ATTEMPTS'." ;;
esac
[ "$ATTEMPTS" -ge 1 ] || fail_usage "--attempts must be >= 1, got '$ATTEMPTS'."

case "$DELAY_SECONDS" in
  ''|*[!0-9]*) fail_usage "--delay-seconds must be a non-negative integer, got '$DELAY_SECONDS'." ;;
esac

command -v npm >/dev/null 2>&1 || fail_usage "npm is not on PATH; cannot verify publication."

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
# Poll one assertion until the registry serves $VERSION or the budget runs out.
#   $1 = npm spec to resolve
#   $2 = human description of what is being asserted
#
# The `npm view` call is made directly here rather than in a helper invoked via
# `$(...)`: a command substitution runs in a subshell, so raw npm error text
# assigned there never reaches the caller and the final message would report an
# empty reason. A verification step whose failure message is blank is only
# marginally better than no verification step.
assert_serves_version() {
  local spec="$1"
  local description="$2"
  local attempt=1
  local observed=""
  local raw=""

  while [ "$attempt" -le "$ATTEMPTS" ]; do
    observed=""
    if raw="$(npm view "$spec" version --registry="$REGISTRY" 2>&1)"; then
      # Strip CR, surrounding quotes and whitespace. `npm view <exact> version`
      # prints a bare version; defensive trimming keeps the comparison exact
      # rather than substring-ish.
      observed="$(printf '%s' "$raw" \
        | tr -d '\r' \
        | tail -n 1 \
        | sed -e "s/^[[:space:]]*//" -e "s/[[:space:]]*$//" -e "s/^'//" -e "s/'$//" -e 's/^"//' -e 's/"$//')"
    fi

    if [ -n "$observed" ] && [ "$observed" = "$VERSION" ]; then
      echo "  PASS  $description -> $observed (attempt $attempt/$ATTEMPTS)"
      return 0
    fi

    if [ -n "$observed" ]; then
      echo "  ...   $description -> '$observed' (want '$VERSION'), attempt $attempt/$ATTEMPTS"
    else
      echo "  ...   $description -> unresolved, attempt $attempt/$ATTEMPTS: $(printf '%s' "$raw" | tr '\n' ' ' | cut -c1-200)"
    fi

    if [ "$attempt" -lt "$ATTEMPTS" ]; then
      sleep "$DELAY_SECONDS"
    fi
    attempt=$((attempt + 1))
  done

  {
    echo "::error::Post-publish verification FAILED for $LABEL."
    echo "  assertion : $description"
    echo "  spec      : $spec"
    echo "  registry  : $REGISTRY"
    echo "  expected  : $VERSION"
    echo "  served    : ${observed:-<unresolved>}"
    echo "  npm said  : $(printf '%s' "$raw" | tr '\n' ' ' | cut -c1-400)"
    echo "  budget    : $ATTEMPTS attempt(s), ${DELAY_SECONDS}s apart"
    echo "The release tag was processed but the registry does not serve this"
    echo "version. Do not treat this release as published (constitution CD-3)."
  } >&2

  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### Post-publish verification FAILED — $LABEL"
      echo ""
      echo "| field | value |"
      echo "|---|---|"
      echo "| assertion | $description |"
      echo "| spec | \`$spec\` |"
      echo "| registry | $REGISTRY |"
      echo "| expected | \`$VERSION\` |"
      echo "| served | \`${observed:-<unresolved>}\` |"
    } >> "$GITHUB_STEP_SUMMARY"
  fi

  return 1
}

# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------
echo "Post-publish verification [$LABEL]"
echo "  package   : $PACKAGE"
echo "  version   : $VERSION"
echo "  registry  : $REGISTRY"
echo "  dist-tag  : ${DIST_TAG:-(not checked)}"
echo "  budget    : $ATTEMPTS attempt(s), ${DELAY_SECONDS}s apart"

assert_serves_version "$PACKAGE@$VERSION" "exact version is downloadable" || exit 1

if [ -n "$DIST_TAG" ]; then
  assert_serves_version "$PACKAGE@$DIST_TAG" "dist-tag '$DIST_TAG' resolves to the release" || exit 1
fi

echo "Post-publish verification PASSED [$LABEL]: $PACKAGE@$VERSION is served by $REGISTRY."

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### Post-publish verification passed — $LABEL"
    echo ""
    echo "\`$PACKAGE@$VERSION\` is served by \`$REGISTRY\`${DIST_TAG:+ and \`@$DIST_TAG\` resolves to it}."
  } >> "$GITHUB_STEP_SUMMARY"
fi
