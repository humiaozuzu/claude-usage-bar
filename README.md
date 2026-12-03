# usage-bar

A Claude Code mod that keeps your plan usage in view: a bar above the prompt shows how much of your limits is left and how full the context window is, so you never get surprised by a rate limit or an auto-compact.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.png">
  <img alt="The usage bar above the Claude Code prompt: 5h 70%, 7d 90% and Fable 60% left at the left; context 25%, prompt cache warm for 47m, $4.3 and 85 tok/s at the right" src="assets/hero-light.png">
</picture>

## What it shows

The bar has two groups. At the left, your **account**: what is left of your plan, shared by every session. At the right, **this session**: its context, prompt cache, cost and speed.

**Account**

- **5h / 7d** — percent left in your 5-hour and weekly plan windows, green → amber (half used) → red (four fifths used). Hover the pill to see when each window resets.
- **Fable** — percent left in the Fable weekly window, when your account has one.
- **Org** — on Enterprise and other plans with no 5h / 7d windows: percent left of the monthly usage-credit cap and the amounts spent (`Org 54% $457/$1k`), or the amount spent with "no cap". Hover for exact amounts and when it resets. A Claude gateway's spend limit shows here too, as a percentage.

**This session**

- **ctx** — percent of the context window used, measured against your auto-compact window when one is set. Hover for the token counts.
- **Prompt cache** — minutes until the prompt cache goes cold, or "cold" once it has.
- **Cost and speed** — the session's estimated cost and the last response's output tokens per second.

Plus a **model dot** in the footer, tinted by the current model family (Opus, Fable).

The desktop app draws each group as one colored pill; the terminal shows the same figures as text.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/states-dark.png">
  <img alt="Four states of the bar: hovering the account pill shows reset times, hovering the session pill shows context tokens, an Enterprise account shows Org 54.3% $457/$1k, and a nearly used-up plan shows red and amber figures with a cold cache" src="assets/states-light.png">
</picture>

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
- The Org figure comes from the same request, under `extra_usage`. Its amounts are read as cents, and the reset defaults to the first of next month (UTC). Some seats with per-member limits are reported to get no amounts; Org is then hidden.

## License

MIT
