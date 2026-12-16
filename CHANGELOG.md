# Changelog

## 0.7.1 - 2026-12-15

Free users can try every Pro feature before paying: five free uses each, then
one every 24 hours, counted on this device only. Labels, masks and restore stay
unlimited. Also fixes OCR joining a table's next row into a wrapped value, softens
the labels-guard wording, and replaces personal data in the sample watchlist.

### Free uses of Pro features

- Each of decoys, watchlist import, custom rules, and images & documents works
  **5 times free**, then **once every 24 hours** from the last free use
  (`src/tries.ts`). Pro and the trial stay unlimited.
- **One use covers a whole prompt** for decoys (every value in that box), **one
  file** per successfully opened check (a password or failed read costs
  nothing; a multi-file drop costs one use per readable file), **one new
  rule** on Save, and **one watchlist import**. Switching Decoy mode or Check
  images & files on costs nothing; editing an existing rule costs nothing.
- Counts live in `chrome.storage.local` (`proTries`) and never leave the
  device. Only the background worker takes a use, so two tabs cannot spend the
  same one. Free still never contacts Sether.
- When a free use is spent, a countdown card shows when it is back, what keeps
  working, and the free 7-day trial. The popup's *Try Pro free* meter shows
  the same counts. The page card relocates if the Shield panel opens under it.
- In-page file check with no use left: the file is held unchecked; send without
  a check warns that personal details may reach the AI.

### Fixed

- OCR no longer joins a table row that has its own columns into a wrapped value
  from the row above (`src/files/ocr-core.ts`).
- Guard wording for labels across locales and the 0.6.2 e2e coverage.
- Sample watchlist CSV uses only fictional people and reserved example domains
  (no founder personal data).

## 0.7.0 - 2026-12-14

Screenshots and documents carry the same personal data prompts do. Sether now
reads them on your device and covers what it finds before they reach an AI.
The reading engines (Tesseract OCR and Mozilla's PDF.js) ship inside the
extension, so nothing is uploaded. This release also starts Sether Pro.
Free makes no network calls; Pro's activation and renewal are the only ones.

### Sether Pro

The paid features are fixed for this release. Everything else stays free,
with no account.

- **Pro:** realistic decoys (Decoy mode, the panel's *Pick a decoy*,
  right-click *Swap for a decoy*, the Composer, and decoy covers on files);
  adding, importing or editing watchlist terms; adding or editing custom
  rules; images and documents (the Composer's file view and the in-page file
  check).
- **Free:** detection, numbered labels, masks, redaction, the Composer for
  text, and restoring every label, mask and decoy in replies. Watchlist terms
  and rules you already have keep protecting you; a watchlist term set to
  decoy is masked instead.
- Each Pro feature says so where it is, with a link to start the free 7-day
  trial at sether.ai/account. Nothing is switched off silently.
- **Activation:** paste the code from your sether.ai account into the new
  *Sether Pro* card in the popup. Shield sends one request to
  `https://sether.ai/api/tool-access/activate` carrying only the code (as a
  bearer token) and `{"product":"shield"}`: no cookies, no referrer, no page
  data. The answer is a pass signed by sether.ai; Shield checks the signature
  against a key built into the extension, so a pass edited in storage is
  refused.
- **Renewal:** a pass lasts up to seven days, never past the trial or paid
  period. While Shield is in use it renews when under two days remain, at
  most every 12 hours. If renewal fails, Pro keeps working until the pass
  runs out, then pauses (the popup says why) until a renewal succeeds.
  *Check again* renews now; *Remove from this browser* deletes the code and
  pass.
- The code and pass are kept in `chrome.storage.local`. The background
  worker is the only part of the extension that can make the request; the
  package build refuses to ship if any other bundle could reach the network.

### Added

- **Images and PDFs in the Composer.** Add, drop or paste a screenshot, a
  photo or a PDF. Sether reads the text (OCR, or the PDF's own text; scanned
  pages are read with OCR) and covers each finding with a label such as
  `[Email 1]`, a decoy, or a black box, following the Labels/Decoy switch.
  - Check the preview, click any word to cover what was missed, or drag
    across anything else (a face, a signature, a stamp).
  - Change a cover's kind, or type the decoy you want it to show.
  - Then copy the image, download it, add it to the chat box, or use the
    page as text instead.
  - Labels and decoys go into the session vault, so an AI reply that
    mentions them restores to the real values like any other.
- **Cleaned PDFs keep no hidden text.** A box drawn over a PDF's text still
  leaves the text underneath, which is how many "redacted" PDFs leak. Sether
  rebuilds the PDF from pictures of the cleaned pages, so the only text left
  is what you can see.
- **Word, Excel, PowerPoint and text files** (`.docx`, `.xlsx`, `.pptx`,
  `.txt`, `.csv`, `.md`, `.json` and similar) go into the prompt box as text
  and are scrubbed there. Tables keep their columns; tracked deletions are
  left out.
- **Check images & files on the chat site (beta, off by default).** Turn it
  on in the popup. A file you paste, drop or attach on a protected site is
  held before the site gets it and read on the device.
  - A file with nothing sensitive goes through untouched.
  - A file that shows personal data waits: clean it in the Composer (the
    clean copy goes back into the chat the same way), send it anyway, or
    remove it.
  - It is off by default until it is proven on each chat site's upload path.

### Changed

- New permission: `offscreen`, for the hidden page that reads files for the
  in-page check. Chrome shows no warning for it.
- The extension's own pages may run the bundled WebAssembly
  (`'wasm-unsafe-eval'`) and read the extension's own files and sether.ai
  (`connect-src 'self' https://sether.ai`, was `'none'`), for Pro activation
  only. Nothing else outside the extension can be fetched. No new install
  warning: the existing site access already covers sether.ai.
- The package grows to about 6.5 MB, mostly the OCR engine and its English
  model.
- A hand-picked value Sether cannot name is labelled `[Item 1]` (was
  `[Selection 1]`).

### Fixed

- In the Arabic layout, phone numbers and other values in the Composer's
  lists read left to right ("+234 801 234 5678", not reversed).
- The popup's footer now says files stay in the browser too: "Your prompts
  and files never leave your browser. No telemetry."

### Limits

OCR reads printed English and other Latin-script text best. Handwriting,
very small or low-contrast text and photos taken at an angle can be missed,
which is why every cover is shown for review before anything leaves.

## 0.6.3 - 2026-12-13

Small fixes left over from the 0.6.2 review. No new permissions.

### Fixed

- **Right-click actions explain themselves where Sether is off.** On a site
  that is not in your list, Redact, Mask and Decoy used to do nothing, with no
  message. A short note now says Sether is off on this site, with a button
  that opens the Composer holding the text you selected. The scan shortcut
  says the same, and while Sether is paused the shield says it is paused.
- With a Composer open in two windows, text sent with **Open in Sether
  Composer** now lands only in the Composer of the window you right-clicked
  in, not in both.
- The right-click menu follows the language chosen in Sether, not only the
  browser's language, and changes as soon as you pick another one.
- Watchlist import problems ("Line 3: unknown action…") are shown in your
  language. A partial import counts only the lines it really skipped (a line
  whose action was unknown still imports, as a decoy) and names the first
  problem.
- When two watchlist values share a mask, the second one's label starts at
  `[Watchlist 1]` instead of skipping to `[Watchlist 2]`, and the shield's
  panel shows exactly what Scrub all puts in.

## 0.6.2 - 2026-12-12

You can now get a reply's real values back after the reply notice has
closed. Before, the restore buttons lived only in the notice that opens when
a reply arrives, so one click elsewhere on the page left a reply full of
labels and no way back. This release also finds replies in Claude's and
Gemini's current page markup, and fixes a set of smaller issues found in a
pre-release review. No new permissions. Links now point to sether.ai.

### Added

- **Restore a reply, any time.** While a reply on the page still shows your
  labels or decoys, the shield button reads **Restore a reply**. Open it and
  each such reply is listed ("Restore options for reply 2"): show the real
  values in place, or copy the reply with them.
- The first time the reply notice closes on a click elsewhere, a short note
  says restore is still on the shield button (all seven languages).

### Fixed

**Replies**

- The AI Response Guard finds replies in Claude's and Gemini's current
  markup, and checks a Claude reply the moment it finishes streaming.
- A reply the chat re-rendered after you restored it (ChatGPT does when an
  answer finishes, on hover and on edits) showed your labels again but was
  still treated as restored, so it was no longer offered. It is offered again.
- **×** on a row of the reply notice now removes that row and closes the
  notice when nothing is left. Before, it did nothing visible, and the reply
  could no longer be restored afterwards.
- "Show real values in this reply" edits the chat's own text instead of
  inserting new text beside it. When the chat then updated the reply, the
  result could show a value twice with a stray tail. And when a real value
  contained its own replacement, the restore could repeat up to 200 times.
- "Copy reply with real values" copies the answer only, without hidden
  screen-reader headings ("ChatGPT said:") or button text.
- A decoy or label inside a longer word is no longer flagged or "restored"
  mid-word. Scripts written without spaces (Chinese, Japanese, Thai) match
  as before.

**Scrubbing**

- After you scrub a value, its other appearances are scrubbed too. That
  sweep now matches whole words, so scrubbing "Mark" leaves "Marketing"
  alone, and it takes the longest value first, so "Ada Obi" is scrubbed
  before a bare "Ada" and the surname no longer goes out in clear.
- Masks stay unique. When two values share a mask (`j•••@g•••.com` for two
  different emails), the second gets its label instead, so restore brings
  each one back to itself. This covers right-click Mask and watchlist terms
  set to mask, in the page and in the Composer.
- A label already in your text, such as one pasted from an earlier chat, is
  never handed to a new value.
- Custom rules that replace with a bracketed word number it: a rule set to
  `[DOB]` now gives `[DOB 1]`, `[DOB 2]` instead of a label built from the
  rule's full name.
- Watchlist terms set to Decoy get a decoy of the same kind (a name for a
  name, an email for an email) instead of scrambled letters.
- With auto-redact on, **Restore originals** is no longer undone two seconds
  later.
- A double-click acts once. Rows and buttons move as soon as one acts, so
  the second click used to land on whatever slid under the pointer: undoing
  the scrub, dismissing a finding you never looked at, or getting past the
  Composer's "still has sensitive items" hold on Copy.

**Shield button, panel and toolbar**

- The toolbar count drops when you dismiss a finding, and clears when you
  remove the site from your list.
- The panel's **Restore originals** count follows the prompt, and the
  button goes once the prompt is sent.
- The note that holds a send with sensitive items left is fully on screen
  and wide enough to read, wherever the shield button sits.
- The shield button's "Restore a reply" follows a language change without a
  page reload.

**Composer and popup**

- Double-clicking **Scrub all**, or clicking Copy or Add right after a
  paste, acts on the current text, never on findings from a moment before.
- Arabic lays out right to left in the Composer and the popup. Prompts and
  replies take the direction of their own text, so an English prompt in the
  Arabic interface reads left to right, and highlights stay on the words.
- The reply box's hint now says "labels and decoys" (all seven languages).
- Watchlist import reads semicolon- and tab-separated files (Excel in many
  European languages saves CSV with semicolons) and skips blank rows. A file
  with no terms says so in your language.
- Watchlist rows show in your chosen language as soon as the popup opens.

## 0.6.1 - 2026-12-04

Scrubbing now swaps each detail for a numbered label: "Mrs Comfort Okon"
becomes `[Name 1]`, her phone `[Phone 1]`, her card `[Card 1]`. Masks
(`A•••`) were shared by every value with the same first letter, so two
customers could look identical to the AI and a reply could restore the wrong
one. A label is unique per value, keeps its number all session, and restores
exactly.

### Changed

- **Labels are the default replacement** in the page and the Composer. The
  "Mask" mode button is now "Labels" (all seven languages). Decoy mode is
  unchanged. Right-click "Mask selection" and watchlist terms set to mask
  still mask, because that is what the user or the file asked for.
- Labels are numbered in reading order, so the first name in a prompt is
  `[Name 1]` even though scrubbing replaces right to left.

### Fixed

- A detection that starts or ends inside a label Sether already applied is
  ignored. Labels carry digits, and the street-address heuristic could read
  "[Address 2], Dr [Name 5] Close" as a street.

## 0.6.0 - 2026-11-06

The Sether Composer: a prompt box Sether owns, in Chrome's side panel. Still
100% local. One new permission, `sidePanel`, which Chrome shows no warning
for, so existing installs update without being disabled.

Why: everything Shield does on a chat site depends on that site's markup.
When ChatGPT replaced its composer and reply markup in October, Mask and
reply Restore broke overnight (fixed in 0.5.3). In the composer, detection,
scrubbing and reply restore run on Sether's own page, so a site redesign
cannot break them.

### Added

- **Sether Composer.** Write or paste a prompt; personal data and secrets are
  highlighted as you type, with the same detector, custom rules, watchlist
  and Mask/Decoy mode as the in-page shield. Scrub everything or one item at
  a time, restore originals, then **Copy safe prompt** or **Add to chat box**
  (appends to the chat box of the tab beside the panel, never overwrites,
  and only on sites in your allowlist). Copy or Add with sensitive items
  still present is held once, like the send heads-up on the page.
- **Restore a reply** in the composer: paste the AI's reply and your decoys
  and masks turn back into the real values, on that page only. It works
  however the chat site renders replies.
- Open it from the popup, the shield panel's footer, right-click on selected
  text (**Open in Sether Composer**, which brings the selection along), or a
  shortcut you can set at `chrome://extensions/shortcuts`. Without side panels
  (Chrome before 116) it opens in a tab.
- The draft survives closing the panel. Like the vault, it lives in memory
  only (`chrome.storage.session`) and is gone when the browser closes.

### Fixed

- **Masking a database URL hides the whole password again.** When 0.5.3
  switched masks to bullets, the pattern that finds the password inside a
  database URL stopped matching, so the mask fell back to keeping the first
  12 characters. For a short URL such as `redis://:pw@host` that kept the
  start of the password. The mask is now `scheme://user:•••@host` as before.
- **Decoys made in one tab no longer vanish from another.** Every tab wrote
  its own copy of the restore vault over the shared one, so with two chat
  tabs open, the tab that saved last dropped the other's decoys and they could
  no longer be restored after a reload. Writers now merge, and when the vault
  is full the oldest entries go first.

### Testing

New: `test/composer.test.mjs` (28 checks: highlight segments, swaps, append,
the mask and decoy journey, vault merge) and `test/composer.e2e.mjs` (43
real-Chrome checks covering the composer page, Add to chat box on and off the
allowlist, composer decoys not re-flagged on the page, and the footer
button). One section puts a hostile page beside both paths: in-page, the
site's scripts capture the raw value before Shield can scrub it; through the
composer they never see it, only the scrubbed prompt once it is added. The
lifecycle suite still passes 78 of 78.

## 0.5.3 - 2026-10-19

Fixes for ChatGPT, which changed its composer and its reply markup.
Still 100% local, no new permissions.

### Fixed

- **Masks survive ChatGPT's composer.** Masks were built from asterisks
  (`G***`, `080****35`), and ChatGPT's composer now turns `**...**` into bold
  and drops the asterisks. The mask came out as `G*`, the rest of the prompt
  turned bold, and "Restore originals" could no longer find what it had
  replaced. Masks now use bullets (`G•••`, `e•••@g•••.com`, `080••••35`),
  which no chat composer treats as formatting.
- **Restoring decoys in ChatGPT replies works again.** ChatGPT dropped the
  markers Shield used to find replies, so "Your decoys appeared in this
  reply" and "Show real values" never appeared. Shield now also recognises
  ChatGPT's new reply markup, and keeps the old markers for accounts that
  have not switched yet.
- **A decoy phone at the end of a list item is no longer reported as a leak.**
  Reply text was read with the list items run together, so the next item's
  number stuck to the phone ("0801 234 7962.2"). That no longer matched the
  decoy, and it showed under "Detected in reply". Replies are now read with a
  line break between paragraphs and list items, which also gives "Copy reply
  with real values" proper line breaks.

### Testing

The real-Chrome e2e suite grows from 73 to 78 checks: a reply in ChatGPT's
new markup, with the decoy split across several text nodes, opens the guard
and restores in place, and a numbered-list reply ending in a decoy phone is
not flagged as detected. Those checks fail on 0.5.2. A unit check fails if
any mask adds a markdown formatting character.

## 0.5.2 - 2026-10-17

Usability fixes from the same audit. One permission fewer, no new ones. Still
100% local.

### Changed

- **The send heads-up now arrives before the prompt is sent.** It used to
  appear after the site had already sent it. Now the first time you press
  Enter or click the send button with sensitive items still in your prompt,
  that send is held and the heads-up shows. Send again and it goes through.
  The same prompt is never held twice, Shift+Enter and typing with an input
  method (Chinese, Japanese, Korean) are never held, and items you dismissed
  in the panel do not count.
- **The popup tells you whether this site is protected.** The Home tab now
  shows the current site's state: protected, not protected (with a button to
  add it), paused, or open since before the extension was installed or
  updated, in which case the page needs a reload.
- **Grok is protected at grok.com.** grok.x.ai now redirects to the x.ai
  website and Grok chat lives at grok.com, which is now a built-in site. If
  your list has grok.x.ai, grok.com is added next to it once. If you remove it
  afterwards, it stays removed.
- **The activeTab permission is gone.** The host access the extension already
  has covers everything it was used for.

### Fixed

- **"Mask in reply" now masks.** In the AI Response Guard, the button next to
  a value the reply echoed from your input only closed the row. It now
  replaces the value with its mask in the reply on your screen (display only,
  like "Show real values in this reply": the site's copy is unchanged).
- **Changing the language now translates everything.** The tabs, the Rules,
  Watchlist and Sites copy, the rule editor, badges, history times, the
  panel's "N items to scrub", and the AI Response Guard's title and section
  labels stayed in English.

### Testing

The real-Chrome e2e suite grows from 36 to 67 checks: the allowlist
migration, each per-site status in the popup, French in the popup and the
panel, masking a value split across markup in a reply, and a stand-in chat
page whose own Enter and send-button handlers record what was sent. 24 of the
new checks fail on 0.5.1; the other 7 guard behaviour that must not change,
such as a prompt with nothing sensitive sending on the first Enter.

## 0.5.1 - 2026-10-17

Bug fixes from a full audit in real Chrome. No new permissions and no new
features. Still 100% local, and that now includes the popup.

### Fixed

- **Decoy mode could insert masks.** A value you had masked or redacted once
  in a session (from the panel or the right-click menu) came back as that same
  mask when you later chose decoy mode for it. Decoys and masks are now
  tracked separately, so decoy mode always inserts a decoy.
- **The popup no longer contacts Google.** It loaded the Inter font from
  Google Fonts every time it opened, which contradicted "nothing leaves your
  browser". It now uses your system font and makes zero network requests.
  Packaging now refuses a popup that loads any remote stylesheet or script.
- **The AI Response Guard no longer takes over the panel.** After a reply
  containing your decoys or other personal data, the guard reopened on every
  change to the page, including while you typed your next prompt, and
  replaced the scrub view. It now opens once per reply, and again only if
  what it found in that reply changes.
- **"Show real values in this reply" no longer raises a false alarm.** On
  ChatGPT-style replies, where the guard's selectors match nested elements,
  the values you had just restored were flagged as leaked personal data.
- **Restore no longer adds blank lines.** In rich-text prompt boxes such as
  Claude's and Gemini's, every restore appended an empty line to the end of
  the prompt.
- **Right-click no longer swallows the space after a word.** When the
  selection included leading or trailing whitespace (a double-click on
  Windows selects the trailing space), the replacement removed it
  ("call G***tomorrow").
- **Scrub all and Restore act on your prompt box, not another field.**
  Clicking a panel button moves focus into the shield, which then picked the
  first visible text field on the page. That could be a search box or a
  hidden helper textarea instead of the prompt you were editing. The shield
  now remembers the last field you worked in and ignores hidden fields.

### Testing

The real-Chrome e2e suite grows from 21 to 36 checks: a paragraph-structured
composer next to a second visible text field, a ChatGPT-shaped nested reply,
and the popup's network activity. Each new check fails on 0.5.0 and passes on
0.5.1.

## 0.5.0 — 2026-08-14

Right-click protection, the watchlist file, and the restore overhaul from the
field report ("restore doesn't work when the answer comes back"). Still 100%
local; still zero network calls.

### Fixed — restore now survives the real world

The reply to a scrubbed prompt usually arrives long after the scrub — often
after a page refresh. Restore used to die with the page:

- **The restore vault now survives reloads and SPA navigations.** It is
  mirrored into `chrome.storage.session`, which Chrome holds in memory only —
  never written to disk, wiped when the browser closes. Scrub, refresh, get
  the reply, restore: works.
- **Reformatted decoys still restore.** AI renderers put line breaks,
  non-breaking spaces, and markup boundaries inside multi-word decoys
  ("John\nDoe"); exact-match restore silently failed on those. Matching and
  restore are now whitespace-tolerant, in the composer, the response guard,
  and the clipboard copy.
- **New: "Show real values in this reply"** — restores decoys to the real
  values inside the rendered answer itself (display-only DOM edit; if the site
  re-renders, decoys simply return). The restored reply is never re-flagged as
  leaked PII. "Copy reply with real values" stays for taking it elsewhere.

### Added — right-click redact / mask / decoy

Select any text in the prompt box → right-click → **Sether Shield** →
*Redact selection* (`[redacted-N]`), *Mask selection* (`e***@***.com` style),
or *Swap for a decoy* (realistic fake). Selections that look like a name get a
name decoy; emails/phones/cards get type-correct decoys from the reserved
fictional ranges; anything else gets a shape-preserving scramble. Every
replacement goes through the same vault, so right-click swaps restore exactly
like panel scrubs. Requires the new `contextMenus` permission — the only
permission added, no new host access.

### Added — the watchlist file

Popup → Rules → **My Watchlist** → *Sample file* downloads
`sether-watchlist.csv`. Fill it with your own values and how to handle each:

```csv
term,action,replacement,match_case,whole_word
Godfrey Lebo,decoy,John Doe,no,yes
Raeven Company,redact,[my-company],no,yes
+2348031234567,decoy,,no,yes
```

Import it and every future prompt on your protected sites is checked for
those terms; each one is replaced per its own action (auto-generated when
`replacement` is empty) and restores like everything else. Terms are matched
literally (regex-escaped — an imported file can never inject a pattern),
whole-word by default, case-insensitive by default. Stored in
`chrome.storage.local` on this device only — that is the point: your list
must survive restarts to keep protecting you. JSON arrays are accepted too.

### Testing

24 new watchlist unit checks, 9 reformatted-echo/ordering restore regressions,
and 8 new e2e scenarios driving real Chrome: context-action decoy end-to-end,
vault persistence across a reload with restore through the actual panel UI,
and watchlist import applying its per-file action live.

## 0.4.0 — 2026-08-13

Decoy mode, restore, and the detection gaps from the field report. Built on
`@raeven-co/sether` 0.7.0. Still 100% local — the vault that maps decoys back
to your real values lives in tab memory only and never touches disk.

### Fixed — the detection gaps

"My name is Godfrey, my number is 0801 234 5678, my api key is …" used to
sail through with only the email caught. Now:

- **National-format phone numbers** are detected (multi-region libphonenumber:
  US/GB/NG/CA defaults + your browser locale's regions). `08012345678`,
  `(415) 555-2671`, `415-555-2671` all catch; `+…` international still works.
- **Prose-labelled API keys and passwords** — `my api key is AbC123…`,
  `password: hunter2butlonger` — via the core's new label-anchored detectors.
- **Lowercase anchored names** — `my name is godfrey lebo` — with trailing
  sentence words trimmed (`… godfrey lebo and i need help` captures just the
  name).
- **"born on" dates and Commonwealth addresses** (`24 … Crescent, Wuse 2`).
- **False positive fixed:** `my email address is x@y.com, call 0806…` was one
  giant ADDRESS match swallowing the whole line ("email/IP/wallet address"
  compounds no longer anchor the address detector).
- Once you scrub a value, **repeat unanchored mentions are swept too**
  ("Regards, Godfrey Lebo" at the end of the prompt no longer survives).

### Added — Decoy mode (redact by misleading)

A Mask/Decoy toggle in the panel (and popup). In decoy mode, scrubbing swaps
each value for a realistic fake the AI reads naturally: names become John
Doe-style names, phones become officially-fictional numbers (555-01XX /
07700 900XXX ranges), emails move to example.com, cards are Luhn-valid test
numbers, API keys keep their vendor prefix with a scrambled tail. The 🎭
button on each detection opens suggestion chips (3 decoys + reshuffle) so you
pick the decoy you like. The same value always gets the same decoy within a
session, so a prompt that mentions you three times stays coherent.

### Added — Restore

- **Restore originals** button in the panel: swaps every decoy/mask in the
  composer back to the real values (works even after you edit around them).
- **AI Response Guard** now recognises your decoys when the AI echoes them
  back and offers **Copy reply with real values** — the clipboard gets the
  reply with your real data restored; the page itself never sees it.

### Build & test surface

- Unit + lifecycle: 31 detector checks, 32 decoy/restore checks, all passing
- E2E in real Chrome (allowlist gate, no-reload activation): 13/13 passing
- New locale strings translated across all 7 languages

## 0.3.1 — 2026-07-16

First release of the 0.3 line. 0.3.0 was merged but never published; 0.3.1 is
what reaches the store, so there is exactly one 0.3.x anyone can install.

### Fixed — Adding a site now works without a reload

Adding the current site from the popup activated nothing until you reloaded the
page, which would have destroyed whatever prompt you were part-way through
typing. The shield now switches on in place, on the open tab, with your draft
intact.

### Fixed — Nothing is injected into sites you did not opt into

The shield's styles and host element were being injected into every page you
visited, even ones not on your allowlist. Nothing was read there, but any page
could detect that you run Sether Shield by probing for the element. Off your
allowlist, the extension now leaves no trace in the page at all.

### Fixed — Packaging

The release zip is now derived from the manifest instead of a hand-written file
list, which had already gone stale and omitted the translation files.

## 0.3.0 — 2026-07-16 (unreleased)

Seven languages, secret detection, custom rules, and a per-site allowlist.
Still 100% local, still zero network calls — now enforced by CSP, not just by
policy.

### Added — Seven languages

Full UI translation for English, Spanish, French, German, Portuguese, Arabic and
Simplified Chinese. The extension name and description localise in the Chrome
store listing too. `_locales/` is the single source of truth; `src/locales.ts` is
generated from it at build time and the build fails on key drift.

### Added — Credential and secret detection

Catches infrastructure secrets people paste into prompts when asking for help:
database connection strings with embedded passwords (`mongodb+srv://user:pass@…`),
credential-shaped env var assignments (`SECRET_KEY=`, `DB_PASSWORD=`), generic
password fields in code snippets, and PEM-encoded private keys.

### Added — Custom rules

Bring your own regex. Rules are validated against a backtracking check before
they go live, and ship with a pre-seeded built-in set you can disable but not
delete.

### Added — Per-site allowlist

The shield is opt-IN per origin. It ships enabled on 12 major AI chat platforms
and activates nowhere else unless you add the site yourself. On any origin not on
your list the content script exits before registering a single input listener.

### Added — Keyboard shortcut and toolbar badge

`Alt+Shift+S` triggers a scan on demand. The toolbar badge shows the live count
of detected items for the current tab.

### Changed — Permissions

Adds `activeTab` and host permissions for all sites. The host permissions exist
solely so the allowlist can cover sites you add yourself; access is gated at
runtime by that allowlist. Detection remains entirely local — a new
`content_security_policy` with `connect-src 'none'` makes the extension pages
structurally incapable of a network call.

## 0.2.0 — 2026-06-12

Reversibility plus smarter, more natural detection. Still 100% local, still only
the `storage` permission, still zero network calls.

### Added — Undo a scrub (reversibility)

Scrubbing is no longer a one-way street. After you scrub a prompt, the shield
shows a **"Restore original"** button that puts the real values back in one tap.

The originals are held **only in this tab's memory** so undo can work. They are
never written to `chrome.storage`, never saved to disk, and are cleared the
moment you reload the page, navigate away, or hit Undo. A privacy tool should
never persist the very data it hides, and this one doesn't.

### Added — natural-language name & address detection

On top of the label-anchored detection (`Name:`, `Address:`) the shield now
catches PII written the way people actually type into a chat:

- Names after conversational anchors (`my name is …`, `I'm called …`, `I go by …`).
- Addresses after phrasing like `I live at …` / `my address is …`, captured only
  when they look address-shaped (contain a number) to keep false positives low.

Free-text names in arbitrary prose (`I met Maria near the office`) still need a
model and remain out of scope for the local extension by design.

### Build & test

- 18 detector checks pass (added: scrub→restore round-trip, conversational address).
- New CI workflow builds, type-checks, tests, and **fails if any network call
  ever enters the shipped bundle** so the "100% local" promise can't regress.

## 0.1.0 — initial release

First Chrome Web Store release. Local PII detection on ChatGPT, Claude, and
Gemini; one-click scrub to placeholders; non-blocking nudge on send. Detection
runs the real `@raeven-co/sether` packs via the browser-safe entry.
