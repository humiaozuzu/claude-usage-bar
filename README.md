# usage-bar

A Claude Code mod that keeps your plan usage in view: a bar above the prompt shows how much of your limits is left and how full the context window is, so you never get surprised by a rate limit or an auto-compact.

## What it shows

- **5h / 7d** — percent left in your 5-hour and weekly plan windows, green → amber (half used) → red (four fifths used). Hover the pill to see when each window resets.
- **Fable** — percent left in the Fable weekly window, when your account has one.
- **ctx** — percent of the context window used, measured against your auto-compact window when one is set.
- **Prompt cache** — minutes until the prompt cache goes cold, or "cold" once it has.
- **Cost and speed** — the session's estimated cost and the last response's output tokens per second.
- **Model dot** — a dot in the footer tinted by the current model family (Opus, Fable).

The desktop app draws these as colored pills; the terminal shows the same figures as text.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install usage-bar --marketplace humiaozuzu/claude-usage-bar
```

Answer `y` to add the marketplace, then pick a scope (user scope loads it in every session).

From a shell:

```bash
claude plugin install usage-bar --marketplace humiaozuzu/claude-usage-bar
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins** → **Add marketplace** with `humiaozuzu/claude-usage-bar`, then **Add plugin**.

## Notes

- Plan windows come from your session's own usage readings, so they appear after the first response of a new account session (later sessions reuse the last reading).
- The Fable window is read from Anthropic's account usage endpoint (`api.anthropic.com`) through Claude Code's own login, at most once every five minutes across sessions. It needs a claude.ai login; with an API key it is simply hidden. The endpoint is not a documented API and may change; when it fails, the Fable figure disappears and everything else keeps working.

## License

MIT
