-- 007 · Morning and weekly reports (docs/11-reports.md).
CREATE TABLE reports (
  id            serial PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('daily', 'weekly')),
  date          date NOT NULL,                 -- the London morning it's for
  created_at    timestamptz NOT NULL DEFAULT now(),
  headline      text NOT NULL,
  highlights    text[] NOT NULL DEFAULT '{}',
  attention     text[] NOT NULL DEFAULT '{}',
  tip           text,
  digest        jsonb NOT NULL,                -- the facts it was written from
  model         text,                          -- NULL: written by the dashboard itself (no AI)
  input_tokens  int,
  output_tokens int,
  UNIQUE (kind, date)
);
