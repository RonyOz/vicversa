import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  CATALOG_PARTS, DEFAULT_STALE_DAYS, DEFAULT_WEEKS,
  getApplication, getCatalog, getStatus, listApplications, renderApplication, resolveUpcoming, scheduleUpcoming, trackEvent,
  undoLastEvent, UPCOMING_ACTIONS, validateApplications,
} from "./ops.js";
import { LANGUAGES, STAGES, UPCOMING_KINDS, UPCOMING_STAGES } from "./schema.js";
import { formatAgenda, formatFunnel, formatPace, formatTable, formatTimeline } from "./tracking-report.js";
import { localToday } from "./tracking.js";

// Output schemas: what a client can rely on. Deep catalog/application data stays
// loosely typed on purpose; its contract is the Zod schema in src/schema.ts.

const Stage = z.enum(STAGES);
const State = z.enum(["active", "stale", "closed"]);
const IsoDay = z.string().describe('"YYYY-MM-DD"');

const TrackingEvent = z.object({ date: IsoDay, stage: Stage, note: z.string().optional() });

const Upcoming = z.object({
  date: IsoDay,
  time: z.string().optional().describe('"HH:MM", 24 hours, the user\'s local time'),
  kind: z.enum(UPCOMING_KINDS),
  stage: z.enum(UPCOMING_STAGES).optional(),
  note: z.string().optional(),
});

const TrackSummary = z.object({
  name: z.string(),
  company: z.string().optional(),
  role: z.string().optional(),
  state: State,
  stage: Stage,
  counts: z.record(z.string(), z.number()),
  lastDate: IsoDay,
  daysSince: z.number(),
  inbound: z.boolean().describe("the company made the first contact"),
  next: Upcoming.nullable().describe("nearest scheduled date from today on"),
});

const Cut = z.object({
  kind: z.enum(["summary", "bullet", "item"]),
  id: z.string(),
  detail: z.string(),
  saves: z.number().describe("points of height freed"),
  enough: z.boolean().describe("this cut alone makes it fit"),
});

const Assessment = z.object({
  ok: z.boolean(),
  fits: z.boolean(),
  used: z.number(),
  available: z.number(),
  overflow: z.number().describe("points over one page; negative means room left"),
  spare: z.number(),
  spareLines: z.number(),
  overflowLines: z.number(),
  sections: z.array(z.object({ id: z.string(), height: z.number() })),
  cuts: z.array(Cut).describe("cheapest first; empty when it fits"),
  smallestCut: Cut.nullable(),
  skillOverflows: z.array(z.object({ label: z.string(), overflow: z.number() })),
  warnings: z.array(z.string()),
});

const Outcomes = z.object({ ongoing: z.number(), rejected: z.number(), withdrawn: z.number(), hired: z.number() });

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** Expected failures (bad name, future date, closed process…) come back as tool errors the agent can act on. */
async function run<T extends Record<string, unknown>>(
  work: () => Promise<{ data: T; text: string }>,
): Promise<CallToolResult> {
  try {
    const { data, text } = await work();
    return { content: [{ type: "text", text }], structuredContent: data };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!(error instanceof Error)) console.error(error);
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "vicversa", version: "0.3.0" },
    {
      instructions:
        "vicversa: one YAML catalog of professional data, many one-page CVs, plus a tracker for job " +
        "applications. Use list_applications to find an application by company or role before acting on " +
        "it; when several match, ask the user which one. `track` records only events that already happened; " +
        "future dates go to `schedule`, an optional, purely informative agenda: never press the user to settle " +
        "a date that passed. When reporting status, always give the funnel with its denominators and never call waiting or silence " +
        "a rejection.",
    },
  );

  server.registerTool(
    "list_applications",
    {
      title: "List applications",
      description:
        "Every CV application with company, role, language and tracking state. `query` filters by name, " +
        "company or role (case-insensitive). Templates and unsent drafts have tracked=false.",
      inputSchema: { query: z.string().optional() },
      outputSchema: {
        applications: z.array(
          z.object({
            name: z.string(),
            company: z.string().nullable(),
            role: z.string().nullable(),
            language: z.enum(LANGUAGES),
            tracked: z.boolean(),
            state: State.nullable(),
            stage: Stage.nullable(),
            daysSince: z.number().nullable(),
          }),
        ),
      },
      annotations: READ_ONLY,
    },
    ({ query }) =>
      run(async () => {
        const applications = await listApplications({ query, today: localToday() });
        const lines = applications.map(
          (a) => `${a.name}  ${a.company ?? ""} — ${a.role ?? ""}  ${a.tracked ? `${a.state} · ${a.stage} · ${a.daysSince}d` : "not tracked"}`,
        );
        return { data: { applications }, text: lines.join("\n") || "No application matches." };
      }),
  );

  server.registerTool(
    "get_application",
    {
      title: "Get application",
      description:
        "One application parsed (metadata, content selections, tracking), its effective timeline and state, " +
        "and the file path to edit it.",
      inputSchema: { name: z.string().describe("file name without .yaml, e.g. 2026-10-globex-desarrollador-fullstack") },
      outputSchema: {
        name: z.string(),
        path: z.string(),
        application: z.record(z.string(), z.unknown()),
        timeline: z.array(TrackingEvent).nullable(),
        upcoming: z.array(Upcoming).describe("agenda in date order; past dates are unconfirmed"),
        summary: TrackSummary.nullable(),
      },
      annotations: READ_ONLY,
    },
    ({ name }) =>
      run(async () => {
        const today = localToday();
        const result = await getApplication(name, { today });
        const text =
          result.timeline && result.summary
            ? formatTimeline(result.summary, result.timeline, result.upcoming, today)
            : `${result.name} is a template or unsent draft: not tracked.`;
        return { data: { ...result }, text: `${text}\n\n${result.path}` };
      }),
  );

  server.registerTool(
    "get_catalog",
    {
      title: "Get catalog",
      description:
        "The source-of-truth CV catalog, by parts. It is large (~100 KB): ask only for the parts you need. " +
        "With `language`, every bilingual text is reduced to that language.",
      inputSchema: {
        parts: z.array(z.enum(CATALOG_PARTS)).min(1),
        language: z.enum(LANGUAGES).optional(),
      },
      outputSchema: { catalog: z.record(z.string(), z.unknown()) },
      annotations: READ_ONLY,
    },
    ({ parts, language }) =>
      run(async () => {
        const catalog = await getCatalog(parts, language);
        return { data: { catalog }, text: JSON.stringify(catalog) };
      }),
  );

  server.registerTool(
    "get_status",
    {
      title: "Application status",
      description:
        "Dates ahead, weekly application pace, the response funnel (waiting / no response / responded, with " +
        "denominators) and every tracked application by state. `funnel.inbound` counts, apart, the processes " +
        "the company started: never add them to the response rate.",
      inputSchema: {
        stale_days: z.number().int().min(1).optional().describe(`default ${DEFAULT_STALE_DAYS}`),
        weeks: z.number().int().min(1).optional().describe(`default ${DEFAULT_WEEKS}`),
      },
      outputSchema: {
        today: IsoDay,
        staleDays: z.number(),
        pace: z.object({
          weeks: z.array(z.object({ start: IsoDay, count: z.number() })),
          average: z.number(),
        }),
        funnel: z.object({
          total: z.number(),
          waiting: z.number(),
          silent: z.number(),
          withdrawnSilent: z.number(),
          rejectedDirect: z.number(),
          advanced: z.object({ assessment: Outcomes, interview: Outcomes, offer: Outcomes, hired: Outcomes }),
          advancedTotal: z.number(),
          responded: z.number(),
          resolved: z.number(),
          inbound: Outcomes.extend({ total: z.number() }),
        }),
        upcoming: z.array(Upcoming.extend({ name: z.string(), company: z.string().nullable(), role: z.string().nullable() })),
        applications: z.array(TrackSummary),
      },
      annotations: READ_ONLY,
    },
    ({ stale_days, weeks }) =>
      run(async () => {
        const status = await getStatus({ today: localToday(), staleDays: stale_days, weeks });
        const text = [
          formatAgenda(status.upcoming),
          formatPace(status.pace),
          formatFunnel(status.funnel, status.staleDays),
          formatTable(status.applications),
        ].join("\n\n");
        return { data: { ...status }, text };
      }),
  );

  server.registerTool(
    "validate",
    {
      title: "Validate one-page fit",
      description:
        "Lays out each CV in Chromium and checks it fits on one page. Without `names`, checks all. When one " +
        "does not fit, `cuts` prices every way out, cheapest first. Use after editing an application YAML.",
      inputSchema: { names: z.array(z.string()).optional() },
      outputSchema: {
        results: z.array(
          z.object({
            name: z.string(),
            ok: z.boolean(),
            error: z.string().optional(),
            report: z.string().optional(),
            assessment: Assessment.optional(),
          }),
        ),
      },
      annotations: READ_ONLY,
    },
    ({ names }) =>
      run(async () => {
        const results = await validateApplications(names);
        const failures = results.filter((r) => !r.ok).length;
        const text = [
          ...results.map((r) => r.report ?? `✗ ${r.name}\n  ${r.error}`),
          failures === 0 ? `${results.length} fit on one page.` : `${failures} of ${results.length} need attention.`,
        ].join("\n\n");
        return { data: { results }, text };
      }),
  );

  server.registerTool(
    "render",
    {
      title: "Render PDF",
      description:
        "Builds the one-page PDF into out/. If it does not fit, nothing is written (written=false) unless " +
        "`force` is set. `html` also writes the HTML next to it for debugging.",
      inputSchema: {
        name: z.string(),
        force: z.boolean().optional(),
        html: z.boolean().optional(),
      },
      outputSchema: {
        name: z.string(),
        ok: z.boolean(),
        written: z.boolean(),
        pdfPath: z.string().optional(),
        htmlPath: z.string().optional(),
        report: z.string(),
        assessment: Assessment,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ name, force, html }) =>
      run(async () => {
        const result = await renderApplication(name, { force, html });
        const tail = result.written ? `\n\n${result.pdfPath}` : "\n\nNo PDF written. Fix the above, or pass force.";
        return { data: { ...result }, text: `${result.report}${tail}` };
      }),
  );

  server.registerTool(
    "track",
    {
      title: "Record application event",
      description:
        "Records something that already happened in an application's process. Stages: contacted (only as " +
        "the first event: the company started it, e.g. through a university or a fair), applied, assessment " +
        "(any test), interview (any interview), offer, hired, rejected, withdrawn (candidate withdrew or " +
        "declined), interaction (any other contact from either side: a postponed interview, a follow-up; not a " +
        "stage of the funnel), reopened (only right after rejected/withdrawn/hired, when the same process comes " +
        "back; the closing event stays). Date defaults to today and cannot be in the future; late events are " +
        "inserted in date order. The latest event also clears the scheduled dates it fulfils, and a closing " +
        "one clears them all.",
      inputSchema: {
        name: z.string(),
        stage: Stage,
        date: IsoDay.optional(),
        note: z.string().optional().describe('one short line, e.g. "RH", "técnica con líder"'),
      },
      outputSchema: {
        name: z.string(),
        event: TrackingEvent,
        events: z.array(TrackingEvent),
        summary: TrackSummary.nullable(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ name, stage, date, note }) =>
      run(async () => {
        const result = await trackEvent(name, { stage, date, note }, localToday());
        const text =
          `✓ ${result.name}: ${result.event.stage} on ${result.event.date} ` +
          `(${result.events.length} events, now ${result.summary?.state ?? "untracked"})`;
        return { data: { ...result }, text };
      }),
  );

  server.registerTool(
    "undo_last_event",
    {
      title: "Undo last application event",
      description:
        "Removes the most recently recorded event of an application: reopens one closed by mistake, or " +
        "fixes a wrong stage/date (undo, then track again). The first applied event is never removed. " +
        "Confirm with the user which event will be removed before calling.",
      inputSchema: { name: z.string() },
      outputSchema: {
        name: z.string(),
        removed: TrackingEvent,
        events: z.array(TrackingEvent),
        summary: TrackSummary.nullable(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    ({ name }) =>
      run(async () => {
        const result = await undoLastEvent(name, localToday());
        const text =
          `✓ ${result.name}: removed ${result.removed.stage} on ${result.removed.date} ` +
          `(${result.events.length} events, now ${result.summary?.state ?? "untracked"})`;
        return { data: { ...result }, text };
      }),
  );

  const AgendaOutput = {
    name: z.string(),
    item: Upcoming,
    upcoming: z.array(Upcoming),
    summary: TrackSummary.nullable(),
  };

  server.registerTool(
    "schedule",
    {
      title: "Schedule a date",
      description:
        "Adds a date ahead to an open process: appointment (an interview or a live test), deadline (last day " +
        "to do something) or reply (when an answer was promised). It never enters the history until it happens. " +
        "`stage` is the event it would become.",
      inputSchema: {
        name: z.string(),
        date: IsoDay,
        time: Upcoming.shape.time,
        kind: z.enum(UPCOMING_KINDS).optional().describe("default appointment"),
        stage: z.enum(UPCOMING_STAGES).optional(),
        note: z.string().optional().describe('one short line, e.g. "técnica, Teams, 60 min"'),
      },
      outputSchema: AgendaOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ name, ...options }) =>
      run(async () => {
        const result = await scheduleUpcoming(name, options, localToday());
        const { item } = result;
        return { data: { ...result }, text: `✓ ${result.name}: ${item.kind} on ${item.date}${item.time ? ` at ${item.time}` : ""}` };
      }),
  );

  server.registerTool(
    "resolve_upcoming",
    {
      title: "Settle a scheduled date",
      description:
        "Settles one scheduled date, found by its day (add kind or time if several share it): happened (records " +
        "the event), move (needs `to`; the time is dropped unless `to_time` is given) or cancel (removes it).",
      inputSchema: {
        name: z.string(),
        date: IsoDay,
        action: z.enum(UPCOMING_ACTIONS),
        to: IsoDay.optional(),
        to_time: Upcoming.shape.time,
        kind: z.enum(UPCOMING_KINDS).optional(),
        time: Upcoming.shape.time,
      },
      outputSchema: { ...AgendaOutput, event: TrackingEvent.nullable() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    ({ name, to_time, ...options }) =>
      run(async () => {
        const result = await resolveUpcoming(name, { ...options, toTime: to_time }, localToday());
        const what = result.event
          ? `recorded ${result.event.stage} on ${result.event.date}`
          : options.action === "move" ? `moved to ${options.to}` : `cancelled ${result.item.kind} on ${result.item.date}`;
        return { data: { ...result }, text: `✓ ${result.name}: ${what}` };
      }),
  );

  return server;
}
