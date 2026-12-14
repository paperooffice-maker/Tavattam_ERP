# Expo mobile release workflows

Mobile releases run **only** through Expo Workflows (EAS Update + EAS Build).
There is no GitHub Actions mobile pipeline; Cloudflare Workers Builds remains
responsible for the web/API deployment.

| Workflow | Branch | Profile / channel | Cloudflare target |
| --- | --- | --- | --- |
| `apps/employee-expo/.eas/workflows/preview-mobile.yml` | `dev` | `preview` | `g2c-construction-dev.go2clients.workers.dev` |
| `apps/employee-expo/.eas/workflows/production-mobile.yml` | `main` | `production` | `construction.go2clients.com` |

## Trigger and decision policy

- Expo GitHub integration must be linked to the `go2clients-app/g2c-construction`
  Expo project and repository `go2clients-dot/G2C_Construction`.
- A push triggers a workflow only when the mobile app, shared package, lockfile,
  package manifest, or the workflows change.
- Each workflow first waits for the matching Cloudflare Worker to expose the
  triggering commit (`/api/health` revision; production also checks the
  frontend `X-Deployment-Revision` header).
- Expo Fingerprint plus `get-build` selects the path:
  - matching fingerprint: `eas update` publishes an Android OTA to the channel;
  - no matching fingerprint: `eas build` produces a signed APK.
- A native APK is verified (package ID, signing certificate, monotonic
  versionCode) and staged through the release API. It is not published
  automatically; approve and publish from Super Admin Settings → Mobile App
  Releases.

## Protected Expo environment variables

Create these in **both** the Expo `preview` and `production` environments with
the values for that environment. They must not be committed:

- `MOBILE_RELEASE_UPLOAD_SECRET` — upload secret matching the API Worker binding.
- `EXPECTED_ANDROID_CERT_FINGERPRINT` — SHA-256 fingerprint of the signing
  certificate, normalized or colon-separated.

The EAS profiles in `eas.json` remain responsible for API URLs, channels,
package IDs, signing credentials, remote version allocation and `autoIncrement`.

## Manual runs

```sh
cd apps/employee-expo
npx eas-cli workflow:run .eas/workflows/preview-mobile.yml
npx eas-cli workflow:run .eas/workflows/production-mobile.yml
```
