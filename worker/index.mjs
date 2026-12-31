const AUDIO_FILE_PATTERN = /\.(mp3|wav|m4a|ogg|aac|flac|opus)$/i;
const DROPBOX_API_URL = "https://api.dropboxapi.com/2/";
const DROPBOX_CONTENT_URL = "https://content.dropboxapi.com/2/sharing/get_shared_link_file";
const DROPBOX_TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
const DEFAULT_ALLOWED_ORIGIN = "https://rrumeerd-sirk.github.io";
const OAUTH_STATE_COOKIE = "mp_dropbox_oauth_state";

let cachedAccessToken = null;
let accessTokenExpiresAt = 0;
let accessTokenRefresh = null;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/oauth/start") {
      return startDropboxOAuth(request, env);
    }

    if (url.pathname === "/oauth/callback") {
      return completeDropboxOAuth(request, env);
    }

    const origin = request.headers.get("Origin");
    const allowedOrigin = env.ALLOWED_ORIGIN || DEFAULT_ALLOWED_ORIGIN;
    const headers = corsHeaders(origin, allowedOrigin);

    if (origin && origin !== allowedOrigin) {
      return jsonResponse({ error: "Origin is not allowed." }, 403, headers);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    if (request.method !== "GET") {
      return jsonResponse({ error: "Method not allowed." }, 405, headers);
    }

    if (!env.DROPBOX_SHARED_FOLDER) {
      return jsonResponse(
        { error: "Worker is missing the DROPBOX_SHARED_FOLDER setting." },
        500,
        headers
      );
    }

    try {
      validateDropboxAuth(env);
    } catch (error) {
      return jsonResponse({ error: error.message }, 500, headers);
    }

    try {
      if (url.pathname === "/api/songs") {
        const entries = await listSongs(env);
        return jsonResponse({ entries }, 200, headers);
      }

      if (url.pathname === "/api/song") {
        const path = url.searchParams.get("path");

        if (!isValidSongPath(path)) {
          return jsonResponse({ error: "Invalid song path." }, 400, headers);
        }

        const response = await downloadSong(
          path,
          env,
          request.headers.get("Range")
        );
        const audioHeaders = new Headers(headers);
        audioHeaders.set("Content-Type", audioContentType(path));
        audioHeaders.set("Cache-Control", "private, no-store");
        audioHeaders.set("X-Content-Type-Options", "nosniff");
        audioHeaders.set("Accept-Ranges", "bytes");

        for (const name of ["Content-Length", "Content-Range"]) {
          const value = response.headers.get(name);
          if (value) audioHeaders.set(name, value);
        }

        return new Response(response.body, {
          status: response.status,
          headers: audioHeaders
        });
      }

      return jsonResponse({ error: "Not found." }, 404, headers);
    } catch (error) {
      console.error(error);

      return jsonResponse(
        { error: error.message || "Dropbox request failed." },
        error.status || 502,
        headers
      );
    }
  }
};

async function listSongs(env) {
  let result = await dropboxJson(
    "files/list_folder",
    {
      path: "",
      recursive: false,
      shared_link: { url: env.DROPBOX_SHARED_FOLDER }
    },
    env
  );

  const files = result.entries || [];

  while (result.has_more) {
    if (!result.cursor) {
      throw new HttpError(502, "Dropbox omitted a continuation cursor.");
    }

    result = await dropboxJson(
      "files/list_folder/continue",
      { cursor: result.cursor },
      env
    );

    files.push(...(result.entries || []));
  }

  return files
    .filter(file =>
      file[".tag"] === "file" &&
      AUDIO_FILE_PATTERN.test(file.name)
    )
    .map(file => ({
      name: file.name,
      path_display: file.path_display,
      path_lower: file.path_lower
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function dropboxJson(endpoint, body, env) {
  const response = await authenticatedDropboxFetch(
    DROPBOX_API_URL + endpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    },
    env
  );

  const responseText = await response.text();
  let data;

  try {
    data = JSON.parse(responseText);
  } catch {
    throw new HttpError(
      response.ok ? 502 : response.status,
      responseText.trim() || "Dropbox returned invalid JSON."
    );
  }

  if (!response.ok) {
    throw new HttpError(
      response.status,
      dropboxErrorMessage(data) || "Dropbox API request failed."
    );
  }

  return data;
}

async function downloadSong(path, env, range) {
  const apiArg = JSON.stringify({
    url: env.DROPBOX_SHARED_FOLDER,
    path
  }).replace(/[\u007f-\uffff]/g, character =>
    "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0")
  );

  const headers = {
    "Dropbox-API-Arg": apiArg,
    "Content-Type": "application/octet-stream"
  };

  if (range) headers.Range = range;

  const response = await authenticatedDropboxFetch(
    DROPBOX_CONTENT_URL,
    { method: "POST", headers },
    env
  );

  if (!response.ok) {
    const responseText = await response.text();
    let detail = responseText.trim();

    try {
      detail = dropboxErrorMessage(JSON.parse(responseText)) || detail;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }

    throw new HttpError(
      response.status,
      detail || "Dropbox API request failed."
    );
  }

  return response;
}

function validateDropboxAuth(env) {
  const configuredRefreshValues = [
    env.DROPBOX_REFRESH_TOKEN,
    env.DROPBOX_APP_KEY,
    env.DROPBOX_APP_SECRET
  ];
  const hasRefreshConfiguration = configuredRefreshValues.some(Boolean);

  if (hasRefreshConfiguration && !configuredRefreshValues.every(Boolean)) {
    throw new Error(
      "Set all three Worker secrets: DROPBOX_REFRESH_TOKEN, DROPBOX_APP_KEY, and DROPBOX_APP_SECRET."
    );
  }

  if (!hasRefreshConfiguration && !env.DROPBOX_ACCESS_TOKEN) {
    throw new Error(
      "Set Dropbox refresh-token secrets or a DROPBOX_ACCESS_TOKEN Worker secret."
    );
  }
}

function hasRefreshCredentials(env) {
  return Boolean(
    env.DROPBOX_REFRESH_TOKEN &&
    env.DROPBOX_APP_KEY &&
    env.DROPBOX_APP_SECRET
  );
}

async function authenticatedDropboxFetch(url, options, env) {
  const accessToken = await getDropboxAccessToken(env);
  let response = await fetchWithAccessToken(url, options, accessToken);

  if (response.status !== 401 || !hasRefreshCredentials(env)) {
    return response;
  }

  if (cachedAccessToken === accessToken) {
    cachedAccessToken = null;
    accessTokenExpiresAt = 0;
  }

  const refreshedAccessToken = await getDropboxAccessToken(env);
  return fetchWithAccessToken(url, options, refreshedAccessToken);
}

function fetchWithAccessToken(url, options, accessToken) {
  const headers = new Headers(options.headers);
  headers.set("Authorization", "Bearer " + accessToken);

  return fetch(url, { ...options, headers });
}

async function getDropboxAccessToken(env) {
  if (!hasRefreshCredentials(env)) return env.DROPBOX_ACCESS_TOKEN;

  if (cachedAccessToken && Date.now() < accessTokenExpiresAt) {
    return cachedAccessToken;
  }

  if (!accessTokenRefresh) {
    accessTokenRefresh = refreshDropboxAccessToken(env);
  }

  try {
    return await accessTokenRefresh;
  } finally {
    accessTokenRefresh = null;
  }
}

async function refreshDropboxAccessToken(env) {
  const credentials = btoa(env.DROPBOX_APP_KEY + ":" + env.DROPBOX_APP_SECRET);
  const response = await fetch(DROPBOX_TOKEN_URL, {
    method: "POST",
    headers: {
      "Authorization": "Basic " + credentials,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: env.DROPBOX_REFRESH_TOKEN
    })
  });

  const responseText = await response.text();
  let data;

  try {
    data = JSON.parse(responseText);
  } catch {
    throw new HttpError(
      response.ok ? 502 : response.status,
      responseText.trim() || "Dropbox token refresh returned invalid JSON."
    );
  }

  if (!response.ok) {
    throw new HttpError(
      response.status,
      data.error_description || data.error || "Dropbox token refresh failed."
    );
  }

  if (!data.access_token || !Number.isFinite(data.expires_in)) {
    throw new HttpError(502, "Dropbox token refresh response was incomplete.");
  }

  cachedAccessToken = data.access_token;
  accessTokenExpiresAt =
    Date.now() + Math.max(60, data.expires_in - 300) * 1000;

  return cachedAccessToken;
}

async function startDropboxOAuth(request, env) {
  if (request.method !== "GET") {
    return new Response("Method not allowed.", { status: 405 });
  }

  if (!env.DROPBOX_APP_KEY || !env.DROPBOX_APP_SECRET) {
    return oauthPage(
      "Missing Dropbox app credentials. Add DROPBOX_APP_KEY and DROPBOX_APP_SECRET as Worker secrets first.",
      500
    );
  }

  const state = crypto.randomUUID();
  const redirectUri = new URL("/oauth/callback", request.url).toString();
  const authorizationUrl = new URL("https://www.dropbox.com/oauth2/authorize");
  authorizationUrl.searchParams.set("client_id", env.DROPBOX_APP_KEY);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("token_access_type", "offline");
  authorizationUrl.searchParams.set("redirect_uri", redirectUri);
  authorizationUrl.searchParams.set("state", state);

  return new Response(null, {
    status: 302,
    headers: {
      "Location": authorizationUrl.toString(),
      "Set-Cookie":
        OAUTH_STATE_COOKIE + "=" + state +
        "; HttpOnly; Secure; SameSite=Lax; Path=/oauth/callback; Max-Age=600",
      "Cache-Control": "no-store"
    }
  });
}

async function completeDropboxOAuth(request, env) {
  if (request.method !== "GET") {
    return oauthPage("Method not allowed.", 405);
  }

  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const cookieState = getCookie(request, OAUTH_STATE_COOKIE);
  const clearCookie =
    OAUTH_STATE_COOKIE + "=; HttpOnly; Secure; SameSite=Lax; Path=/oauth/callback; Max-Age=0";

  if (!state || !cookieState || state !== cookieState) {
    return oauthPage("Authorization check failed. Start again from the Worker URL.", 400, clearCookie);
  }

  if (url.searchParams.has("error")) {
    return oauthPage(
      "Dropbox authorization was not completed: " +
        (url.searchParams.get("error_description") || url.searchParams.get("error")),
      400,
      clearCookie
    );
  }

  const code = url.searchParams.get("code");
  if (!code || !env.DROPBOX_APP_KEY || !env.DROPBOX_APP_SECRET) {
    return oauthPage("Dropbox did not return an authorization code or app credentials are missing.", 400, clearCookie);
  }

  const redirectUri = new URL("/oauth/callback", request.url).toString();
  const credentials = btoa(env.DROPBOX_APP_KEY + ":" + env.DROPBOX_APP_SECRET);
  const response = await fetch(DROPBOX_TOKEN_URL, {
    method: "POST",
    headers: {
      "Authorization": "Basic " + credentials,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri
    })
  });

  const responseText = await response.text();
  let data;

  try {
    data = JSON.parse(responseText);
  } catch {
    return oauthPage("Dropbox returned an invalid response. Please start again.", 502, clearCookie);
  }

  if (!response.ok || !data.refresh_token) {
    return oauthPage(
      data.error_description || data.error || "Dropbox did not return a refresh token. Please start again.",
      response.ok ? 502 : response.status,
      clearCookie
    );
  }

  return oauthTokenPage(data.refresh_token, clearCookie);
}

function getCookie(request, name) {
  const cookies = request.headers.get("Cookie") || "";
  const cookie = cookies
    .split(";")
    .map(value => value.trim())
    .find(value => value.startsWith(name + "="));

  return cookie ? cookie.slice(name.length + 1) : "";
}

function oauthPage(message, status, cookie) {
  const headers = oauthHeaders(cookie);
  headers.set("Content-Type", "text/html; charset=utf-8");

  return new Response(
    "<!doctype html><meta charset=\"utf-8\"><title>Dropbox authorization</title>" +
      "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
      "<h1>Dropbox authorization</h1><p>" + escapeHtml(message) + "</p>",
    { status, headers }
  );
}

function oauthTokenPage(refreshToken, cookie) {
  const headers = oauthHeaders(cookie);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");

  return new Response(
    "<!doctype html><meta charset=\"utf-8\"><title>Dropbox refresh token</title>" +
      "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
      "<h1>Dropbox connected</h1>" +
      "<p>Copy this refresh token into the Cloudflare Worker secret named " +
      "<code>DROPBOX_REFRESH_TOKEN</code>. Keep it private.</p>" +
      "<textarea readonly rows=\"5\" style=\"width:100%;overflow-wrap:anywhere\">" +
      escapeHtml(refreshToken) + "</textarea>",
    { status: 200, headers }
  );
}

function oauthHeaders(cookie) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
  });

  if (cookie) headers.set("Set-Cookie", cookie);
  return headers;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  })[character]);
}

function isValidSongPath(path) {
  return typeof path === "string" &&
    path.startsWith("/") &&
    path.length <= 1024 &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    !path.split("/").some(segment => segment === "." || segment === "..") &&
    AUDIO_FILE_PATTERN.test(path);
}

function audioContentType(path) {
  const extension = path.split(".").pop().toLowerCase();
  const types = {
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    ogg: "audio/ogg",
    aac: "audio/aac",
    flac: "audio/flac",
    opus: "audio/ogg"
  };

  return types[extension] || "application/octet-stream";
}

function dropboxErrorMessage(data) {
  if (typeof data?.error_summary === "string") return data.error_summary;
  if (typeof data?.error === "string") return data.error;
  if (data?.error) return JSON.stringify(data.error);
  return "";
}

function corsHeaders(origin, allowedOrigin) {
  const headers = new Headers({
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  });

  if (origin && origin === allowedOrigin) {
    headers.set("Access-Control-Allow-Origin", origin);
  }

  return headers;
}

function jsonResponse(data, status, headers) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");

  return new Response(JSON.stringify(data), {
    status,
    headers: responseHeaders
  });
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
