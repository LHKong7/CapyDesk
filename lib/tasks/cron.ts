/**
 * Five-field cron expressions (minute hour day-of-month month day-of-week),
 * in the server's local time, as Vixie cron reads them: lists, ranges,
 * steps, month and weekday names, 0 or 7 for Sunday, and when both day
 * fields are restricted a day matches either. Also @hourly, @daily,
 * @weekly, @monthly and @yearly. Client-safe.
 */

export interface CronSchedule {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** The day fields were `*` (unrestricted). */
  anyDay: boolean;
  anyWeekday: boolean;
}

const ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface Field {
  name: string;
  min: number;
  max: number;
  names?: string[];
  /** Names count from this number (months from 1, weekdays from 0). */
  nameBase?: number;
}

const FIELDS: Field[] = [
  { name: "分钟", min: 0, max: 59 },
  { name: "小时", min: 0, max: 23 },
  { name: "日期", min: 1, max: 31 },
  { name: "月份", min: 1, max: 12, names: MONTHS, nameBase: 1 },
  { name: "星期", min: 0, max: 7, names: WEEKDAYS, nameBase: 0 },
];

function value(text: string, field: Field): number {
  const lower = text.toLowerCase();
  const named = field.names?.indexOf(lower) ?? -1;
  if (named !== -1) return named + (field.nameBase ?? 0);
  if (!/^\d+$/.test(text)) throw new Error(`${field.name}“${text}”无效。`);
  const number = Number(text);
  if (number < field.min || number > field.max) throw new Error(`${field.name}需在 ${field.min} 到 ${field.max} 之间。`);
  return number;
}

function parseField(text: string, field: Field): Set<number> {
  const result = new Set<number>();
  for (const part of text.split(",")) {
    if (!part) throw new Error(`${field.name}里有空的一项。`);
    const [range, stepText] = part.split("/");
    if (part.split("/").length > 2) throw new Error(`${field.name}“${part}”无效。`);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1 || (stepText !== undefined && !/^\d+$/.test(stepText))) throw new Error(`${field.name}的间隔“${stepText}”无效。`);
    let start: number;
    let end: number;
    if (range === "*") {
      start = field.min;
      end = field.max === 7 ? 6 : field.max;
    } else if (range.includes("-")) {
      const [from, to] = range.split("-");
      start = value(from, field);
      end = value(to, field);
      if (end < start) throw new Error(`${field.name}“${range}”的范围反了。`);
    } else {
      start = value(range, field);
      end = stepText === undefined ? start : field.max;
    }
    for (let n = start; n <= end; n += step) result.add(field.max === 7 && n === 7 ? 0 : n);
  }
  return result;
}

/** Parse an expression; throws a message the UI can show. */
export function parseCron(expression: string): CronSchedule {
  const text = expression.trim().replace(/\s+/g, " ");
  const expanded = ALIASES[text.toLowerCase()] ?? text;
  const parts = expanded.split(" ");
  if (parts.length !== 5) throw new Error("定时表达式需要 5 段：分钟 小时 日期 月份 星期，例如“0 9 * * 1-5”。");
  const [minutes, hours, days, months, weekdays] = parts.map((part, index) => parseField(part, FIELDS[index]));
  return {
    minutes,
    hours,
    days,
    months,
    weekdays,
    anyDay: parts[2] === "*",
    anyWeekday: parts[4] === "*",
  };
}

export function isValidCron(expression: string): boolean {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
}

function dayMatches(schedule: CronSchedule, date: Date): boolean {
  const day = schedule.days.has(date.getDate());
  const weekday = schedule.weekdays.has(date.getDay());
  if (schedule.anyDay && schedule.anyWeekday) return true;
  if (schedule.anyDay) return weekday;
  if (schedule.anyWeekday) return day;
  return day || weekday;
}

/** The first time after `after` (to the minute) the schedule fires; null if none within about five years. */
export function nextRun(expression: string | CronSchedule, after: Date | number): Date | null {
  const schedule = typeof expression === "string" ? parseCron(expression) : expression;
  let time = new Date(after);
  time.setSeconds(0, 0);
  time = new Date(time.getFullYear(), time.getMonth(), time.getDate(), time.getHours(), time.getMinutes() + 1);
  const limit = new Date(time.getFullYear() + 5, time.getMonth(), time.getDate()).getTime();
  while (time.getTime() < limit) {
    if (!schedule.months.has(time.getMonth() + 1)) {
      time = new Date(time.getFullYear(), time.getMonth() + 1, 1);
      continue;
    }
    if (!dayMatches(schedule, time)) {
      time = new Date(time.getFullYear(), time.getMonth(), time.getDate() + 1);
      continue;
    }
    if (!schedule.hours.has(time.getHours())) {
      time = new Date(time.getFullYear(), time.getMonth(), time.getDate(), time.getHours() + 1);
      continue;
    }
    if (!schedule.minutes.has(time.getMinutes())) {
      time = new Date(time.getFullYear(), time.getMonth(), time.getDate(), time.getHours(), time.getMinutes() + 1);
      continue;
    }
    return time;
  }
  return null;
}

/** The next few times, for the editor's preview. */
export function nextRuns(expression: string, after: Date | number, count: number): Date[] {
  const schedule = parseCron(expression);
  const runs: Date[] = [];
  let from: Date | number = after;
  while (runs.length < count) {
    const next = nextRun(schedule, from);
    if (!next) break;
    runs.push(next);
    from = next;
  }
  return runs;
}

/** Ready-made schedules for the editor. */
export const CRON_PRESETS: { label: string; cron: string }[] = [
  { label: "每 15 分钟", cron: "*/15 * * * *" },
  { label: "每小时", cron: "0 * * * *" },
  { label: "每天 9:00", cron: "0 9 * * *" },
  { label: "工作日 9:00", cron: "0 9 * * 1-5" },
  { label: "每天 18:00", cron: "0 18 * * *" },
  { label: "每周一 9:00", cron: "0 9 * * 1" },
  { label: "每月 1 日 9:00", cron: "0 9 1 * *" },
];

const WEEKDAY_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const pad = (n: number) => String(n).padStart(2, "0");

/** The schedule in words for common shapes; the expression itself otherwise. */
export function describeCron(expression: string): string {
  const preset = CRON_PRESETS.find((item) => item.cron === expression.trim());
  if (preset) return preset.label;
  let schedule: CronSchedule;
  try {
    schedule = parseCron(expression);
  } catch {
    return expression;
  }
  const only = (set: Set<number>) => (set.size === 1 ? [...set][0] : null);
  const minute = only(schedule.minutes);
  const hour = only(schedule.hours);
  const allMonths = schedule.months.size === 12;
  if (minute !== null && hour !== null && allMonths) {
    const clock = `${hour}:${pad(minute)}`;
    if (schedule.anyDay && schedule.anyWeekday) return `每天 ${clock}`;
    if (schedule.anyDay) {
      const days = [...schedule.weekdays].sort();
      if (days.join(",") === "1,2,3,4,5") return `工作日 ${clock}`;
      return `每${days.map((day) => WEEKDAY_NAMES[day]).join("、")} ${clock}`;
    }
    if (schedule.anyWeekday) return `每月 ${[...schedule.days].sort((a, b) => a - b).join("、")} 日 ${clock}`;
  }
  if (minute !== null && schedule.hours.size === 24 && schedule.anyDay && schedule.anyWeekday && allMonths) {
    return minute === 0 ? "每小时" : `每小时的第 ${minute} 分钟`;
  }
  return expression.trim();
}
