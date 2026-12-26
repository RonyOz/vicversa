import assert from "node:assert/strict";
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getDashboard, getStatus, resolveUpcoming, scheduleUpcoming, trackEvent } from "../src/ops.js";
import { applicationsDir } from "../src/paths.js";
import { Application, trackingProblem, type TrackingEvent, type Upcoming } from "../src/schema.js";
import { addEventToText, addUpcomingToText, removeUpcomingFromText } from "../src/tracking-file.js";
import { funnel, pace, summarize } from "../src/tracking.js";

const ev = (date: string, stage: TrackingEvent["stage"]): TrackingEvent => ({ date, stage });
const app = (tracking: TrackingEvent[], upcoming?: Upcoming[]) =>
  Application.parse({ metadata: { language: "es" }, content: { sections: [] }, tracking, upcoming });

const base = `metadata:
  company: Acme
  language: es
content:
  sections: []

tracking:
  - { date: "2026-10-01", stage: applied } # by hand
`;
const interview: Upcoming = { date: "2026-10-20", time: "09:00", kind: "appointment", stage: "interview", note: "con líder" };

const APPS = applicationsDir();
const withScratch = async (name: string, fn: (path: string) => Promise<void>) => {
  const path = join(APPS, `${name}.yaml`);
  copyFileSync(join(APPS, "2026-10-contoso-backend-engineer.yaml"), path);
  try {
    await fn(path);
  } finally {
    rmSync(path, { force: true });
  }
};

test("contacted can only open a process", () => {
  assert.equal(trackingProblem([ev("2026-10-01", "contacted"), ev("2026-10-01", "applied")]), null);
  assert.match(trackingProblem([ev("2026-10-01", "applied"), ev("2026-10-02", "contacted")]) ?? "", /only be the first/);
});

test("contacted opens a file without tracking, and goes before an applied of the same day", () => {
  const untracked = base.slice(0, base.indexOf("\ntracking"));
  const opened = addEventToText(untracked, ev("2026-10-01", "contacted"), "2026-10-10");
  assert.deepEqual(opened.events, [ev("2026-10-01", "contacted")]);
  const late = addEventToText(base, ev("2026-10-01", "contacted"), "2026-10-10");
  assert.deepEqual(late.events.map((e) => e.stage), ["contacted", "applied"]);
});

test("inbound processes are counted apart from the applications sent", () => {
  const timelines = [
    [ev("2026-10-05", "applied")],
    [ev("2026-10-05", "contacted"), ev("2026-10-06", "assessment")],
    [ev("2026-10-05", "contacted"), ev("2026-10-06", "applied"), ev("2026-10-07", "withdrawn")],
  ];
  const f = funnel(timelines, "2026-10-08", 21);
  assert.equal(f.total, 1);
  assert.equal(f.responded, 0);
  assert.equal(f.withdrawnSilent, 0);
  assert.deepEqual(f.inbound, { total: 2, ongoing: 1, rejected: 0, withdrawn: 1, hired: 0 });
  assert.equal(pace(timelines, "2026-10-08", 1).weeks[0]!.count, 1);
});

test("the no-response window starts at the last scheduled date", () => {
  const events = [ev("2026-10-01", "applied")];
  const agenda: Upcoming[] = [{ date: "2026-10-20", kind: "reply" }];
  const at = (today: string, upcoming?: Upcoming[]) => summarize("x", app(events, upcoming), today, 21)!;
  assert.equal(at("2026-10-22").state, "stale");
  assert.equal(at("2026-10-22", agenda).state, "active");
  assert.equal(at("2026-11-10", agenda).state, "stale");
  assert.equal(at("2026-10-22", agenda).daysSince, 21); // still days since the last real event
  assert.equal(at("2026-10-19", agenda).next?.date, "2026-10-20");
  assert.equal(at("2026-10-22", agenda).next, null); // past: it just leaves the agenda
  assert.equal(funnel([events], "2026-10-22", 21).silent, 1);
  assert.equal(funnel([events], "2026-10-22", 21, [agenda]).waiting, 1);
});

test("scheduling and removing leave every other byte alone", () => {
  const added = addUpcomingToText(base, interview, "2026-10-10");
  assert.equal(
    added,
    `${base}\nupcoming:\n  - { date: "2026-10-20", time: "09:00", kind: appointment, stage: interview, note: "con líder" }\n`,
  );
  const two = addUpcomingToText(added, { date: "2026-10-15", kind: "deadline" }, "2026-10-10");
  assert.equal(removeUpcomingFromText(two, (u) => u.kind === "deadline"), added);
  assert.equal(removeUpcomingFromText(added, () => true), base);
});

test("scheduling refuses the past, duplicates, and closed or untracked files", () => {
  const added = addUpcomingToText(base, interview, "2026-10-10");
  assert.throws(() => addUpcomingToText(base, interview, "2026-10-21"), /already passed/);
  assert.throws(() => addUpcomingToText(added, interview, "2026-10-10"), /already scheduled/);
  assert.throws(() => addUpcomingToText(base.slice(0, base.indexOf("\ntracking")), interview, "2026-10-10"), /not tracked/);
  const closed = addEventToText(base, ev("2026-10-05", "rejected"), "2026-10-10").text;
  assert.throws(() => addUpcomingToText(closed, interview, "2026-10-10"), /closed/);
});

test("recording the event as usual clears what it fulfils, and closing clears the rest", () => {
  const agenda = addUpcomingToText(addUpcomingToText(base, interview, "2026-10-10"), { date: "2026-10-30", kind: "reply" }, "2026-10-10");
  const upcoming = (text: string) => (text.match(/kind: \w+/g) ?? []).map((k) => k.slice(6));
  assert.deepEqual(upcoming(addEventToText(agenda, ev("2026-10-12", "interaction"), "2026-10-20").text), ["appointment", "reply"]);
  assert.deepEqual(upcoming(addEventToText(agenda, ev("2026-10-20", "interview"), "2026-10-20").text), ["reply"]);
  assert.deepEqual(upcoming(addEventToText(agenda, ev("2026-10-20", "rejected"), "2026-10-20").text), []);
  // A test handed in early fulfils its deadline.
  const test = addUpcomingToText(base, { date: "2026-10-26", kind: "deadline", stage: "assessment" }, "2026-10-10");
  assert.deepEqual(upcoming(addEventToText(test, ev("2026-10-23", "assessment"), "2026-10-23").text), []);
});

test("ops: schedule, move, happened and cancel", async () => {
  await withScratch("zz-upcoming", async (path) => {
    const original = readFileSync(path, "utf8");
    const today = "2026-10-14";
    await scheduleUpcoming("zz-upcoming", { date: "2026-10-20", time: "09:00", stage: "interview", note: "técnica" }, today);
    assert.equal((await getStatus({ today })).upcoming[0]!.name, "zz-upcoming");

    const moved = await resolveUpcoming("zz-upcoming", { date: "2026-10-20", action: "move", to: "2026-10-22" }, today);
    assert.deepEqual(moved.upcoming, [{ date: "2026-10-22", kind: "appointment", stage: "interview", note: "técnica" }]);
    await assert.rejects(resolveUpcoming("zz-upcoming", { date: "2026-10-22", action: "happened" }, today), /has not happened yet/);

    const done = await resolveUpcoming("zz-upcoming", { date: "2026-10-22", action: "happened" }, "2026-10-23");
    assert.deepEqual(done.upcoming, []);
    assert.deepEqual(done.event, { date: "2026-10-22", stage: "interview", note: "técnica" });

    await scheduleUpcoming("zz-upcoming", { date: "2026-10-30", kind: "reply" }, "2026-10-23");
    const cancelled = await resolveUpcoming("zz-upcoming", { date: "2026-10-30", action: "cancel" }, "2026-10-23");
    assert.equal(cancelled.event, null);
    await assert.rejects(resolveUpcoming("zz-upcoming", { date: "2026-10-30", action: "cancel" }, "2026-10-23"), /Nothing is scheduled/);
    assert.ok(readFileSync(path, "utf8").startsWith(original.trimEnd()));
  });
});

test("past dates leave the dashboard's agenda without asking for anything", async () => {
  await withScratch("zz-upcoming-past", async () => {
    await scheduleUpcoming("zz-upcoming-past", { date: "2026-10-20" }, "2026-10-14");
    const names = (await getDashboard({ today: "2026-10-21" })).upcoming.map((u) => u.name);
    assert.ok(!names.includes("zz-upcoming-past"));
    await trackEvent("zz-upcoming-past", { stage: "rejected", date: "2026-10-21" }, "2026-10-21");
  });
});
