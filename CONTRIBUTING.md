# Contributing to Black Hole IM

English and Simplified Chinese contributions are welcome. For a bug, open an issue with the affected component and a minimal example using synthetic data. For a feature or an API change, open an issue to discuss the use case and compatibility before starting broad changes. Use the security policy for suspected vulnerabilities. [Issues](https://github.com/343195246/black-hole-im/issues) · [Security policy](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md)

## Set up your environment

- Install a supported Node.js LTS version (22.12+ or 24+), PostgreSQL for backend work, and Flutter 3.50+ with the Android or iOS toolchain for mobile work.
- Copy `.env.example` to `.env` and point it at a local test database. Install dependencies with `npm --prefix <package> ci`. The development guide covers fixtures, Compose, migrations and how to connect the clients. [Local development](docs/engineering/development.md)
- Use the platform guides for native dependencies, signing and packaging. [Flutter](apps/mobile/README.md) · [Electron](apps/desktop/README.md) · [Admin console](frontend/README.md)

## Prepare a change

1. Create a topic branch from current `main`. Keep the change focused and write short imperative commit subjects, such as “Fix device approval after reconnect”.
2. Follow the nearby naming and imports. Use two-space indentation in TypeScript, JavaScript, Vue and Dart. Keep Electron main and preload modules in `.cjs` and run `dart format` on changed Dart files.
3. For API or protocol changes, update OpenAPI, Protobuf, examples and API docs together where affected. Describe compatibility with deployed clients. Append a migration when the database schema changes. [Contracts](contracts/) · [API docs](docs/api/v1.md) · [Migration rules](docs/database/migrations.md)
4. Open a pull request against `main`. State the user-visible behavior, affected platforms, linked issue or acceptance case and actual verification results. Include before-and-after screenshots for visible changes when applicable. Use synthetic data in tests, logs and screenshots.

## Verify the affected components

| Area | Commands from the repository root |
| --- | --- |
| Backend | `npm --prefix backend test` |
| Electron | `npm --prefix apps/desktop run check`, followed by `npm --prefix apps/desktop test` |
| Admin console | `npm --prefix frontend test` and `npm --prefix frontend run build` |
| Flutter | From `apps/mobile/`, run `flutter pub get`, `flutter analyze` and `flutter test` |
| Account, messaging or sync | With a dedicated migrated test database, run `npm --prefix tests/integration ci` and `npm --prefix tests/integration run smoke` for two strict fixtures |

Use the existing acceptance cases for security, deployment or cross-client changes. Include the environment, command and result in your pull request, and identify any cases that remain open. [Repository guidelines](AGENTS.md) · [Acceptance cases](docs/acceptance/mvp.md)
