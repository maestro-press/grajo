---
name: board
description: Work the project board — cards and tracker items, plans, results, decision cards and daily briefings
triggers:
  - board
  - card
  - kanban
  - tracker
  - ask me to decide
tools:
  - board_list_boards
  - board_list_items
  - board_get_item
  - board_create_item
  - board_update_item
  - board_move_item
  - board_archive_item
  - board_unarchive_item
  - board_get_plan
  - board_save_plan
  - board_approve_plan
  - board_report_result
  - board_decide_result
  - board_ask_decision
  - board_notify_decisions
  - board_store_briefing
  - board_list_briefings
  - board_get_briefing
  - board_briefing_snapshot
  - board_offer_card
---

# The board

The board holds **cards** (the project cards board) and **tracker items** (any board named by `board_id` or `slug`). The same tools work on both; an id is enough to read or change either kind.

## Reading
- `board_list_boards` — every board with counts per status.
- `board_list_items` — cards, or a tracker's items with `board_id`/`slug`. Filter by `status`, `tag`, `search`, `project_id`. Archived items are left out unless `include_archived`.
- `board_get_item` — one item with its current plan, latest results and last changes. Read it before you change an item.
- `board_briefing_snapshot` — counts by status, due within 7 days, results waiting for review.

## Changing
- `board_create_item` needs only `title`. `parent_id` makes a subtask in the parent's project. `assigned_bot` gives a new card to an enabled bot.
- `board_update_item` edits fields; `board_move_item` changes status. Use only the statuses the board already has.
- `board_archive_item` hides an item (`board_unarchive_item` brings it back). A locked card cannot be archived.

## Plans and results
- `board_get_plan` / `board_save_plan` — read the plan, or save a new draft version (markdown).
- `board_approve_plan` approves a draft version. Approve only when the owner said so in this chat (`via: "chat"`).
- `board_report_result` is how you say a card's work is done: `outcome` success, failure or partial, with `summary_md`. Say what happened, including what failed; never report success you did not check. It is refused on an archived or finished item.
- `board_decide_result` approves or rejects a recorded result, only on the owner's word. It never moves the card.

## Asking the owner to decide
- `board_ask_decision` makes a decision card with 2 to 4 options: the recommended one first, each with its consequence. The owner answers on the dashboard; no tool answers it.
- Ask several in one batch, then call `board_notify_decisions` once at the end. It sends at most one push per batch.
- In a Perch chat, `board_offer_card` offers the owner a card with an Accept button. It makes no card by itself.

## Briefings
`board_store_briefing` saves one briefing per date (a second save that day replaces it). `board_get_briefing` / `board_list_briefings` read them back.

## When a tool refuses
Tell the owner what was refused and the next step the refusal names. Do not retry the same call with other arguments to get around it. Caps (a full batch, the daily push limit, waiting offers) clear by themselves; say when.
