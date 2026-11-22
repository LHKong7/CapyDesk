# CapySpark brand assets

CapySpark is a calm caramel capybara with small half-lidded eyes, tiny nostrils,
a slight smile, a low bean-shaped body and two curved golden spark tufts.
The accepted [concept sheet](capyspark-concept.png) is the reference for future variants.

<img src="../../public/brand/capyspark-mascot.png" alt="CapySpark waving a small front paw" width="384" />

## Assets

| File | Size | Use |
| --- | --- | --- |
| [Avatar PNG](../../public/brand/capyspark-avatar.png) | 1254 × 1254 | Agent lists, chat headers and profile settings |
| [Mascot PNG](../../public/brand/capyspark-mascot.png) | 1536 × 1024 | Welcome screens, documentation and illustrations |
| [Wordmark PNG](../../public/brand/capyspark-wordmark.png) | 2172 × 724 | Horizontal brand lockup on light backgrounds |
| [ASCII text](../../public/brand/capyspark-ascii.txt) | 45 columns × 20 lines | Plain-text terminals and documentation |

All three PNG assets have transparent alpha backgrounds. Preserve their aspect
ratios and leave space around the spark tufts. Use the avatar at small sizes;
the full-body silhouette is intended for larger illustrations. The wordmark's
dark cocoa lettering is intended for light backgrounds.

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

The PNGs were generated from the accepted concept using the built-in `image_gen`
tool. The exact [generation prompts](capyspark-prompts.json) are saved alongside
the concept. The ASCII version is a hand-drawn interpretation of the same mascot.

Keep the glasses-free face, small nose, relaxed expression, curved double spark
and low capybara proportions consistent when making additional assets.
