import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeDefinition } from '../../.cache/node/core/analysis.js';
import {
  planRecurrence,
  RECURRENCE_LIMITS,
  recurrenceSettings,
} from '../../.cache/node/core/recurrence.js';

const name = '予定/~';
function source(frequency = 'Week', interval = 1, type = 'Recurrence') {
  return JSON.stringify({
    $schema: 'x',
    contentVersion: '1',
    triggers: {
      [name]: {
        type,
        recurrence: {
          frequency,
          interval,
          startTime: '2026-10-01T09:00:00',
          timeZone: 'SE Asia Standard Time',
          schedule: { weekDays: 'Monday', hours: [9], unknown: ['preserve'] },
          future: true,
        },
        evaluatedRecurrence: { preserve: true },
      },
    },
    actions: { Keep: { type: 'Compose', inputs: 'do not format' } },
  });
}
function document(recurrence) {
  const value = JSON.parse(source());
  value.triggers[name].recurrence = recurrence;
  return JSON.stringify(value, null, 2);
}
function plan(text, update) {
  const snapshot = analyzeDefinition(text);
  const item = recurrenceSettings(snapshot)[0];
  return planRecurrence(snapshot, name, { ...item.form, ...update });
}
function apply(text, update) {
  const edit = plan(text, update);
  assert.equal(edit.ok, true, JSON.stringify(edit));
  const result = text.slice(0, edit.span.start) + edit.replacement + text.slice(edit.span.end);
  JSON.parse(result);
  return result;
}
const value = (text) => JSON.parse(text).triggers[name].recurrence;

test('interval edit replaces only its numeric token and preserves every other byte', () => {
  const text = source();
  assert.equal(apply(text, { interval: '12' }), text.replace('"interval":1', '"interval":12'));
  const item = recurrenceSettings(analyzeDefinition(text))[0];
  assert.equal(item.form.timeZone, 'SE Asia Standard Time');
  assert.equal(item.form.startTime, '2026-10-01T09:00:00');
  assert.equal(plan(text, {}).changed, false);
  assert.equal(apply(text, {}), text);
});
test('documented limits reject malformed intervals without rewriting polling or expression schedules', () => {
  for (const [frequency, maximum] of Object.entries(RECURRENCE_LIMITS)) {
    const text = source(frequency);
    assert.equal(plan(text, { interval: String(maximum) }).ok, true);
    for (const invalid of [String(maximum + 1), '0', '-1', '1.2', '1e2', '01', ' 1', '@x', ''])
      assert.equal(plan(text, { interval: invalid }).ok, false);
  }
  for (const text of [
    source('Future'),
    source('Week', "@parameters('interval')"),
    source('Week', 1, 'OpenApiConnection'),
    '{',
  ])
    assert.deepEqual(recurrenceSettings(analyzeDefinition(text)), []);
  const snapshot = analyzeDefinition(source());
  assert.equal(planRecurrence(snapshot, 'Missing', recurrenceSettings(snapshot)[0].form).ok, false);
});
test('structured schedules require explicit removal of incompatible settings and retain future values', () => {
  const text = document({
    frequency: 'Week',
    interval: 1,
    schedule: { weekDays: ['Monday'], hours: [9], minutes: [0] },
    future: { opaque: true },
  });
  assert.equal(plan(text, { frequency: 'Day' }).error, 'scheduleConflict');
  const day = value(apply(text, { frequency: 'Day', weekDays: [] }));
  assert.deepEqual(day, {
    frequency: 'Day',
    interval: 1,
    schedule: { hours: [9], minutes: [0] },
    future: { opaque: true },
  });
  assert.equal(plan(text, { frequency: 'Month', weekDays: [] }).error, 'scheduleConflict');
  const month = value(
    apply(text, { frequency: 'Month', weekDays: [], hoursText: '', minutesText: '' }),
  );
  assert.deepEqual(month, { frequency: 'Month', interval: 1, future: { opaque: true } });
  assert.equal(plan(source(), { frequency: 'Day', weekDays: [] }).error, 'scheduleConflict');
  for (const schedule of [
    { monthDays: [1, -1] },
    { monthlyOccurrences: [{ day: 'Monday', occurrence: 1 }] },
  ]) {
    const monthly = document({ frequency: 'Month', interval: 1, schedule });
    assert.deepEqual(value(apply(monthly, { interval: '2' })).schedule, schedule);
    assert.equal(plan(monthly, { frequency: 'Week' }).error, 'scheduleConflict');
  }
  const added = value(
    apply(document({ frequency: 'Day', interval: 1 }), {
      hoursText: '9, 17',
      minutesText: '0, 30',
    }),
  );
  assert.deepEqual(added.schedule, { hours: [9, 17], minutes: [0, 30] });
  for (const update of [
    { hoursText: '24' },
    { hoursText: '-1' },
    { minutesText: '60' },
    { minutesText: '0,' },
    { hoursText: '1e1' },
    { weekDays: ['Funday'] },
  ])
    assert.equal(plan(text, update).error, 'invalidSchedule');
  const opaque = document({ frequency: 'Day', interval: 1, schedule: "@parameters('schedule')" });
  assert.equal(value(apply(opaque, { interval: '2' })).schedule, "@parameters('schedule')");
  assert.equal(plan(opaque, { hoursText: '9' }).error, 'unsupportedSchedule');
  const mixed = document({
    frequency: 'Week',
    interval: '1',
    schedule: { hours: [9, '17'], minutes: [30], weekDays: ['Monday', 'Unknown'] },
    future: true,
  });
  const item = recurrenceSettings(analyzeDefinition(mixed))[0];
  const hours = item.preservedFields.get('hoursText');
  assert.deepEqual(item.unsupported, ['future']);
  assert.deepEqual(JSON.parse(mixed.slice(hours.span.start, hours.span.end)), [9, '17']);
  assert.equal(plan(mixed, { hoursText: '11' }).error, 'unsupportedSchedule');
  assert.equal(plan(mixed, { weekDays: ['Tuesday'] }).error, 'unsupportedSchedule');
  assert.equal(apply(mixed, { minutesText: '15' }), mixed.replace(/\[\s*30\s*\]/, '[15]'));
});
test('wall clocks preserve Gregorian dates and fractions without machine time-zone conversion', () => {
  const text = document({
    frequency: 'Day',
    interval: 1,
    startTime: '2026-10-01T09:30:45.001200Z',
  });
  assert.equal(apply(text, {}), text);
  const zoned = apply(text, { timeZone: 'Tokyo Standard Time' });
  assert.equal(value(zoned).startTime, '2026-10-01T09:30:45.001200');
  assert.equal(value(apply(zoned, { timeZone: '' })).startTime, '2026-10-01T09:30:45.001200Z');
  assert.equal(
    value(apply(zoned, { startTime: '2028-02-29T16:20' })).startTime,
    '2028-02-29T16:20:00',
  );
  assert.equal(value(apply(zoned, { startTime: '' })).timeZone, 'Tokyo Standard Time');
  assert.equal(Object.hasOwn(value(apply(zoned, { startTime: '' })), 'startTime'), false);
  // With a time zone present, Z still means UTC to the service.
  const utc = document({
    frequency: 'Day',
    interval: 1,
    startTime: '2026-12-01T09:00:00Z',
    timeZone: 'Tokyo Standard Time',
  });
  assert.equal(apply(utc, { timeZone: 'Tokyo Standard Time ' }), utc);
  const padded = utc.replace('Tokyo Standard Time', ' Tokyo Standard Time ');
  assert.equal(
    apply(padded, { timeZone: 'Tokyo Standard Time', interval: '2' }),
    padded.replace('"interval": 1', '"interval": 2'),
  );
  assert.equal(
    value(apply(utc, { startTime: '2026-12-08T09:00' })).startTime,
    '2026-12-08T09:00:00Z',
  );
  assert.equal(
    value(apply(utc, { timeZone: 'SE Asia Standard Time' })).startTime,
    '2026-12-01T09:00:00',
  );
  for (const invalid of [
    '2026-02-29T09:00',
    '2026-04-31T09:00',
    '0000-01-01T09:00',
    '2026-10-01T24:00',
    '2026-10-01T09:60',
    '2026-10-01T09:00:60',
    'not a date',
  ])
    assert.equal(plan(text, { startTime: invalid }).error, 'invalidStart');
  assert.equal(plan(text, { timeZone: 'Asia/Tokyo' }).error, 'invalidTimeZone');
  const unfamiliar = document({
    frequency: 'Day',
    interval: 1,
    startTime: "@parameters('start')",
    timeZone: 'Future Windows Zone',
  });
  assert.equal(apply(unfamiliar, {}), unfamiliar);
  assert.equal(value(apply(unfamiliar, { interval: '2' })).startTime, "@parameters('start')");
  assert.equal(value(apply(unfamiliar, { interval: '2' })).timeZone, 'Future Windows Zone');
  assert.equal(plan(unfamiliar, { startTime: '2026-10-01T09:00' }).error, 'unsupportedSchedule');
});
test('source edits handle first middle last and duplicate fields without changing unrelated bytes', () => {
  for (const recurrence of [
    '{"startTime":"2026-10-01T09:00:00Z","frequency":"Day","interval":1}',
    '{"frequency":"Day","startTime":"2026-10-01T09:00:00Z","interval":1}',
    '{"frequency":"Day","interval":1,"startTime":"2026-10-01T09:00:00Z"}',
    '{"startTime":"2025-01-01T00:00:00Z","frequency":"Day","interval":1,"startTime":"2026-10-01T09:00:00Z"}',
  ]) {
    const original = document({});
    const text = original.replace('"recurrence": {}', `"recurrence": ${recurrence}`);
    const cleared = apply(text, { startTime: '', timeZone: 'Tokyo Standard Time' });
    assert.deepEqual(value(cleared), {
      frequency: 'Day',
      interval: 1,
      timeZone: 'Tokyo Standard Time',
    });
    assert.equal(cleared.includes('startTime'), false);
    const snapshot = analyzeDefinition(text);
    const span = recurrenceSettings(snapshot)[0].span;
    assert.equal(cleared.slice(0, span.start), text.slice(0, span.start));
    assert.ok(cleared.endsWith(text.slice(span.end)));
  }
  const raw =
    '{"frequency":"Week","interval":1,"schedule":{"hours":[9],"opaque" : [  "keep" , 7 ],"hours":[17],"minutes":[30],"weekDays":["Monday"]}}';
  const text = document({}).replace('"recurrence": {}', `"recurrence": ${raw}`);
  const changed = apply(text, {
    hoursText: '',
    minutesText: '',
    weekDays: ['Friday'],
    startTime: '2026-10-01T09:00',
  });
  assert.ok(changed.includes('"opaque" : [  "keep" , 7 ]'));
  assert.deepEqual(value(changed).schedule, { opaque: ['keep', 7], weekDays: ['Friday'] });
  assert.equal(value(changed).startTime, '2026-10-01T09:00:00Z');
  assert.deepEqual(JSON.parse(changed).triggers[name].evaluatedRecurrence, { preserve: true });
  const opaque = document({
    frequency: 'Week',
    interval: 1,
    schedule: { hours: 9, weekDays: 'Monday' },
  });
  assert.equal(apply(opaque, {}), opaque);
  assert.deepEqual(value(apply(opaque, { interval: '2' })).schedule, {
    hours: 9,
    weekDays: 'Monday',
  });
});
