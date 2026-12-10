# sparkDash

A self-hosted web dashboard for a fleet of NVIDIA DGX Sparks, run by the operator on the machine it monitors.

## Language

**Running version**:
The version of sparkDash reported by the server process the browser is talking to.
_Avoid_: Installed version, build version, page version

**Upstream version**:
The version published on the `MiaAI-Lab/sparkDash` `main` branch.
_Avoid_: Latest release, GitHub version

**Update notification**:
A notice in the dashboard that the upstream version is newer than the running version.
_Avoid_: Update alert, upgrade prompt

**Commits behind**:
Commits on upstream `main` that are not ancestors of the running `HEAD`. Local commits that were never pushed are not "caught up".
_Avoid_: Commits ahead, SHA mismatch
