# Releasing

The Git tag is the single source of truth for the app version. There is no version to edit in source files.

## One-time setup: the release signing key
Android only installs an update over an installed app if both APKs are signed with the **same certificate**. Debug builds are signed with a key that Gradle generates on the machine that builds them, and GitHub runners are brand new every run, so every debug APK has a different certificate: that is what produces "App not installed as package conflicts with an existing package". Tag builds therefore use a persistent release key kept in GitHub Secrets.

1. Generate the keystore ONCE (Linux/WSL/macOS with a JDK):
```bash
keytool -genkeypair -v -keystore tawze3-release.keystore -alias tawze3 \
  -keyalg RSA -keysize 2048 -validity 10000 -storetype PKCS12
```
   Choose one strong password. For a PKCS12 keystore the key password is the same as the store password.
2. **Back it up now** (at least two private places, e.g. a password manager and an offline drive). Never commit it, never paste it in chat. If it is lost, every installed phone needs a manual uninstall/reinstall again.
3. Encode it and add the secrets (repository > Settings > Secrets and variables > Actions, or with the GitHub CLI):
```bash
base64 -w0 tawze3-release.keystore > keystore.b64        # macOS: base64 -i tawze3-release.keystore -o keystore.b64
gh secret set ANDROID_KEYSTORE_BASE64   < keystore.b64
gh secret set ANDROID_KEYSTORE_PASSWORD                  # prompts; paste the password
gh secret set ANDROID_KEY_ALIAS --body tawze3
gh secret set ANDROID_KEY_PASSWORD                       # same value as the store password for PKCS12
shred -u keystore.b64 2>/dev/null || rm -f keystore.b64
```
4. Recommended guard (a public value, so a repository *variable*, not a secret): the certificate fingerprint. If the wrong keystore is ever configured, the release fails instead of shipping an APK that cannot update the others.
```bash
keytool -list -v -keystore tawze3-release.keystore -alias tawze3 | grep 'SHA256:'
gh variable set ANDROID_RELEASE_CERT_SHA256 --body "<the SHA256 value, colons optional>"
```

## Release steps
With a clean `main` that is pushed and green:
```bash
git tag -a v0.1.3 -m "Tawze3 v0.1.3"
git push origin v0.1.3
```
GitHub Actions (`.github/workflows/tawze3.yml`) then:
1. Validates the tag (a malformed `v*` tag fails the run immediately, before anything is built).
2. Checks that the four signing secrets exist; if any is missing the run fails at once with a message naming them.
3. Decodes the keystore into the runner's temp directory (outside the repository), checks the password and alias, and deletes it at the end.
4. Runs typecheck, tests, web build, `cap sync`, and `./gradlew assembleRelease` with the derived version, signed with the release key.
5. Checks the built APK: `aapt2` (application id `com.tawze3.app`, `versionName`, `versionCode`) and `apksigner` (valid v2 signature, not a debug key, and equal to `ANDROID_RELEASE_CERT_SHA256` when that variable is set). The certificate SHA-256 is printed in the log.
6. Uploads `tawze3-v0.1.3.apk` as the run artifact, and publishes a GitHub Release with that same file.
   It refuses to touch a release that already exists.

Branch and pull-request builds do not need a tag or any secret, and the workflow never hands them one: only the tag-gated steps read the signing secrets, and the debug build step has none in its environment: they build a **debug** `tawze3-dev.apk` (version `0.0.0-dev`, versionCode 1, throw-away debug key) and upload it as an artifact only. Never distribute it.

## Supported version format
`vMAJOR.MINOR.PATCH`: decimal integers, no leading zeros, no suffix (`v1.0.0-rc1` is rejected).

| Part  | Range     |
|-------|-----------|
| MAJOR | 0 .. 2099 |
| MINOR | 0 .. 999  |
| PATCH | 0 .. 999  |

`v0.0.0` is rejected (it would give versionCode 0). Anything else is rejected with an explicit error, in CI (`scripts/version.mjs`) and again in Gradle.

## versionCode
```
versionCode = MAJOR * 1,000,000 + MINOR * 1,000 + PATCH
```
Examples: `v0.1.2` -> 1002, `v0.1.3` -> 1003, `v1.0.0` -> 1000000, largest `v2099.999.999` -> 2099999999 (Android's limit is 2,100,000,000).

Why it always increases: MINOR and PATCH are always below 1000, so the code is a base-1000 positional number. Comparing two versions by (MAJOR, MINOR, PATCH) gives the same answer as comparing their codes. `tests/version.test.ts` also checks this over every boundary combination.
Builds made before this scheme used versionCode 1, so every release (>= 1002 for 0.1.2) updates over them.

## Where the version goes
| Place | Value |
|-------|-------|
| `VITE_APP_VERSION` (build env for Vite) | `0.1.3`; shown in Settings as `v0.1.3`; empty in dev builds, which show "نسخة تطوير" |
| `versionName` / `versionCode` (Gradle `-PappVersionName`, `-PappVersionCode`, or env `APP_VERSION_NAME`, `APP_VERSION_CODE`) | `0.1.3` / `1003` |
| APK file name | `tawze3-v0.1.3.apk` |

Gradle fails if only one of the two properties is given, if either is malformed or out of range, or if the code does not match the name.

## Limitations
- `package.json` still says `"version": "1.0.0"`. It is not used by the app or the build, so it was left alone instead of being kept in sync.
- The version only exists in the tag. A local `npm run build` shows the development label unless you set `VITE_APP_VERSION=0.1.3` yourself.
- The mapping holds only for the format above. Supporting pre-release suffixes or larger numbers would need a new mapping that keeps ordering.
- Do not move or delete a pushed tag. Releases are immutable by design: publish a new patch version instead.
- A development APK (versionCode 1) cannot be installed over a release APK (Android refuses downgrades).

## Checking that two APKs can update each other
Both must report the same application id, the same certificate, and the newer one a higher versionCode. `apksigner` is in the Android SDK (`$ANDROID_HOME/build-tools/<version>/`):
```bash
apksigner verify --print-certs old.apk | grep 'SHA-256'
apksigner verify --print-certs new.apk | grep 'SHA-256'      # the two SHA-256 digests must be identical
aapt2 dump badging old.apk | grep '^package:'               # name='com.tawze3.app' versionCode='...'
aapt2 dump badging new.apk | grep '^package:'               # same name, larger versionCode
```
`Signer #1 certificate DN: CN=Android Debug` means a debug key: such an APK can never update a release-signed install (and vice versa). Without the SDK, `keytool -printcert -jarfile new.apk` shows the same fingerprints.

## If the installed app was signed with a different key (every release up to and including v0.2.0)
Releases v0.1.0 to v0.2.0 were built with `assembleDebug` on throw-away runners; each has its own debug key, and those private keys no longer exist anywhere. Android cannot update across keys, and a certificate rotation is impossible without the old key. So each phone needs **one** manual reinstall; after that, updates install normally for good. Options, safest first:

1. **Back up, reinstall, restore (recommended).** In the installed app: Backup > create a backup (use a passphrase if you want it encrypted), then make sure the file is saved outside the app (Downloads, send it to yourself on WhatsApp, copy it to a PC) and that it opens/has a sensible size. Only then uninstall the app, install the first release-signed APK, and use Backup > restore. All invoices, accounts and products come back; the PIN and the biometric setting are not part of the data and must be set again.
2. **Do not** uninstall first, and do not expect `adb install -r` to help: with a different certificate it fails with the same error. Uninstalling deletes the local database; without a backup file it is gone.
Do this one phone at a time and check old invoices after restoring before touching the next phone.
