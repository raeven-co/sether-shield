# Sether Shield

> Catches personal data in your prompt **before** it reaches ChatGPT, Claude, or
> Gemini. 100% local, nothing leaves your browser.

The consumer/zero-code front door to [Sether](https://sether.ai). The
npm library and the hosted gateway protect *your app's* traffic; Sether Shield
protects *you* when you paste into a public AI tool. It's the growth funnel: a
viral, useful, honest demo of the core idea that drives B2B inbound.

## How it works (the honest architecture)

This is the **Grammarly pattern**, not a network proxy:

- A content script watches the prompt box on the supported sites.
- It detects PII **locally** (emails, phones — national formats included via
  multi-region libphonenumber — names, cards w/ Luhn, SSNs, IBANs, IPs,
  addresses, dates of birth, passwords, and API keys — OpenAI / AWS / GitHub /
  Slack / Stripe / prose-labelled) as you type.
- A floating shield shows a live count; one click **scrubs** the PII — either
  into numbered labels (`[Name 1]`, `[Phone 1]`, 0.6.1) or, in **Decoy mode** (0.4.0), into realistic
  fakes: names become John Doe-style names, phones become officially-fictional
  numbers, emails move to example.com. The 🎭 button on each detection offers
  suggestion chips so you pick the decoy you like; the same value always gets
  the same decoy within a session.
- Changed your mind? **Restore originals** puts the real values back in one
  tap — even after you've edited around them, and even after a page refresh.
  The vault mapping decoys to real values lives in `chrome.storage.session`:
  memory-only, never written to disk, wiped when the browser closes.
- When the AI **echoes your decoy back** in its reply, the Response Guard
  offers **Show real values in this reply** (restores them in place,
  display-only — matching is whitespace-tolerant, so a decoy the renderer
  split across lines still restores) and **Copy reply with real values**.
  Closed it? The shield button reads **Restore a reply** while any reply on
  the page still holds your labels or decoys; click it to get them back.
- **Right-click any selected text** in the prompt box → Sether Shield →
  redact (`[redacted-N]`), mask, or swap for a decoy. Same vault, same restore.
- **My Watchlist** (popup → Rules): download the sample CSV, fill in your own
  names/emails/IDs with a per-term action (redact / mask / decoy + optional
  fixed replacement), import it — every future prompt is checked for those
  terms automatically.
- If you hit send (Enter or the send button) with PII still present, that
  first send is held and a heads-up shows; send again and it goes through.
  It never holds the same prompt twice.

### The Sether Composer (0.6.0)

Everything above runs on the chat site's own prompt box and reply markup,
and a site redesign can break it overnight (ChatGPT's, October 2026). The
composer is a prompt box Sether owns, in Chrome's side panel:

- Write or paste the prompt there. Same detector, rules, watchlist and
  Labels/Decoy mode; flagged values are highlighted in place.
- Scrub, then **Copy safe prompt** or **Add to chat box** (appends to the
  tab beside the panel, allowlisted sites only). That one write is the only
  time it touches the site.
- **Restore a reply**: paste the AI's answer, get the real values back.
- Same session vault as the page, so a decoy made in the composer restores
  in a reply on the page, and the other way round.

Open it from the popup, the shield panel's footer, right-click → Sether
Shield → **Open in Sether Composer**, or a shortcut set at
`chrome://extensions/shortcuts`.

### Images and documents (0.7.0)

Screenshots and files carry the same data prompts do. Sether reads them on
the device, with engines shipped inside the extension (Tesseract OCR and
Mozilla's PDF.js, see `vendor/NOTICE`). Nothing is uploaded.

- **In the Composer**: add, drop or paste a screenshot, photo or PDF. Sether
  reads the text (OCR, or the PDF's own text) and covers what the detector
  flags, with a label, a decoy or a black box, following the Labels/Decoy
  mode. Click any word to cover what it missed, drag across anything else (a
  face, a signature), switch a cover's kind or type the decoy you want.
  Then copy the image, download it, add it to the chat box, or use the page
  as text. A cleaned PDF is rebuilt from pictures of its pages, so no hidden
  text layer survives. Labels and decoys go into the session vault, so a
  reply that mentions them restores like any other.
- Word, Excel, PowerPoint and text files go into the prompt box as text and
  are scrubbed there.
- **On the chat site** (beta, off by default: popup → *Check images & files*):
  a file pasted, dropped or attached is held before the site gets it and read
  on the device. Clean files go through untouched; a file showing personal
  data waits for you: clean it in the Composer, send it anyway, or remove it.

Limits: OCR reads printed text in English and other Latin-script languages
best; handwriting, very small or low-contrast text and photos at an angle can
be missed, which is why the preview and the click-to-cover exist.

### Sether Pro (0.7.0) and free uses (0.7.1)

Free needs no account and makes no network calls: detection, numbered labels,
masks, redaction, the Composer for text, and restoring every label, mask and
decoy in replies. Watchlist terms and rules you already have keep working.

Pro makes these unlimited: realistic decoys (page, right-click, Composer,
decoy covers on files), importing a watchlist, adding/editing custom rules,
and images and documents. Without Pro, each of the four works 5 times free,
then once every 24 hours, counted from the last free use (`src/tries.ts`).
One decoy use covers a whole prompt; one file use covers one file. The counts
live in `chrome.storage.local` (`proTries`) and are never sent anywhere; only
the background worker takes a use, so two tabs can't spend the same one. When
a feature's free use is spent, a countdown card says when it is back, what
keeps working meanwhile, and links to the free 7-day trial.

Activation is the popup's *Sether Pro* card: paste the code from
sether.ai/account. The background worker (`src/background.ts`, the only
bundle with a `fetch`) POSTs it as a bearer token with `{"product":"shield"}`
to `https://sether.ai/api/tool-access/activate`: no cookies, no referrer, no
page data. The signed pass that comes back is verified against the key built
into `src/pro.ts`, renewed while Shield is in use when under two days remain
(at most every 12 hours), and never outlives the trial or paid period. Code
and pass live in `chrome.storage.local`; *Remove from this browser* deletes
them. `npm run package` refuses to build a zip in which any other bundle can
reach the network, or that was built with the test issuer.

**What it deliberately does NOT do:**

- It does **not** intercept the network request. Manifest V3 cannot read request
  bodies, and anything that monkey-patches the page's `fetch` silently breaks or
  leaks when the site changes. We operate on the input box instead — robust and honest.
- Free makes **zero network calls** and nothing ships **telemetry**. With Pro,
  activation and renewal are the only requests (see above). Permissions are
  `storage` (settings + local stats + your imported watchlist),
  `contextMenus` (the right-click entries), `sidePanel` (the composer),
  `offscreen` (a hidden page that reads files for the in-page check; no
  install warning), plus host access that your site allowlist gates at
  runtime. All detection is in-page. The extension's own pages may run the
  bundled WebAssembly (`'wasm-unsafe-eval'`) and read the extension's own
  files and sether.ai (`connect-src 'self' https://sether.ai`, for Pro);
  nothing else can be fetched.
- Reply-side restore is **display-only and session-scoped**. "Show real values
  in this reply" edits what YOU see; nothing restored is ever sent anywhere.
  Durable, server-side token restore across devices remains the
  library/gateway's job (that's where the durable vault lives).

## Install (developer / unpacked)

```bash
npm install
npm run build          # bundles src → dist/ with esbuild
```

Then in Chrome/Edge: `chrome://extensions` → enable **Developer mode** →
**Load unpacked** → select this folder. Open ChatGPT/Claude/Gemini and type an
email — the shield turns orange.

## Layout

| File | Role |
| --- | --- |
| `manifest.json` | MV3 manifest: permissions, content script, side panel |
| `src/detector.ts` | Detection via the real `@raeven-co/sether/browser` packs (single source of truth) + conversational name/address heuristics; `scrub` / `restore` |
| `src/content.ts` | Watches the input, shadow-DOM shield UI, scrub + undo + warn |
| `src/popup.{html,ts}` | On/off toggle, session stats, rules, watchlist, the Sether Pro card |
| `src/pro.ts`, `src/pro-shared.ts`, `src/pro-client.ts` | Sether Pro: pass verification and renewal (background only), shared types, page-side status |
| `src/tries.ts`, `src/tries-client.ts`, `src/tries-ui.ts` | Free uses of the Pro features: the rules (pure), reading and taking a use, the countdown card and tags |
| `composer.html`, `src/composer.ts` | The Sether Composer (side panel page) |
| `src/composer-core.ts` | Pure composer helpers: highlight segments, swaps, append |
| `src/open-composer.ts` | Opens the composer: side panel, else a tab |
| `src/files/` | Images and documents: OCR worker and client, PDF reader and writer, Office text, cover drawing, the Composer's file view |
| `src/file-gate.ts`, `offscreen.html`, `src/offscreen.ts` | The in-page check of files on their way into a chat |
| `build.mjs` | esbuild bundler; copies the OCR and PDF engines into `vendor/` |

## Roadmap

- [x] Undo a scrub in the input box (local, ephemeral) — shipped in 0.2.0
- [x] Best-effort token **restore** in the reply pane — shipped in 0.5.0
- [x] Right-click redact/mask/decoy on selected text — shipped in 0.5.0
- [x] Watchlist file import (per-term redact/mask/decoy) — shipped in 0.5.0
- [x] Screenshots, photos, PDFs and Office files, read on the device — shipped in 0.7.0
- [ ] File check on by default, once proven on each chat site's upload path
- [ ] More OCR languages (Arabic, Chinese), shipped inside the extension like English
- [ ] "Scrub on send" strict mode (block + confirm) as an option
- [ ] Brand icons (export from the Sether bird SVG to 16/48/128 PNG)
- [ ] Firefox build (MV3 parity)
- [ ] Org policy mode (managed deployment) → the enterprise upsell into the gateway

## Privacy

No account for Free, and no tracking. The detector runs entirely in your browser;
your prompts, replies, files and mappings are never sent anywhere by this
extension. The only server Shield ever talks to is sether.ai, and only to
activate or renew Pro with your activation code. Audit `src/`: it's small.
