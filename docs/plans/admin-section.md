# Admin section (Settings → Admin)

Bulk tools for household **owners**, replacing the one-off scripts run during the
Drive import clean-up (December 2026). Every tool works the same way: **Check**
shows what it would change and changes nothing; **Apply** runs in small batches
from the browser (each request well under the 240-second limit), with a progress
bar. No new Azure services.

Owner-only on three layers: the Settings link is hidden for members, the page shows
a notice instead of the tools, and every server action re-checks
`getActiveHousehold().role === "owner"`. The household always comes from the
session, never from the browser.

## Phase 1 — built

| Tool | What it does |
|---|---|
| **Recipe health check** | Lists every recipe missing a dish photo, recipe page, ingredients, instructions, tags, meal type, cuisine or times, with filters and links to fix each. Changes nothing. |
| **Tidy images** | Keeps the chosen cover and the recipe page; deletes the other pages saved during import. Only published recipes with a cover. A file still used by any recipe, or by a running import, is never deleted. |
| **Fill missing details** | AI adds tags, meal types, cuisines and diet types — only where empty, never replacing what's there. |
| **Find duplicates** | Recipes with the same name, oldest marked "Original". Delete (confirmed) removes a copy for good, with its own photos and planner entries. |

**Auto-tidy on publish:** saving a review, publishing, or bulk-publishing a recipe
that has a cover runs the image tidy in the background (`after()`). Failure is
logged and never blocks the save; the admin button catches anything missed.
Trade-off accepted: after publishing, the cover can't be swapped to one of the
deleted nearby pages.

Code: `lib/admin/rules.ts` (pure, tested in `tests/unit/admin-rules.test.ts`),
`lib/admin/admin-service.ts`, `app/(app)/settings/admin/`.

## Phase 1b — Suggest covers

For recipes with no cover photo, AI (the same Foundry model as imports; about
0.16 cents per recipe measured) looks at the recipe's page and nearby pages,
matches the dish photo to the recipe's title and ingredients, and returns a box.
A free pixel step (`tightenToPhoto`) trims white page and text from the box, and
the crop is saved with the cover editor's own code (`recipeService.cropCover`),
named `cover-ai-*` so the review grid can list them. Review: Looks good / Adjust
(opens the crop tool) / Remove. Pages are left alone until publish, so Adjust can
still re-crop.

## Phase 1c — Scan images

The health check used to judge images by where they were stored, and older
imports kept the dish photo where the recipe page goes, so it was wrong both
ways (122 "no cover", most of which had one). Now each image is labelled by what
it shows — dish photo, ingredients, method, and whether the photo matches the
recipe — in `recipes.image_labels` (migration `20261213150000`). Labels come
from: Admin → Scan images (one AI call per image, ~0.06 cents); free for crops
made in the app (`cover-crop-*`, `cover-ai-*`); and automatically after import
(the tag-recipe step, in `after()`). The health check shows four groups
(photo + page / photo only / page only / neither); a recipe typed in or from a
website needs no page. Suggest covers only takes scanned recipes with no photo.

Lesson: asking the model for a list covering several images sometimes returned an
empty list; one image per call with a flat answer is reliable.

## Phase 2 — next

- **Import clean-up:** "Fix stuck imports now" (the stuck-job sweep in
  `functions/src/functions/timers.ts` runs only daily at 17:00 UTC), plus Retry
  and Clear failed in one place.
- **Tidy tags:** the `scripts/normalize-recipe-tags.ts` dry-run/apply as a button
  (reuses `lib/recipes/normalize`).
- **Storage:** image count and size; remove page files no recipe uses (whole
  import folders of skipped or failed jobs).

## Phase 3 — later

- **Fix images from Drive:** for recipes the health check flags, re-open the
  matching Drive file and let the owner pick the photo and recipe page.
