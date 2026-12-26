import {
  COMPANY_STAGES, IsoDate, STAGES, TERMINAL_STAGES, trackingProblem,
  type Application, type Stage, type TrackingEvent, type Upcoming,
} from "./schema.js";

const DAY_MS = 86_400_000;

/** Today where the user is. `toISOString()` is UTC: a day ahead every evening in UTC-5. */
export function localToday(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function utc(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  return Date.UTC(year!, month! - 1, day!);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((utc(to) - utc(from)) / DAY_MS);
}

export function isTerminal(stage: Stage): boolean {
  return TERMINAL_STAGES.includes(stage);
}

export function parseStage(value: string): Stage {
  if ((STAGES as readonly string[]).includes(value)) return value as Stage;
  throw new Error(`Unknown stage "${value}". Valid stages: ${STAGES.join(", ")}`);
}

/**
 * The events that count for tracking. Applications sent before tracking
 * existed only have `date_submitted`, which stands for one "applied" event.
 * With neither, the file is a template or an unsent draft: `null`.
 */
export function timeline(app: Application): TrackingEvent[] | null {
  if (app.tracking) return app.tracking;
  const submitted = app.metadata.date_submitted;
  if (submitted === undefined) return null;
  if (!IsoDate.safeParse(submitted).success) {
    throw new Error(`metadata.date_submitted "${submitted}" is not "YYYY-MM-DD"`);
  }
  return [{ date: submitted, stage: "applied" }];
}

/** The company started this process, so it is not one of the applications sent. */
export function isInbound(events: readonly TrackingEvent[]): boolean {
  return events[0]?.stage === "contacted";
}

const byDate = (a: Upcoming, b: Upcoming) =>
  a.date.localeCompare(b.date) || (a.time ?? "").localeCompare(b.time ?? "");

/** The whole agenda in date order, past dates included. */
export function agenda(app: Application): Upcoming[] {
  return [...(app.upcoming ?? [])].sort(byDate);
}

/**
 * Whether recording `event` makes `item` old news. A meeting needs its own
 * day and stage; a deadline is met by doing the thing early. An expected reply
 * only goes away with an offer or a close: an interview may be exactly what the
 * reply was promised after.
 */
export function fulfils(event: TrackingEvent, item: Upcoming): boolean {
  if (item.kind === "reply") return event.stage === "offer";
  if (item.kind === "deadline") return item.stage === event.stage && event.date <= item.date;
  return item.date === event.date && COMPANY_STAGES.includes(event.stage) && (item.stage ?? event.stage) === event.stage;
}

/** Silence counts from the last event or the last scheduled date, whichever is later. */
function quietSince(events: readonly TrackingEvent[], upcoming: readonly Upcoming[]): string {
  return [events.at(-1)!.date, ...upcoming.map((item) => item.date)].reduce((a, b) => (a > b ? a : b));
}

export type State = "active" | "stale" | "closed";

export interface TrackSummary {
  name: string;
  company?: string;
  role?: string;
  state: State;
  /** Stage of the last event, skipping interactions: they are contact, not progress. */
  stage: Stage;
  counts: Partial<Record<Stage, number>>;
  lastDate: string;
  daysSince: number;
  /** The company made the first contact. */
  inbound: boolean;
  /** Nearest date from today on, if any. */
  next: Upcoming | null;
}

export function summarize(name: string, app: Application, today: string, staleDays: number): TrackSummary | null {
  const events = timeline(app);
  if (!events) return null;
  const last = events.at(-1)!;
  const counts: Partial<Record<Stage, number>> = {};
  for (const event of events) counts[event.stage] = (counts[event.stage] ?? 0) + 1;
  const daysSince = daysBetween(last.date, today);
  const upcoming = agenda(app);
  const state: State = isTerminal(last.stage) ? "closed" : daysBetween(quietSince(events, upcoming), today) >= staleDays ? "stale" : "active";
  const stage = events.findLast((event) => event.stage !== "interaction")?.stage ?? last.stage;
  return {
    name, company: app.metadata.company, role: app.metadata.role,
    state, stage, counts, lastDate: last.date, daysSince,
    inbound: isInbound(events),
    next: isTerminal(last.stage) ? null : upcoming.find((item) => item.date >= today) ?? null,
  };
}

/**
 * Adds an event where its date puts it, not only at the end: logging late
 * ("the test was on Tuesday") is the normal case. Ties go after existing
 * events of the same date, except "contacted", which opens the process.
 * `index` is where the event landed.
 */
export function insertEvent(
  events: readonly TrackingEvent[],
  event: TrackingEvent,
  today: string,
): { events: TrackingEvent[]; index: number } {
  if (!IsoDate.safeParse(event.date).success) throw new Error(`Date "${event.date}" is not "YYYY-MM-DD"`);
  if (event.date > today) {
    throw new Error(`${event.date} is in the future (today is ${today}). Only events that already happened are recorded.`);
  }
  const last = events.at(-1);
  if (last && isTerminal(last.stage) && event.date >= last.date && event.stage !== "reopened") {
    throw new Error(`This application is already closed: ${last.stage} on ${last.date}.`);
  }
  let index = events.length;
  while (index > 0 && events[index - 1]!.date > event.date) index--;
  if (event.stage === "contacted" && events[0]?.date === event.date) index = 0;
  const next = [...events.slice(0, index), event, ...events.slice(index)];
  const problem = trackingProblem(next);
  if (problem) throw new Error(`Cannot record ${event.stage} on ${event.date}: ${problem}.`);
  return { events: next, index };
}

/** Monday of the week containing `date`. */
export function weekStart(date: string): string {
  const time = utc(date);
  const sinceMonday = (new Date(time).getUTCDay() + 6) % 7;
  return new Date(time - sinceMonday * DAY_MS).toISOString().slice(0, 10);
}

export interface Pace {
  /** Oldest first; the last one is the current, possibly partial, week. */
  weeks: { start: string; count: number }[];
  average: number;
}

/** Applications sent per week over the last `weeks` weeks, empty weeks included. Inbound ones do not count. */
export function pace(timelines: readonly (readonly TrackingEvent[])[], today: string, weeks: number): Pace {
  const current = utc(weekStart(today));
  const starts = Array.from({ length: weeks }, (_, i) =>
    new Date(current - (weeks - 1 - i) * 7 * DAY_MS).toISOString().slice(0, 10),
  );
  const counts = new Map(starts.map((start) => [start, 0]));
  for (const events of timelines) {
    if (isInbound(events)) continue;
    for (const event of events) {
      if (event.stage !== "applied") continue;
      const start = weekStart(event.date);
      const count = counts.get(start);
      if (count !== undefined) counts.set(start, count + 1);
    }
  }
  const list = starts.map((start) => ({ start, count: counts.get(start) ?? 0 }));
  const total = list.reduce((sum, week) => sum + week.count, 0);
  return { weeks: list, average: weeks > 0 ? total / weeks : 0 };
}

export type Reach = "assessment" | "interview" | "offer" | "hired";
/** How far a process got, in order. */
export const REACH: readonly Reach[] = ["assessment", "interview", "offer", "hired"];
export type Outcome = "ongoing" | "rejected" | "withdrawn" | "hired";

export interface Funnel {
  /** Applications the candidate sent. Inbound processes are only in `inbound`. */
  total: number;
  /** Only "applied", younger than the stale threshold: not a result yet. */
  waiting: number;
  /** Only "applied", at or past the threshold. */
  silent: number;
  /** The candidate withdrew before the company answered. */
  withdrawnSilent: number;
  /** The company's only answer was "rejected". */
  rejectedDirect: number;
  /** By furthest stage reached, then by how it ended. */
  advanced: Record<Reach, Record<Outcome, number>>;
  advancedTotal: number;
  /** rejectedDirect + advancedTotal */
  responded: number;
  /** total - waiting: applications old enough to judge. */
  resolved: number;
  /** Processes the company started. They are born answered, so they would inflate the response rate. */
  inbound: { total: number } & Record<Outcome, number>;
}

/**
 * Sorts every application into exactly one bucket, so waiting, silence,
 * rejection and progress are never blurred into one "it didn't work".
 * `agendas` lines up with `timelines` by index.
 */
export function funnel(
  timelines: readonly (readonly TrackingEvent[])[],
  today: string,
  staleDays: number,
  agendas: readonly (readonly Upcoming[])[] = [],
): Funnel {
  const outcomes = (): Record<Outcome, number> => ({ ongoing: 0, rejected: 0, withdrawn: 0, hired: 0 });
  const result: Funnel = {
    total: 0, waiting: 0, silent: 0, withdrawnSilent: 0, rejectedDirect: 0,
    advanced: { assessment: outcomes(), interview: outcomes(), offer: outcomes(), hired: outcomes() },
    advancedTotal: 0, responded: 0, resolved: 0,
    inbound: { total: 0, ...outcomes() },
  };

  for (const [i, events] of timelines.entries()) {
    const last = events.at(-1);
    if (!last) continue;
    const outcome: Outcome =
      last.stage === "hired" || last.stage === "rejected" || last.stage === "withdrawn" ? last.stage : "ongoing";
    if (isInbound(events)) {
      result.inbound.total++;
      result.inbound[outcome]++;
      continue;
    }
    result.total++;
    // Reach counts over the whole history; a rejection only while it is not reopened.
    const furthest = Math.max(-1, ...events.map((event) => REACH.indexOf(event.stage as Reach)));

    if (furthest === -1) {
      const current = events.slice(events.findLastIndex((event) => event.stage === "reopened") + 1);
      if (current.some((event) => COMPANY_STAGES.includes(event.stage))) result.rejectedDirect++;
      else if (last.stage === "withdrawn") result.withdrawnSilent++;
      else if (daysBetween(quietSince(events, agendas[i] ?? []), today) >= staleDays) result.silent++;
      else result.waiting++;
      continue;
    }
    result.advanced[REACH[furthest]!][outcome]++;
    result.advancedTotal++;
  }

  result.responded = result.rejectedDirect + result.advancedTotal;
  result.resolved = result.total - result.waiting;
  return result;
}
