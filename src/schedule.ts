export const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
export type Day = (typeof dayNames)[number]
/** A fixed interval in seconds, or local times of day ("08:30") on some days of the week. */
export type Schedule = { every: number } | { times: string[]; days: Day[] }
/** Local "HH:MM" bounds. The range may cross midnight. */
export interface QuietHours {
  start: string
  end: string
}

const DAY = 86_400_000

/** The seconds in an interval like "30m" or "2d". */
export const parseEvery = (every: string) =>
  parseInt(every) * { s: 1, m: 60, h: 3600, d: 86_400 }[every.slice(-1)]!
const clocks = new Map<string, Intl.DateTimeFormat>()

/** The local date and time at an instant, encoded as if it were UTC. */
export function wallClock(at: number, timezone: string): number {
  let clock = clocks.get(timezone)
  if (!clock) {
    const two = '2-digit'
    clock = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: two,
      day: two,
      hour: two,
      minute: two,
      second: two,
    })
    clocks.set(timezone, clock)
  }
  const part = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, Number(value)]))
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second)
}

/** A repeated local time means its first occurrence. A skipped one moves forward by the size of the gap. */
export function toInstant(wall: number, timezone: string): number {
  const [before, after] = [wall - DAY, wall + DAY].map((at) => wall - (wallClock(at, timezone) - at))
  return wallClock(before, timezone) === wall || wallClock(after, timezone) !== wall ? before : after
}

/** Parses "2026-03-08T17:00" as local time. Undefined if there is no such date. */
export function parseLocal(text: string, timezone: string): number | undefined {
  const wall = Date.parse(text + 'Z')
  if (Number.isNaN(wall) || !new Date(wall).toISOString().startsWith(text)) return undefined
  return toInstant(wall, timezone)
}

/** The next run strictly after `now`. Any runs missed since `due` are skipped. */
export function nextRun(schedule: Schedule, due: number, now: number, timezone: string): number {
  if ('every' in schedule) {
    const period = schedule.every * 1000
    return due + (Math.floor((now - due) / period) + 1) * period
  }
  const today = Math.floor(wallClock(now, timezone) / DAY) * DAY
  for (let day = today; day <= today + 8 * DAY; day += DAY) {
    if (!schedule.days.includes(dayNames[new Date(day).getUTCDay()])) continue
    const later = schedule.times
      .map((time) => toInstant(day + Date.parse(`1970-01-01T${time}Z`), timezone))
      .filter((at) => at > now)
    if (later.length) return Math.min(...later)
  }
  throw new Error('Schedule has no days')
}

/** When the local day of `at` began, or one a number of days later. */
export function startOfDay(at: number, timezone: string, later = 0): number {
  return toInstant((Math.floor(wallClock(at, timezone) / DAY) + later) * DAY, timezone)
}

export function isQuiet(now: number, quiet: QuietHours | null, timezone: string): boolean {
  if (!quiet) return false
  const time = localTime(now, timezone).slice(-5)
  return quiet.start <= quiet.end
    ? time >= quiet.start && time < quiet.end
    : time >= quiet.start || time < quiet.end
}

/** For the agents: "Mon 2026-03-09T08:30". */
export function localTime(at: number, timezone: string): string {
  const wall = new Date(wallClock(at, timezone))
  const day = dayNames[wall.getUTCDay()]
  return `${day[0].toUpperCase()}${day.slice(1)} ${wall.toISOString().slice(0, 16)}`
}

const list = new Intl.ListFormat('en-US')
const format = (wall: number, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' }).format(wall).replaceAll('\u202f', ' ')
const clockTime = (wall: number) => format(wall, { hour: 'numeric', minute: '2-digit' })

/** For the owner: "today at 5:00 PM" or "Tue, Dec 22 at 5:00 PM". */
export function friendlyTime(at: number, now: number, timezone: string): string {
  const [wall, today] = [at, now].map((time) => wallClock(time, timezone))
  const sameDay = Math.floor(wall / DAY) === Math.floor(today / DAY)
  const date = sameDay ? 'today' : format(wall, { weekday: 'short', month: 'short', day: 'numeric' })
  return `${date} at ${clockTime(wall)}`
}

export function describeSchedule(schedule: Schedule): string {
  if ('every' in schedule) {
    const units = { day: 86_400, hour: 3600, minute: 60, second: 1 }
    const [unit, size] = Object.entries(units).find(([, seconds]) => schedule.every % seconds === 0)!
    const count = schedule.every / size
    return count === 1 ? `every ${unit}` : `every ${count} ${unit}s`
  }
  const days = dayNames.filter((day) => schedule.days.includes(day))
  const weekend = days.filter((day) => day === 'sat' || day === 'sun').length
  const when =
    days.length === 7
      ? 'every day'
      : days.length === 5 && weekend === 0
        ? 'weekdays'
        : days.length === 2 && weekend === 2
          ? 'weekends'
          : 'every ' + list.format(days.map((day) => day[0].toUpperCase() + day.slice(1)))
  const times = schedule.times.map((time) => clockTime(Date.parse(`1970-01-01T${time}Z`)))
  return `${when} at ${list.format(times)}`
}
