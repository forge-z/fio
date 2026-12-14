# Automatic memory

Fio adapts user evidence filtering, bounded retrieval, background curation,
nightly consolidation and digest handling from pi-bot by ForgeZ
(`memory.ts`, `memory-files.ts`, `memory-consolidate.ts`, `memory-digest.ts`,
`runtime.ts` and associated tests). Transcript search adapts pi-bot's
`transcript-recall.ts`, based on Pocket by Tanner Middleton. Both projects
use the MIT License reproduced below.

MIT License

Copyright (c) 2026 ForgeZ
Copyright (c) 2026 Tanner Middleton

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

# Pi adapter

The Pi with MCP harness installs two packages from the npm registry into the
data directory at setup time:

- [`@openma/pi-acp` 0.1.9](https://www.npmjs.com/package/@openma/pi-acp/v/0.1.9),
  from [the upstream repository](https://github.com/openma-ai/pi-acp), licensed under the Apache License 2.0. The published package bundles its
  `LICENSE` file.
- [`@earendil-works/pi-coding-agent` 1.10.0](https://www.npmjs.com/package/@earendil-works/pi-coding-agent/v/1.10.0),
  whose registry metadata declares the MIT License. No standalone `LICENSE`
  file was found in the published package.

Fio does not copy or modify their code; `packages/fio-pi-acp` only calls
`@openma/pi-acp`'s public exports.
