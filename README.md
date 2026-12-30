# mp

The GitHub Pages player calls a Cloudflare Worker to access Dropbox. The Worker
keeps the Dropbox access token server-side and avoids browser-to-Dropbox CORS
failures.

## Setup

1. In Dropbox App Console, enable `files.metadata.read` and `sharing.read`, save,
   and authorize again to issue a token with those scopes.
2. Create a Cloudflare Worker and deploy the contents of `worker/index.mjs`.
3. In the Worker settings, add:
   - `DROPBOX_ACCESS_TOKEN` as a **Secret**.
   - `DROPBOX_SHARED_FOLDER` as a **Text** variable containing the shared-folder URL.
   - `ALLOWED_ORIGIN` as a **Text** variable set to
     `https://rrumeerd-sirk.github.io`.
4. Redeploy the Worker. Set `DROPBOX_PROXY_URL` near the top of `index.html` to
   the Worker URL, then push the change to deploy GitHub Pages.

The access token previously committed in `index.html` should be revoked. Do not
put the replacement token in the page or commit it to the repository.