# png-squeeze-01-run-20261127
[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/chillboy67/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/chillboy67/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze 1280×720 RGBA screenshots into the smallest lossless PNG. One Node program answers all 8 instances of a set in a single run.

## How it works

- Decodes each input PNG to RGBA, analyses it (opaque? grey? distinct colours, at most 256), and enumerates the lossless forms: palette by count / by luminance, grey, grey+alpha, RGB, RGBA, with a tRNS key when one transparent value exists.
- Screens the forms with zlib level 6 (fixed filters, minimum-sum and fewest-pairs per row), then brute-force per-row filter choice on the winning form only.
- Compresses the winning filtered data with a from-scratch optimal-parsing deflate: hash-chain match finding with structural distances, Pareto-frontier matches, dynamic-programming parse, length-limited Huffman, dynamic blocks. The hash-chain depth adapts to the image — pictures with at most 256 colours are highly repetitive, so a deep chain (1024) pays; others use 256.
- Keeps the optimal deflate's zlib stream unless plain zlib level 6 is smaller. Writes IHDR / PLTE / tRNS / IDAT / IEND only.

Practice set (kit): **756,326** — all 8 instances answered, every pixel exact, 44.9 s of the 60 s wall. The scale compressor scores 666,667; the house baseline (fixed-paeth) about 420,000.

## Run it

```sh
node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png` (or `$MAKEFUN_INPUT_DIR` / `$MAKEFUN_OUTPUT_DIR` when set, for local runs).

Verify on the practice set with the kit's grader:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

<sub>Entered on [make.fun](https://make.fun/?ref=fh4v5mx9&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
