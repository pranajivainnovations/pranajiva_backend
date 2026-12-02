/**
 * Weekly observation windows. A schedule names a weekday, a local time and a time zone (Monday
 * 10:30, Asia/Kolkata); its window opens then and stays open for `windowHours`. A window is named by
 * its local opening date ("2026-12-07"). Times are stored in UTC and worked out with the platform's
 * time-zone data, so this is not tied to India's fixed offset.
 */

export interface WindowSpec {
  /** ISO weekday: 1 = Monday … 7 = Sunday. */
  weekday: number
  /** "HH:MM", 24-hour, local. */
  localTime: string
  timezone: string
  windowHours: number
}

export interface Window {
  key: string
  start: Date
  end: Date
}

const DAY = 24 * 60 * 60 * 1000

function localParts(at: Date, timezone: string) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", weekday: "short" })
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]))
  const dow = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday) + 1
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), hh: Number(p.hour), mm: Number(p.minute), ss: Number(p.second), dow }
}

/** Minutes the zone is ahead of UTC at that instant. */
function offsetMinutes(at: Date, timezone: string): number {
  const p = localParts(at, timezone)
  return Math.round((Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(at.getTime() / 1000) * 1000) / 60000)
}

/** The UTC instant of a local date and time in the zone. */
export function zonedTime(y: number, m: number, d: number, localTime: string, timezone: string): Date {
  const [hh, mm] = localTime.split(":").map(Number)
  const guess = Date.UTC(y, m - 1, d, hh, mm)
  const first = new Date(guess - offsetMinutes(new Date(guess), timezone) * 60000)
  /* Second pass settles a daylight-saving edge (not needed for India, kept for other zones). */
  return new Date(guess - offsetMinutes(first, timezone) * 60000)
}

const keyOf = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`

function build(spec: WindowSpec, y: number, m: number, d: number): Window {
  const start = zonedTime(y, m, d, spec.localTime, spec.timezone)
  return { key: keyOf(y, m, d), start, end: new Date(start.getTime() + spec.windowHours * 3600_000) }
}

function shift(y: number, m: number, d: number, days: number) {
  const t = new Date(Date.UTC(y, m - 1, d) + days * DAY)
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }
}

/** The most recent window that opened at or before `now` (it may already be closed). */
export function windowAt(spec: WindowSpec, now: Date): Window {
  const p = localParts(now, spec.timezone)
  let c = shift(p.y, p.m, p.d, -((p.dow - spec.weekday + 7) % 7))
  let w = build(spec, c.y, c.m, c.d)
  if (w.start.getTime() > now.getTime()) {
    c = shift(c.y, c.m, c.d, -7)
    w = build(spec, c.y, c.m, c.d)
  }
  return w
}

/** The next `count` windows that open after `now`, plus the current one first if it is still open. */
export function upcomingWindows(spec: WindowSpec, now: Date, count: number, includeOpen = true): Window[] {
  const out: Window[] = []
  const cur = windowAt(spec, now)
  if (includeOpen && now < cur.end) out.push(cur)
  const [y, m, d] = cur.key.split("-").map(Number)
  for (let i = 1; out.length < count; i++) {
    const c = shift(y, m, d, 7 * i)
    out.push(build(spec, c.y, c.m, c.d))
  }
  return out
}

/** The budget month (local) a window's runs are charged to, as YYYY-MM-01. */
export const budgetMonthOf = (w: Window, timezone: string) => {
  const p = localParts(w.start, timezone)
  return `${p.y}-${String(p.m).padStart(2, "0")}-01`
}

/** Window key for an instant (the local calendar date), e.g. to name a baseline's week. */
export const localDateKey = (at: Date, timezone: string) => {
  const p = localParts(at, timezone)
  return keyOf(p.y, p.m, p.d)
}

/** The Monday that starts the week of a window key (YYYY-MM-DD), so observations are counted per week. */
export const weekOf = (key: string) => {
  const d = new Date(`${key}T00:00:00Z`)
  if (isNaN(d.getTime())) return key
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d.toISOString().slice(0, 10)
}
