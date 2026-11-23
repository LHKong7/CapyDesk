# CapyDesk brand assets

The [project cover](../../public/brand/capydesk-cover-flame.jpg) shows the flame-topped capybara at its keyboard. The [square app icon](../../public/brand/capydesk-icon-flame.png) appears on the login page and supplies the browser favicon.

## CapySpark mascot

CapySpark has smooth apricot-orange skin, half-lidded eyes, tiny nostrils and a
slight smile. A single orange flame with a golden center sits between the ears.

<img src="../../public/brand/capyspark-mascot-flame.png" alt="Flame-topped CapySpark waving a small front paw" width="192" />

## Assets

| File | Size | Use |
| --- | --- | --- |
| [Avatar PNG](../../public/brand/capydesk-icon-flame.png) | 1254 × 1254 | Agent lists, chat headers and profile settings |
| [Mascot PNG](../../public/brand/capyspark-mascot-flame.png) | 192 × 128 in the chat | New chat welcome screen |
| [Wordmark PNG](../../public/brand/capyspark-wordmark.png) | 2172 × 724 | Horizontal brand lockup on light backgrounds |
| [ASCII text](../../public/brand/capyspark-ascii.txt) | 45 columns × 20 lines | Plain-text terminals and documentation |

The avatar has a dark teal background. The full-body illustration uses transparency
so the mascot can sit directly on the chat background.

Assets are served from `/brand/` in the app. `AgentAvatar` uses the mascot when an
agent has no custom emoji, while retaining that agent's color ring. The avatar
settings offer “使用 CapySpark” to restore the default. The chat welcome screen
uses the full-body mascot.

## ASCII

Display the plain 7-bit ASCII version without additional dependencies:

```sh
cat public/brand/capyspark-ascii.txt
```

The text contains no ANSI escapes or Unicode drawing characters. Use a monospaced
font and preserve spaces and line breaks.

## Source

The [flame edition prompts](capydesk-prompts.json) describe the current artwork.
The [original concept sheet](capyspark-concept.png) and its
[generation prompts](capyspark-prompts.json) document the earlier twin-tuft design
used in the wordmark and ASCII art.
