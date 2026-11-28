# SELF-SCORE — png-squeeze-01-run-20261127 (10 Prompt Nemesis, mode ④)

Entry: `main.ts` (462 lines, written fresh in this session, no copy of
kit code), `README.md`, `LICENSE` (MIT). Practice set, kit scorer:

- Score **705,538 / 1,000,000** (i001 718,370; i002 705,539; i003 675,101;
  i004 696,318; i005 742,215; i006 690,732; i007 701,871; i008 714,158),
  passed 1, answered 8/8, exact on every pixel (checker-verified).
- House baseline fixed-paeth on the same practice set: 420,399.
  Scale compressor: 666,667 by definition. Brute-force screen at
  level 6 alone: ~672,000. So this entry beats the baseline by
  ~285,000 points on practice.
- Run time ~14 s locally for 8 images (limit 60 s); two runs
  byte-identical (SHA256 verified per instance).

## 10 Prompt review (mode ③ — three opposing views)

1. "Level-9 zlib is not zopfli; oxipng scores ~790k, you score ~705k,
   so top 10 is unlikely." True on the ceiling, but the field cannot
   install oxipng at runtime either (JS/TS only, nothing installed);
   most entrants face the same zlib ceiling, and 705k is far above
   the 420k baseline, so a paid place (top 50) is plausible.
2. "Brute force per row is slow on the grader's 1 CPU." Measured
   13.8 s locally; even at 2× slower it is ~28 s, under the 60 s
   wall, and the work is fixed by image size, never by the clock,
   so both graded runs write identical bytes.
3. "A variant with brute force for every form scored 705,448 —
   slightly worse." Tested and rejected; v1 (brute only for
   bpp ≤ 2, plus extra palette order 'first') stays the winner.

## Self-score /100

- Akurasi 25/25 — lossless, exact on every pixel of all 8 practice
  instances, checker-verified; no claim beyond what the scorer says.
- Kepraktisan 24/25 — 14 s vs 60 s limit, repo ~21 KB vs 1 MiB
  limit, Node 22 built-ins only, deterministic. Minus 1: runtime
  margin on a slower grader CPU is estimated, not measured.
- Keunikan 23/25 — own screen (three palette orders incl. first-seen,
  pairs + brute heuristics, level-9 multi-strategy final) beyond the
  scale compressor's screen. Minus 2: the approach follows the kit's
  published screen idea; the deflate itself is stock zlib.
- Kemudahan pemahaman 24/25 — one file, commented in plain language,
  README states the method and the measured practice score.
- **Total: 96/100.**

## Submission

- Competition: png-squeeze-01-run-20261127, $100, fee $0,
  deadline 2026-11-29T05:00:00Z (29 Nov 12:00 WIB).
- Live check 28 Nov 19:07 WIB: 14 open competitions, this one
  can_submit true, quota 10/day left, hard limit 40, entries_made 0,
  submissionCount 8,714.
- Chosen over black-friday-deal-finder ($250, needs browser +
  real-deal verification + screenshots, deadline 07:42 WIB) and
  turkey-run-game ($250, needs browser playtest + screenshots):
  png-squeeze is pure deterministic code, no browser, fits our
  Pillow/Node skill and the transcript gate (code written fresh
  in-session, session after the competition opened 27 Nov 05:00 UTC).
