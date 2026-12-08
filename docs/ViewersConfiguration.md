# Viewers Configuration Guide

Fileglancer supports dynamic configuration of OME-Zarr viewers. This allows administrators to customize which viewers are available in their deployment, override viewer URLs, and control how compatibility is determined.

## Overview

The viewer system is built on capability manifests:

- **`viewers.config.yaml`**: Configuration file listing viewers and their manifest URLs
- **Capability manifest files**: YAML files describing each viewer's name, URL template, and capabilities
- **`@bioimagetools/capability-manifest`**: Library that loads manifests and checks dataset compatibility
- **`ViewersContext`**: React context that provides viewer information to the application

Each viewer is defined by a **capability manifest** hosted at a URL. The configuration file simply lists manifest URLs and optional overrides. At runtime, the manifests are fetched, and the `@bioimagetools/capability-manifest` library determines which viewers are compatible with a given dataset based on the manifest's declared capabilities.

## Customize Viewers

**Note:** No configuration is required to use the default viewers defined in `frontend/src/config/viewers.config.yaml`.

To customize viewers, keep your own `viewers.config.yaml` anywhere outside the source tree and point Fileglancer at it at runtime. No rebuild is required.

1. Copy the default config: `cp frontend/src/config/viewers.config.yaml /opt/deploy/viewers.config.yaml`
2. Edit your copy to customize viewers
3. Set the `FGC_VIEWERS_CONFIG` environment variable (or `viewers_config` in `config.yaml`) to the absolute path of your copy:

```env
FGC_VIEWERS_CONFIG=/opt/deploy/viewers.config.yaml
```

Or in `config.yaml`:

```yaml
viewers_config: /opt/deploy/viewers.config.yaml
```

4. Restart the server

When set, the server returns this file from `GET /api/viewers-config` and the frontend uses it instead of the bundled config. This works the same way for development checkouts and for deployments installed from PyPI.

For local development, put the file at the repo root as `viewers.config.yaml`, which `.gitignore` ignores, and set `viewers_config` in your local `config.yaml`. Your customizations then never end up in a build.

## Configuration File

### Location

There are two config locations, resolved in order of precedence:

| Location | Purpose |
| -------- | ------- |
| Path in `FGC_VIEWERS_CONFIG` | **Runtime override**: served through the API, no rebuild required |
| `frontend/src/config/viewers.config.yaml` | **Default config**: committed source file, bundled at build time, used when no runtime override is set |

Edit `frontend/src/config/viewers.config.yaml` only to change the default that ships with Fileglancer. Changes to it require rebuilding the application.

### Structure

The configuration file has a single top-level key, `viewers`, containing a list of viewer entries. Each entry requires a `manifest_url` and supports optional overrides.

#### Viewer Entry Fields

| Field                   | Required | Description                                                                      |
| ----------------------- | -------- | -------------------------------------------------------------------------------- |
| `manifest_url`          | Yes      | URL to a capability manifest YAML file                                           |
| `instance_template_url` | No       | Override the viewer's `template_url` from the manifest                           |
| `label`                 | No       | Custom tooltip text (defaults to "View in {Name}")                               |

### Default Configuration

The default `viewers.config.yaml` configures seven viewers:

```yaml
viewers:
  - manifest_url: "https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/neuroglancer.yaml"

  - manifest_url: "https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/avivator.yaml"

  - manifest_url: "https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/validator.yaml"

  - manifest_url: "https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/vole.yaml"

  - manifest_url: "https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/vizarr.yaml"

  - manifest_url: "https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/fiji.yaml"

  - manifest_url: "https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/webknossos.yaml"
    instance_template_url: "https://wk.janelia.org/import?url={dataLink}"
    label: "Import into WEBKNOSSOS"
```

## Capability Manifest Files

Manifest files describe a viewer's identity and capabilities. The default manifests are hosted in the [`@bioimagetools/capability-manifest`](https://github.com/BioImageTools/capability-manifest) repository. You can host your own manifest files anywhere accessible via URL. See the [`@bioimagetools/capability-manifest`](https://github.com/BioImageTools/capability-manifest) repository for information on how to format a viewer manifest.

## Configuration Examples

### Minimal: single viewer

```yaml
viewers:
  - manifest_url: "https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/neuroglancer.yaml"
```

### Override a viewer's URL

Use `instance_template_url` to point to a custom deployment of a viewer while still using its manifest for capability matching:

```yaml
viewers:
  - manifest_url: "https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/avivator.yaml"
    instance_template_url: "https://my-avivator-instance.example.com/?image_url={dataLink}"

```

#### Per-user override of the Neuroglancer URL

When a deployment overrides Neuroglancer's URL with `instance_template_url` (for example, to point at an internal Neuroglancer instance), individual users can still switch their own links back to the manifest default (the external Neuroglancer at `neuroglancer-demo.appspot.com`) from **Preferences → Neuroglancer**.

This choice is a per-user preference (`viewerUrlSources`); it does not change the deployment configuration and only affects the user who sets it. The option only appears when the deployment actually overrides the Neuroglancer URL — if the configured URL already equals the manifest default, there is nothing to switch between and no control is shown.

The embedded View viewer (`/view/<read_key>`) uses the deployment-configured
Neuroglancer URL (it ignores this per-user preference). Owners can edit a View there
(changes autosave) only when that Neuroglancer is served from the same origin as
Fileglancer; otherwise the viewer is read-only with a note. See
[Serving Neuroglancer for View editing](#serving-neuroglancer-for-view-editing)
below, and [Development.md](Development.md#testing-view-editing-locally) for
testing locally.

#### Per-user WEBKNOSSOS host

The WEBKNOSSOS button opens the WEBKNOSSOS import page with the data link filled in. The deployment sets the default server with `instance_template_url`:

```yaml
viewers:
  - manifest_url: "https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/webknossos.yaml"
    instance_template_url: "https://wk.janelia.org/import?url={dataLink}"
    label: "Import into WEBKNOSSOS"
```

Users can point their own button at a different WEBKNOSSOS server from **Preferences → WEBKNOSSOS**. The field takes a host name, such as `webknossos.example.org`, and keeps the path and query of the configured template. Fileglancer accepts only `https` hosts. Saving the default host clears the override. Like the Neuroglancer choice above, this is stored in `viewerUrlSources` and affects only the user who sets it.

Importing requires an admin, dataset manager or team manager role in the WEBKNOSSOS organization, and the WEBKNOSSOS server must be able to reach the data link.

### Serving Neuroglancer for View editing

The View page reads the Neuroglancer iframe's `window.viewer` to autosave and
restore state. Browsers allow that only when the iframe is same-origin with
the page: same scheme, host, and port. `localhost` and `127.0.0.1` are
different origins. When Neuroglancer is cross-origin, the viewer still renders
but the toolbar shows "Editing isn't available with this Neuroglancer
deployment". That is the expected state for a CLI or PyPI install, which
embeds `neuroglancer-demo.appspot.com`.

Scratch Views are deleted 30 days after their last change. Take a snapshot of a View to keep it.
Snapshot links (`/snapshot/<key>`) open a read-only copy that never changes.

To enable editing, serve Neuroglancer under the Fileglancer host's own
`/neuroglancer/` path and point `instance_template_url` at that host:

```yaml
viewers:
  - manifest_url: 'https://raw.githubusercontent.com/BioImageTools/capability-manifest/main/manifests/neuroglancer.yaml'
    instance_template_url: 'https://fileglancer.example.org/neuroglancer/#!{"layers":[{"name":"image","source":"{DATA_URL}","type":"image"}]}'
```

The host in that URL must match the address in the browser exactly, including
`https`. How `/neuroglancer/` gets served depends on the environment:

| Environment | How `/neuroglancer/` is served |
|---|---|
| Production | nginx serves a Neuroglancer build from disk (`location /neuroglancer/ { alias ...; }`). |
| Dev or staging host without a build | nginx proxies the production host's `/neuroglancer/` under the dev origin. |
| Local development | The app's `FGC_NEUROGLANCER_URL` passthrough proxies an external Neuroglancer. |

The production block serves hashed assets with `expires max`, but the entry point
`index.html` is unhashed. After a redeploy, a browser holding a cached index keeps
requesting the deleted `main.<oldhash>.js` and Neuroglancer renders black. Exempt
the entry point before the existing `location /neuroglancer/`:

```nginx
# The entry point is unhashed: revalidate it on every load, or a redeploy
# leaves browsers requesting the old bundle hash (black Neuroglancer).
# Exact match, not a regex that also takes /neuroglancer/: with an alias to
# a file, nginx appends the index name to a URI ending in / and returns 404.
# /neuroglancer/ gets here through the index redirect in the block below.
location = /neuroglancer/index.html {
  alias /opt/deploy/neuroglancer/dist/client/index.html;
  add_header Cache-Control "no-cache";
}

location /neuroglancer/ {
  alias /opt/deploy/neuroglancer/dist/client/;
  expires max;
}
```

When nginx serves the build from disk, the `.wasm` files must go out as `application/wasm`, or Neuroglancer's Draco mesh decoder fails to compile and meshes never render (the console shows `Incorrect response MIME type. Expected 'application/wasm'`). nginx added that type to its default `mime.types` in 1.21.0; on older versions add `include /etc/nginx/mime.types; types { application/wasm wasm; }` to the `location /neuroglancer/` block (both lines: a `types` block alone replaces the inherited map and breaks `.js` and `.css`). A dev host that proxies production needs the nested `.wasm` location shown below instead, because `types` has no effect on proxied responses.

The nginx block for a dev host:

```nginx
location /neuroglancer/ {
  proxy_pass https://fileglancer.example.org/neuroglancer/;
  proxy_set_header Host fileglancer.example.org;
  proxy_ssl_server_name on;
  proxy_hide_header Set-Cookie;
  expires max;

  # Revalidate the unhashed entry point (see the production block above).
  # `expires` replaces the upstream Cache-Control, so override it here
  # rather than relying on what production sends through the proxy.
  location ~ ^/neuroglancer/(index\.html)?$ {
    proxy_pass https://fileglancer.example.org;
    proxy_set_header Host fileglancer.example.org;
    proxy_ssl_server_name on;
    proxy_hide_header Set-Cookie;
    proxy_hide_header Expires;
    proxy_hide_header Cache-Control;
    add_header Cache-Control "no-cache";
  }

  # Relay .wasm as application/wasm even when production sends
  # application/octet-stream (nginx < 1.21). `types` does not apply to
  # proxied responses, so override the header instead.
  location ~ \.wasm$ {
    proxy_pass https://fileglancer.example.org;
    proxy_set_header Host fileglancer.example.org;
    proxy_ssl_server_name on;
    proxy_hide_header Set-Cookie;
    proxy_hide_header Content-Type;
    add_header Content-Type application/wasm;
    expires max;
  }
}
```

Run `nginx -t`, reload nginx, then check that `curl -sk https://<dev-host>/neuroglancer/`
returns a page titled `neuroglancer` rather than Fileglancer's own HTML, and that
only the entry point is revalidated:

```
curl -skI https://<host>/neuroglancer/ | grep -i cache-control   # expect no-cache
curl -skI https://<host>/neuroglancer/main.<hash>.js | grep -i cache-control   # expect max-age=315360000
```

A hard reload of a Fileglancer page does not refresh the iframe document. A user
already holding a stale index must open `/neuroglancer/` as a top-level page and
hard-reload it there, or use DevTools "Empty Cache and Hard Reload".

Behind a reverse proxy, `FGC_NEUROGLANCER_URL` has no effect: nginx answers
`/neuroglancer/` before the request reaches the app. It is a local-development
feature only, and it buffers each response in memory. Either way, features of
a Neuroglancer fork that call endpoints outside `/neuroglancer/` on its own
host won't work through a proxy.

Keep the deployment's viewers config in a runtime file set with
`FGC_VIEWERS_CONFIG`.

### Add a custom viewer

To add a new viewer, create a capability manifest YAML file, host it at a URL, and reference it in the config:

1. Create a manifest file (e.g., `my-viewer.yaml`). Follow the format guidelines in the [`@bioimagetools/capability-manifest`](https://github.com/BioImageTools/capability-manifest) repository.

2. Host the manifest at an accessible URL (e.g., on GitHub or any web server).

3. Reference it in `viewers.config.yaml`:

```yaml
viewers:
  - manifest_url: "https://example.com/manifests/my-viewer.yaml"
    label: "Open in My Viewer"
```

## How Compatibility Works

The `@bioimagetools/capability-manifest` library handles all compatibility checking. When a user views an OME-Zarr dataset:

1. The application reads the dataset's metadata (OME-Zarr version, axes, codecs, etc.)
2. For each registered viewer, the library's `validateViewer()` function compares the dataset metadata against the manifest's declared capabilities
3. Only viewers whose capabilities match the dataset are shown to the user
4. Incompatibility reasons (e.g., "Viewer does not support OME-Zarr v3") are logged to the browser console for debugging

This replaces the previous system where `valid_ome_zarr_versions` was a global config setting and custom viewers used simple version matching. Now all compatibility logic is driven by the detailed capabilities declared in each viewer's manifest.

## Viewer Logos

Viewer logos are managed by the `@bioimagetools/capability-manifest` library. Logo resolution follows this order:

1. **Override**: If the manifest includes a `viewer.logo` field, that URL is used directly
2. **Convention-based**: Otherwise, the logo URL is derived from the viewer name (lowercased, spaces replaced with hyphens, e.g. "OME-Zarr Validator" → `ome-zarr-validator.png`) and hosted alongside the manifests
3. **Fallback**: If the logo fails to load at runtime, a bundled fallback image is shown

## Development

When developing with custom configurations:

1. Copy the default config to the repo root, where `.gitignore` ignores it: `cp frontend/src/config/viewers.config.yaml viewers.config.yaml`
2. Edit your copy
3. Set `viewers_config: /absolute/path/to/repo/viewers.config.yaml` in your local `config.yaml` and restart `pixi run dev-launch`
4. Check the browser console for viewer initialization messages

### Validation

The configuration is validated in the browser when it loads, using Zod schemas (see `frontend/src/config/viewersConfig.ts`). Validation enforces:

- The `viewers` array must contain at least one entry
- Each entry must have a valid `manifest_url` (a properly formed URL)
- Optional fields (`instance_template_url`, `label`) must be strings if present

At runtime, manifests that fail to load are skipped with a warning. If a viewer has no `template_url` (neither from its manifest nor from `instance_template_url` in the config), it is also skipped.

## Copy URL Tool

The "Copy data URL" tool is always available when a data URL exists, regardless of viewer configuration.
