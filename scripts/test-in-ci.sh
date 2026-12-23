#!/bin/bash
# @Project: @cldmv/.github
# @Filename: /scripts/test-in-ci.sh
# @Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.

# `npm test` in a workflow job, with the environment it has locally. Some tests
# check what an action does when a GITHUB_* variable isn't set, and none may
# write to the job's own outputs or summary. The tests also print `::error::`
# lines of their own, which GitHub would turn into annotations.
set -uo pipefail

unset NODE_ENV NODE_OPTIONS
for name in $(compgen -e GITHUB_); do unset "$name"; done

token="tests-$RANDOM$RANDOM$RANDOM"
echo "::stop-commands::$token"
npm test
rc=$?
echo
echo "::$token::"
exit "$rc"
