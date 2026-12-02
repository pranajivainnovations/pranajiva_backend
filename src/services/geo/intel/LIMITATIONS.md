# GEO intelligence — known limitations (rules-v2 / opps-v2)

Recorded 3 Dec 2026, after validating against the 50 stored baseline answers (OpenAI 1 Dec, Gemini
2 Dec) and confirming production matched local validation exactly (53 tasks, same rule keys and
targets). Each item says what goes wrong, a real example, and the likely fix. Nothing here is paid or
automatic; all of it is input to rules-v3 / opps-v3.

## How accurate it is today

| Measure (50 baseline answers) | v1 | v2 |
|---|---|---|
| Discovery precision (names that are real entities, cleanly) | 52% | 98% |
| Discovery clean recall (of 82 real entities in the answers) | 55% | 99% |
| Page match correct (20 non-branded questions) | 8/20 | 19/20 |
| Utility / policy pages chosen as targets | 2 | 0 |

Caveat: v2 was tuned on these same answers and the gold labels are one reviewer's. Treat the
numbers as optimistic until re-measured on a fresh benchmark run (Sprint 3). Gold labels and the
evaluation scripts were kept outside the repo; re-create them as a fixture before rules-v3.

## Discovery (entities.ts)

1. **Ambiguous "&" names.** "Bleu & Marine Bretania" (one French brand) is split into "Bleu" and
   "Marine Bretania"; "Neev & Earthy Sapo" (two brands) is split correctly. Syntax cannot tell them
   apart. Fix: check the joined name against cited hosts / a brand directory before splitting.
2. **Suggested kind is often unknown (24 of 85 names).** Heading-style answers describe a brand with
   attribute labels ("The Vibe: …") that carry no kind cue. Fix: read the whole section under the
   heading, not just its first line; use cited host types.
3. **Services read as brands.** Clinics and retreats whose websites carry their name (Travancore
   Ayurveda, Atmabodh, The Ayurveda Health) become competitor-brand authority tasks. Each asks a person
   to confirm; fix with the service cues above plus a "service" source label.
4. **Systems of medicine and generic words** are a hand-kept list (Siddha, Unani, product types, attribute
   words). New answer styles will need additions. Fix: keep a reviewed rejection list (rejected names
   already persist per site) and grow the lists from it.
5. **Prose discovery is shape-based.** Only "brands such as …", "try …", "X offers …" are read. Names in
   other sentence shapes are missed; any capitalised phrase is not accepted on purpose (precision first).
6. **Answers in other layouts** (tables, nested numbering deeper than one level, Markdown links inside
   bold) are untested; the baseline had none.

## Page matching (opportunities.ts)

7. **Metadata only.** Pages are scored on address, title and description — not body text. PJ-12
   ("products under ₹500") finds no page although /shop answers it. Fix (Sprint 3): index page body text
   and prices from the catalogue.
8. **Synonyms are hand-written** (shampoo ↔ hair cleanse, bath ↔ snan …). New questions will need more.
9. **Page type comes from the URL pattern.** A new site section needs a rule in `pageType()`.

## Opportunities

10. **Authority is still 28 tasks** (17 brands, 6 websites, 1 community, 4 grouped lists). Most brand
    tasks rest on two answers. Fix: weight by recommendation strength and rank, and merge brands that
    appear only in one question.
11. **Website → brand matching is by name** (`brandForHost`): a hint, labelled "competitor" until a person
    sets the label. Unverified.
12. **Gemini citations are redirect links**; their pages are identified by host and title only.
13. **Small sample.** One run per engine, one answer per question. Differences between engines on a single
    answer are hypotheses, not findings. Sprint 3's repeated measurement addresses this.
14. **Claims are not yet checked** on production: they need an approved fact snapshot (32 facts awaiting
    review on 3 Dec 2026).

## Not limitations — deliberate

- Nothing discovered is approved automatically; nothing is published; no paid extraction runs unless
  enabled and confirmed per extraction (off on production).
- API baseline and consumer-app captures are separate cohorts and never combined.
- Earlier analyses and superseded task versions are kept (geo.analyses, geo.review_log).
