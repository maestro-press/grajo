/**
 * The Reports list and report page styles (Crow Recurring Reports, task 9b). Every rule is scoped under
 * body.shell (both pages only render in the new shell). Phone first (390 px): one column, full-width rows,
 * every target at least 44 px, and no fixed width above 360 px; from wider screens the column is capped
 * so lines stay readable. Colours and radii are the --crow-* tokens.
 *
 * NOTE: never write a literal closing style tag inside a comment here.
 */

export function projectReportsCss() {
  return `<style>
  body.shell .rp { min-width: 0; max-width: 46rem; display: flex; flex-direction: column; gap: 16px; }
  body.shell .rp-back { margin: 0; }
  body.shell .rp-project {
    display: inline-flex; align-items: center; gap: 6px; min-height: 44px; max-width: 100%;
    font-size: 0.85rem; color: var(--crow-text-secondary); text-decoration: none; overflow-wrap: anywhere;
  }
  body.shell .rp-project:hover { color: var(--crow-accent); text-decoration: underline; }
  body.shell .rp-head { display: flex; align-items: center; gap: 12px; min-width: 0; flex-wrap: wrap; }
  body.shell .rp-title { margin: 0; font-size: 1.25rem; font-weight: 600; color: var(--crow-text-primary); overflow-wrap: anywhere; }
  body.shell .rp-next { margin: 0; color: var(--crow-text-secondary); overflow-wrap: anywhere; }
  body.shell .rp-section { min-width: 0; display: flex; flex-direction: column; gap: 8px; }
  body.shell .rp-label {
    margin: 0; font-size: 0.75rem; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase;
    color: var(--crow-text-secondary);
  }
  body.shell .rp-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  body.shell .rp-row {
    display: flex; align-items: flex-start; gap: 12px; min-width: 0; min-height: 44px;
    padding: 12px; box-sizing: border-box;
    border: 1px solid var(--crow-border); border-radius: var(--crow-radius-card, 12px);
    background: var(--crow-bg-surface); color: var(--crow-text-primary);
  }
  body.shell .rp-row-text { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  body.shell .rp-name { font-weight: 600; color: var(--crow-text-primary); overflow-wrap: anywhere; }
  body.shell .rp-name:hover { color: var(--crow-accent); text-decoration: underline; }
  body.shell .rp-reason { font-size: 0.85rem; color: var(--crow-text-secondary); overflow-wrap: anywhere; }
  body.shell .rp-meta { font-size: 0.85rem; color: var(--crow-text-secondary); overflow-wrap: anywhere; }
  body.shell .rp-when { font-size: 0.85rem; color: var(--crow-text-secondary); overflow-wrap: anywhere; }
  body.shell .rp-chip {
    flex: none; display: inline-block; padding: 4px 8px; border-radius: var(--crow-radius-pill, 999px);
    font-size: 0.75rem; font-weight: 600; max-width: 8rem; text-align: center; overflow-wrap: anywhere;
    background: var(--crow-bg-elevated); color: var(--crow-text-secondary);
  }
  body.shell .rp-chip--live, body.shell .rp-chip--ok, body.shell .rp-chip--approved {
    background: color-mix(in srgb, var(--crow-success) 16%, transparent); color: var(--crow-success);
  }
  body.shell .rp-chip--paused, body.shell .rp-chip--late, body.shell .rp-chip--proposed, body.shell .rp-chip--queued {
    background: color-mix(in srgb, var(--crow-warning) 16%, transparent); color: var(--crow-warning);
  }
  body.shell .rp-chip--failed, body.shell .rp-chip--refused, body.shell .rp-chip--revoked {
    background: color-mix(in srgb, var(--crow-error) 16%, transparent); color: var(--crow-error);
  }
  body.shell .rp-actions { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; align-items: center; }
  body.shell .rp-btn {
    display: inline-flex; align-items: center; justify-content: center; min-height: 44px; min-width: 44px;
    padding: 0 14px; box-sizing: border-box;
    border: 1px solid var(--crow-border); border-radius: var(--crow-radius-pill, 999px);
    background: var(--crow-bg-elevated); color: var(--crow-text-primary);
    font: inherit; font-weight: 600; text-decoration: none; cursor: pointer;
  }
  body.shell .rp-btn:hover { border-color: var(--crow-accent); color: var(--crow-accent); }
  body.shell .rp-btn[disabled] { opacity: 0.6; cursor: progress; }
  body.shell .rp-btn:focus-visible, body.shell .rp-project:focus-visible, body.shell .rp-input:focus-visible,
  body.shell .rp-name:focus-visible { outline: 2px solid var(--crow-accent); outline-offset: 2px; }
  body.shell .rp-empty { margin: 0; color: var(--crow-text-secondary); }
  body.shell .rp-banner {
    display: flex; flex-direction: column; align-items: flex-start; gap: 10px; padding: 12px 14px;
    border: 1px solid var(--crow-warning); border-radius: var(--crow-radius-card, 12px);
    background: color-mix(in srgb, var(--crow-warning) 10%, transparent);
  }
  body.shell .rp-banner-text { margin: 0; overflow-wrap: anywhere; }
  body.shell .rp-sender { margin: 0; font-size: 0.85rem; color: var(--crow-text-secondary); overflow-wrap: anywhere; }
  body.shell .rp-form { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  body.shell .rp-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; font-size: 0.8rem; color: var(--crow-text-secondary); }
  body.shell .rp-input {
    width: 100%; min-height: 44px; padding: 10px 12px; box-sizing: border-box;
    border: 1px solid var(--crow-border); border-radius: var(--crow-radius-control, 10px);
    background: var(--crow-bg-elevated); color: var(--crow-text-primary); font: inherit;
  }
  /* The comment window's number box stands inside its sentence, so it is as wide as a number. */
  body.shell .rp-input--inline {
    display: inline-block; width: 5rem; min-height: 36px; padding: 4px 8px; vertical-align: middle;
  }
  /* The settings form stacks its six fields at every width (the schedule form's one row is for two). */
  body.shell .rp-form[data-rp-settings] { flex-direction: column; }
  /* The schedule picker stacks too: a repeat menu, the days, the day of the month, the time and the zone
     are one column of labelled fields at every width (the phone-first rule). */
  body.shell .rp-form[data-rp-schedule] { flex-direction: column; align-items: stretch; }
  body.shell .rp-form[data-rp-schedule] .rp-field { flex: none; }
  body.shell .rp-days { border: 0; margin: 0; padding: 0; }
  body.shell .rp-days legend { padding: 0; }
  body.shell .rp-day { display: inline-flex; align-items: center; gap: 6px; min-height: 44px; margin-right: 12px; }
  body.shell .rp-advanced > summary { list-style: none; cursor: pointer; width: fit-content; }
  body.shell .rp-advanced > summary::-webkit-details-marker { display: none; }
  body.shell .rp-advanced[open] > summary { margin-bottom: 10px; }
  body.shell .rp-advanced > .rp-field + .rp-field { margin-top: 10px; }
  /* A row the picker does not need is hidden; the .rp-field display rule above would otherwise win. */
  body.shell .rp [hidden] { display: none !important; }
  /* What a preview says (an empty one may go live, a failed one says why): a bordered note, never colour
     alone — the words carry it. */
  body.shell .rp-note {
    display: flex; flex-direction: column; align-items: flex-start; gap: 8px; padding: 12px 14px;
    border: 1px solid var(--crow-border); border-radius: var(--crow-radius-card, 12px);
    background: var(--crow-bg-surface); color: var(--crow-text-primary); font-size: 0.9rem;
  }
  body.shell .rp-note--error { border-color: var(--crow-error); }
  body.shell .rp-note .rp-line { margin: 0; overflow-wrap: anywhere; }
  body.shell .rp-next-runs { flex-direction: column; }
  body.shell .rp-next-run { font-size: 0.85rem; color: var(--crow-text-secondary); overflow-wrap: anywhere; }
  body.shell .rp-btn--danger { border-color: var(--crow-error); color: var(--crow-error); }
  body.shell .rp-btn--danger:hover { border-color: var(--crow-error); color: var(--crow-error); }
  /* A state word where a button would be (a live report says "Pause it first"): not pressable. */
  body.shell .rp-btn--idle { opacity: 0.75; cursor: default; }
  body.shell .rp-need-schedule { font-weight: 600; text-decoration: underline; }
  body.shell .rp-setting { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
  body.shell .rp-setting-label { color: var(--crow-text-secondary); }
  body.shell .rp-setting-value { font-weight: 600; overflow-wrap: anywhere; }
  body.shell .rp-recipient, body.shell .rp-step, body.shell .rp-host, body.shell .rp-block, body.shell .rp-run {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; padding: 10px 12px;
    box-sizing: border-box;
    border: 1px solid var(--crow-border); border-radius: var(--crow-radius-card, 12px);
    background: var(--crow-bg-surface);
  }
  body.shell .rp-recipient-address, body.shell .rp-host-name, body.shell .rp-step-key, body.shell .rp-block-id {
    min-width: 0; overflow-wrap: anywhere;
  }
  body.shell .rp-block { flex-direction: column; align-items: flex-start; }
  body.shell .rp-block-type { font-weight: 600; }
  body.shell .rp-settings { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; font-size: 0.85rem; color: var(--crow-text-secondary); }
  body.shell .rp-settings li { overflow-wrap: anywhere; }
  body.shell .rp-setting-key { font-weight: 600; }
  body.shell .rp-run { flex-direction: column; align-items: flex-start; }
  body.shell .rp-run-main { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
  body.shell .rp-trigger { font-size: 0.85rem; color: var(--crow-text-secondary); }
  body.shell .rp-version { font-size: 0.85rem; font-weight: 600; color: var(--crow-accent); }
  body.shell .rp-version--expired { font-weight: 400; color: var(--crow-text-secondary); }
  body.shell .rp-run-error { margin: 0; font-size: 0.85rem; color: var(--crow-error); overflow-wrap: anywhere; }
  body.shell .rp-run-meta { display: flex; flex-wrap: wrap; gap: 8px; }
  body.shell .rp-sends { font-size: 0.85rem; color: var(--crow-text-secondary); }
  body.shell .rp-status { margin: 0; font-size: 0.85rem; color: var(--crow-text-secondary); }
  body.shell .rp-status--error { color: var(--crow-error); }
  body.shell .rp-status:empty { display: none; }
  body.shell .rp-new > summary { list-style: none; cursor: pointer; width: fit-content; }
  body.shell .rp-new > summary::-webkit-details-marker { display: none; }
  /* The builder: one column of block cards, a group heading each, and its controls. A card's fields are
     closed until Edit (the client opens them), so a phone reads the recipe as a short list first. */
  body.shell .rp-b-group { gap: 6px; }
  body.shell .rp-b-group > .rp-label { margin-top: 4px; }
  body.shell .rp-b-cards { gap: 10px; }
  body.shell .rp-b-card { align-items: stretch; }
  body.shell .rp-b-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; min-width: 0; }
  body.shell .rp-b-fields { display: flex; flex-direction: column; gap: 10px; width: 100%; min-width: 0; }
  body.shell .rp-b-entries { gap: 6px; }
  body.shell .rp-b-entry { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
  body.shell .rp-b-entry .rp-input { flex: 1 1 10rem; min-width: 0; }
  body.shell .rp-btn--small { min-height: 36px; padding: 0 10px; font-size: 0.85rem; }
  body.shell .rp-b-add { min-width: 0; }
  body.shell .rp-b-add > summary { list-style: none; cursor: pointer; width: fit-content; }
  body.shell .rp-b-add > summary::-webkit-details-marker { display: none; }
  body.shell .rp-b-add[open] > summary { margin-bottom: 8px; }
  body.shell .rp-b-change { gap: 6px; }
  body.shell .rp-b-change-label { font-weight: 600; overflow-wrap: anywhere; }
  body.shell .rp-b-change-word { font-size: 0.85rem; color: var(--crow-text-secondary); }
  body.shell .rp-b-side { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  /* A status is an icon, a word and its place on the page — never colour alone. */
  body.shell .rp-b-state { display: inline-flex; align-items: center; gap: 6px; }
  body.shell .rp-b-icon { font-weight: 700; }
  body.shell .rp-b-advanced { min-width: 0; }
  body.shell .rp-form.rp-new-form { margin-top: 10px; flex-direction: column; align-items: stretch; }
  body.shell .rp-textarea { min-height: 10rem; resize: vertical; font-family: monospace; }
  body.shell .rp-errors { margin: 0; padding-left: 1.2rem; color: var(--crow-error); font-size: 0.85rem; }
  body.shell .rp-errors:empty { display: none; }
  /* The page draws its own header (the project, the title, the status): the layout's title stays for
     screen readers only (visually hidden, never display:none). */
  body.shell:has([data-rp]) .content-header h2 {
    position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
    overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; border: 0;
  }
  @media (min-width: 640px) {
    body.shell .rp-form { flex-direction: row; align-items: flex-end; }
    body.shell .rp-field { flex: 1 1 auto; }
  }
</style>`;
}