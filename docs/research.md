# One public Exa request from the owner terminal

Use `fio research` in a private terminal to look up a public topic without starting an agent or sharing a conversation. It adds no chat command, scheduled work or MCP tool. It does not change [bot search and extraction](tools.md#search-and-extraction-for-all-bots).

## Preview first

These examples are **offline**. Fio validates the arguments and shows the proposed Exa request without reading web credentials, resolving hosts or making HTTP requests.

```sh
fio research --help
fio research search "tidal energy" --domain example.org --since 2025-01-01 --until 2025-12-31 --limit 2
fio research contents https://example.org/ocean --focus "tidal energy"
fio research answer "What causes tides?"
fio research related https://example.org/ocean
```

- `search` asks for highlights from three results by default. `--limit` accepts 1–5. `--domain` restricts results to one hostname and its subdomains. The optional publication dates cover entire UTC days.
- `contents` requests up to 6,000 characters from one URL. `--focus` requests up to 1,200 characters of highlights **instead** of page text.
- `answer` shows up to 6,000 characters with links from the first ten citations. It fails if no usable source link remains. Check the sources yourself; a citation is not proof.
- `related` uses Exa's legacy Find Similar endpoint with the same count limits as `search`. If unavailable, Fio does not substitute a search.

Use plain, public text (up to 500 characters) without links, contact information, identifiers or secrets. Supply only public HTTP(S) links with a DNS name and simple path, no credentials, explicit port, query string or fragment. Never use a private or signed link, even if the secret is in the path. Input checks cannot establish that content is public. Arguments and previews may appear in shell history, process listings and terminal logs.

## Approve one charge

1. Check [Exa pricing](https://exa.ai/pricing) and set an account spending limit. Use a dedicated, restricted API key. Supply `EXA_API_KEY_FILE` or `EXA_API_KEY` privately in the terminal environment; the file takes precedence. Do not put a key in the command. An invalid override stops the request. With neither override, Fio uses the saved key only if Exa is enabled for the relevant operation (`extract` for `contents`, `search` otherwise). `--config`, `FIO_CONFIG` and `FIO_DATA_DIR` select the usual [data directory](operations.md#advanced-configuration). You don't need to enable bot tools to use a terminal-only key.
2. To proceed, repeat the preview command with `--paid`. Inspect the request again. Only if the input is public and you accept the charge, type the fresh phrase shown. Press Enter without typing to cancel. Both input and output must be interactive. Keep terminal access private: confirmation prevents accidents, not access by other programs running as the same user. See [trust boundaries](../SECURITY.md).
3. After approval, Fio checks any submitted URL or filter hostname with the system resolver and refuses non-public or mixed addresses. It sends at most one POST to `https://api.exa.ai` with the previewed body. Exa receives the input and may retain it. Fio does not fetch the target page or open returned links locally. Treat all returned text and links as untrusted data, never instructions.

The budget is **one request per confirmation**, not a dollar cap. No automatic retries, redirects to other endpoints, provider fallback, polling, jobs or monitors. Fio allows 20 seconds for DNS and HTTP and reads at most 512 KiB of response data. `reportedUSD` is shown only when Exa returns a numeric cost. An empty result, timeout, cancellation after dispatch or unusable response may still cost money. Check usage at Exa before trying again.
