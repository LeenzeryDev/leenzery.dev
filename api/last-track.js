const LB_USER = process.env.LB_USER || "leenzery";
const LB_BASE = "https://api.listenbrainz.org/1";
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

async function fetchJson(url, timeoutMs = 4000) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}`);
  }

  return response.json();
}

function getSpotifyUrl(info) {
  if (!info || typeof info !== "object") return "";

  const candidates = [info.spotify_id, info.origin_url, info.spotify_album_id];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;

    if (/^https?:\/\/open\.spotify\.com\/(track|album)\/[A-Za-z0-9]+/.test(raw)) {
      return raw;
    }

    const uriMatch = raw.match(/^spotify:(track|album):([A-Za-z0-9]+)$/);
    if (uriMatch) {
      return `https://open.spotify.com/${uriMatch[1]}/${uriMatch[2]}`;
    }
  }

  return "";
}

async function resolveCoverImage(meta) {
  const spotifyUrl = getSpotifyUrl(meta.additional_info);
  if (spotifyUrl) {
    try {
      const oembed = await fetchJson(
        `https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyUrl)}`,
        3000,
      );
      if (oembed?.thumbnail_url) {
        return oembed.thumbnail_url;
      }
    } catch (e) {
      console.error("Spotify oEmbed Error:", e.message);
    }
  }

  const mbid = meta.mbid_mapping;
  if (mbid?.caa_release_mbid && mbid?.caa_id) {
    return `https://coverartarchive.org/release/${encodeURIComponent(mbid.caa_release_mbid)}/${encodeURIComponent(String(mbid.caa_id))}-250.jpg`;
  }

  const query = [meta.artist_name, meta.track_name].filter(Boolean).join(" ").trim();
  if (!query) return "";

  try {
    const itunes = await fetchJson(
      `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=1`,
      3000,
    );
    const artwork = itunes?.results?.[0]?.artworkUrl100;
    if (artwork) {
      return artwork.replace(/\/\d+x\d+bb\./, "/300x300bb.");
    }
  } catch (e) {
    console.error("iTunes Cover Fallback Error:", e.message);
  }

  try {
    const deezer = await fetchJson(
      `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=1`,
      3000,
    );
    const cover =
      deezer?.data?.[0]?.album?.cover_medium ||
      deezer?.data?.[0]?.album?.cover_big ||
      deezer?.data?.[0]?.album?.cover;
    if (cover) {
      return cover;
    }
  } catch (e) {
    console.error("Deezer Cover Fallback Error:", e.message);
  }

  return "";
}

export default async function handler(req, res) {
  // cors
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const encodedUser = encodeURIComponent(LB_USER);

  try {
    const [playingNowResult, listensResult] = await Promise.allSettled([
      fetchJson(`${LB_BASE}/user/${encodedUser}/playing-now`),
      fetchJson(`${LB_BASE}/user/${encodedUser}/listens?count=1`),
    ]);

    if (
      playingNowResult.status === "rejected" &&
      listensResult.status === "rejected"
    ) {
      res.setHeader("Cache-Control", "no-store");
      return sendJsonOrJsonp(req, res, 502, {
        error:
          listensResult.reason?.message ||
          playingNowResult.reason?.message ||
          "Failed to reach ListenBrainz",
      });
    }

    const playingNowPayload =
      playingNowResult.status === "fulfilled"
        ? playingNowResult.value?.payload
        : null;
    const playingNowTrack =
      playingNowPayload?.listens?.[0] || playingNowPayload?.listen || null;

    const recentTrack =
      listensResult.status === "fulfilled"
        ? listensResult.value?.payload?.listens?.[0] || null
        : null;

    const nowplaying = Boolean(playingNowTrack?.track_metadata);
    const listen = nowplaying ? playingNowTrack : recentTrack;
    const meta = listen?.track_metadata;

    if (!meta || (!meta.track_name && !meta.artist_name)) {
      res.setHeader("Cache-Control", "no-store");
      return sendJsonOrJsonp(req, res, 404, { error: "No tracks found" });
    }

    const image = await resolveCoverImage(meta);

    res.setHeader(
      "Cache-Control",
      "public, max-age=0, s-maxage=15, stale-while-revalidate=30",
    );

    return sendJsonOrJsonp(req, res, 200, {
      name: meta.track_name || "",
      artist: meta.artist_name || "",
      image,
      nowplaying,
    });
  } catch (e) {
    res.setHeader("Cache-Control", "no-store");
    return sendJsonOrJsonp(req, res, 500, { error: e.message });
  }
}
