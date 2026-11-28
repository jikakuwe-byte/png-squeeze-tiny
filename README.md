# png-squeeze-tiny

Lossless PNG re-encoder for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100 in USDC).

`main.ts` reads each 1280x720 RGBA screenshot from `/input/<id>/image.png` and writes a losslessly re-encoded PNG to `/output/<id>/image.png`: colour-type reduction (palette for flat shots with at most 256 colours, grey / grey+alpha for grey shots, RGB for opaque rich shots), per-row adaptive filter choice (best of the five PNG filters by sum of absolute filtered bytes, with a fixed-Paeth variant also tried and the smaller kept), and zlib level 9 with memLevel 9. Deterministic: two runs write identical bytes. Node built-ins only.

- Owner: jika-kuwe
- Repo: jikakuwe-byte/png-squeeze-tiny
- Referral code: 7ap5s6yb
- Bounty: https://make.fun/bounty/png-squeeze-01-run-20261127
