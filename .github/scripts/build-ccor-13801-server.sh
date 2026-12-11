#!/usr/bin/env bash
# DEMO ONLY (CCOR-13801, remove before merge).
#
# Builds a Conductor server boot JAR from conductor-oss/conductor main plus
# every functional CCOR-13801 PR, merged locally in the order below. Nothing
# is pushed: no branch or PR is created in the conductor repo.
#
# Usage: build-ccor-13801-server.sh <work-dir> <output-jar>
# Env:   CCOR_13801_PRS  PR numbers to merge, in order (default below).
#
# PRs are fetched as pull/<n>/head, so a PR that has merged into main merges
# again as a no-op. #2025 is the top of the stack #1989 -> #1990 -> #1991 ->
# #1992 -> #2003 -> #2025, so it brings the whole stack. #2023 is stacked on
# #2007. #2024 is E1 (a retried JSON-output LLM call still asks for JSON).
# #2025 is J (an LLM guardrail that blocks a tool result gives the model its
# policy, not the judge's reason).
#
# Known conflicts and their resolution:
#   GuardrailCompiler.java, #1993 against the stack (#1990, #2025): the stack
#     passes a per-tool refPrefix, the loop iteration and (#2025) whether the
#     guardrail is on a tool; #1993 replaces the loop iteration parameter with
#     its own retry count. In each conflict block, keep the stack's side and
#     drop the iterationRef parameter and argument.
#   A file under src/test/ (#2007 against #2003: both add a live test): keep
#     the side already merged. bootJar does not compile tests, so this cannot
#     change the server.
# Any other conflict fails the build and names the files.
set -euo pipefail

WORK=${1:?work dir}
OUT=${2:?output jar}
PRS=${CCOR_13801_PRS:-"1989 2003 2025 1993 2006 2024 2007 2023 1987"}

rm -rf "$WORK"
git clone -q --filter=blob:none --no-tags https://github.com/conductor-oss/conductor.git "$WORK"
cd "$WORK"
git config user.name "ccor-13801 demo build"
git config user.email "test@conductoross.io"
echo "main: $(git log -1 --format='%h %s')"

for pr in $PRS; do
  git fetch -q origin "pull/$pr/head:pr-$pr"
  echo "PR #$pr: $(git log -1 --format='%h %s' "pr-$pr")"
done

resolve_guardrail_compiler() {
  python3 - "$1" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path).read()
block = re.compile(r"<<<<<<< [^\n]*\n(?P<ours>.*?)=======\n(?P<theirs>.*?)>>>>>>> [^\n]*\n", re.S)
def fix(m):
    ours = m.group("ours")
    if "iterationRef" not in ours:
        sys.exit("unexpected GuardrailCompiler conflict:\n" + m.group(0))
    lines = [l for l in ours.splitlines(keepends=True)
             if not re.match(r"\s*String iterationRef =", l)
             and l.strip() not in ("iterationRef,", "String iterationRef,")]
    out = "".join(lines).replace("iterationRef, ", "")
    if "iterationRef" in out:
        sys.exit("cannot drop iterationRef from GuardrailCompiler conflict:\n" + m.group(0))
    return out
new, n = block.subn(fix, text)
if n == 0:
    sys.exit("no conflict block found in " + path)
if "<<<<<<< " in new:
    sys.exit("conflict markers left in " + path)
open(path, "w").write(new)
print(f"  resolved {n} block(s) in GuardrailCompiler.java")
PY
}

for pr in $PRS; do
  if git merge -q --no-edit "pr-$pr" >/dev/null 2>&1; then
    echo "merged #$pr"
    continue
  fi
  for f in $(git diff --name-only --diff-filter=U); do
    case "$f" in
      */GuardrailCompiler.java) resolve_guardrail_compiler "$f" ;;
      */src/test/*) git checkout --ours -- "$f"; echo "  kept the merged side of $f" ;;
      *) echo "::error::merging #$pr: unexpected conflict in $f"; exit 1 ;;
    esac
    git add "$f"
  done
  git commit -q --no-edit
  echo "merged #$pr (conflicts resolved)"
done

if grep -rIl '^<<<<<<< ' --include='*.java' . >/dev/null 2>&1; then
  echo "::error::conflict markers left in the tree"; exit 1
fi

echo "combined tree: $(git rev-parse --short HEAD)"
./gradlew -q :conductor-server:bootJar -x test
cp server/build/libs/conductor-server-*-boot.jar "$OUT"
echo "built $OUT"
