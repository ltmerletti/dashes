import { describe, expect, it } from 'vitest'
import {
  describeSchedule,
  friendlyTime,
  isQuiet,
  localTime,
  nextRun,
  parseLocal,
  type Day,
  type Schedule,
} from '../src/schedule.js'

const NY = 'America/New_York'
const weekdays: Day[] = ['mon', 'tue', 'wed', 'thu', 'fri']
const everyDay: Day[] = ['sun', ...weekdays, 'sat']
const utc = (text: string) => Date.parse(text + 'Z')

/** The next few runs, each found from the one before. */
function runs(schedule: Schedule, from: string, count: number, timezone = NY) {
  const found: string[] = []
  let at = utc(from)
  while (found.length < count) {
    at = nextRun(schedule, at, at, timezone)
    found.push(new Date(at).toISOString().slice(0, 16))
  }
  return found
}

describe('calendar times', () => {
  it('keeps the local time when clocks go forward and skips the weekend', () => {
    // US clocks change on Sunday 2026-03-08.
    expect(runs({ times: ['08:30'], days: weekdays }, '2026-03-05T14:00', 3)).toEqual([
      '2026-03-06T13:30',
      '2026-03-09T12:30',
      '2026-03-10T12:30',
    ])
  })

  it('keeps the local time when clocks go back', () => {
    expect(runs({ times: ['08:30'], days: everyDay }, '2026-10-31T00:00', 3)).toEqual([
      '2026-10-31T12:30',
      '2026-11-01T13:30',
      '2026-11-02T13:30',
    ])
  })

  it('moves a skipped local time forward and runs a repeated one once', () => {
    // 02:30 does not exist on March 8, and 01:30 happens twice on November 1.
    expect(runs({ times: ['02:30'], days: everyDay }, '2026-03-07T12:00', 2)).toEqual([
      '2026-03-08T07:30',
      '2026-03-09T06:30',
    ])
    expect(runs({ times: ['01:30'], days: everyDay }, '2026-10-31T12:00', 2)).toEqual([
      '2026-11-01T05:30',
      '2026-11-02T06:30',
    ])
  })

  it('finds the right local day far from UTC', () => {
    expect(runs({ times: ['00:15'], days: ['mon'] }, '2026-01-04T00:00', 1, 'Pacific/Kiritimati')).toEqual([
      '2026-01-04T10:15',
    ])
    expect(runs({ times: ['23:45'], days: ['mon'] }, '2026-01-05T00:00', 1, 'Pacific/Pago_Pago')).toEqual([
      '2026-01-06T10:45',
    ])
  })

  it('takes the next of several times and waits a week when needed', () => {
    expect(runs({ times: ['17:00', '09:00'], days: ['fri'] }, '2026-01-02T15:00', 3)).toEqual([
      '2026-01-02T22:00',
      '2026-01-09T14:00',
      '2026-01-09T22:00',
    ])
  })
})

it('skips missed intervals without drifting', () => {
  expect(nextRun({ every: 10 }, 1000, 1000, NY)).toBe(11_000)
  expect(nextRun({ every: 10 }, 1000, 57_000, NY)).toBe(61_000)
})

it('reads local dates and rejects impossible ones', () => {
  expect(parseLocal('2026-07-01T17:00', NY)).toBe(utc('2026-07-01T21:00'))
  expect(parseLocal('2026-02-31T17:00', NY)).toBeUndefined()
  expect(parseLocal('2026-13-01T17:00', NY)).toBeUndefined()
})

it('applies quiet hours in local time, including across midnight', () => {
  const night = { start: '00:00', end: '08:00' }
  expect(isQuiet(utc('2026-07-01T04:00'), night, NY)).toBe(true)
  expect(isQuiet(utc('2026-07-01T03:59'), night, NY)).toBe(false)
  expect(isQuiet(utc('2026-07-01T12:00'), night, NY)).toBe(false)
  const late = { start: '22:00', end: '07:00' }
  expect(isQuiet(utc('2026-07-02T03:00'), late, NY)).toBe(true)
  expect(isQuiet(utc('2026-07-01T16:00'), late, NY)).toBe(false)
  expect(isQuiet(utc('2026-07-01T04:00'), null, NY)).toBe(false)
})

it('describes schedules and times in plain words', () => {
  expect(describeSchedule({ every: 14_400 })).toBe('every 4 hours')
  expect(describeSchedule({ every: 86_400 })).toBe('every day')
  expect(describeSchedule({ every: 5400 })).toBe('every 90 minutes')
  expect(describeSchedule({ times: ['08:30'], days: weekdays })).toBe('weekdays at 8:30 AM')
  expect(describeSchedule({ times: ['09:00', '17:00'], days: ['fri', 'mon'] })).toBe(
    'every Mon and Fri at 9:00 AM and 5:00 PM',
  )
  const now = utc('2026-07-01T16:00')
  expect(localTime(now, NY)).toBe('Wed 2026-07-01T12:00')
  expect(friendlyTime(utc('2026-07-01T21:00'), now, NY)).toBe('today at 5:00 PM')
  expect(friendlyTime(utc('2026-07-02T21:00'), now, NY)).toBe('Thu, Jul 2 at 5:00 PM')
})
