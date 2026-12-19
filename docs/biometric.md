# Biometric Login Implementation Requirements

## Recommended Approach

Enable biometric-assisted login through **WebAuthn/passkeys**. Users can approve login with Face ID, Touch ID, Windows Hello, or another supported authenticator's local verification method.

The browser and operating system handle the biometric prompt. The application verifies a cryptographic assertion, not a fingerprint or face image. No camera-based face recognition, fingerprint reader integration, or biometric database is needed in the Rust backend or UI5 frontend.

This uses the same infrastructure described in [Passkey Login Implementation Requirements](passkey.md), rather than a separate biometric authentication system.

**Important limitation:** standard browser WebAuthn can require user verification, but cannot generally require a fingerprint or face instead of a device PIN. A verified assertion proves that the authenticator performed user verification; it does not necessarily prove that biometrics were used.

## 1. User and Device Prerequisites

- A compatible browser and authenticator, such as Safari with Touch ID/Face ID, Windows Hello, or a supported Android device/passkey provider.
- Device biometrics configured if the user wants biometric approval. A device PIN or other supported verification method may still be offered.
- A passkey registered to the user's application account before passkey login can succeed.
- A secure browser context: HTTPS in production. Localhost has development exceptions, but cookie settings and browser behavior must also be tested.

Biometrics configured on a device are not enough by themselves: the application still needs a registered credential and server-side verification.

## 2. Resolve the Existing SQL Server Authentication Dependency

The current application authenticates SQL Server credentials in `infoportal/src/auth.rs`, then creates a per-user database pool in `infoportal/src/http/rest_api/authentication.rs` using `db/src/tiberius/user_pool.rs`.

Neither biometric verification nor a passkey supplies the user's SQL Server password. Simply creating an Actix identity after WebAuthn verification would leave protected operations that require a per-user database pool unable to work.

Recommended changes:

- Introduce application accounts with stable user IDs, enabled/disabled status, and explicit roles.
- Use a dedicated, least-privilege SQL service account for authorized application operations.
- Enforce permissions in the backend, including notification administration and protected REST/WebSocket access.
- Replace the current `"sa"`/`"admin"` username-based administrator assignment with explicit role lookup.
- Record the application user responsible for administrative writes in audit logs.

Do not automatically give the existing public/read database account write permissions without reviewing its intended privileges.

If preserving per-user SQL permissions is mandatory, a separate credential or database delegation design is required. Passkey login alone cannot satisfy that requirement.

## 3. Add Persistent Account and Passkey Storage

Store:

- Stable application user ID, username, role assignments, and account status.
- One or more passkeys per account, including credential ID and the WebAuthn library's serialized credential/public-key data.
- Credential labels, creation time, last use, and authentication metadata updated after verification.

Keep this data in an application-owned persistent database or agreed schema, independent of annual regatta database replacement. Include migrations and backups.

Do not store biometric templates, face images, fingerprints, or authenticator private keys. Device biometric enrollment remains the responsibility of the operating system or authenticator.

## 4. Implement the Rust WebAuthn Backend

Use an established library such as [webauthn-rs](https://docs.rs/webauthn-rs/latest/webauthn_rs/). Configure its verification policy on the server; do not rely on frontend options alone.

Suggested endpoints, not currently implemented:

| Endpoint | Purpose |
| --- | --- |
| `POST /api/passkeys/register/start` | Generate registration options for a recently authenticated or securely provisioned account. |
| `POST /api/passkeys/register/finish` | Verify registration and persist the credential for that account. |
| `POST /api/passkeys/login/start` | Generate authentication options and retain verification state. |
| `POST /api/passkeys/login/finish` | Verify the assertion and create the application session. |
| `GET /api/passkeys` | List the current user's registered passkeys. |
| `DELETE /api/passkeys/{id}` | Revoke a passkey belonging to the current user. |

For registration:

1. Establish the target account through trusted provisioning or recent authentication; do not accept an arbitrary username as proof of ownership.
2. Generate registration options with the intended user-verification policy.
3. Verify the returned registration using the retained server-side state.
4. Store the credential against the stable account ID, excluding already registered credentials where appropriate.

For login:

1. Generate a fresh challenge with `userVerification: "required"`.
2. Accept the browser's assertion and verify its signature, challenge, origin, relying-party ID, credential ownership, and required user-verification result.
3. Check that the account and credential remain enabled and authorized.
4. Persist credential authentication metadata using the library's update mechanisms. Synced passkeys may not have a strictly increasing signature counter; follow the library's supported policy rather than assuming every counter must increment.
5. Create/renew the existing Actix identity/session only after verification and authorization succeed.

The existing `/api/identity` and logout flow can be adapted and reused, but database pool handling must match the chosen authorization architecture.

### Server-Side Ceremony State

The application currently uses `CookieSessionStore` in `infoportal/src/http/server.rs`. Do not put WebAuthn registration/authentication state directly into that cookie, even encrypted.

- Retain ceremony state server-side, bound to the initiating browser session and intended account/operation.
- Give it a short expiration and enforce atomic single-use consumption to prevent replay.
- A bounded, shared in-memory store can work for one server process across Actix workers; multiple instances need shared storage.
- A cookie may identify the server-side state, but must not be its sole authoritative storage.

## 5. Extend the UI5 Frontend

Primary existing files:

- `ui5/webapp/view/LoginPopover.fragment.xml`
- `ui5/webapp/controller/Launchpad.controller.ts`

Add a passkey login action and authenticated account controls for enrolling, listing, and revoking passkeys. Add all new labels/messages to the German and English translations.

Login flow:

1. Request authentication options from the backend.
2. Convert the JSON options to WebAuthn browser types, including binary fields, using supported browser helpers or a compatible client library.
3. Call `navigator.credentials.get()` with those options.
4. Let the browser/operating system prompt for biometric or other device verification.
5. Serialize the assertion and send it to the backend for verification.
6. Update the existing identity model only after the backend confirms success.

Enrollment uses `navigator.credentials.create()` and the registration endpoints instead.

Detect WebAuthn support and handle cancellation, timeout, unavailable credentials, and unsupported devices. `PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()` can help assess platform-authenticator availability, but does not prove biometrics are configured or that a suitable application passkey exists.

Use wording such as **"Sign in with a passkey"** with an explanation that approval may use Face ID, Touch ID, Windows Hello, or a device PIN. Avoid promising that every login will use biometrics.

Username-first login is a reasonable first implementation. Username-free login requires discoverable credentials and a compatible backend flow. Restricting enrollment to platform authenticators is optional; it still does not guarantee biometric verification and may exclude useful security keys or recovery devices.

## 6. Production Security and Recovery

- Use HTTPS and configure an explicit, stable relying-party ID, likely `info.regatta-hd.de`, and allowed origin such as `https://info.regatta-hd.de`.
- Configure local-development origins separately and do not derive trusted origins from arbitrary request headers.
- Keep secure, HTTP-only session cookies, renew sessions on authentication, and apply CSRF protection and login-specific rate limiting.
- Define session expiration and revocation. Disabling an account or deleting a passkey must not be assumed to automatically invalidate already issued sessions.
- If sessions must survive restarts or work across instances, configure a securely managed shared session key and compatible session storage; the current generated key invalidates sessions on restart.
- Allow multiple passkeys and provide a controlled lost-device/recovery process. Protect enrollment, revocation, and recovery with recent authentication or equivalent assurance.
- Consider shared regatta computers: do not encourage storing personal passkeys in a shared operating-system account or enrolling an event-wide passkey under a shared administrator identity.
- Protect against XSS and session theft; biometric approval does not make an authenticated browser session immune to compromise.
- Review privacy obligations for stored account and audit data. Keeping biometric processing on the device avoids collecting biometric templates in this application, but does not remove all data-protection obligations.

## 7. If Biometrics Must Be Mandatory

If the requirement is strictly **"fingerprint or face only; no PIN fallback,"** ordinary browser passkey authentication cannot generally guarantee it.

A controlled environment may require managed-device policies, selected authenticators, or a native application with platform-specific APIs and a carefully designed cryptographic verification protocol. These approaches need separate feasibility and security analysis. Authenticator attestation alone does not automatically prove which verification method was used for a particular login.

Do not trust a frontend boolean such as `biometricSucceeded`, and do not replace WebAuthn with webcam face matching as a shortcut.

For this web application, the practical recommendation is **verified passkey login with biometric approval when supported**, accepting the authenticator's supported user-verification methods.

## 8. Validation and Rollout

Test:

- Registration and login on the browsers/devices actually used by regatta staff.
- Biometric approval, allowed PIN fallback, cancellation, and unavailable authenticators.
- Rejection of assertions without required user verification, with wrong origins, or with expired/replayed challenges.
- Revoked credentials, disabled accounts, concurrent ceremonies, and session revocation.
- Notification writes and other protected REST/WebSocket operations under the new authorization model.
- Multiple passkeys, lost-device recovery, server restarts, and deployment persistence.

Recommended rollout:

1. Decide whether application roles plus a dedicated SQL account are acceptable.
2. Implement account/credential persistence and backend authorization.
3. Add WebAuthn enrollment and login with required user verification.
4. Add UI5 controls and recovery management.
5. Validate biometric-assisted login on real devices before removing any existing login method.

## 9. Fingerprint Login Without Passkeys

Fingerprint-assisted login without passkeys is possible, but not as direct fingerprint-only authentication in a normal browser. The UI5 application cannot directly read a fingerprint sensor or verify fingerprints itself.

### Option A: Fingerprint-Unlocked Password Manager — Simplest

The browser or operating system stores the user's credentials and may require a fingerprint before autofilling them.

For this application, the flow remains:

```text
Fingerprint unlocks saved SQL credentials
→ Browser fills username/password
→ Existing /api/login authenticates against SQL Server
```

- Keeps the existing backend authentication and per-user SQL connection pools.
- May require password-manager-friendly input and autocomplete configuration in the UI5 login controls.
- Depends on the browser, device, and password manager; fingerprint approval is not universally available or enforced.
- The application cannot require or prove that fingerprint verification occurred. This remains password authentication, with the password manager providing local biometric protection.

Validate autofill with the actual browsers and password managers used by staff. Do not save personal or privileged SQL credentials in a shared browser profile or operating-system account.

### Option B: Native Application or Wrapper

A native desktop/mobile application or appropriately integrated wrapper can use operating-system biometric APIs to unlock credentials stored in the system's secure credential store, then call the existing `/api/login` endpoint over HTTPS.

- Provides more control over the local fingerprint prompt, subject to platform capabilities and fallback policies.
- Requires platform-specific development and secure credential storage; it cannot be implemented solely in the existing browser UI5 frontend.
- Still uses the SQL username/password for backend authentication and can preserve the per-user SQL pool architecture.
- Must handle credential updates, biometric cancellation/failure, device loss, and secure credential removal.
- The backend must not trust a client message such as `fingerprintSucceeded: true`. It must still verify the supplied credentials or another independently verifiable authentication proof.

### What Is Not Generally Available

A normal website cannot show its own fingerprint prompt, obtain the fingerprint, and authenticate the user without another credential or authentication protocol. Fingerprints are normally verified locally by the operating system or authenticator.

The fingerprint is a local verification method, not a SQL Server password or a network credential. Avoid collecting fingerprint templates or implementing custom biometric matching as a shortcut.

### Recommendation Without Passkeys

If retaining the current SQL-password architecture is the priority, use fingerprint-protected password autofill where supported. Consider a native application only if stronger control over local biometric prompting justifies the additional development and maintenance.

If the goal is secure, passwordless login directly in the browser, WebAuthn/passkeys remain the standard solution described earlier in this document.

## 10. Enable Fingerprint-Protected Password Autofill

Enable this feature in the browser/password manager, not in the application's backend. The existing `/api/login` continues receiving the saved SQL username/password, so no SQL authentication redesign is needed for this option.

### Safari on a Mac

1. Open **System Settings → Touch ID & Password**.
2. Enroll a fingerprint if one is not already configured.
3. Enable **Use Touch ID to autofill passwords**.
4. In **Safari → Settings → AutoFill**, enable **User names and passwords**.
5. Save the application's credentials in Apple Passwords for `https://info.regatta-hd.de`, either after login or manually.
6. Log out of the application, reopen the login popover, and select the saved credentials.
7. Approve autofill with Touch ID, then click **Login**.

### Chrome on macOS or Windows

1. Configure Touch ID on macOS or fingerprint-based Windows Hello on Windows.
2. Open `chrome://password-manager/settings`.
3. Enable the applicable setting:
   - **Mac:** "Use your screen lock when filling passwords."
   - **Windows:** "Use Windows Hello when filling passwords."
4. Save the application's username/password in Google Password Manager for `https://info.regatta-hd.de`.
5. Select the saved account in the application's login fields and approve the device prompt.
6. Click **Login** after the credentials have been filled.

Setting names and availability can vary by browser/OS version. Device password/PIN fallback may still be allowed; these settings do not guarantee fingerprint-only approval.

### Make the Application Autofill-Friendly

The existing `ui5/webapp/view/LoginPopover.fragment.xml` already contains username and password inputs. First test whether the selected password manager recognizes them without changes.

For reliable recognition, the rendered native HTML inputs should have appropriate names and autocomplete hints:

```html
<input name="username" autocomplete="username">
<input name="password" type="password" autocomplete="current-password">
```

This is the target HTML, not XML that can be copied directly into the UI5 fragment.

For UI5:

- Add stable `name` properties to the login controls.
- Supply the HTML autocomplete hints through a UI5-compatible rendering customization if needed; ensure they survive rerendering.
- Do not use `sap.m.Input`'s `autocomplete` property for password-manager hints. That property controls UI5 suggestion completion, not native password autofill.
- Verify that autofilled values reach `credentialsModel` before `ui5/webapp/controller/Launchpad.controller.ts` submits `/api/login`.
- If automatic password saving is not detected, add the credentials manually in the password manager.
- Test autofill with the dynamically opened login popover, including logging out and opening it again.

### Security and Operational Notes

- The application cannot enforce or verify fingerprint approval; the backend only verifies the supplied SQL credentials.
- Use HTTPS and save credentials for the actual application host. Local development on another host requires a separate matching password-manager entry.
- Avoid saving privileged SQL credentials in shared browser profiles or operating-system accounts.
- Review password-manager cloud-sync settings before storing SQL credentials, and choose local storage where required by policy.
- Keep saved credentials updated when SQL passwords change.

## References

- [Passkey implementation requirements for this application](passkey.md)
- [MDN: Web Authentication API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Authentication_API)
- [webauthn-rs documentation](https://docs.rs/webauthn-rs/latest/webauthn_rs/)
- [Chrome: Manage passwords, including biometric authentication](https://support.google.com/chrome/answer/95606?hl=en)
- [Apple: Use Touch ID on Mac, including password autofill](https://support.apple.com/guide/mac-help/use-touch-id-mchl16fbf90a/mac)
