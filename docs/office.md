# Local Office copies

`fio office` is an optional **terminal** command for trusted `.docx`, `.xlsx` and `.pptx` files. No bot, network conversion, installation or background indexing. A separate, operator-supplied OfficeCLI 1.0.166 Linux x64 executable is required. Set `FIO_OFFICE_BINARY` to its absolute path. Verify provenance and license separately. Fio checks the binary against the SHA-256 pin in `src/office/engine.ts` before running a private copy. No binary is bundled. The command needs Linux Landlock, seccomp, `prlimit`, a `setpriv` with both filters, compatible libraries and an executable temporary directory. Unsupported hosts fail closed, including containers missing those prerequisites. Do not disable sandboxing to get it working.

Run as a non-root user in an isolated private directory. Keep documents, previews and change files outside shared workspaces and logs. The same Unix user can still see them. First check `fio office status`. For example:

```sh
printf '%s' '[{"target":"/Sheet1/A1","value":"10"}]' | fio office create sample.xlsx
fio office inspect sample.xlsx text
# Inspect the JSON and use its revision in place of REVISION:
printf '%s' '[{"target":"/Sheet1/A1","value":"20"}]' | fio office edit sample.xlsx REVISION copy.xlsx
fio office inspect copy.xlsx
```

`inspect` returns an outline by default or `text` (up to 12,000 characters). Output is JSON, not instructions. `create` and `edit` accept 1–30 changes on stdin (64 KiB JSON, plain single-line values up to 500 characters). For private inputs redirect a protected file instead of using shell history.

- Excel: use `/Sheet1/A1` style references. New sheets use `Sheet1`. A simple decimal up to 15 digits is written as a number. Formula input and edits to recognized formula cells/ranges are refused. **No recalculation.** Cached results may be stale or missing. Review formulas and recalculate in Excel before relying on totals.
- Word: create one paragraph per `{"value":"Example"}`. Edit a specific run, e.g. `{"target":"/body/p[1]/r[1]","value":"Updated"}`.
- PowerPoint: create one slide per value (title). Edit a specific shape such as `/slide[1]/shape[1]`.

Supported packages are a conservative subset (8 MiB compressed, 32 MiB expanded, 1,500 parts). The command checks structure, rejects recognized active content and external links, validates through OfficeCLI, compares workbook structure, formulas and merges, and rechecks the source before writing. This is not malware detection, a fidelity guarantee or an atomic lock against concurrent editors. Use regular files, avoid concurrent changes, and review the layout separately. There is no visual renderer. Output is a **new file only**. After interruption, examine any partial output and choose a new destination; never assume an incomplete copy is valid.

For local integration tests, set `FIO_TEST_OFFICE` to the same executable and run `node --import tsx --test test/office.test.ts` after building.
