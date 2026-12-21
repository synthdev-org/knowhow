# Signing in with your company's identity provider (single sign-on)

This guide is for a tenant admin. It explains how to connect an OpenID Connect (OIDC) identity
provider (IdP), such as Google Workspace or Okta, so people in your company can sign in with it.

## Setting up a new install

The first time, the admin app guides you. Install with Ansible (the supported path), then:

1. **Claim the install straight away.** Open `/admin`. The first person to sign up becomes the
   admin and every later sign-up is refused. Until then anyone who can reach the install can claim
   it. The claim is logged with the client IP, which is only right if
   `ACCOUNTS_TRUSTED_PROXY_HOPS` (default 1) matches the number of proxies in front.
2. **The setup page opens next ("Secure sign-in").** It shows the redirect URI to register at your
   IdP (step 1 below), and the SSO form. Choose **Skip for now** to go to the dashboard instead.
   Your password keeps working either way, and the page never turns on "Require SSO".
3. If the page says SSO is switched off, the person who runs the server must set
   `ACCOUNTS_OIDC_ENCRYPTION_KEY` and `ACCOUNTS_OIDC_REDIRECT_BASE_URL` and restart it. You can
   come back later: the same form is under **Single Sign-On** in the nav.
4. Plain Docker Compose, without Ansible, needs a reverse proxy that serves `/admin` and
   `/api/accounts` from one origin (see `docker/dev-proxy/Caddyfile`). The app does not include one.
   Open the admin app on the host in `ACCOUNTS_OIDC_REDIRECT_BASE_URL`.

If you require SSO and your IdP breaks, the operator lifts it with `ACCOUNTS_SSO_ENABLED=false`.

## Before you start

- Whoever runs the instance must have switched SSO on (`ACCOUNTS_OIDC_ENCRYPTION_KEY` and
  `ACCOUNTS_OIDC_REDIRECT_BASE_URL`).
- People must open the admin app on **the same host** as `ACCOUNTS_OIDC_REDIRECT_BASE_URL`.
  Otherwise the browser does not send back the sign-in cookie and every SSO sign-in fails.
- Your IdP must send the `email_verified` claim. Microsoft Entra ID does not, so it cannot be used
  to sign in.
- If your IdP is on a private network, the operator must set
  `ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK=true`. That applies to every tenant on the instance, so it
  is for single-company installs only. If it uses a private certificate authority, the operator
  must also mount the CA's PEM file and set `NODE_EXTRA_CA_CERTS`.

## 1. Create an app in your IdP

- Type: a web application using the authorization code flow (with PKCE).
- Redirect URI: `<ACCOUNTS_OIDC_REDIRECT_BASE_URL>/api/accounts/sso/callback`, exactly.
- Scopes: `openid` and `email`.
- Client authentication: client secret. If your IdP lists `client_secret_post` as supported,
  knowhow uses it, so the app must allow it. Otherwise knowhow uses `client_secret_basic`.

Keep the issuer URL, client ID and client secret.

## 2. Configure knowhow

In the admin app, open the SSO settings and enter the issuer URL, client ID, client secret and your
allowed email domain.

The domain rule:

- It must be your company's own domain. Public mail providers such as gmail.com are refused.
- Only one organisation on the instance can use a domain.
- The address the IdP sends must be in exactly that domain. Subdomains do not count.
- With Google, the account must also belong to your Google Workspace for that domain.

## 3. Sign in once

On the login page, enter an address in your domain, then choose **Continue with single sign-on**.
You are sent to your IdP and back.

Until you require SSO (step 4), the same page also offers **Use password instead**. If the client
secret is wrong or your IdP is broken, an admin with a password can still sign in and fix the
settings. Once SSO is required, there is no choice: you are sent straight to your IdP.

- **You already have a password account** with that address: the sign-in links to it. You keep the
  same account and role.
- **You have no account:** one is created with the `member` role. If your company has a pending
  invitation for that address, you get the invited role instead and the invitation counts as
  accepted. An expired or revoked invitation is ignored.

After the first sign-in, knowhow recognises you by the IdP's account identifier, not by your email
address.

## 4. Require SSO (optional)

After one successful SSO sign-in you can turn on enforcement, which refuses passwords for your
organisation. Members whose address is outside the allowed domain can then no longer sign in,
unless their account is already linked to the IdP. Check that your own account can sign in by SSO
first. If your IdP is down, nobody can sign in, and only the instance operator can lift
enforcement (`ACCOUNTS_SSO_ENABLED=false`). Changing the issuer, client ID, client secret or
allowed email domain turns enforcement off, and someone with an address in the allowed domain
must sign in by SSO once more before you can turn it on again. Entering the same secret again, or changing only capital letters in the domain,
does not count. So before you rotate the secret, check that you can still sign in by SSO with it,
and turn enforcement on again afterwards.

## What to know about linking

- Whoever controls your IdP can sign in as any user of your organisation with an address in your
  domain.
- A mailbox given to a new person gives them the old person's account. Remove the member first.
- **"Sign-in didn't complete" for one person** can mean their IdP account was deleted and recreated,
  so it has a new identifier. knowhow refuses to link a second one. The instance operator must
  delete the old row in `accounts.oidc_identity`.
- Some IdPs give each app its own identifier for a person ("pairwise" identifiers). With one of
  these, a new client ID causes the same refusal for everybody already linked. Before you change the
  client ID, ask the instance operator to plan the deletion of those rows.
- Removing a member suspends the account, and SSO sign-in is refused too.
