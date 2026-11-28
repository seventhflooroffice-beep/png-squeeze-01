[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/seventhflooroffice-beep/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/seventhflooroffice-beep/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze

A lossless PNG recompressor for the make.fun bounty
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
("Squeeze screenshots into the smallest PNG"). `main.ts` (Node 22, builtins
only) reads each 1280×720 RGBA screenshot under `/input/<id>/` and writes the
same image to `/output/<id>/image.png` in as few bytes as it can — every pixel,
including a fully transparent pixel's colour, decodes exactly as it was.

For each image it screens the representations that can hold the image exactly —
palette (colour type 3, transparent entries first so tRNS stays short), grey
(0), grey+alpha (4), RGB (2) and RGBA (6), with a tRNS key instead of an alpha
channel where a single transparent value makes that exact — against per-image
filter choices (fixed filters, per-row minimum-sum, per-row fewest-byte-pairs,
and a brute-force per-row choice for grey data) and zlib level 9 strategies,
and writes the smallest result. Every choice is a pure function of the image
bytes, so two runs write byte-identical outputs.
