# shellcheck shell=bash
# Sourced by scripts/prove-render.sh. Checks the real state of the Vercel project's sandbox templates.
#
# eve (1.5.0) keeps a prepared template as a stopped sandbox named `eve-sbx-tpl-vercel-<32 hex>` that points at a
# snapshot. It logs `sandbox template "<agent>"` only when it builds one; a reused template logs nothing (see
# shouldLogSandboxPrewarmProgress in eve's prewarm.js), so the build log can't say whether a template exists.
# `vercel sandbox list` prints a table with the columns NAME STATUS CREATED REGION MEMORY VCPUS IMAGE/RUNTIME
# TIMEOUT SNAPSHOT MOUNTS TAGS (plus CPU and NETWORK (OUT/IN) with --all) and has no JSON output. The name carries
# a hash of the template's inputs and no agent name, so the CLI can't tell which agent's template it is. The
# SNAPSHOT column shows the sandbox's own current snapshot, not the template's source snapshot, so it is not
# required here.
#
# VERCEL_BIN overrides the CLI (the tests put a stub there).

TEMPLATE_PREFIX=eve-sbx-tpl-vercel-
TEMPLATE_LIST_OUT=""
TEMPLATE_LIST_STATUS=0

# Runs `vercel sandbox list` and sets TEMPLATE_LIST_STATUS and TEMPLATE_LIST_OUT (the CLI's output).
run_template_list() {
  TEMPLATE_LIST_STATUS=0
  TEMPLATE_LIST_OUT=$("${VERCEL_BIN:-node_modules/.bin/vercel}" sandbox list --all --name-prefix "$TEMPLATE_PREFIX" --limit 100 2>&1) || TEMPLATE_LIST_STATUS=$?
}

# Reads the CLI's table on stdin and prints the names of eve template rows, one per line. Colour codes are
# stripped; a row counts when its first cell is a template name.
template_names() {
  awk '{ gsub(/\033\[[0-9;]*m/, ""); if ($1 ~ /^eve-sbx-tpl-vercel-[0-9a-f]+$/) print $1 }'
}

# Succeeds when a template exists: `vercel sandbox list` shows an eve-sbx-tpl-vercel-* sandbox, or the build log
# (first argument) has the line eve prints when it builds one. Otherwise prints what it looked for and returns 1.
renderer_template_present() {
  local log=${1:-} names=""
  run_template_list
  if [ "$TEMPLATE_LIST_STATUS" -eq 0 ]; then
    names=$(printf '%s\n' "$TEMPLATE_LIST_OUT" | template_names)
  fi
  if [ -n "$names" ]; then
    echo "sandbox template present: $(printf '%s' "$names" | tr '\n' ' ')"
    return 0
  fi
  if [ -n "$log" ] && [ -f "$log" ] && grep -qE 'sandbox template "subagents/renderer"' "$log"; then
    echo "sandbox template built in this run (found in the build log)"
    return 0
  fi
  {
    echo "no renderer sandbox template found. Looked for:"
    echo "  - a sandbox named ${TEMPLATE_PREFIX}* in 'vercel sandbox list --all'"
    if [ "$TEMPLATE_LIST_STATUS" -ne 0 ]; then
      echo "    (the command failed with status $TEMPLATE_LIST_STATUS: $TEMPLATE_LIST_OUT)"
    fi
    echo "  - the line: sandbox template \"subagents/renderer\" in ${log:-the build log}"
  } >&2
  return 1
}
