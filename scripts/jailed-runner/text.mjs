/**
 * Text helpers shared by the jailed runner: control-character stripping for
 * anything that comes back from a jailed run, and the clip/excerpt/cap rules
 * that keep a result or a finding small.
 *
 * A jailed interpreter prints whatever its script (and the model that wrote it)
 * chose to print, so nothing from a run reaches a file, a result or a log line
 * without passing stripControl first.
 */
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-_]/g;
// Every other control character except tab and newline (\r rewrites a line on a terminal).
const CTRL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** `text` with ANSI sequences and every other control character removed. */
export function stripControl(text) {
  return String(text ?? "").replace(ANSI_RE, "").replace(CTRL_RE, "");
}

/** One line, escaped: what a finding or a log line needs. */
export function oneLine(text) {
  return stripControl(text).replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/** A capped, one-line excerpt of a source line. */
export function excerpt(line, max = 160) {
  const s = oneLine(line);
  return s.length > max ? `${s.slice(0, Math.max(0, max - 3))}...` : s;
}

/** A capped value for a message placeholder (never multi-line, never unbounded). */
export function clip(value, max = 120) {
  if (value === undefined || value === null) return "";
  return excerpt(value, max);
}

/** The LAST `max` characters of a control-stripped text (a log tail). */
export function capTail(text, max) {
  const s = stripControl(text);
  return s.length > max ? s.slice(s.length - max) : s;
}

/** A human size for a refusal sentence: 30 GB, 512 MB, 16384 MB. */
export function formatBytes(bytes) {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 bytes";
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) { n /= 1024; unit += 1; }
  const rounded = unit === 0 ? String(Math.round(n)) : String(Math.round(n * 10) / 10).replace(/\.0$/, "");
  return `${rounded} ${units[unit]}`;
}