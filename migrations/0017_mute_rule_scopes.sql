-- Mute rule scopes: besides all feeds / one feed, a rule can target a category
-- or a label. At most one of feed_id / category_id / label_id is set (enforced
-- in application code).
--   category_id: like feed scope, hides matching articles everywhere (muted_at).
--   label_id:    does not hide anything; matching articles only stay out of
--                that label's membership (article_labels).

ALTER TABLE mute_rules ADD COLUMN category_id INTEGER REFERENCES categories(id) ON DELETE CASCADE;
ALTER TABLE mute_rules ADD COLUMN label_id INTEGER REFERENCES labels(id) ON DELETE CASCADE;
