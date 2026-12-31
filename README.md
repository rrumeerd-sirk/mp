# mp

## Dropbox Worker setup

The Cloudflare Worker can obtain and refresh Dropbox access tokens without
putting them in the public page.

1. In Dropbox App Console, rotate the app secret that was shared in chat. Enable
   the `files.metadata.read` and `sharing.read` permissions and save.
2. In Cloudflare, open the Worker and add `DROPBOX_APP_KEY` and the new
   `DROPBOX_APP_SECRET` as **Secrets**. Add `DROPBOX_SHARED_FOLDER` and
   `ALLOWED_ORIGIN` as text variables. Set the allowed origin to
   `https://rrumeerd-sirk.github.io`.
3. Deploy the code in `worker/index.mjs` from the Cloudflare dashboard.
4. In Dropbox App Console, add this redirect URI under the app's OAuth settings:
   `https://YOUR-WORKER.workers.dev/oauth/callback`
5. Open `https://YOUR-WORKER.workers.dev/oauth/start` in your browser and
   approve access. The Worker exchanges the temporary authorization code and
   displays a refresh token.
6. Copy that token into a Cloudflare Worker **Secret** named
   `DROPBOX_REFRESH_TOKEN`.

After refresh-token setup, `DROPBOX_ACCESS_TOKEN` is not needed. Keep the app
secret and refresh token private; do not put them in `index.html` or GitHub.
