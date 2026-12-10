/**
 * Self-update check for sparkDash itself.
 *
 * sparkDash is deployed by the operator as a checkout (Docker or `npm start`),
 * so this process cannot replace its own code. The check only answers whether
 * upstream `main` advertises a newer version than the one this process runs;
 * the dashboard reports that answer and the operator applies the update.
 *
 * Upstream tags releases rarely but bumps `version` in `package.json` on
 * `main` constantly (the latest tag was v2.32.0 while main was 2.75.4), so the
 * manifest, not the GitHub releases API, is the source of truth. It is fetched
 * from raw.githubusercontent.com (no unauthenticated API rate limit) at most
 * once per TTL after a successful check; a failure is silent and retried with
 * capped exponential backoff from five minutes. The check is lazy: no timer
 * runs while nobody asks for the status.
 *
 * Settings can also ask how many commits on upstream `main` are not ancestors
 * of the running HEAD. That look is off unless the setting says so, uses the
 * fixed commits URL below (never a settings value), and shares the same quiet
 * backoff. A rate limit or a checkout with no git history leaves the version
 * answer alone.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";

const DEFAULT_SOURCE_URL =
  "https://raw.githubusercontent.com/MiaAI-Lab/sparkDash/main/package.json";
/**
 * Upstream stopped adding per-version sections after 2.70.0; everything since
 * (including every 2.75.x bump) is under `[Unreleased]`. The top of this file
 * is the only human-written account of what a newer version contains.
 */
const DEFAULT_CHANGELOG_URL =
  "https://raw.githubusercontent.com/MiaAI-Lab/sparkDash/main/CHANGELOG.md";
/**
 * Recent commits on upstream main. The repository and branch are fixed; nothing
 * in settings can point this somewhere else. Two pages at most, and only when
 * Settings has asked to count commits.
 */
const UPSTREAM_COMMITS_URL =
  "https://api.github.com/repos/MiaAI-Lab/sparkDash/commits?sha=main&per_page=100";
const COMPARE_URL_PREFIX = "https://github.com/MiaAI-Lab/sparkDash/compare/";
const COMMITS_PAGE_URL = "https://github.com/MiaAI-Lab/sparkDash/commits/main";
const MAX_COMMIT_PAGES = 2;
const FETCH_TIMEOUT_MS = 5_000;
/** Reuse a successful answer for six hours. */
export const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const RETRY_BASE_MS = 5 * 60 * 1000;
const DOTTED_NUMBERS = /^\d+(?:\.\d+){1,}$/;

/**
 * The `version` field of an upstream manifest, or null when it is missing or
 * not a plain dotted-numeric version. Accepts only strings and never throws.
 * @param {unknown} manifest
 * @returns {string | null}
 */
export function parseManifestVersion(manifest) {
  if (!manifest || typeof manifest !== "object") return null;
  const version = typeof manifest.version === "string" ? manifest.version.trim() : "";
  return DOTTED_NUMBERS.test(version) ? version : null;
}

/**
 * Compare dotted-numeric versions ("2.75.4" vs "2.76.0"). Returns <0 / 0 / >0.
 * Missing segments count as 0. Callers validate both sides first.
 * @param {string} a
 * @param {string} b
 */
export function compareVersions(a, b) {
  const pa = String(a ?? "").split(".");
  const pb = String(b ?? "").split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = parseInt(pa[i] ?? "0", 10);
    const nb = parseInt(pb[i] ?? "0", 10);
    if (!Number.isFinite(na) || !Number.isFinite(nb)) return 0;
    if (na !== nb) return na < nb ? -1 : 1;
  }
  return 0;
}

/**
 * `SPARKDASH_UPDATE_CHECK=off` (also 0/false/no/disabled) disables the outbound
 * check entirely, for air-gapped installs. Anything else leaves it enabled.
 * @param {string | undefined} value
 */
export function updateChecksDisabled(value = process.env.SPARKDASH_UPDATE_CHECK) {
  return /^(?:off|0|false|no|disabled)$/i.test(String(value ?? "").trim());
}

/**
 * Pull the release notes that apply to a newer version out of upstream's
 * CHANGELOG.md: the `[Unreleased]` section plus any versioned sections newer
 * than the running version. Sections are newest-first, and the result is
 * capped so the notice stays small.
 *
 * @param {string} markdown
 * @param {string | null} currentVersion
 * @param {number} [maxChars]
 * @returns {string | null}
 */
export function extractChangelogNotes(markdown, currentVersion, maxChars = 6000) {
  if (typeof markdown !== "string") return null;
  const kept = [];
  let keep = false;
  let seenHeading = false;
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    const heading = /^##\s+\[([^\]]+)\]/.exec(line.trim());
    if (heading) {
      seenHeading = true;
      const name = heading[1].trim();
      const version = DOTTED_NUMBERS.test(name) ? name : null;
      keep =
        name.toLowerCase() === "unreleased" ||
        (version !== null && currentVersion !== null && compareVersions(version, currentVersion) > 0);
      if (keep) kept.push(line.trim().replace(/^##\s+\[([^\]]+)\]/, "## $1"));
      continue;
    }
    if (keep) kept.push(line);
  }
  if (!seenHeading || kept.length === 0) return null;
  const notes = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return notes ? notes.slice(0, maxChars) : null;
}

/**
 * Commits from one GitHub commits-API page, newest first. A missing subject
 * falls back to the short sha so the commit still counts.
 * @param {unknown} data
 * @returns {{ sha: string, subject: string }[]}
 */
export function parseCommitList(data) {
  if (!Array.isArray(data)) return [];
  const commits = [];
  for (const row of data) {
    const sha = typeof row?.sha === "string" ? row.sha.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{40}$/.test(sha)) continue;
    const message = typeof row?.commit?.message === "string" ? row.commit.message : "";
    const subject = message.split(/\r?\n/, 1)[0].trim().slice(0, 120) || sha.slice(0, 7);
    commits.push({ sha, subject });
  }
  return commits;
}

/**
 * Whether `fullSha` is in the running history. A shorter recorded sha (an image
 * build that only kept a prefix) matches as a prefix; a local-only commit that
 * is not on this list simply is not a hit.
 * @param {Set<string>} history
 * @param {string} fullSha
 */
export function historyHasCommit(history, fullSha) {
  if (history.has(fullSha)) return true;
  for (const sha of history) {
    if (sha.length >= 7 && sha.length < 40 && fullSha.startsWith(sha)) return true;
  }
  return false;
}

/**
 * Upstream commits, newest first, that are not ancestors of the running HEAD.
 * Walking stops at the first sha the local history already contains, so extra
 * local commits that GitHub has never seen do not count as "caught up", and
 * they are never sent anywhere. No shared ancestor in this window means the
 * count is unknown (`commitsBehind: null`), not zero.
 * @param {{ sha: string, subject: string }[]} upstream
 * @param {Set<string>} history
 */
export function commitsAheadOfHistory(upstream, history) {
  const behind = [];
  let baseSha = null;
  for (const commit of upstream) {
    if (historyHasCommit(history, commit.sha)) {
      baseSha = commit.sha;
      break;
    }
    behind.push(commit);
  }
  if (!baseSha) {
    return {
      commitsBehind: null,
      commits: [],
      baseSha: null,
      upstreamTip: upstream[0]?.sha ?? null,
    };
  }
  return {
    commitsBehind: behind.length,
    commits: behind.slice(0, 2),
    baseSha,
    upstreamTip: upstream[0]?.sha ?? null,
  };
}

/** Compare link for a sha that came back from the commits API, or the branch page. */
export function upstreamCommitUrl(baseSha, behind) {
  if (behind === 0) return null;
  if (typeof baseSha === "string" && /^[0-9a-f]{40}$/.test(baseSha)) {
    return `${COMPARE_URL_PREFIX}${baseSha}...main`;
  }
  return COMMITS_PAGE_URL;
}

function commitsPageUrl(page) {
  return page <= 1 ? UPSTREAM_COMMITS_URL : `${UPSTREAM_COMMITS_URL}&page=${page}`;
}

function normalizeRecordedSha(value) {
  const sha = String(value ?? "").trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(sha) ? sha : null;
}

/**
 * Ancestors of HEAD, including HEAD, from the local checkout. This does not
 * fetch. A missing checkout or a git that cannot answer yields null.
 * @param {string | undefined} root
 * @returns {Promise<string[] | null>}
 */
export function readGitAncestors(root) {
  if (!root) return Promise.resolve(null);
  let present = false;
  try {
    present = fs.existsSync(`${root}/.git`);
  } catch {
    present = false;
  }
  if (!present) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", root, "rev-list", "HEAD"],
      {
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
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
          .map((line) => line.trim().toLowerCase())
          .filter((line) => /^[0-9a-f]{40}$/.test(line));
        resolve(shas.length ? shas : null);
      }
    );
  });
}

/**
 * One checker per server process. `status()` is the only entry point: it returns
 * the cached answer, starting a single-flight fetch when the answer is stale.
 *
 * @param {object} [options]
 * @param {string | null} [options.currentVersion] version this process runs
 * @param {string} [options.sourceUrl] upstream manifest URL
 * @param {string} [options.changelogUrl] upstream changelog URL
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 * @param {number} [options.retryBaseMs]
 * @param {boolean} [options.enabled]
 * @param {string} [options.root] checkout root, for `git rev-list` when commit notices are on
 * @param {() => boolean} [options.commitNotifyEnabled] Settings toggle; default off, so the version check is unchanged
 * @param {() => Promise<{ source: "git" | "env" | "none", shas: string[] }>} [options.readHistory]
 */
export function createUpdateChecker({
  currentVersion = null,
  sourceUrl = DEFAULT_SOURCE_URL,
  changelogUrl = DEFAULT_CHANGELOG_URL,
  fetchImpl = fetch,
  now = Date.now,
  ttlMs = DEFAULT_TTL_MS,
  retryBaseMs = RETRY_BASE_MS,
  enabled = !updateChecksDisabled(),
  root,
  commitNotifyEnabled = () => false,
  readHistory = null,
} = {}) {
  const current =
    typeof currentVersion === "string" && DOTTED_NUMBERS.test(currentVersion.trim())
      ? currentVersion.trim()
      : null;
  /** @type {string | null} */
  let latest = null;
  /** Changelog excerpt that applies to this running version. */
  let notes = null;
  /** Last successful check (ms epoch). */
  let checkedAt = null;
  let failures = 0;
  let nextAttemptAt = 0;
  /** @type {Promise<void> | null} */
  let inFlight = null;
  /** Commit-count cache, independent so a version hit does not skip a first commit look. */
  let commitCheckedAt = null;
  let commitFailures = 0;
  let commitNextAttemptAt = 0;
  /** @type {Promise<void> | null} */
  let commitFlight = null;
  /** @type {object | null} */
  let commitResult = null;

  async function loadHistory() {
    if (readHistory) return readHistory();
    const shas = await readGitAncestors(root);
    if (shas) return { source: "git", shas };
    const stamped = normalizeRecordedSha(process.env.SPARKDASH_GIT_SHA);
    if (stamped) return { source: "env", shas: [stamped] };
    return { source: "none", shas: [] };
  }

  async function fetchText(url, accept) {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: accept, "User-Agent": "sparkdash" },
    });
    if (!res || !res.ok) throw new Error(`upstream ${url} returned HTTP ${res?.status ?? "?"}`);
    return res.text();
  }

  async function check() {
    try {
      const [manifestRes, changelogRes] = await Promise.allSettled([
        fetchText(sourceUrl, "application/json"),
        // Optional: a newer version is still reported when the notes fail.
        fetchText(changelogUrl, "text/plain"),
      ]);
      if (manifestRes.status === "rejected") throw manifestRes.reason;
      const version = parseManifestVersion(JSON.parse(manifestRes.value));
      if (!version) throw new Error("upstream manifest has no usable version");
      latest = version;
      if (changelogRes.status === "fulfilled") {
        const extracted = extractChangelogNotes(changelogRes.value, current);
        if (extracted) notes = extracted;
      }
      checkedAt = now();
      failures = 0;
      nextAttemptAt = 0;
    } catch {
      // Silent by design: an unreachable GitHub must not surface as a dashboard
      // error. Keep the last good answer (if any) and back off before retrying.
      failures += 1;
      const backoff = Math.min(ttlMs, retryBaseMs * 2 ** Math.min(failures - 1, 16));
      // ±20% so installs that started together do not retry in lockstep.
      nextAttemptAt = now() + Math.round(backoff * (0.8 + Math.random() * 0.4));
    }
  }

  function scheduleCommitRetry() {
    commitFailures += 1;
    const backoff = Math.min(ttlMs, retryBaseMs * 2 ** Math.min(commitFailures - 1, 16));
    commitNextAttemptAt = now() + Math.round(backoff * (0.8 + Math.random() * 0.4));
  }

  async function fetchCommitPage(page) {
    const url = commitsPageUrl(page);
    let res;
    try {
      res = await fetchImpl(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "sparkdash",
        },
      });
    } catch {
      const error = new Error("offline");
      error.code = "offline";
      throw error;
    }
    if (res?.url && !String(res.url).startsWith("https://api.github.com/")) {
      const error = new Error("unavailable");
      error.code = "unavailable";
      throw error;
    }
    if (res?.status === 403 || res?.status === 429) {
      const error = new Error("rate_limit");
      error.code = "rate_limit";
      throw error;
    }
    if (!res?.ok) {
      const error = new Error("unavailable");
      error.code = "unavailable";
      throw error;
    }
    const text = await res.text();
    if (text.length > 2_000_000) {
      const error = new Error("unavailable");
      error.code = "unavailable";
      throw error;
    }
    const commits = parseCommitList(JSON.parse(text));
    return { commits, full: commits.length === 100 };
  }

  async function checkCommits() {
    let history;
    try {
      history = await loadHistory();
    } catch {
      history = { source: "none", shas: [] };
    }
    const source = history?.source === "git" || history?.source === "env" ? history.source : "none";
    const shas = Array.isArray(history?.shas) ? history.shas.filter((sha) => typeof sha === "string" && sha.length >= 7) : [];
    if (shas.length === 0) {
      // Nothing to ask GitHub. Remember that so the notice can say why.
      commitResult = {
        source: "none",
        commitsBehind: null,
        commits: [],
        commitsUrl: null,
        upstreamTip: null,
        anchored: false,
        fetched: true,
      };
      commitCheckedAt = now();
      commitFailures = 0;
      commitNextAttemptAt = 0;
      return;
    }
    try {
      const first = await fetchCommitPage(1);
      let upstream = first.commits;
      let counted = commitsAheadOfHistory(upstream, new Set(shas));
      if (counted.commitsBehind === null && first.full) {
        const second = await fetchCommitPage(2);
        upstream = upstream.concat(second.commits);
        counted = commitsAheadOfHistory(upstream, new Set(shas));
      }
      const behind = counted.commitsBehind;
      commitResult = {
        source,
        commitsBehind: behind,
        commits: counted.commits,
        commitsUrl: upstreamCommitUrl(counted.baseSha, behind),
        upstreamTip: counted.upstreamTip,
        anchored: behind !== null,
        fetched: true,
      };
      commitCheckedAt = now();
      commitFailures = 0;
      commitNextAttemptAt = 0;
    } catch {
      // The version answer stands. Keep the last commit count if we had one.
      scheduleCommitRetry();
      if (!commitCheckedAt) {
        commitResult = {
          source,
          commitsBehind: null,
          commits: [],
          commitsUrl: null,
          upstreamTip: null,
          anchored: false,
          fetched: false,
        };
      }
    }
  }

  function versionPayload() {
    return {
      enabled,
      currentVersion: current,
      latestVersion: latest,
      // true: upstream is newer. false: up to date. null: not known (yet).
      updateAvailable: current && latest ? compareVersions(latest, current) > 0 : null,
      /** Release notes for versions newer than `currentVersion`. */
      notes,
      checkedAt,
    };
  }

  return {
    async status() {
      if (!enabled) return versionPayload();
      const at = now();
      const stale = checkedAt === null || at - checkedAt >= ttlMs;
      if (!inFlight && stale && at >= nextAttemptAt) {
        inFlight = check().finally(() => {
          inFlight = null;
        });
      }
      const wantCommits = commitNotifyEnabled() === true;
      const commitsStale = commitCheckedAt === null || at - commitCheckedAt >= ttlMs;
      if (wantCommits && !commitFlight && commitsStale && at >= commitNextAttemptAt) {
        commitFlight = checkCommits().finally(() => {
          commitFlight = null;
        });
      }
      await Promise.all([inFlight, wantCommits ? commitFlight : null]);
      const version = versionPayload();
      // Read the toggle again: turning it off must not change the version answer.
      if (commitNotifyEnabled() !== true) return version;
      const info = commitResult;
      const behind = typeof info?.commitsBehind === "number" ? info.commitsBehind : null;
      return {
        ...version,
        updateAvailable: behind !== null && behind > 0 ? true : version.updateAvailable,
        commitsBehind: behind,
        commits: Array.isArray(info?.commits) ? info.commits : [],
        commitsUrl: typeof info?.commitsUrl === "string" ? info.commitsUrl : null,
        commitSource: info?.source === "git" || info?.source === "env" ? info.source : "none",
        upstreamTip: typeof info?.upstreamTip === "string" ? info.upstreamTip : null,
        commitsAnchored: info?.anchored === true,
        commitsFetched: info?.fetched === true,
      };
    },
  };
}
