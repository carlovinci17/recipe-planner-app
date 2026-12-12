-- Import pages kept next to a recipe's own page, for picking a cover.
--
-- In a meal-plan PDF the photo of a dish is usually on a different page from
-- its recipe text, often the page before. The cleanup step used to delete every
-- import page except the recipe's own (`cover_image_path`), so the photo was
-- gone. It now also keeps up to two pages either side, listed here (in the
-- `recipe-uploads` container, `<household_id>/...` paths like every blob). The
-- cover editor offers them to crop a cover from; they never show in the gallery.
--
-- Additive, with a default: existing rows get an empty list. RLS on `recipes`
-- already covers the new column.

alter table public.recipes
  add column import_page_paths text[] not null default '{}';
