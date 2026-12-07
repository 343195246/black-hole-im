<p align="center"><img src="docs/assets/readme/banner.svg" width="1080" alt="Black Hole IM’s copper Event Horizon emblem on a graphite background"></p>

# Black Hole IM

**Your Server. Your Space. Your Conversations.**

Own your communication infrastructure.

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-b87951)](LICENSE)
![Status: pre-release development](https://img.shields.io/badge/status-pre--release-454752)
[![Flutter and Electron clients](https://img.shields.io/badge/clients-Flutter_%C2%B7_Electron-454752)](#platforms)

English · [简体中文](README.zh-CN.md)

Black Hole IM is an open-source, self-hosted messenger for teams and communities that want to run their own communication infrastructure. Run a server under your domain, decide who can connect and register, and use the same app to access other independent servers. On compatible self-hosted instances, new direct chats, groups, and channels use end-to-end encryption (E2EE) by default.

[Features](#features) · [Screenshots](#screenshots) · [Architecture](#architecture) · [Platforms](#platforms) · [Self-hosting](#self-hosting) · [Security](#security-and-privacy) · [Development](#development) · [Roadmap](#roadmap)

## Features

- **Self-hosting.** Deploy with Docker Compose. Each instance has a persistent identity, an optional connection key and its own registration policy. Registration defaults to invite-only and uses Twilio for SMS verification.
- **Multiple servers.** Save HTTPS servers and switch on mobile or open separate windows on Windows. Accounts, device identities, pending sends and caches are scoped to the instance. The current implementation has no federation, cross-server messaging or peer-to-peer (P2P) messaging.
- **Messages.** Use direct chats, groups, channels and contacts. Send photos, videos and files, recall messages within server limits, and see delivery and read states.
- **Sync and notifications.** Catch up after reconnecting and sync across authorized devices. Mobile push uses FCM on Android or APNs on iOS and requires provider and build configuration. Windows shows local notifications while the app is running. Real-device push acceptance and Windows tray support are pending.
- **Encrypted chats.** Messaging Layer Security (MLS) via OpenMLS covers messages and attachments. Devices support fingerprint verification, approval and revocation. Cross-platform release acceptance and independent security audit are pending.
- **Voice and video.** With a separate LiveKit media service, an instance can enable calls in cloud direct chats and groups. Background incoming calls and media E2EE remain roadmap work.
- **Administration.** Control account permissions and suspension, pause posting or ban groups and channels, and configure providers and calls. Manage invitations and registration policy with the instance CLI. Report review uses the operations console with separately configured OpenID Connect (OIDC) and per-application permissions.

## Screenshots

The Windows client in the dark Event Horizon theme, captured with synthetic conversations on a local development node.

![Windows conversation list and chat in the dark Event Horizon theme](output/playwright/event-horizon/desktop-horizon-dark.png)

<details>
<summary>Flutter chat and browser admin console</summary>

<p><img src="output/playwright/event-horizon/mobile-horizon-light.png" width="270" alt="Flutter chat in the light Event Horizon theme, using development data"></p>

<p><img src="output/playwright/ui-admin-08/review-1440.png" width="900" alt="Browser report-review console using demo data"></p>

</details>

[More themes and launch demos](docs/design/UI_REFACTOR_PLAN.md#事件视界皮肤与品牌开屏) · [Screenshot provenance](docs/design/UI_REFACTOR_PLAN.md#readme-截图来源)

## Architecture

Each deployment runs its own NestJS API and WebSocket gateway behind Caddy, with PostgreSQL and a persistent attachment volume. Flutter runs OpenMLS on the device. Electron runs the shared Dart/OpenMLS package in a local worker. REST exchanges requests and sync data over HTTPS, and binary Protobuf frames carry events over WebSocket (WSS).

```mermaid
flowchart TB
  Mobile["Flutter · Android / iOS<br/>OpenMLS on device"]
  Desktop["Electron · Windows<br/>Local Dart / OpenMLS worker"]
  Admin["Browser · Vue 3 admin console"]
  Mobile --> Link["HTTPS REST + WSS (Protobuf)<br/>Choose server by origin + instance UUID"]
  Desktop --> Link
  Admin -->|"HTTPS · same origin"| A1
  Admin -->|"HTTPS · same origin"| B1
  Link --> A1
  Link --> B1
  subgraph A["Instance A"]
    A1["Caddy · TLS + admin assets"] --> A2["NestJS API + WebSocket gateway"]
    A2 --> A3[("PostgreSQL A")]
    A2 --> A4[("Attachment volume A")]
  end
  subgraph B["Instance B"]
    B1["Caddy · TLS + admin assets"] --> B2["NestJS API + WebSocket gateway"]
    B2 --> B3[("PostgreSQL B")]
    B2 --> B4[("Attachment volume B")]
  end
```

Each instance can configure versioned MinIO/S3-compatible storage, SMS, SMTP and push providers. When calls are enabled, clients use a separate LiveKit media service. The default Compose stack includes the API, one-shot database migrations, PostgreSQL and Caddy serving the Vue 3 admin console. [Deployment configuration](infrastructure/self-hosted/compose.yaml) · [System design](docs/architecture/system-design.md)

## Platforms

The project is in pre-release development. Use the build guides to try the clients from source. The [GitHub Releases page](https://github.com/343195246/black-hole-im/releases) currently has no published packages.

| Platform | Client | Build and verification |
| --- | --- | --- |
| Android | Flutter | [Build and device setup](apps/mobile/README.md#android-发布与系统通知) |
| iOS | Flutter | [Xcode, signing and simulator setup](apps/mobile/README.md#ios-构建与验收) |
| Windows x64 | Electron | [Local package and signing instructions](apps/desktop/README.md#构建-windows-客户端) |
| Browser | Vue 3 admin console | [Admin development and build guide](frontend/README.md) |

## Self-hosting

Start Docker with a Compose plugin that supports `up --wait` and `config --environment`. Point a public domain at the host and allow inbound TCP 80 and 443 so Caddy can serve HTTPS.

```bash
git clone https://github.com/343195246/black-hole-im.git
cd black-hole-im
bash deploy.sh
```

1. Enter the domain and choose whether connections require an instance access key. Save the generated `admin` password and any access key shown on first setup.
2. Open the HTTPS admin URL printed by the script. Configure and enable Twilio SMS, then use the printed command to create an invite. Registration defaults to invite-only.
3. In the client’s server selector, enter the HTTPS URL and check the server details. Use the access key to connect to a private instance and the separate invitation code when registering if required. Repeat for each server.

On Windows, use Docker Desktop with Linux containers and Git for Windows, then run [`deploy.cmd`](deploy.cmd) from the repository root. [Self-hosting, upgrades and backups](docs/engineering/self-hosting.md) · [Client guide](docs/client-guide.md)

## Security and privacy

- **MLS chats.** Participant devices encrypt text, attachment descriptions and files before upload. Device identity private keys are generated and protected on the device. Existing authorized devices approve new ones. Compare full fingerprints through a separate trusted channel when prompted. Revocation blocks future access, while previously downloaded content may remain on a device.
- **Cloud chats.** The server processes content and encrypts stored message bodies with an operator-controlled key. The operator can decrypt cloud message bodies and attachment descriptions.
- **Server and device trust.** The server can see routing metadata such as room identifiers, membership, roles, timestamps and ciphertext sizes. A malicious operator can deny or delay delivery or manipulate business membership and roles. An unlocked or compromised device can expose plaintext and keys. Evidence deliberately submitted in a report is available to authorized reviewers.
- **Release evidence.** The repository includes native MLS integration tests and a cross-platform validation matrix. Release acceptance requires an independent audit record and evidence for Android and iOS devices, Windows packages, cross-client interoperability, private-key storage, revocation, recovery and attachment encryption. The repository contains no independent security audit record.

[Encryption and threat model](docs/security/e2ee.md) · [Verification matrix](docs/security/validation.md) · [Release criteria](docs/acceptance/release.md) · [Report a vulnerability](SECURITY.md)

## Development

| Directory | What it contains |
| --- | --- |
| [`backend/`](backend/) | NestJS and TypeScript API, gateway, services and SQL migrations |
| [`apps/mobile/`](apps/mobile/) · [`apps/desktop/`](apps/desktop/) | Flutter Android/iOS and Electron Windows clients |
| [`frontend/`](frontend/) · [`packages/mls_client/`](packages/mls_client/) | Vue admin console and shared Dart/OpenMLS client |
| [`contracts/`](contracts/) · [`tests/integration/`](tests/integration/) | OpenAPI, Protobuf, fixtures and integration tests |
| [`infrastructure/`](infrastructure/) · [`scripts/`](scripts/) | Compose configurations and development scripts |

[Local setup, environment and tests](docs/engineering/development.md) · [Database migrations](docs/database/migrations.md) · [API reference](docs/api/v1.md) · [Documentation index](docs/README.md) · [Contributing](CONTRIBUTING.md)

## Roadmap

These milestones come from the [product plan](docs/prd/mvp.md#发布路线). They describe release goals; dates and acceptance results are still open.

| Milestone | Focus |
| --- | --- |
| V0.4 | Integrate mobile, desktop and admin clients and gather pre-release evidence |
| V1.0 | First stable secure messaging release after safety and release acceptance |
| V1.1 | Validate the existing LiveKit calls and extend background incoming calls and media E2EE |
| V1.2 | Application credentials, SDKs, webhooks, quotas and developer console |
| V2.0 | Authorized bots, AI agents and enterprise knowledge bases |
| V3.0 | Large groups and enterprise self-hosting capabilities |

## Community and license

Open an issue for ordinary bugs or feature requests, and use the security policy for vulnerabilities. [Contributing](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [Security policy](SECURITY.md)

Black Hole IM is licensed under the [GNU Affero General Public License v3.0](LICENSE).
