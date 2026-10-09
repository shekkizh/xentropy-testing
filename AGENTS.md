# Default delivery workflow

For authorized coding changes, finish by committing to a feature branch, pushing
the branch, opening a pull request, and merging after the required checks and
applicable review gates pass. The user has authorized this as the default flow;
do not stop at a local preview or ask again solely to commit, push, open the PR,
or merge. An explicit user instruction for a different outcome takes precedence.

Inspect the final PR diff before merging. Preserve unrelated workspace changes
and use an isolated checkout when needed. Do not force-push, bypass protections,
weaken checks, or merge failing changes. If an actual gate prevents completion,
report the specific blocker. Verify the PR is merged before reporting success.

Do not open preview tabs or provide preview links unless the user requests them.
Continue to perform appropriate local and browser verification internally.

# Product architecture authority

Before changing product behavior, read `docs/service-simulation-platform.md`.
It is the shared implementation/alignment document for service agents, workflow
DAGs, and end-to-end test cases. Workflow graphs execute in the browser or the
user's local runner; only service simulation requests are hosted. One workflow
run is one session. Keep expected test outputs outside agent context.

Do not restore the retired Prepare/Run command-workspace implementation,
server-side workflow sandboxes, canned production simulation, or automatic
real-to-simulated fallbacks. Update the authority document when the owner changes
product direction, and coordinate shared interfaces before parallel edits.
