import { CalendarClock, CalendarPlus, Check, ChevronRight, CircleAlert, Hourglass, MailQuestion, X, type LucideIcon } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import type { AgendaEntry } from "../../../ops.js";
import { UPCOMING_KINDS, type Upcoming, type UpcomingKind, type UpcomingStage } from "../../../schema.js";
import { daysBetween } from "../../../tracking.js";
import { useResolve, useSchedule } from "../api.js";
import { addDays, longDate, shortDate } from "../dates.js";
import { useI18n, type MessageKey } from "../i18n.js";
import { STAGE_KEYS } from "../labels.js";
import { useToast } from "../toast.js";
import { DatePicker } from "./DatePicker.js";

const KIND_KEYS: Record<UpcomingKind, MessageKey> = {
  appointment: "kindof.appointment",
  deadline: "kindof.deadline",
  reply: "kindof.reply",
};
const KIND_ICONS: Record<UpcomingKind, LucideIcon> = { appointment: CalendarClock, deadline: Hourglass, reply: MailQuestion };

function KindIcon({ kind }: { kind: UpcomingKind }) {
  const Icon = KIND_ICONS[kind];
  return <span className="stage-icon st-upcoming" aria-hidden><Icon /></span>;
}

/** "Interview", "Deadline: assessment", "Expected reply". */
function useTitle() {
  const { t } = useI18n();
  return (item: Upcoming) => {
    const stage = item.stage && t(STAGE_KEYS[item.stage]);
    if (item.kind === "appointment") return stage ?? t(KIND_KEYS.appointment);
    return stage ? `${t(KIND_KEYS[item.kind])}: ${stage.toLowerCase()}` : t(KIND_KEYS[item.kind]);
  };
}

/** What is ahead across every process. Renders nothing when the agenda is empty. */
export function UpcomingCard({ entries, today }: { entries: readonly AgendaEntry[]; today: string }) {
  const { t, lang } = useI18n();
  const title = useTitle();
  if (entries.length === 0) return null;
  return (
    <section className="card">
      <h2>{t("agenda.title")}</h2>
      <ul className="feed">
        {entries.map((entry, i) => (
          <li key={`${entry.name}-${i}`}>
            <KindIcon kind={entry.kind} />
            <div>
              <Link to={`/applications/${encodeURIComponent(entry.name)}`} viewTransition>{entry.company ?? entry.name}</Link>
              <div className="sub">
                {title(entry)}
                {entry.note ? `: ${entry.note}` : ""}
                {entry.role && <span className="muted">, {entry.role}</span>}
              </div>
            </div>
            <span className="when num">
              {shortDate(entry.date, lang, today.slice(0, 4))}{entry.time ? `, ${entry.time}` : ""}
              <span className="muted"> · {t("agenda.in", daysBetween(today, entry.date))}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function AgendaItem({ name, item, today }: { name: string; item: Upcoming; today: string }) {
  const { t, lang } = useI18n();
  const title = useTitle();
  const resolve = useResolve();
  const toast = useToast();
  const [moving, setMoving] = useState(false);
  const past = item.date < today;
  const [to, setTo] = useState(past ? today : item.date);
  const [toTime, setToTime] = useState(item.time ?? "");

  const run = (action: "happened" | "move" | "cancel") =>
    resolve.mutate(
      { name, date: item.date, kind: item.kind, time: item.time, action, ...(action === "move" ? { to, toTime } : {}) },
      {
        onSuccess: () => toast({ kind: "ok", text: t(action === "happened" ? "agenda.done" : action === "move" ? "agenda.moved" : "agenda.cancelled") }),
        onError: (e) => toast({ kind: "error", text: e.message }),
      },
    );

  return (
    <li>
      <KindIcon kind={item.kind} />
      <div>
        <div className="what">{title(item)}{item.note ? `: ${item.note}` : ""}</div>
        <div className="when">
          {longDate(item.date, lang)}{item.time ? `, ${item.time}` : ""}
          {past && <span className="muted"> · {t("agenda.unconfirmed")}</span>}
        </div>
        <div className="agenda-actions">
          {(item.kind !== "appointment" || item.date <= today) && (
            <button type="button" className="btn sm" disabled={resolve.isPending} onClick={() => run("happened")}>
              <Check /> {t("agenda.happened")}
            </button>
          )}
          <button type="button" className="btn ghost sm" aria-expanded={moving} onClick={() => setMoving((m) => !m)}>
            <CalendarClock /> {t("agenda.move")}
          </button>
          <button type="button" className="btn ghost sm" disabled={resolve.isPending} onClick={() => run("cancel")}>
            <X /> {t("agenda.cancel")}
          </button>
        </div>
        {moving && (
          <div className="agenda-move">
            <DatePicker value={to} onChange={setTo} today={today} eventDates={[]} lastEvent={null} future />
            <input type="time" value={toTime} aria-label={t("agenda.time")} onChange={(e) => setToTime(e.target.value)} />
            <button type="button" className="btn primary sm" disabled={resolve.isPending} onClick={() => run("move")}>{t("agenda.save")}</button>
          </div>
        )}
      </div>
    </li>
  );
}

const STAGE_CHOICES: UpcomingStage[] = ["interview", "assessment"];

function ScheduleForm({ name, today }: { name: string; today: string }) {
  const { t } = useI18n();
  const [kind, setKind] = useState<UpcomingKind>("appointment");
  const [stage, setStage] = useState<UpcomingStage | null>("interview");
  const [date, setDate] = useState(addDays(today, 1));
  const [time, setTime] = useState("");
  const [note, setNote] = useState("");
  const schedule = useSchedule();
  const toast = useToast();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    schedule.mutate(
      { name, kind, date, time, note: note.trim(), ...(kind !== "reply" && stage ? { stage } : {}) },
      {
        onSuccess: () => {
          setNote("");
          setTime("");
          toast({ kind: "ok", text: t("agenda.scheduled") });
        },
      },
    );
  };

  return (
    <form onSubmit={submit}>
      <div className="field">
        <span className="label">{t("agenda.what")}</span>
        <div className="suggestions">
          {UPCOMING_KINDS.map((k) => (
            <button type="button" key={k} className={`chip${kind === k ? " on" : ""}`} aria-pressed={kind === k} onClick={() => setKind(k)}>
              {t(KIND_KEYS[k])}
            </button>
          ))}
        </div>
        {kind !== "reply" && (
          <div className="suggestions">
            {STAGE_CHOICES.map((s) => (
              <button type="button" key={s} className={`chip${stage === s ? " on" : ""}`} aria-pressed={stage === s} onClick={() => setStage(stage === s ? null : s)}>
                {t(STAGE_KEYS[s])}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="field">
        <span className="label">{t("form.when")}</span>
        <div className="agenda-move">
          <DatePicker value={date} onChange={setDate} today={today} eventDates={[]} lastEvent={null} future />
          <input type="time" value={time} aria-label={t("agenda.time")} onChange={(e) => setTime(e.target.value)} />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`agenda-note-${name}`}>{t("form.note")}</label>
        <input id={`agenda-note-${name}`} type="text" value={note} maxLength={80} onChange={(e) => setNote(e.target.value)} />
      </div>
      {schedule.error && (
        <p className="form-error" role="alert"><CircleAlert size={16} /> {schedule.error.message}</p>
      )}
      <div className="form-actions">
        <button type="submit" className="btn primary" disabled={schedule.isPending}><CalendarPlus /> {t("agenda.schedule")}</button>
      </div>
    </form>
  );
}

/** One open process's agenda. Everything here is optional; a past date just says it is unconfirmed. */
export function AgendaCard({ name, items, today }: { name: string; items: readonly Upcoming[]; today: string }) {
  const { t } = useI18n();
  return (
    <section className="card">
      {items.length > 0 && (
        <>
          <h2>{t("agenda.title")}</h2>
          <ul className="timeline agenda">
            {items.map((item) => <AgendaItem key={`${item.date}-${item.kind}-${item.time ?? ""}`} name={name} item={item} today={today} />)}
          </ul>
        </>
      )}
      <details className="fold">
        <summary><ChevronRight /> {t("agenda.add")}</summary>
        <ScheduleForm name={name} today={today} />
      </details>
    </section>
  );
}
