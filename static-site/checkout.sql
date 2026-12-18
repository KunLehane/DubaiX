CREATE TABLE IF NOT EXISTS dx_checkout (
  id TEXT NOT NULL, part INTEGER NOT NULL, body BLOB, mime TEXT, reference TEXT,
  created INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY(id,part)
);
