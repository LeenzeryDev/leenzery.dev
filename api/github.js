const GH_USER = process.env.GH_USER || "LeenzeryDev";
const GH_TOKEN = process.env.GITHUB_TOKEN || "";
const USER_AGENT = "leenzery.dev/1.0 (https://leenzery.dev)";
const JSONP_CB_RE = /^[a-zA-Z_$][a-zA-Z0-9_$.]{0,63}$/;

function getJsonpCallback(req) {
  const raw = req?.query?.callback;
  const cb = Array.isArray(raw) ? raw[0] : raw;
  return typeof cb === "string" && JSONP_CB_RE.test(cb) ? cb : "";
}

function sendJsonOrJsonp(req, res, statusCode, payload) {
  const cb = getJsonpCallback(req);
  if (cb) {
    const safeJson = JSON.stringify(payload)
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.status(200).send(`/**/${cb}(${safeJson});`);
  }
  return res.status(statusCode).json(payload);
}

function buildGitHubHeaders() {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": USER_AGENT,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (GH_TOKEN) {
    headers.Authorization = `Bearer ${GH_TOKEN}`;
  }
  return headers;
}

async function fetchJson(url, headers, timeoutMs = 4500) {
  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}`);
  }

  return response.json();
}

function formatRepoName(fullName, ownerLogin) {
  if (!fullName) return "";
  const prefix = `${ownerLogin.toLowerCase()}/`;
  if (fullName.toLowerCase().startsWith(prefix)) {
    return fullName.slice(prefix.length);
  }
  return fullName;
}

function firstLine(text) {
  if (typeof text !== "string") return "";
  return text.split(/\r?\n/)[0].trim();
}

function normalizeIsoDate(raw) {
  if (!raw) return "";
  const match = raw.match(
    /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+([+-]\d{2})(\d{2})$/,
  );
  if (match) {
    return `${match[1]}T${match[2]}${match[3]}:${match[4]}`;
  }
  return raw;
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

async function fetchAtomFallback(username) {
  const response = await fetch(
    `https://github.com/${encodeURIComponent(username)}.atom`,
    {
      headers: {
        Accept: "application/atom+xml, application/xml, text/xml",
        "User-Agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(4500),
    },
  );

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from github.com atom`);
  }

  const xml = await response.text();
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(
    (m) => m[1],
  );

  if (!entries.length) return null;

  const parseEntry = (raw) => {
    const title = decodeXmlEntities(
      raw.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1]?.trim() || "",
    );
    const updated = normalizeIsoDate(
      raw.match(/<updated>([\s\S]*?)<\/updated>/)?.[1]?.trim() || "",
    );
    const href =
      raw.match(/<link[^>]*href="([^"]+)"/)?.[1] ||
      `https://github.com/${username}`;
    const id = raw.match(/<id>([\s\S]*?)<\/id>/)?.[1] || "";
    return { title, updated, href, id };
  };

  const parsed = entries.map(parseEntry);
  const picked =
    parsed.find((e) => !/starred/i.test(e.title) && !/WatchEvent/i.test(e.id)) ||
    parsed[0];

  const repoMatch = picked.href.match(/github\.com\/([^/]+\/[^/]+)/);
  const fullRepo = repoMatch ? repoMatch[1] : "";

  return {
    login: username,
    repos: null,
    followers: null,
    stars: null,
    activity: {
      type: /released/i.test(picked.title) ? "release" : "event",
      repo: formatRepoName(fullRepo, username) || username,
      fullRepo,
      summary: picked.title,
      url: picked.href,
      date: picked.updated,
    },
  };
}

async function resolveEventActivity(event, ownerLogin, headers) {
  const fullRepo = event?.repo?.name || "";
  const repo = formatRepoName(fullRepo, ownerLogin);
  const date = event?.created_at || "";
  const baseUrl = fullRepo
    ? `https://github.com/${fullRepo}`
    : `https://github.com/${ownerLogin}`;
  const payload = event?.payload || {};

  if (event.type === "PushEvent") {
    let summary = firstLine(payload.commits?.[0]?.message || "");

    if (!summary && fullRepo && payload.head) {
      try {
        const commitData = await fetchJson(
          `https://api.github.com/repos/${fullRepo}/commits/${payload.head}`,
          headers,
          3000,
        );
        summary = firstLine(commitData?.commit?.message || "");
      } catch (e) {
        console.error("GH Commit Lookup Error:", e.message);
      }
    }

    if (!summary) {
      const branch = (payload.ref || "").replace(/^refs\/heads\//, "");
      summary = branch ? `Пуш в ветку ${branch}` : "Новый коммит";
    }

    return { type: "commit", repo, fullRepo, summary, url: baseUrl, date };
  }

  if (event.type === "ReleaseEvent") {
    const tag = payload.release?.tag_name || payload.release?.name || "";
    return {
      type: "release",
      repo,
      fullRepo,
      summary: tag ? `Релиз ${tag}` : "Новый релиз",
      url: payload.release?.html_url || baseUrl,
      date,
    };
  }

  if (event.type === "PullRequestEvent") {
    const title = firstLine(payload.pull_request?.title || "");
    return {
      type: "pr",
      repo,
      fullRepo,
      summary: title ? `PR: ${title}` : "Pull Request",
      url: payload.pull_request?.html_url || baseUrl,
      date,
    };
  }

  if (event.type === "CreateEvent") {
    const refType = payload.ref_type === "repository" ? "Новый репозиторий" : `Создано: ${payload.ref || payload.ref_type}`;
    return { type: "create", repo, fullRepo, summary: refType, url: baseUrl, date };
  }

  if (event.type === "IssuesEvent") {
    const title = firstLine(payload.issue?.title || "");
    return {
      type: "issue",
      repo,
      fullRepo,
      summary: title ? `Issue: ${title}` : "Обновлён issue",
      url: payload.issue?.html_url || baseUrl,
      date,
    };
  }

  return {
    type: "event",
    repo,
    fullRepo,
    summary: "Публичная активность",
    url: baseUrl,
    date,
  };
}

async function resolveRepoCommitActivity(repoObj, ownerLogin, headers) {
  const fullRepo = repoObj.full_name;
  const repo = formatRepoName(fullRepo, ownerLogin);
  let summary = "";

  try {
    const commits = await fetchJson(
      `https://api.github.com/repos/${fullRepo}/commits?per_page=1`,
      headers,
      3000,
    );
    summary = firstLine(commits?.[0]?.commit?.message || "");
  } catch (e) {
    console.error("GH Repo Commits Fallback Error:", e.message);
  }

  if (!summary) {
    summary =
      firstLine(repoObj.description || "") ||
      (repoObj.language ? `Проект на ${repoObj.language}` : "Обновлён репозиторий");
  }

  return {
    type: "commit",
    repo,
    fullRepo,
    summary,
    url: repoObj.html_url || `https://github.com/${fullRepo}`,
    date: repoObj.pushed_at || repoObj.updated_at || "",
  };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const headers = buildGitHubHeaders();
  const encodedUser = encodeURIComponent(GH_USER);

  try {
    const [userRes, reposRes, eventsRes] = await Promise.allSettled([
      fetchJson(`https://api.github.com/users/${encodedUser}`, headers),
      fetchJson(
        `https://api.github.com/users/${encodedUser}/repos?sort=pushed&per_page=100`,
        headers,
      ),
      fetchJson(
        `https://api.github.com/users/${encodedUser}/events/public?per_page=20`,
        headers,
      ),
    ]);

    if (
      userRes.status === "rejected" &&
      reposRes.status === "rejected" &&
      eventsRes.status === "rejected"
    ) {
      try {
        const atomData = await fetchAtomFallback(GH_USER);
        if (atomData) {
          res.setHeader(
            "Cache-Control",
            "public, max-age=60, s-maxage=180, stale-while-revalidate=600",
          );
          return sendJsonOrJsonp(req, res, 200, atomData);
        }
      } catch (atomErr) {
        console.error("GH Atom Fallback Error:", atomErr.message);
      }

      res.setHeader("Cache-Control", "no-store");
      return sendJsonOrJsonp(req, res, 502, {
        error: userRes.reason?.message || "Failed to reach GitHub",
      });
    }

    const user = userRes.status === "fulfilled" ? userRes.value : null;
    const repos =
      reposRes.status === "fulfilled" && Array.isArray(reposRes.value)
        ? reposRes.value
        : [];
    const events =
      eventsRes.status === "fulfilled" && Array.isArray(eventsRes.value)
        ? eventsRes.value
        : [];

    const login = user?.login || GH_USER;
    const totalStars = repos.reduce(
      (sum, r) => sum + (Number(r.stargazers_count) || 0),
      0,
    );

    const codingEventTypes = new Set([
      "PushEvent",
      "ReleaseEvent",
      "PullRequestEvent",
      "CreateEvent",
      "IssuesEvent",
    ]);
    const latestEvent = events.find((e) => codingEventTypes.has(e.type)) || null;
    const latestRepo = repos.find((r) => !r.fork) || repos[0] || null;

    const eventTs = latestEvent ? Date.parse(latestEvent.created_at) || 0 : 0;
    const repoTs = latestRepo ? Date.parse(latestRepo.pushed_at) || 0 : 0;

    let activity = null;
    if (latestRepo && repoTs > eventTs + 10_000) {
      activity = await resolveRepoCommitActivity(latestRepo, login, headers);
    } else if (latestEvent) {
      activity = await resolveEventActivity(latestEvent, login, headers);
    } else if (latestRepo) {
      activity = await resolveRepoCommitActivity(latestRepo, login, headers);
    }

    res.setHeader(
      "Cache-Control",
      "public, max-age=60, s-maxage=300, stale-while-revalidate=900",
    );

    return sendJsonOrJsonp(req, res, 200, {
      login,
      repos: user?.public_repos ?? (repos.length || null),
      followers: user?.followers ?? null,
      stars: reposRes.status === "fulfilled" ? totalStars : null,
      activity,
    });
  } catch (e) {
    res.setHeader("Cache-Control", "no-store");
    return sendJsonOrJsonp(req, res, 500, { error: e.message });
  }
}
