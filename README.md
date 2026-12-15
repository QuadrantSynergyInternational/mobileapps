# Mobile Apps CI Helpers

## Android release signing

Android keystores, iOS certificates, and provisioning profiles are managed in AppCenter's **App Code Signing** card and stored byte-for-byte in the shared `ios-provision` repository. Android build configurations select a keystore in their Android signing settings. `pull-secrets.js` retrieves the selected file and its credentials through the authenticated AppCenter API, materializes it in a private temporary directory, then exports the Gradle signing variables for later CI steps. `sync-android-signing.js` applies those values to the cloned app's release signing configuration, even if its Gradle file omits or overrides the signing environment variables. Android keystore credentials are not passed as workflow inputs.

To create a JKS keystore with the JDK `keytool`, set the password in the environment and run. JKS and `.keystore` are the defaults; EC P-384 with ECDSA/SHA-384 is recommended:

```sh
export ANDROID_RELEASE_STORE_PASSWORD='use-a-unique-long-password'
node scripts/generate-android-keystore.js --alias release --output ./android-release.keystore --algorithm EC --curve secp384r1 --sigalg SHA384withECDSA
```

The generator also supports EC/ECDSA keys on the NIST P-256, P-384, and P-521 curves. For a P-384 key with a SHA-384 certificate signature, use:

```sh
node scripts/generate-android-keystore.js --alias release --output ./android-release-p384.keystore --algorithm EC --curve secp384r1 --sigalg SHA384withECDSA
```

RSA supports 2048, 3072, and 4096 bit keys, with `--key-size` and optional `--sigalg` (SHA256withRSA, SHA384withRSA, or SHA512withRSA). `--algorithm ECDSA` is accepted as an alias for `EC`.

The generator infers JKS for `.keystore`/`.jks` and PKCS12 for `.p12`/`.pfx`; `--store-type JKS|PKCS12` can override the inference. This creates the selected keystore and a mode-0600 `.env` file. Upload the keystore file in App Code Signing, enter its password and alias, then select it in the Android build configuration. Keep both files private and back them up securely. Do not commit or upload the generated env file to source control.
