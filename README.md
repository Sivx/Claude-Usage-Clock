# Usage Clock

A small always-on-top desktop widget for macOS that shows how much of your AI coding allowance is left, styled like a fuel gauge. One widget, up to three clocks side by side:

- **Claude** (Claude Code subscription)
- **Codex** (ChatGPT plan via the Codex CLI)
- **Antigravity** (Google Antigravity model quota)

**Right-click any clock (or hover and press ☰)** to choose which clocks are shown, and whether they sit side by side or stacked. Each clock keeps its own skin and colours.

<p align="center"><img src="docs/screenshot.png" width="420" alt="Claude Usage Clock widget showing 62% of the session and 54% of the week left"></p>

- **Outer ring: 5-hour session.** **Inner ring: weekly limit.**
- Lit segments show the allowance left (green → yellow → red as it runs low). Gray segments are used up.
- The **triangle** on each ring points at the % left and shows that number beside it.
- The glowing **white tick** shows where an even pace would put you, which is the % of the time window still remaining.
- The centre shows the countdown until each limit resets.
- Hover for details (pace, projected run-out time), refresh ↻, quit ✕, and two colour swatches to pick the session and weekly colours.
- **Skins:** swipe with two fingers (or scroll) over the widget, or use ‹ › on hover, to switch between Fuel gauge, Halo, Paper, Swiss, Dots, Moon, Hourglass, Candle, Enso and Mecha. Your pick is remembered.

## Requirements

- macOS
- [Node.js](https://nodejs.org)
- For each clock you turn on:
  - Claude: [Claude Code](https://claude.com/claude-code), logged in with a Claude subscription
  - Codex: the `codex` CLI, logged in with your ChatGPT account (set `CODEX_BIN` if it isn't on a standard path)
  - Antigravity: the Antigravity app, **running** (its quota is read from the app while it's open)

## Run

```sh
git clone https://github.com/Sivx/Claude-Usage-Clock.git
cd Claude-Usage-Clock
npm install
npm start
```

### Optional: a clickable app

To get a **Usage Clock** app you can open from Spotlight or keep in the Dock, run this from the project folder:

```sh
osacompile -o ~/Applications/"Usage Clock.app" \
  -e "do shell script \"open -a '$PWD/node_modules/electron/dist/Electron.app' --args '$PWD'\""
```

If you move the project folder, run it again.

## How it works

Every 5 minutes, each clock that's turned on is refreshed:

- **Claude:** reads the OAuth token Claude Code keeps in your keychain and asks Anthropic's usage endpoint. The token is only sent to Anthropic.
- **Codex:** starts `codex app-server` and asks it for your rate limits.
- **Antigravity:** finds Antigravity's local language server, then asks it (on 127.0.0.1 only) for your model quota. Quota is per model group (Gemini, Claude + GPT). The outer ring shows the lowest 5-hour quota and the inner ring the lowest weekly one. Hover to see each group.

Run `npm run check-usage` to print what each source returns, `npm test` for the parser tests, and `npm run test:ui` for an end-to-end check of the widget.

All three sources are undocumented and could stop working when their apps change. This project is not affiliated with Anthropic, OpenAI or Google.

## License

MIT

### Launch with Node

From this app folder, run:

```sh
node index.js
```

Run `npm install` first if dependencies are not installed. You can also launch it from anywhere using the full path to `index.js`.
