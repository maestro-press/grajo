---
title: Data Dashboard
description: Explore datasets, run read-only queries, and build dashboards — all from the Crow's Nest.
---

# Data Dashboard

The Data Dashboard is an add-on bundle that turns Crow into a lightweight data exploration platform. Browse a dataset's tables, run read-only SQL, and build dashboards that Crow renders as one page you open and refresh when you need it.

## Overview

Install the Data Dashboard bundle to get a new panel in the Crow's Nest with three tabs:

| Tab | Purpose |
|---|---|
| **Data** | Pick a dataset, see its tables and row counts, and run a read-only query behind the SQL toggle |
| **New dashboard** | Build a dashboard from a source, a table and a few blocks, then save it |
| **My dashboards** | Open, edit, refresh, approve or delete your dashboards |

## Getting Started

Install the bundle:

```
"Install the data dashboard"
```

Or via CLI:

```bash
crow bundle install data-dashboard
crow bundle start data-dashboard
```

The Data Dashboard panel appears in the Nest sidebar after installation.

## Data

The Data tab lists every database registered as a [data backend](./data-backends). Pick one with the **Dataset** menu.

The tab then shows the dataset's **Tables** with their row counts. Select a table name to run `SELECT * FROM … LIMIT 100` against it, or open **Show the SQL** and write your own statement.

A query is read-only, one statement, and stops after 10 seconds. The result table shows the first 100 rows. Three answers cover everything that can go wrong:

- the statement is refused (more than one statement, or anything that would change the data);
- the query took longer than 10 seconds and was stopped;
- the query could not run at all — check the table and column names.

```sql
SELECT county, COUNT(*) as filings
FROM tax_returns
WHERE year = 2025
GROUP BY county
ORDER BY filings DESC
LIMIT 20;
```

## New dashboard

A dashboard is a page built from one source and the blocks you place on it. It is never mailed and never scheduled: you open it and refresh it when you want the numbers.

1. Give the dashboard a **Dashboard name**.
2. Choose **Where the data comes from**: a dataset, a file in the project's workspace (CSV or JSON), a CSV file on the web, JSON from a web address, a news feed (RSS), or alerts from your mail.
3. For a dataset, pick its **Table** and **Columns**, add a filter if you need one, choose a **Sort by** column and the row limit. **Show the SQL** shows the statement your choices make.
4. Add blocks: **Add a chart** (bar, grouped bar, line, scatter or pie), **Add a table**, **Add a shaded map**, **Add text**. Use **Move up**, **Move down** and **Remove** to arrange them.
5. **Preview** saves a draft and shows the dashboard as it will look. **Save dashboard** writes it.

A dashboard can hold at most 40 charts and maps. Once the blocks are saved, the dashboard is a draft: it shows as **Waiting for your OK** on the **My dashboards** tab until you approve it.

## My dashboards

The My dashboards tab lists the dashboards you own, each with its status in words.

- **Open** opens the dashboard's newest rendered page.
- **Edit** reopens the builder on that dashboard; saving writes a new version.
- **Refresh now** runs the dashboard again and renders a new version.
- **Waiting for your OK** and **Approve and go live** take the dashboard live after a preview of the current version.
- **Delete** removes the dashboard and its saved versions, after asking.

## Safety Model

The Data Dashboard enforces strict safety boundaries:

- **Read-only** — Datasets are opened read-only: one statement per query (`SELECT`, `WITH`, `EXPLAIN`, `PRAGMA`, `VALUES`), and SQLite itself refuses any change. Crow does not write to datasets; `crow_data_write` is disabled. Load data with your own tools.
- **Path restrictions** — A dataset must live in the data folder's `datasets/` folder or a project's `databases/` folder. Crow's own databases (`crow.db`, `tasks.db`) are refused, including through symbolic or hard links.
- **Row, size and time caps** — At most 5,000 rows (8 MB) come back from a query, counted as rows are read, and a query is stopped after 10 seconds.
- **A saved dashboard reads only what you approved** — a dashboard's source, its query and the blocks that read it are part of what Crow seals when you approve it. Changing any of them means approving it again.

## Next Steps

- [Data Backends](./data-backends) — Register external databases
- [Data Sharing](./data-sharing) — Share databases with other Crow users
- [Data Dashboard Architecture](../architecture/data-dashboard) — Technical deep dive
- [Extending the Dashboard](../developers/data-dashboard) — Add chart types and exporters