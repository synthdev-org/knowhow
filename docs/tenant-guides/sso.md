# Single sign-on (enterprise plugin)

Single sign-on needs the enterprise SSO plugin, installed by whoever builds your server image (see `docs/ops/hosting.md`, "Installing the enterprise SSO plugin"). Without it, `GET /api/accounts/sso-config`
answers `{"config":null,"available":false}` and everyone signs in with a password. This guide covers the administrator side once the
plugin is loaded (`KNOWHOW_SSO_PLUGIN` and `KNOWHOW_SSO_REDIRECT_BASE_URL` are set by the operator; `docs/adr/0009`). If your IdP sits on a private address, the operator must also set `KNOWHOW_SSO_ALLOW_PRIVATE_NETWORK=true`, or the server refuses to contact it.

You need an administrator account. The commands below use `$KB` for your server's address (for example `https://kb.example.com`).

## 1. Sign in and keep the cookie

```sh
KB=https://kb.example.com
curl -sS -c jar -b jar "$KB/api/accounts/csrf" -o csrf.json
CSRF=$(jq -r .csrfToken csrf.json)
curl -sS -c jar -b jar -H "content-type: application/json" -H "x-csrf-token: $CSRF" \
  -d '{"email":"admin@example.com","password":"your password"}' "$KB/api/accounts/login"
```

## 2. Read the redirect URI and register it at your identity provider

```sh
curl -sS -b jar "$KB/api/accounts/sso-config" | jq .
```

If `available` is `false`, no plugin is loaded: stop and ask your operator. Otherwise register `redirectUri` as the allowed
redirect (callback) URL of an OIDC client in your identity provider, and note its issuer URL, client ID and client secret.

## 3. Configure

```sh
curl -sS -b jar -H "content-type: application/json" -X POST "$KB/api/accounts/sso-config" \
  -d '{"issuer":"https://idp.example.com","clientId":"...","clientSecret":"...","allowedEmailDomain":"example.com"}' | jq .
```

Only people whose email address is exactly on `allowedEmailDomain` can sign in. The secret is never returned. Errors: `409
already_exists` (use `PUT`), `409 domain_taken` (another organisation holds that domain), `400 discovery_failed` (the issuer
could not be reached or is malformed), `400 invalid_domain`.

To name the groups claim at the same time, add it to the body:

```sh
curl -sS -b jar -H "content-type: application/json" -H "x-csrf-token: $CSRF" -X POST "$KB/api/accounts/sso-config" \
  -d '{"issuer":"https://idp.example.com","clientId":"...","clientSecret":"...","allowedEmailDomain":"example.com","groupsClaim":"groups"}' | jq .
```

Optional `"groupsClaim"` (for example `"groups"`) names the ID-token claim that lists the person's groups. Only a plugin that
maps directory groups reads it (see `sso-directory-plugin.md`); without it no groups are mapped. Use 1-64 characters from
letters, digits and `_ . : / -`, with no spaces, or the request answers `400 invalid_argument`. The claim must also reach the
ID token: many identity providers send it only when you add a groups claim to the OIDC client or a scope the server does not
request, so check this in a test sign-in. Google has no groups claim.

To change a setting, send the same body with `PUT` (the secret is required again). `PUT` replaces the whole setting, so leaving out `groupsClaim` clears it. Send `"ssoEnforced": true` once at least one
person has signed in with SSO; enforcement turns the password off for the whole organisation.

## 4. Check it

Open the login page, enter an address on your domain, and you are sent to your identity provider. First-time people get a
member account on their first sign-in (or the role of a pending invitation for that email).

## Turn it off

```sh
curl -sS -b jar -H "x-csrf-token: $CSRF" -X POST "$KB/api/accounts/sso-config/disable"
```

If SSO is enforced and the plugin is failing or unreachable, the server rejects password sign-in (the user sees "Single sign-on is temporarily unavailable") rather than lift
enforcement. Ask your operator to fix the plugin, or to unset `KNOWHOW_SSO_PLUGIN` and restart, which returns the server to
password-only sign-in so an administrator can disable enforcement.
