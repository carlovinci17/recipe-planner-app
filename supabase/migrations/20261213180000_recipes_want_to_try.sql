-- "Want to try": recipes the household wants to cook but hasn't put on a day
-- yet. They show in their own list on the planner page. Separate from
-- favourites on purpose: a recipe to try isn't a proven favourite.
--
-- Additive, with a default: every existing recipe starts off the list. RLS on
-- `recipes` already covers the column.

alter table public.recipes
  add column want_to_try boolean not null default false;

create index recipes_want_to_try_idx
  on public.recipes (household_id)
  where want_to_try;
