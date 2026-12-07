# Security policy

Black Hole IM is in pre-release development. This policy covers vulnerabilities in the current `main` source, including the server, admin console, Flutter and Electron clients, and the shared MLS package. A supported release or long-term maintenance branch will require a published support policy. [Encryption and privacy](docs/security/e2ee.md) · [Release criteria](docs/acceptance/release.md)

## Report a vulnerability privately

If GitHub shows **Report a vulnerability** in the repository’s security advisories, use that private form. If the button is unavailable, ask for a private contact in a public issue with a neutral title, such as “Request for a private security reporting channel”, and keep the request free of technical details. The repository currently has no verified alternate private contact. [Security advisories](https://github.com/343195246/black-hole-im/security/advisories) · [Issues](https://github.com/343195246/black-hole-im/issues)

In the private report, include the affected commit or version, component and environment, a description of the impact and the minimum evidence needed to investigate. Use a test instance and synthetic accounts. Remove passwords, tokens, phone numbers, invite codes, access keys, private keys and private messages from attachments and logs.

Please coordinate public disclosure with the maintainers to allow time to investigate and prepare remediation. Use an ordinary bug issue for crashes, layout problems and other functional failures without an apparent security impact. If a bug could expose information, bypass authorization, weaken encryption or compromise users or instances, request a private channel first.

## Maintainer setup

Confirm whether GitHub private vulnerability reporting is enabled, verify the reporter flow with a non-maintainer account, and publish a monitored fallback contact when one is available. Define supported versions when a release is published.
