# Passkey Login Implementation Requirements

Passkey login is feasible, but the main challenge is the application's SQL Server authentication—not the UI5 frontend. It requires an authentication/authorization change, rather than just another login button.

## 1. Decide How Database Access Will Work

Currently:

- `infoportal/src/auth.rs` authenticates by connecting to SQL Server with the entered username/password.
- `infoportal/src/http/rest_api/authentication.rs` creates a per-user SQL connection pool.
- Notification administration uses that pool through `db/src/tiberius/user_pool.rs`.

A passkey proves a user's identity but does not provide their SQL password. Therefore, a successful passkey login cannot create today's per-user pool.

Two approaches:

| Approach | Implication |
| --- | --- |
| **Application accounts + dedicated SQL service account — recommended** | Store user roles in the application; execute authorized operations through a least-privilege SQL account. |
| Preserve per-user SQL authentication | Still require a SQL password, securely retain recoverable credentials, or design a supported database delegation mechanism. Passkeys alone cannot replace the password. |

The recommended approach also replaces the current `"sa"`/`"admin"` username-based role assignment with explicit roles and application-level audit logging.

## 2. Add Persistent Account and Credential Storage

An application-owned store must contain:

- Stable user ID, username, roles, and enabled/disabled status.
- Multiple passkeys per user: credential ID, public key/library credential data, label, creation time, and last use.
- Authentication metadata updated after successful verification.

No private keys or biometric data are stored by the application.

Because Aquarius manages the database schema and regatta databases change annually, keep accounts/passkeys in a separate, persistent application database or agreed application-owned schema. Include migrations and backups.

## 3. Implement WebAuthn in the Rust Backend

Use an established library such as [webauthn-rs](https://docs.rs/webauthn-rs/latest/webauthn_rs/), rather than implementing cryptographic verification directly.

Add endpoints for:

- Registration: start and finish.
- Login: start and finish.
- Listing, naming, and revoking passkeys.

On successful verification, create the existing Actix identity/session, so `/api/identity` and logout can largely remain.

**Important:** the application currently uses `CookieSessionStore`. WebAuthn ceremony state must instead be held server-side, with short expiration and atomic single-use consumption, bound to the initiating browser session. An encrypted cookie alone does not prevent replay. A shared in-memory store can suffice for one server process; multiple instances need shared storage.

## 4. Extend the UI5 Login and Account UI

Update:

- `ui5/webapp/view/LoginPopover.fragment.xml`
- `ui5/webapp/controller/Launchpad.controller.ts`

Add:

- "Sign in with a passkey," using `navigator.credentials.get()`.
- "Add a passkey," using `navigator.credentials.create()`.
- Passkey management, cancellation/error handling, and German/English translations.
- Browser-support detection and appropriate credential JSON/binary conversion.

Username-first login is a simpler initial implementation. Username-free login requires discoverable credentials and corresponding backend support.

## 5. Deployment, Security, and Recovery

Required production considerations:

- HTTPS and a stable relying-party ID, likely `info.regatta-hd.de`.
- Explicit allowed origins, such as `https://info.regatta-hd.de`; separate local-development configuration.
- Verified user presence/user verification, origin, challenge, and signature.
- CSRF protection, login-specific rate limiting, and session renewal.
- Trusted enrollment through recent authentication or administrator provisioning—not an arbitrary supplied username.
- Recovery when all passkeys are lost, multiple-passkey support, account disabling, and session revocation.
- Tests for replay, expired challenges, wrong origins, revoked credentials, browser compatibility, and existing REST/WebSocket permissions.

## Recommended Rollout

1. Establish application accounts and database authorization.
2. Add passkey enrollment and login.
3. Retain a controlled recovery path.
4. Only afterward consider removing password login.

The first decision is whether per-user SQL Server permissions must remain, or whether application roles plus a dedicated SQL account are acceptable. That determines most of the implementation scope.
