# png-squeeze-01

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/junyisolri-eng/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/junyisolri-eng/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer for the
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty: `main.ts` reads every screenshot in `/input/<id>/image.png` and writes
the same image, losslessly, in as few bytes as it can to
`/output/<id>/image.png`.

## How it works

Per instance:

1. **Decode** the input PNG to RGBA.
2. **Pick a colour form**: palette (≤256 colours, tried in count, luminance
   and greedy nearest-neighbour orderings), grey, RGB, grey+alpha or RGBA,
   plus a tRNS transparent-key form when every transparent pixel shares one
   colour that no opaque pixel uses. For each form, several per-row filter
   choices are tried (fixed filter 0, fixed filter 4, min-absolute-sum, and a
   brute per-row choice scored by a small zlib level-4 trial with the
   preceding 32 KiB as dictionary). The winner is picked by a zlib level-6
   trial.
3. **Encode** the winner's filtered bytes with an optimal-parse DEFLATE
   (zopfli-style): hash-chain match finding with two candidates per position
   (longest overall, longest within distance 512) plus structural distances
   (the per-pixel run distance and row-stride multiples, for the vertical
   repetition screenshots have), then a shortest-path DP, first with fixed
   costs, then with dynamic Huffman costs from the first pass. The token
   stream is emitted with adaptive block splitting (a split only where it
   saves bits), each block fixed or dynamic Huffman, whichever is smaller.
   A zlib level-9 encode of the same bytes is kept as a fallback and the
   smaller of the two ships.

Deterministic: no clock, no randomness, no environment-dependent order.
Node 22 standard library only.

## Local run

```
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Practice-set score: **744,269** (zlib-9-only pipeline: 705,347; zopfli-15
reference on the same filtered data: 789,902), in ~34 s for all 8 instances
(limit 60 s). All 8 practice outputs verified lossless with the kit's own
checker decoder.
