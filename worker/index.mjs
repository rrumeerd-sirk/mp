const AUDIO_FILE_PATTERN = /\.(mp3|wav|m4a|ogg|aac|flac|opus)$/i;
const DROPBOX_API_URL = "https://api.dropboxapi.com/2/";
const DROPBOX_CONTENT_URL = "https://content.dropboxapi.com/2/sharing/get_shared_link_file";
const DEFAULT_ALLOWED_ORIGIN = "https://rrumeerd-sirk.github.io";

export default {
  async fetch(request, env) {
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

    if (!env.DROPBOX_ACCESS_TOKEN || !env.DROPBOX_SHARED_FOLDER) {
      return jsonResponse(
        { error: "Worker is missing Dropbox credentials or shared-folder settings." },
        500,
        headers
      );
    }

    const url = new URL(request.url);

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
  const response = await fetch(DROPBOX_API_URL + endpoint, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + env.DROPBOX_ACCESS_TOKEN,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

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
    "Authorization": "Bearer " + env.DROPBOX_ACCESS_TOKEN,
    "Dropbox-API-Arg": apiArg,
    "Content-Type": "application/octet-stream"
  };

  if (range) headers.Range = range;

  const response = await fetch(DROPBOX_CONTENT_URL, {
    method: "POST",
    headers
  });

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
