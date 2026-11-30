-- Mute rules: hide articles whose title contains given words.
-- muted_at marks articles hidden by a rule. Evaluation happens in application
-- code (Unicode-aware matching), so SQL only stores the flag.
-- Muted articles stay in the base table: URL dedup, direct links and
-- retention purge keep seeing them, list and count queries do not.

CREATE TABLE IF NOT EXISTS mute_rules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern     TEXT NOT NULL,
  whole_word  INTEGER NOT NULL DEFAULT 1,
  feed_id     INTEGER REFERENCES feeds(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE articles ADD COLUMN muted_at TEXT;

-- unpurged_articles: everything that is not soft-deleted, muted or not.
-- Used for opening an article by direct link.
CREATE VIEW IF NOT EXISTS unpurged_articles AS
SELECT * FROM articles WHERE purged_at IS NULL;

-- active_articles: what lists, counts and search show. Now also excludes muted rows.
DROP VIEW IF EXISTS active_articles;
CREATE VIEW active_articles AS
SELECT * FROM articles WHERE purged_at IS NULL AND muted_at IS NULL;

-- Partial indexes: re-created with the extra predicate so queries through
-- active_articles can still use them (a partial index is only usable when the
-- query WHERE implies the index WHERE). Muted rows are excluded from the
-- index, which also keeps them smaller.
DROP INDEX IF EXISTS idx_articles_active_published;
DROP INDEX IF EXISTS idx_articles_active_feed_published;
DROP INDEX IF EXISTS idx_articles_active_category_published;
DROP INDEX IF EXISTS idx_articles_active_seen_at;
DROP INDEX IF EXISTS idx_articles_active_feed_seen;
DROP INDEX IF EXISTS idx_articles_active_score_published;

CREATE INDEX idx_articles_active_published ON articles(published_at DESC) WHERE purged_at IS NULL AND muted_at IS NULL;
CREATE INDEX idx_articles_active_feed_published ON articles(feed_id, published_at DESC) WHERE purged_at IS NULL AND muted_at IS NULL;
CREATE INDEX idx_articles_active_category_published ON articles(category_id, published_at DESC) WHERE purged_at IS NULL AND muted_at IS NULL;
CREATE INDEX idx_articles_active_seen_at ON articles(seen_at) WHERE purged_at IS NULL AND muted_at IS NULL;
CREATE INDEX idx_articles_active_feed_seen ON articles(feed_id, seen_at) WHERE purged_at IS NULL AND muted_at IS NULL;
CREATE INDEX idx_articles_active_score_published ON articles(score DESC, published_at DESC) WHERE purged_at IS NULL AND muted_at IS NULL;

-- Covering indexes: muted_at must be a trailing column so the planner can
-- still answer active_articles queries without touching the base table.
DROP INDEX IF EXISTS idx_articles_seen_published;
CREATE INDEX idx_articles_seen_published ON articles(seen_at, published_at DESC, purged_at, muted_at);

DROP INDEX IF EXISTS idx_articles_feed_counts;
CREATE INDEX idx_articles_feed_counts ON articles(feed_id, seen_at, published_at, fetched_at, purged_at, muted_at);

-- Covering index for plain COUNT(*) FROM active_articles. Supersedes idx_articles_purged_at (prefix).
DROP INDEX IF EXISTS idx_articles_purged_at;
CREATE INDEX idx_articles_purged_muted ON articles(purged_at, muted_at);

-- Muted lookup (re-evaluation, muted counts)
CREATE INDEX IF NOT EXISTS idx_articles_muted_at ON articles(muted_at) WHERE muted_at IS NOT NULL;

ANALYZE;
