/**
 * Read-only check for a newer sparkDash release or newer commits on the
 * configured upstream branch.
 *
 * The request goes only to api.github.com for that repository: the latest
 * release, the branch's recent commits, and the branch's package.json version.
 * Nothing about this install is sent (no host name, no unit list, no token
 * unless the operator set one — and none is read here). A failure, a rate
 * limit, or a checkout we cannot place is reported as "unknown" and the last
 * successful result is kept. Nothing is fetched into the working tree.
 *
 * What "current" means:
 * - version: package.json beside server/ (the same value /api/health reports).
 * - commit: SPARKDASH_GIT_SHA when the process cannot see a checkout; otherwise
 *   HEAD of the checkout. A Docker bind of ./server is found through the host
 *   root mount when HOST_ROOT_PATH is set. A fork's extra local commits are
 *   walked (git rev-list, or loose objects when git is not installed) so the
 *   count is commits on upstream since the shared ancestor.
 * Releases on this project lag main, so a commit count wins: being at the
 * upstream tip is current even when package.json is older than the published
 * tag, and matching versions with commits in between is still an update.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const DEFAULT_REPO = "MiaAI-Lab/sparkDash";
export const DEFAULT_BRANCH = "main";
/** Six hours. Unauthenticated GitHub allows 60 requests an hour; one check is at most a few. */
export const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MIN_INTERVAL_MS = 15 * 60 * 1000;
export const MAX_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const UPSTREAM_PAGE_SIZE = 100;
const UPSTREAM_MAX_PAGES = 3;
const LOCAL_HISTORY_LIMIT = 100;
const BODY_LIMIT = 2_000_000;
const SHA_RE = /^[0-9a-f]{40}$/i;

/** True unless SPARKDASH_UPDATE_CHECK is 0, false, off, or no. Unset stays on. */
export function updateCheckEnabled(env = process.env) {
  const raw = env.SPARKDASH_UPDATE_CHECK;
  if (raw == null || String(raw).trim() === "") return true;
  return !/^(0|false|off|no)$/i.test(String(raw).trim());
}

/** owner/name, or the default when the value is missing or not a plain repository slug. */
export function upstreamRepo(env = process.env) {
  const raw = String(env.SPARKDASH_UPSTREAM_REPO || "").trim();
  const parts = raw.split("/");
  if (
    parts.length === 2 &&
    parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part) && part !== "." && part !== "..")
  ) {
    return raw;
  }
  return DEFAULT_REPO;
}

/** Branch name safe to put in a GitHub URL, or main. */
export function upstreamBranch(env = process.env) {
  const raw = String(env.SPARKDASH_UPSTREAM_BRANCH || "").trim();
  if (
    raw &&
    raw.length <= 128 &&
    /^[A-Za-z0-9._/-]+$/.test(raw) &&
    !raw.includes("..") &&
    !raw.startsWith("/") &&
    !raw.endsWith("/") &&
    !raw.includes("//")
  ) {
    return raw;
  }
  return DEFAULT_BRANCH;
}

export function updateCheckIntervalMs(env = process.env) {
  const n = parseInt(String(env.SPARKDASH_UPDATE_CHECK_INTERVAL_MS ?? ""), 10);
  if (!Number.isFinite(n)) return DEFAULT_INTERVAL_MS;
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, n));
}

/** An explicit commit for image builds that have no .git. Invalid values are ignored. */
export function envGitSha(env = process.env) {
  const raw = String(env.SPARKDASH_GIT_SHA || "").trim().toLowerCase();
  if (/^[0-9a-f]{7,40}$/.test(raw)) return raw;
  return null;
}

/** Dotted numeric compare. Unparseable segments count as 0. Never throws. */
export function compareSemver(a, b) {
  const pa = String(a || "").split(".");
  const pb = String(b || "").split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = parseInt(pa[i], 10);
    const nb = parseInt(pb[i], 10);
    const va = Number.isInteger(na) ? na : 0;
    const vb = Number.isInteger(nb) ? nb : 0;
    if (va !== vb) return va < vb ? -1 : 1;
  }
  return 0;
}

function normalizeSha(value) {
  if (typeof value !== "string") return null;
  const sha = value.trim().toLowerCase();
  return SHA_RE.test(sha) ? sha : null;
}

/**
 * Latest GitHub release, or null. A html_url that is not this repo's release
 * page is replaced so the UI never links at whatever the payload named.
 */
export function parseRelease(data, repo) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.draft === true || data.prerelease === true) return null;
  const tag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
  const match = /^v?(\d+\.\d+(?:\.\d+)*)/i.exec(tag);
  if (!match) return null;
  const fallback = `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
  const html = typeof data.html_url === "string" ? data.html_url : "";
  const safe = new RegExp(
    `^https://github\\.com/${repo.split("/").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/")}/releases/tag/${encodeURIComponent(tag).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`
  );
  // encodeURIComponent is not applied to the tag in GitHub's own html_url
  // (tags like v2.32.0 need no encoding). Accept the plain form too.
  const plain = new RegExp(
    `^https://github\\.com/${repo.split("/").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/")}/releases/tag/${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`
  );
  return {
    version: match[1],
    url: plain.test(html) || safe.test(html) ? html : fallback,
  };
}

/** package.json version from a GitHub contents API payload, or null. */
export function parsePackageVersion(data) {
  if (!data || typeof data !== "object" || data.encoding && data.encoding !== "base64") return null;
  if (typeof data.content !== "string" || data.content.length > BODY_LIMIT) return null;
  let text;
  try {
    text = Buffer.from(data.content.replace(/\s/g, ""), "base64").toString("utf8");
  } catch {
    return null;
  }
  if (text.length > 500_000) return null;
  try {
    const version = JSON.parse(text).version;
    const match = typeof version === "string" ? /^(\d+\.\d+(?:\.\d+)*)/.exec(version.trim()) : null;
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/** Commit SHAs, newest first, from one commits-API page. */
export function parseCommitShas(data) {
  if (!Array.isArray(data)) return [];
  const shas = [];
  for (const row of data) {
    const sha = normalizeSha(row?.sha);
    if (sha && !shas.includes(sha)) shas.push(sha);
  }
  return shas;
}

export function readPackedRef(packed, refName) {
  if (typeof packed !== "string" || typeof refName !== "string") return null;
  const needle = ` ${refName}`;
  for (const line of packed.split("\n")) {
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    if (line.endsWith(needle)) {
      const sha = normalizeSha(line.slice(0, line.length - needle.length).trim());
      if (sha) return sha;
    }
  }
  return null;
}

/** Follow a .git file (`gitdir: …`) to the real directory. */
export function resolveGitDir(gitPath) {
  if (!gitPath || !fs.existsSync(gitPath)) return null;
  const stat = fs.statSync(gitPath);
  if (stat.isDirectory()) return gitPath;
  if (!stat.isFile()) return null;
  let text;
  try {
    text = fs.readFileSync(gitPath, "utf8");
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match) return null;
  const target = match[1].trim();
  if (!target || target.includes("\0")) return null;
  const abs = path.isAbsolute(target) ? target : path.resolve(path.dirname(gitPath), target);
  return fs.existsSync(abs) ? abs : null;
}

/** HEAD of a git directory, via the ref file or packed-refs. No git binary. */
export function readHeadSha(gitDir) {
  if (!gitDir) return null;
  let head;
  try {
    head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
  } catch {
    return null;
  }
  const direct = normalizeSha(head);
  if (direct) return direct;
  const match = /^ref:\s*(\S+)$/.exec(head);
  if (!match) return null;
  const ref = match[1];
  if (!ref.startsWith("refs/") || ref.includes("..") || ref.includes("\\") || path.isAbsolute(ref)) return null;
  try {
    const sha = normalizeSha(fs.readFileSync(path.join(gitDir, ref), "utf8").trim());
    if (sha) return sha;
  } catch {
    /* packed-refs below */
  }
  try {
    return readPackedRef(fs.readFileSync(path.join(gitDir, "packed-refs"), "utf8"), ref);
  } catch {
    return null;
  }
}

/** First parent of a loose commit object, or null when the object is packed or absent. */
export function readFirstParent(gitDir, sha) {
  const id = normalizeSha(sha);
  if (!gitDir || !id) return null;
  const loose = path.join(gitDir, "objects", id.slice(0, 2), id.slice(2));
  let raw;
  try {
    raw = fs.readFileSync(loose);
  } catch {
    return null;
  }
  let text;
  try {
    text = zlib.inflateSync(raw).toString("utf8");
  } catch {
    return null;
  }
  const match = /\nparent ([0-9a-f]{40})/i.exec(text);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Mountinfo root (the host path inside the filesystem) for an exact mount point.
 * @param {string} mountinfo
 * @param {string} mountPoint
 */
export function mountPointRoot(mountinfo, mountPoint) {
  if (typeof mountinfo !== "string" || !mountPoint) return null;
  const wanted = mountPoint.replace(/\/+$/, "") || "/";
  for (const line of mountinfo.split("\n")) {
    const sep = line.indexOf(" - ");
    if (sep < 0) continue;
    const fields = line.slice(0, sep).split(" ");
    if (fields.length < 5) continue;
    const point = decodeMountField(fields[4]).replace(/\/+$/, "") || "/";
    if (point !== wanted) continue;
    const root = decodeMountField(fields[3]);
    if (!root.startsWith("/") || root.split("/").includes("..")) return null;
    return root;
  }
  return null;
}

function decodeMountField(field) {
  return field.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}

function insideDir(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

function gitRevList(workTree) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", workTree, "rev-list", "--first-parent", `--max-count=${LOCAL_HISTORY_LIMIT}`, "HEAD"],
      {
        timeout: 4000,
        maxBuffer: 64 * 1024,
        env: {
          PATH: process.env.PATH || "",
          HOME: process.env.HOME || "",
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
      (err, stdout) => {
        if (err || typeof stdout !== "string") return resolve(null);
        const shas = stdout
          .split("\n")
          .map((line) => normalizeSha(line.trim()))
          .filter(Boolean);
        resolve(shas.length ? shas : null);
      }
    );
  });
}

function historyFromGitDir(gitDir) {
  const head = readHeadSha(gitDir);
  if (!head) return null;
  const shas = [head];
  let cursor = head;
  for (let i = 1; i < LOCAL_HISTORY_LIMIT; i++) {
    const parent = readFirstParent(gitDir, cursor);
    if (!parent || shas.includes(parent)) break;
    shas.push(parent);
    cursor = parent;
  }
  return shas;
}

/**
 * Commit at the tip of a checkout plus first-parent ancestors (the tip first).
 * Prefers `git rev-list` (works when objects are packed). Falls back to reading
 * HEAD and loose objects so a container without git can still name HEAD.
 */
export async function readCheckoutHistory(workTree) {
  if (!workTree) return null;
  const gitPath = path.join(workTree, ".git");
  if (!fs.existsSync(gitPath)) return null;
  const fromGit = await gitRevList(workTree);
  if (fromGit) return { commit: fromGit[0], ancestors: fromGit.slice(1) };
  const gitDir = resolveGitDir(gitPath);
  const shas = gitDir ? historyFromGitDir(gitDir) : null;
  if (!shas) return null;
  return { commit: shas[0], ancestors: shas.slice(1) };
}

/**
 * The running checkout. The process's own tree wins over SPARKDASH_GIT_SHA so a
 * bind-mounted server is not described by the image's build commit. The env
 * value is the fallback for an image that has no .git at all.
 */
export async function readLocalCheckout({ root, env = process.env, mountinfo = null, hostRoot = null } = {}) {
  const own = root ? await readCheckoutHistory(root) : null;
  if (own?.commit) return own;
  const rootMount = hostRoot || env.HOST_ROOT_PATH;
  if (root && rootMount && fs.existsSync(rootMount)) {
    let text = mountinfo;
    if (text == null) {
      try {
        text = fs.readFileSync("/proc/self/mountinfo", "utf8");
      } catch {
        text = "";
      }
    }
    const serverMount = mountPointRoot(text, path.join(root, "server"));
    if (serverMount) {
      const parent = path.posix.dirname(serverMount);
      if (parent && parent !== "/" && parent !== ".") {
        const rel = path.posix.join(parent, ".git").replace(/^\/+/, "");
        const gitPath = path.join(rootMount, rel);
        let hostReal;
        let gitReal;
        try {
          hostReal = fs.realpathSync(rootMount);
          gitReal = fs.realpathSync(gitPath);
        } catch {
          hostReal = null;
          gitReal = null;
        }
        if (hostReal && gitReal && insideDir(hostReal, gitReal)) {
          const workTree = path.dirname(gitReal);
          const hostCheckout = await readCheckoutHistory(workTree);
          if (hostCheckout?.commit) return hostCheckout;
        }
      }
    }
  }
  const stamped = envGitSha(env);
  return stamped ? { commit: stamped.length === 40 ? stamped : null, ancestors: [], short: stamped } : { commit: null, ancestors: [] };
}

function githubCompare(repo, baseSha, branch) {
  return `https://github.com/${repo}/compare/${baseSha}...${encodeURIComponent(branch)}`;
}

function githubCommits(repo, branch) {
  return `https://github.com/${repo}/commits/${encodeURIComponent(branch)}`;
}

/**
 * Decide what to tell the UI. `enabled` false yields a blank disabled payload
 * so a previous "update available" cannot linger after the check is turned off.
 */
export function buildUpdateStatus({
  enabled,
  locked = false,
  repo,
  branch,
  currentVersion = null,
  currentCommit = null,
  ancestors = [],
  upstreamCommits = [],
  release = null,
  upstreamVersion = null,
  checkedAt = null,
  reason = null,
}) {
  const base = {
    enabled: Boolean(enabled),
    locked: Boolean(locked),
    state: enabled ? "unknown" : "disabled",
    checkedAt: enabled ? checkedAt : null,
    reason: enabled ? reason : null,
    current: { version: currentVersion || null, commit: null },
    latest: {
      version: null,
      releaseVersion: null,
      releaseUrl: null,
      commit: null,
      branch,
      repo,
    },
    commitsBehind: null,
    localOnly: false,
    releaseNewer: false,
    url: null,
  };
  if (!enabled) return base;

  const commit = normalizeSha(currentCommit);
  const chain = [];
  if (commit) chain.push(commit);
  for (const sha of ancestors) {
    const id = normalizeSha(sha);
    if (id && !chain.includes(id)) chain.push(id);
  }
  const upstream = [];
  for (const sha of upstreamCommits) {
    const id = normalizeSha(sha);
    if (id && !upstream.includes(id)) upstream.push(id);
  }

  let commitsBehind = null;
  let localOnly = false;
  let baseSha = null;
  if (commit && upstream.length) {
    const at = upstream.indexOf(commit);
    if (at >= 0) {
      commitsBehind = at;
      baseSha = commit;
    } else {
      for (const sha of chain.slice(1)) {
        const atAncestor = upstream.indexOf(sha);
        if (atAncestor >= 0) {
          commitsBehind = atAncestor;
          baseSha = sha;
          localOnly = true;
          break;
        }
      }
    }
  }

  const releaseNewer = Boolean(
    currentVersion && release?.version && compareSemver(release.version, currentVersion) > 0
  );
  const versionNewer = Boolean(
    currentVersion && upstreamVersion && compareSemver(upstreamVersion, currentVersion) > 0
  );

  // At the upstream tip, a lagging GitHub release (or a stale image package.json)
  // is not a newer build. Commits in between are an update even when the version
  // string did not move, which is how this repository publishes.
  let state = "unknown";
  if (commitsBehind === 0) state = "current";
  else if (typeof commitsBehind === "number" && commitsBehind > 0) state = "update";
  else if (releaseNewer || versionNewer) state = "update";

  let url = null;
  if (state === "update") {
    if (typeof commitsBehind === "number" && commitsBehind > 0 && baseSha) url = githubCompare(repo, baseSha, branch);
    else if (releaseNewer && release?.url) url = release.url;
    else url = githubCommits(repo, branch);
  }

  return {
    ...base,
    state,
    reason: state === "unknown" ? reason : null,
    checkedAt,
    current: { version: currentVersion || null, commit },
    latest: {
      version: upstreamVersion || release?.version || null,
      releaseVersion: release?.version || null,
      releaseUrl: release?.url || null,
      commit: upstream[0] || null,
      branch,
      repo,
    },
    commitsBehind,
    localOnly: Boolean(localOnly && commitsBehind > 0),
    releaseNewer: state === "update" && releaseNewer,
    url,
  };
}

function apiRoot(repo) {
  const [owner, name] = repo.split("/");
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

async function githubGet(fetchImpl, url) {
  let res;
  try {
    res = await fetchImpl(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "sparkdash",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, kind: "offline" };
  }
  if (res.url && !res.url.startsWith("https://api.github.com/")) return { ok: false, kind: "unavailable" };
  if (res.status === 404) return { ok: false, kind: "missing" };
  if (res.status === 403 || res.status === 429) {
    const retryHeader = parseInt(res.headers?.get?.("retry-after") || "", 10);
    const reset = parseInt(res.headers?.get?.("x-ratelimit-reset") || "", 10);
    let retryMs = null;
    if (Number.isFinite(retryHeader) && retryHeader > 0) retryMs = retryHeader * 1000;
    else if (Number.isFinite(reset)) retryMs = Math.max(0, reset * 1000 - Date.now());
    return { ok: false, kind: "rate_limit", retryMs };
  }
  if (!res.ok) return { ok: false, kind: "unavailable" };
  let text;
  try {
    text = await res.text();
  } catch {
    return { ok: false, kind: "offline" };
  }
  if (text.length > BODY_LIMIT) return { ok: false, kind: "unavailable" };
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, kind: "unavailable" };
  }
}

async function queryUpstream({ fetchImpl, repo, branch, version, commit, ancestors, now }) {
  const root = apiRoot(repo);
  const [releaseRes, commitsRes, packageRes] = await Promise.all([
    githubGet(fetchImpl, `${root}/releases/latest`),
    githubGet(fetchImpl, `${root}/commits?sha=${encodeURIComponent(branch)}&per_page=${UPSTREAM_PAGE_SIZE}&page=1`),
    githubGet(fetchImpl, `${root}/contents/package.json?ref=${encodeURIComponent(branch)}`),
  ]);

  const kinds = [releaseRes, commitsRes, packageRes].map((item) => item.kind).filter(Boolean);
  const rate = [releaseRes, commitsRes, packageRes].find((item) => item.kind === "rate_limit");
  const offline = kinds.length === 3 && kinds.every((kind) => kind === "offline");

  let upstreamCommits = commitsRes.ok ? parseCommitShas(commitsRes.data) : [];
  let more = commitsRes.ok && Array.isArray(commitsRes.data) && commitsRes.data.length === UPSTREAM_PAGE_SIZE;
  const chain = [commit, ...(ancestors || [])].map(normalizeSha).filter(Boolean);
  const seen = () => chain.some((sha) => upstreamCommits.includes(sha));
  for (let page = 2; page <= UPSTREAM_MAX_PAGES && more && chain.length && !seen(); page++) {
    const next = await githubGet(
      fetchImpl,
      `${root}/commits?sha=${encodeURIComponent(branch)}&per_page=${UPSTREAM_PAGE_SIZE}&page=${page}`
    );
    if (next.kind === "rate_limit") {
      return {
        reason: "rate_limit",
        retryMs: next.retryMs,
        snapshot: buildUpdateStatus({
          enabled: true,
          repo,
          branch,
          currentVersion: version,
          currentCommit: commit,
          ancestors,
          reason: "rate_limit",
          checkedAt: now(),
        }),
      };
    }
    if (!next.ok) break;
    upstreamCommits = upstreamCommits.concat(parseCommitShas(next.data));
    more = Array.isArray(next.data) && next.data.length === UPSTREAM_PAGE_SIZE;
  }

  const release = releaseRes.ok ? parseRelease(releaseRes.data, repo) : null;
  const upstreamVersion = packageRes.ok ? parsePackageVersion(packageRes.data) : null;
  const couldReadCommits = commitsRes.ok;
  const couldReadVersion = Boolean(upstreamVersion) || Boolean(release);
  let reason = null;
  if (!couldReadCommits && !couldReadVersion) {
    if (rate) reason = "rate_limit";
    else if (offline || kinds.includes("offline")) reason = "offline";
    else reason = "unavailable";
  }

  const snapshot = buildUpdateStatus({
    enabled: true,
    repo,
    branch,
    currentVersion: version,
    currentCommit: commit,
    ancestors,
    upstreamCommits,
    release,
    upstreamVersion,
    checkedAt: reason ? null : now(),
    reason,
  });
  // A partial read that still decided "update" or "current" is a success.
  if (snapshot.state === "update" || snapshot.state === "current") {
    snapshot.checkedAt = now();
    snapshot.reason = null;
    return { reason: null, retryMs: null, snapshot };
  }
  return { reason: reason || "unavailable", retryMs: rate?.retryMs ?? null, snapshot };
}

function disabledSnapshot({ locked, version, env }) {
  return buildUpdateStatus({
    enabled: false,
    locked,
    repo: upstreamRepo(env),
    branch: upstreamBranch(env),
    currentVersion: version,
  });
}

/**
 * Background checker. `start` arms a timer; `checkNow` / `sync` run immediately.
 * Callers pass `isSettingsEnabled` so Settings can turn the check off without a restart.
 * The env lock (SPARKDASH_UPDATE_CHECK=0) wins over Settings.
 */
export function createUpdateChecker({
  root,
  version = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  isSettingsEnabled = () => true,
  readCheckout = null,
  now = () => Date.now(),
} = {}) {
  let stored = null;
  let nextAt = 0;
  let running = null;
  let timer = null;
  let kick = null;

  const loadCheckout = readCheckout || ((currentEnv) => readLocalCheckout({ root, env: currentEnv }));

  function flags() {
    const envOn = updateCheckEnabled(env);
    const settingsOn = isSettingsEnabled() !== false;
    return { envOn, enabled: envOn && settingsOn, locked: !envOn };
  }

  function currentSnapshot() {
    const flag = flags();
    if (!flag.enabled) return disabledSnapshot({ locked: flag.locked, version, env });
    if (!stored || stored.state === "disabled") {
      return buildUpdateStatus({
        enabled: true,
        locked: false,
        repo: upstreamRepo(env),
        branch: upstreamBranch(env),
        currentVersion: version,
        reason: null,
      });
    }
    return { ...stored, enabled: true, locked: false };
  }

  async function tick() {
    const flag = flags();
    if (!flag.enabled) {
      stored = disabledSnapshot({ locked: flag.locked, version, env });
      return currentSnapshot();
    }
    if (now() < nextAt) return currentSnapshot();
    if (running) return running;
    running = (async () => {
      try {
        let local = { commit: null, ancestors: [] };
        try {
          local = (await loadCheckout(env)) || local;
        } catch {
          local = { commit: null, ancestors: [] };
        }
        const commit = normalizeSha(local.commit) || null;
        const outcome = await queryUpstream({
          fetchImpl,
          repo: upstreamRepo(env),
          branch: upstreamBranch(env),
          version,
          commit,
          ancestors: local.ancestors || [],
          now,
        });
        const after = flags();
        if (!after.enabled) {
          stored = disabledSnapshot({ locked: after.locked, version, env });
        } else if (outcome.reason && stored?.checkedAt && stored.state !== "disabled") {
          // Keep the last successful read. The next attempt waits out the backoff.
        } else {
          stored = outcome.snapshot;
        }
        const interval = updateCheckIntervalMs(env);
        if (outcome.reason === "rate_limit") {
          nextAt = now() + Math.min(MAX_INTERVAL_MS, Math.max(interval, outcome.retryMs || 60 * 60 * 1000));
        } else if (outcome.reason) {
          nextAt = now() + Math.min(interval, 30 * 60 * 1000);
        } else {
          nextAt = now() + interval;
        }
      } catch {
        nextAt = now() + Math.min(updateCheckIntervalMs(env), 30 * 60 * 1000);
      } finally {
        running = null;
      }
      return currentSnapshot();
    })();
    return running;
  }

  return {
    snapshot: currentSnapshot,
    start() {
      if (timer) return;
      const arm = () => {
        tick().catch(() => {});
      };
      kick = setTimeout(arm, 5000);
      kick.unref?.();
      timer = setInterval(arm, 60_000);
      timer.unref?.();
    },
    stop() {
      if (kick) clearTimeout(kick);
      if (timer) clearInterval(timer);
      kick = null;
      timer = null;
    },
    /** Run a check on the next call. Used when Settings turns the check back on. */
    sync() {
      nextAt = 0;
      return tick();
    },
    checkNow() {
      nextAt = 0;
      return tick();
    },
  };
}
