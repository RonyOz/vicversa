import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { isMap, isSeq, parse, parseDocument, type Document } from "yaml";
import { formatIssues } from "./catalog.js";
import { Application, type TrackingEvent, type Upcoming } from "./schema.js";
import { fulfils, insertEvent, isTerminal, timeline } from "./tracking.js";

/** One event as a one-line flow map. Notes are JSON-quoted, which is valid YAML for any text. */
export function formatEvent(event: TrackingEvent): string {
  const note = event.note === undefined ? "" : `, note: ${JSON.stringify(event.note)}`;
  return `{ date: "${event.date}", stage: ${event.stage}${note} }`;
}

export function formatUpcoming(item: Upcoming): string {
  const parts = [`date: "${item.date}"`];
  if (item.time !== undefined) parts.push(`time: "${item.time}"`);
  parts.push(`kind: ${item.kind}`);
  if (item.stage !== undefined) parts.push(`stage: ${item.stage}`);
  if (item.note !== undefined) parts.push(`note: ${JSON.stringify(item.note)}`);
  return `{ ${parts.join(", ")} }`;
}

function open(text: string, file: string): { doc: Document.Parsed; app: Application } {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new Error(`${file}: ${doc.errors[0]!.message}`);
  const parsed = Application.safeParse(doc.toJS());
  if (!parsed.success) throw new Error(formatIssues(file, parsed.error));
  return { doc, app: parsed.data };
}

/** Start and end offsets of each entry's line in the `upcoming` block, newline included. */
function upcomingLines(text: string, doc: Document.Parsed, file: string): { start: number; end: number }[] {
  const node = doc.get("upcoming", true);
  if (node === undefined) return [];
  const problem = `${file}: upcoming must be a block list with one line per entry, like - { date: "…", kind: … }.`;
  if (!isSeq(node) || node.flow) throw new Error(problem);
  return node.items.map((item) => {
    if (!isMap(item) || !item.flow || !item.range) throw new Error(problem);
    const start = text.lastIndexOf("\n", item.range[0] - 1) + 1;
    if (!/^\s*-\s+$/.test(text.slice(start, item.range[0]))) throw new Error(problem);
    const newline = text.indexOf("\n", item.range[1]);
    return { start, end: newline === -1 ? text.length : newline + 1 };
  });
}

function checkUpcoming(text: string, expected: readonly Upcoming[], file: string): string {
  const check = Application.safeParse(parse(text));
  const lines = (items: readonly Upcoming[]) => items.map(formatUpcoming).join("\n");
  if (!check.success || lines(check.data.upcoming ?? []) !== lines(expected)) {
    throw new Error(`${file}: the edited file did not read back as expected; nothing was written.`);
  }
  return text;
}

/** Returns `text` with `item` scheduled, as one new line; the rest stays byte for byte. */
export function addUpcomingToText(text: string, item: Upcoming, today: string, file = "application"): string {
  const { doc, app } = open(text, file);
  const last = timeline(app)?.at(-1);
  if (!last) throw new Error(`${file} is not tracked. Record "applied" or "contacted" first.`);
  if (isTerminal(last.stage)) throw new Error(`This application is already closed: ${last.stage} on ${last.date}.`);
  if (item.date < today) throw new Error(`${item.date} already passed (today is ${today}). Record it as an event instead.`);
  const current = app.upcoming ?? [];
  if (current.some((u) => u.date === item.date && u.kind === item.kind && u.time === item.time)) {
    throw new Error(`That ${item.kind} on ${item.date} is already scheduled.`);
  }
  const lines = upcomingLines(text, doc, file);
  const ended = text.endsWith("\n") ? text : `${text}\n`;
  let next: string;
  if (lines.length > 0) {
    const { start, end } = lines.at(-1)!;
    const indent = /^\s*/.exec(text.slice(start))![0];
    const at = end === text.length ? ended.length : end;
    next = `${ended.slice(0, at)}${indent}- ${formatUpcoming(item)}\n${ended.slice(at)}`;
  } else {
    if (doc.has("upcoming")) throw new Error(`${file}: upcoming is empty; remove the key.`);
    next = `${ended}\nupcoming:\n  - ${formatUpcoming(item)}\n`;
  }
  return checkUpcoming(next, [...current, item], file);
}

/** Returns `text` without the entries that match; an empty block goes away with its key. */
export function removeUpcomingFromText(text: string, matches: (item: Upcoming) => boolean, file = "application"): string {
  const { doc, app } = open(text, file);
  const current = app.upcoming ?? [];
  const keep = current.filter((item) => !matches(item));
  if (keep.length === current.length) return text;
  const lines = upcomingLines(text, doc, file);
  let next = text;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (matches(current[i]!)) next = next.slice(0, lines[i]!.start) + next.slice(lines[i]!.end);
  }
  // The key, and the blank line that addUpcomingToText put before it.
  if (keep.length === 0) next = next.replace(/(^|\n)\n?upcoming:[^\n]*(\n|$)/, "$1");
  return checkUpcoming(next, keep, file);
}

const sameEvents = (a: readonly TrackingEvent[], b: readonly TrackingEvent[]) =>
  JSON.stringify(a.map((e) => [e.date, e.stage, e.note ?? null])) ===
  JSON.stringify(b.map((e) => [e.date, e.stage, e.note ?? null]));

/**
 * Returns `text` with `event` recorded. Never re-serializes the document:
 * yaml's toString() refolds `>-` notes and reflows lists in every existing
 * application. Instead the parsed node ranges give the offset where one new
 * line goes, and everything else stays byte for byte. Agenda entries the new
 * event fulfils go away with it, and all of them when it closes the process.
 */
export function addEventToText(
  text: string,
  event: TrackingEvent,
  today: string,
  file = "application",
): { text: string; events: TrackingEvent[] } {
  const { doc, app } = open(text, file);
  const current = timeline(app);
  if (current === null && event.stage !== "applied" && event.stage !== "contacted") {
    throw new Error(
      `${file} is a template (no tracking and no metadata.date_submitted). Record "applied" first, or "contacted" if the company wrote first.`,
    );
  }
  const { events, index } = insertEvent(current ?? [], event, today);

  let next: string;
  const node = doc.get("tracking", true);
  if (node === undefined) {
    // Also writes out the implicit "applied" from date_submitted, if there was one.
    const lines = events.map((e) => `  - ${formatEvent(e)}\n`).join("");
    next = `${text}${text.endsWith("\n") ? "" : "\n"}\ntracking:\n${lines}`;
  } else {
    if (!isSeq(node) || node.flow) {
      throw new Error(`${file}: tracking must be a block list ("- { ... }" per line) for cv track to edit it.`);
    }
    const items = node.items;
    if (!items.every((item) => isMap(item) && item.flow && item.range)) {
      throw new Error(`${file}: tracking entries must be one line each, like - { date: "…", stage: … }.`);
    }
    const anchor = items[Math.min(index, items.length - 1)] as { range: [number, number, number] };
    const lineStart = text.lastIndexOf("\n", anchor.range[0] - 1) + 1;
    const prefix = text.slice(lineStart, anchor.range[0]);
    if (!/^\s*-\s+$/.test(prefix)) {
      throw new Error(`${file}: tracking entries must be one line each, like - { date: "…", stage: … }.`);
    }
    const line = `${prefix}${formatEvent(event)}\n`;
    if (index < items.length) {
      next = text.slice(0, lineStart) + line + text.slice(lineStart);
    } else {
      const lineEnd = text.indexOf("\n", anchor.range[1]);
      next = lineEnd === -1 ? `${text}\n${line}` : text.slice(0, lineEnd + 1) + line + text.slice(lineEnd + 1);
    }
  }

  const check = Application.safeParse(parse(next));
  if (!check.success || !sameEvents(check.data.tracking ?? [], events)) {
    throw new Error(`${file}: the edited file did not read back as expected; nothing was written.`);
  }
  // Logging an older event late says nothing about what is still ahead.
  if (index === events.length - 1) {
    next = removeUpcomingFromText(next, (item) => isTerminal(event.stage) || fulfils(event, item), file);
  }
  return { text: next, events };
}

/**
 * Returns `text` without its last recorded event: the undo for a mistaken
 * `track` (e.g. reopening an application closed by error). Splices out one
 * line, like addEventToText splices one in. The first event stays.
 */
export function removeLastEventFromText(
  text: string,
  file = "application",
): { text: string; removed: TrackingEvent; events: TrackingEvent[] } {
  const { doc, app } = open(text, file);
  const current = app.tracking;
  const node = doc.get("tracking", true);
  if (!current || node === undefined) throw new Error(`${file}: nothing to undo, no events were recorded.`);
  if (current.length < 2) throw new Error(`${file}: only the "${current[0]!.stage}" event is left; nothing to undo.`);
  if (!isSeq(node) || node.flow || !node.items.every((item) => isMap(item) && item.flow && item.range)) {
    throw new Error(`${file}: tracking entries must be one line each, like - { date: "…", stage: … }.`);
  }

  const last = node.items.at(-1) as { range: [number, number, number] };
  const lineStart = text.lastIndexOf("\n", last.range[0] - 1) + 1;
  const lineEnd = text.indexOf("\n", last.range[1]);
  const next =
    lineEnd === -1 ? text.slice(0, Math.max(0, lineStart - 1)) : text.slice(0, lineStart) + text.slice(lineEnd + 1);

  const events = current.slice(0, -1);
  const check = Application.safeParse(parse(next));
  if (!check.success || !sameEvents(check.data.tracking ?? [], events)) {
    throw new Error(`${file}: the edited file did not read back as expected; nothing was written.`);
  }
  return { text: next, removed: current.at(-1)!, events };
}

export async function removeLastEvent(path: string): Promise<{ removed: TrackingEvent; events: TrackingEvent[] }> {
  const text = await readFile(path, "utf8");
  const result = removeLastEventFromText(text, basename(path));
  await writeFile(path, result.text);
  return { removed: result.removed, events: result.events };
}

export async function recordEvent(path: string, event: TrackingEvent, today: string): Promise<TrackingEvent[]> {
  const text = await readFile(path, "utf8");
  const result = addEventToText(text, event, today, basename(path));
  await writeFile(path, result.text);
  return result.events;
}

/** Applies one text edit to a file. */
export async function editFile(path: string, edit: (text: string, file: string) => string): Promise<void> {
  const text = await readFile(path, "utf8");
  const next = edit(text, basename(path));
  if (next !== text) await writeFile(path, next);
}
