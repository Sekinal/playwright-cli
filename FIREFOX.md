# Experimental stock Firefox attachment

This opt-in backend uses real Playwright WebDriver BiDi, including actual Page,
Locator and Download objects. It is not stealth Chromium, CDP emulation, or the
separate custom Firefox DOM connector. Default Patchright behavior is unchanged.

## Prerequisites and explicit consent

The installed Firefox must already have its native WebDriver BiDi endpoint
enabled. This tool does not enable debugging, install an extension, restart
Firefox, copy a profile, or transfer authentication.

For an automation-owned disposable profile, Firefox's supported launch mechanism
is `firefox --no-remote --remote-debugging-port=0 --profile /absolute/disposable/profile`.
Read the loopback WebSocket address printed by Firefox, then append `/session`.
Do not run that command against your personal profile without reviewing the
whole-browser access implications and deliberately authorizing its restart.

```sh
stealth-web-cli -s=firefox attach --firefox-bidi=ws://127.0.0.1:9222/session --allow-whole-browser
stealth-web-cli -s=firefox snapshot
stealth-web-cli -s=firefox click "getByRole('button', { name: 'Submit' })"
stealth-web-cli -s=firefox run-code "async page => ({ title: await page.title(), tabs: page.context().pages().length })"
stealth-web-cli -s=firefox close
```

Use `attach`, not `open`: upstream `open` navigates a page. Attaching keeps the
existing tabs and their loaded state, creates no replacement tab, and chooses
an existing page. `close` ends the automation session and its daemon, leaving
Firefox and existing tabs running. Reattach with the same endpoint afterwards.
Normal commands such as `goto`, `tab-close`, form submission and `run-code`
remain consequential browser actions; disconnect does not undo those actions.

### Preserve native downloads (unloaded-tab workaround)

On Firefox 153, applying a user-context download override can fail with
`originAttributes, bc is null` when an unloaded tab has no browsing context.
To attach without applying any download override:

```sh
stealth-web-cli -s=firefox attach --firefox-bidi=ws://127.0.0.1:9222/session --allow-whole-browser --preserve-downloads
```

This explicit mode uses the existing Firefox download preferences, including
save prompts. It does **not** wake unloaded tabs, set global download behavior,
or ignore a failed configuration command: that command is not sent. A native
`downloadEnd` event must report a completed, readable absolute filepath before
the adapter copies bytes into a unique private artifact directory. Genuine
Playwright `Download.saveAs()` and `Download.path()` refer to that copy;
`Download.delete()` cannot delete the native original. Duplicate filenames do
not overwrite previous artifacts. Canceled downloads and missing paths fail
explicitly. Originals remain in Firefox's normal download location after detach.
This mode does not change the other browser-wide subscriptions described below.

## Security and scope

- `--allow-whole-browser` is required on every attachment. This is NOT a
  selected-tab permission sandbox. Do not present an extension toggle as one.
- Only literal loopback `ws://127.0.0.1:PORT/session` and
  `ws://[::1]:PORT/session` endpoints are accepted. Credentials, query strings,
  remote hosts and DNS names are rejected. Native Firefox endpoints have no
  authentication: do not expose or forward them onto a network.
- Playwright subscribes to browser-wide events, installs authentication
  interception and response collection, and changes default-context download
  behavior to save into its artifact directory (unless `--preserve-downloads`
  is explicitly selected). These are session-level changes
  affecting other tabs in the same context while attached.
- Graceful cleanup sends native `session.end` before closing the transport.
  Initialization is bounded to 15 seconds after connecting; session teardown
  gets 3 seconds before transport closure. Tests verify default download-folder
  behavior is restored using a separate native session after detachment.
  A killed daemon or machine crash may leave an active native session; restarting
  the browser may then be necessary. Never end an unknown existing session to
  force attachment.
- Existing-document readiness probes run concurrently with a one-second bound.
  A suspended or unresponsive frame no longer blocks attachment to usable tabs;
  timed-out probes produce a count-only warning and do not invent a loaded state.
  Other initialization failures still fail explicitly. Timeout diagnostics name
  the initialization phase and pending protocol methods, never request payloads.
- The adapter does not export cookies or save authentication automatically.
  The full browser API still has sensitive capabilities, so run only trusted
  automation. CLI snapshots and explicitly requested artifacts may contain
  private data; protect output directories and do not commit them.

## Compatibility and limits

The adapter is intentionally version-gated to **playwright-core 1.61.1**,
already pinned by this project. It imports Playwright's package-exported
`playwright-core/lib/coreBundle`, not a machine-specific installation path.
Some underlying server hooks are private APIs. An upgrade must revalidate the
attachment tests before changing the guard.

The narrow initialization hook substitutes an already-existing native context
for upstream's automatic blank page creation, then restores the original
method. Existing frames, script realms and ready-state lifecycle are registered
with genuine Playwright server objects. No pointer/DOM/download emulation is used.

Tested stock Firefox version: **153.0**, on Linux with isolated synthetic data.
This is not a claim that every Chromium/Playwright feature works in Firefox:
CDP-specific commands are unavailable, and upstream BiDi download cancellation
is not implemented. Use CLI `dialog-accept`/`dialog-dismiss` for modal dialogs;
custom handlers inside `run-code` can leave upstream CLI modal bookkeeping stale.
Firefox containers, private windows, service workers and browser extensions
have not received the same integration coverage. Do not assume Chrome parity.

Ordinary background operation should not require `bringToFront()`. Regression
coverage also delays page timers in a synthetic document: CLI settling waits use
host timers only for explicitly attached Firefox contexts, preserving the same
delay without changing the website's timers or browser preferences. This fixes
that reproduced delay mechanism, not every native subscription/navigation stall.
See [MDN background timer throttling](https://developer.mozilla.org/en-US/docs/Web/API/Window/setTimeout#timeouts_in_inactive_tabs).
Coverage includes repeated navigation and locator actions with another tab left
foregrounded in a disposable Firefox on a virtual X display. This does not yet
establish behavior for every window-manager/minimized-window combination. Keep
the Firefox process running: closing the browser itself ends native attachment.
The adapter does not restart it headlessly or copy the signed-in profile.

An ordinary Firefox extension cannot activate RemoteAgent in this installed
release. Newer Mozilla main source includes an experimental **Nightly-only**
runtime control panel, but that is not an installed or validated capability here.
The future extension UX can front a genuinely enabled native backend; it cannot
remove this bootstrap requirement by renaming a DOM adapter as Playwright.

## Sources and regression tests

- [Playwright BiDi browser implementation](https://github.com/microsoft/playwright/blob/v1.61.1/packages/playwright-core/src/server/bidi/bidiBrowser.ts)
- [Playwright Firefox BiDi transport](https://github.com/microsoft/playwright/blob/v1.61.1/packages/playwright-core/src/server/bidi/bidiFirefox.ts)
- [Mozilla RemoteAgent security model](https://firefox-source-docs.mozilla.org/remote/Security.html)
- [Mozilla experimental runtime control panel](https://github.com/mozilla-firefox/firefox/blob/main/browser/components/remotecontrol/RemoteControlPanel.sys.mjs)

`npx playwright test tests/integration.spec.ts -g 'Firefox BiDi' --workers=1`
runs the scoped tests. The real-browser fixture requires Linux, stock Firefox
and bubblewrap, and uses a disposable profile rather than a user's signed-in
browser. See issue [#72](https://github.com/Sekinal/stealth-web-cli/issues/72).
