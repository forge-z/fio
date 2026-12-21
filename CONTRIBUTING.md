# Contributing to Fio

Read the [architecture](docs/architecture.md) and [trust boundaries](SECURITY.md). Start from a fresh checkout with npm and Node.js 22.24.0 or later on the 22.x line, or Node.js 24.24.0 or newer. Use an isolated development account with no real gateway keys, provider logins or production volumes.

```sh
npm ci
npm run build
node dist/main.js --help
npm run check
npm run format:check
npm test
```

Build before testing: some fixtures run the compiled CLI. Use [disposable setup checks](docs/setup-testing.md) for onboarding changes. Keep live smoke tests separate; they can contact providers or spend money. Use fake channels and synthetic messages for regression tests.

Keep each pull request focused. Explain what a user can observe, provide reproduction steps, list checks run and note what remains unverified. Update the relevant guide rather than copying it into the README. For changes to channel controls, verify both the accepted path and a refused sender or unsupported channel. Do not include generated files, credentials, personal IDs or raw chat logs.
