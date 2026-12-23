import type { IndustrySchedule } from "@paperclipai/shared";
import { unprocessable } from "../../errors.js";
import { nextCronTick, parseCron } from "../cron.js";

const DAY = 86_400_000;

function localCalendar(timeZone: string) {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric",
    });
  } catch {
    throw unprocessable("请核对回执时区");
  }

  // Represent local calendar fields on cron.ts's UTC axis. Applying a fixed
  // seven-day offset to real instants instead would shift the hour across DST.
  function wallTime(instant: number) {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  }

  function instantFor(wall: number) {
    // Look up the offsets on both sides of a possible transition. Count a
    // folded hour only once (earlier instant), shift a gap forward by its size.
    const before = wall + (wall - DAY - wallTime(wall - DAY));
    const after = wall + (wall + DAY - wallTime(wall + DAY));
    if (before === after) return before;
    const early = Math.min(before, after);
    return wallTime(early) === wall ? early : Math.max(before, after);
  }
  return { wallTime, instantFor };
}

// Once approved, the batch owns a fixed series (createdAt, endsAt]. Reading
// after a long absence recovers every missed deadline plus just the open week.
export function reportDeadlines(schedule: IndustrySchedule, createdAt: Date, now: Date): Date[] {
  const end = Date.parse(schedule.endsAt);
  const start = createdAt.getTime();
  if (!Number.isFinite(end - start) || end <= start || end - start > 366 * DAY) {
    throw unprocessable("回执周期须在开批后结束，最长 366 天");
  }
  const { wallTime, instantFor } = localCalendar(schedule.timeZone);
  const cron = parseCron(`${schedule.minute} ${schedule.hour} * * ${schedule.weekday}`);
  const deadlines: Date[] = [];
  let cursor = new Date(wallTime(start) - DAY);
  while (true) {
    const tick = nextCronTick(cron, cursor);
    if (!tick) break;
    cursor = tick;
    const due = instantFor(tick.getTime());
    if (due <= start) continue;
    if (due > end) break;
    deadlines.push(new Date(due));
    if (due > now.getTime()) break;
  }
  return deadlines;
}

export function assertReportSchedule(schedule: IndustrySchedule, createdAt: Date) {
  if (!reportDeadlines(schedule, createdAt, createdAt).length) {
    throw unprocessable("请在回执周期内至少安排一次截止");
  }
}
