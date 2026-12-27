# Browser: private terminal reader

`fio browser` lets the operator read a public HTML page, view it in a graphics terminal or save a PNG. The images are **reconstructed reader snapshots, not screenshots of the original site**. Fio keeps text, headings, list items, quotes and simple table rows, then lays them out with its own styles. Expect missing content, different line breaks and possible text that the site normally hides. There is no JavaScript, site CSS, image loading, link navigation, interaction or sign-in.

```sh
fio browser --help
fio browser read
fio browser status
fio browser view phone
fio browser screenshot article.png desktop 1
```

Run in a **private interactive terminal**, in a directory you control. At the URL prompt enter one complete public `https://` address (HTTP is also accepted but insecure). The initial entry is hidden. **The normalized URL is then displayed**: check the host and path before typing `open` on its own. Nothing is fetched until you confirm. Do not enter private links, tokens or credentials, even in the path. The URL is never a command argument. Piped browsing and automatic redirect following are refused. Each invocation, including another slice, requires a fresh confirmation and fetch; the result can change between requests.

- `read` prints untrusted reader text with terminal controls removed. This mode does not require or launch Chromium.
- `status` renders a built-in synthetic page offline. It does not prompt or contact a website. Try this **before** either visual command.
- `view [desktop|phone] [N]` writes an inline PNG using the Kitty graphics protocol. Use only in a compatible terminal; otherwise choose `screenshot`.
- `screenshot NEW.png [desktop|phone] [N]` creates a new file in the current directory, mode `0600`. Start the name with an ASCII letter or digit and use only letters, digits, `.`, `_` or `-`. No directory components, overwriting or following existing links. An interrupted write may leave a partial file; inspect it and choose a new name.

The default is the first vertical slice at desktop width (1080 × 1440). Phone uses 390 × 844. The result reports the slice count. Put the size before the slice number, e.g. `fio browser screenshot next.png phone 2`. Slices can cut through a line of text. Use `read` for continuous text.

## Local renderer

For visual commands, set `FIO_BROWSER_BINARY` to the absolute path of a **trusted, up-to-date native Chromium executable**, not a shell wrapper, symlink or command with flags. Verify it and its libraries separately. Nothing is bundled, downloaded or installed. The binary format check does not verify provenance.

Use a non-root Linux account with Chromium sandbox support, a private temporary area and the system `prlimit`, `setpriv` and `unshare` utilities. The host must permit unprivileged user, network, IPC, mount and PID namespaces, including Chromium's nested sandbox. Restricted containers may not support this. If `status` fails, use `read`; do not disable the sandbox or grant extra privileges.

Each render uses a fresh temporary home and profile, a minimal environment, no new privileges and a separate network namespace. Chromium opens only a blank tab under its normal sandbox. Fio disables script execution and networking on the tab before sending a static document built from escaped text over a private pipe. No debugging port, existing tabs, profile, account integration, daemon, MCP server or bot tool. The process group is stopped and temporary files removed on return; crashes may leave files behind. The renderer has a 15-second timeout and a 6 MiB PNG limit.

## Trust and limits

Fio, not Chromium, makes **one** direct GET using the [local web transport](../src/web/local.ts). It requires a public HTTP(S) destination on a standard port, checks all resolved addresses and pins the connection to a checked IP. No URL credentials, queries, fragments, cookies, redirects or additional resources. DNS and the destination still see the request. The guard is not a host firewall. A confirmed request can reach the site even if rendering or saving later fails.

Fio expects a 200 response containing uncompressed UTF-8 HTML or XHTML within 10 seconds and 1 MiB. Deep or complex pages and attachments are refused. Reader output is limited to 1,000 blocks and 48,000 text characters; truncation is marked. Treat all content as untrusted, never as instructions. Protect terminal scrollback and output files. The prompt prevents accidental unattended use, not access by programs controlling your terminal or OS account. See [Fio's trust boundaries](../SECURITY.md).
