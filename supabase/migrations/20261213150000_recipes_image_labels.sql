-- What each of a recipe's images actually shows, keyed by image path.
--
-- The health check used to judge images by where they were stored: a photo in
-- `image_paths` was "the dish photo" and `cover_image_path` was "the recipe
-- page". Older imports stored the dish photo in `cover_image_path`, so the
-- check called them wrong both ways. Admin → Scan images now has the AI look at
-- each image once and record what's in it:
--
--   { "<path>": { "photo": true, "ingredients": false, "method": false,
--                 "matches": "yes" | "no" | "unsure" } }
--
-- Paths no longer on the recipe are ignored when read. Additive, with a default:
-- existing rows start unscanned. RLS on `recipes` already covers the column.

alter table public.recipes
  add column image_labels jsonb not null default '{}';
