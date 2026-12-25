import { type analyzeDefinition, jsonPointer, type SourceSpan } from './analysis.js';
import { isRecord, structurallyEqual } from './definition.js';
import { readRecurrenceStart, writeRecurrenceStart } from './recurrence-time.js';
import { WINDOWS_TIME_ZONE_IDS } from './windows-time-zones.js';

// Microsoft recurrence trigger schema; never normalize existing schedules.
export const RECURRENCE_LIMITS = {
  Second: 9999999,
  Minute: 72000,
  Hour: 12000,
  Day: 500,
  Week: 71,
  Month: 16,
} as const;
export const WEEKDAYS = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const;
export type Frequency = keyof typeof RECURRENCE_LIMITS;
export type RecurrenceForm = {
  frequency: Frequency;
  interval: string;
  startTime: string;
  timeZone: string;
  hoursText: string;
  minutesText: string;
  weekDays: string[];
};
type Analysis = ReturnType<typeof analyzeDefinition>;
type ValidAnalysis = Extract<Analysis, { ok: true }>;
type Edit = { span: SourceSpan; replacement: string };
type Changes = Map<string, unknown>;

export function recurrenceSettings(analysis: Analysis) {
  if (!analysis.ok) return [];
  const {
    source: { values },
    text,
  } = analysis;
  return Object.entries(analysis.definition.triggers).flatMap(([name, trigger]) => {
    if (!isRecord(trigger) || trigger.type !== 'Recurrence' || !isRecord(trigger.recurrence))
      return [];
    const value = trigger.recurrence;
    if (
      typeof value.frequency !== 'string' ||
      !Object.hasOwn(RECURRENCE_LIMITS, value.frequency) ||
      !(
        Number.isSafeInteger(value.interval) ||
        (typeof value.interval === 'string' && /^[1-9]\d*$/.test(value.interval))
      )
    )
      return [];
    const path = ['triggers', name, 'recurrence'];
    const span = values.get(jsonPointer(path));
    if (!span) return [];
    const preservedFields = new Map<
      keyof RecurrenceForm | 'schedule',
      { field: string; span: SourceSpan; text: string }
    >();
    function preserve(key: keyof RecurrenceForm | 'schedule', ...parts: string[]) {
      const source = values.get(jsonPointer([...path, ...parts]));
      if (source)
        preservedFields.set(key, {
          field: parts.join('.'),
          span: source,
          text: text.slice(source.start, source.end),
        });
    }
    const schedule = isRecord(value.schedule) ? value.schedule : {};
    if (value.schedule !== undefined && !isRecord(value.schedule)) preserve('schedule', 'schedule');
    function clockList(key: 'hours' | 'minutes', max: number) {
      const list = schedule[key];
      if (list === undefined) return '';
      if (Array.isArray(list) && list.every((n) => Number.isInteger(n) && n >= 0 && n <= max))
        return list.join(', ');
      preserve(`${key}Text`, 'schedule', key);
      return '';
    }
    const days = typeof schedule.weekDays === 'string' ? [schedule.weekDays] : schedule.weekDays;
    const knownDays =
      Array.isArray(days) && days.every((day) => WEEKDAYS.some((known) => known === day));
    if (days !== undefined && !knownDays) preserve('weekDays', 'schedule', 'weekDays');
    const start = readRecurrenceStart(value.startTime);
    if (value.startTime !== undefined && !start) preserve('startTime', 'startTime');
    if (value.timeZone !== undefined && typeof value.timeZone !== 'string')
      preserve('timeZone', 'timeZone');
    const form: RecurrenceForm = {
      frequency: value.frequency as Frequency,
      interval: String(value.interval),
      startTime: start?.clock ?? '',
      timeZone: typeof value.timeZone === 'string' ? value.timeZone : '',
      hoursText: clockList('hours', 23),
      minutesText: clockList('minutes', 59),
      weekDays: knownDays ? days : [],
    };
    const unsupported = [
      ...Object.keys(value).filter(
        (key) => !['frequency', 'interval', 'startTime', 'timeZone', 'schedule'].includes(key),
      ),
      ...Object.keys(schedule)
        .filter((key) => !['hours', 'minutes', 'weekDays'].includes(key))
        .map((key) => `schedule.${key}`),
    ];
    return [{ name, value, path, span, form, unsupported, preservedFields }];
  });
}

function integerList(text: string, maximum: number) {
  if (!text.trim()) return [];
  const parts = text.split(',').map((part) => part.trim());
  if (parts.some((part) => !/^\d+$/.test(part) || Number(part) > maximum)) return null;
  return parts.map(Number);
}
function change(changes: Changes, key: string, previous: unknown, next: unknown) {
  if (!structurallyEqual(previous, next)) changes.set(key, next);
}
// Deletion removes every duplicate occurrence of the selected property, so an
// older shadowed value cannot reappear. All other raw JSON is kept verbatim.
function propertyEdits(analysis: ValidAnalysis, path: string[], changes: Changes): Edit[] {
  const pointer = jsonPointer(path);
  const members = analysis.source.properties.get(pointer) ?? [];
  const object = analysis.source.values.get(pointer) as SourceSpan;
  const removed = (name: string) => changes.has(name) && changes.get(name) === undefined;
  const edits: Edit[] = [];
  for (let index = 0; index < members.length; ) {
    const first = members[index];
    if (!first || !removed(first.name)) {
      index++;
      continue;
    }
    const before = members[index - 1];
    let last = first;
    while (index < members.length && removed((members[index] as (typeof members)[number]).name)) {
      last = members[index] as (typeof members)[number];
      index++;
    }
    const after = members[index];
    edits.push({
      span: {
        start: before ? before.value.end : first.key.start,
        end: !before && after ? after.key.start : last.value.end,
      },
      replacement: '',
    });
  }
  const additions: [string, unknown][] = [];
  for (const [key, value] of changes) {
    if (value === undefined) continue;
    const existing = [...members].reverse().find((member) => member.name === key);
    if (existing) edits.push({ span: existing.value, replacement: JSON.stringify(value) });
    else additions.push([key, value]);
  }
  if (additions.length) {
    const retained = members.filter((member) => !removed(member.name));
    const first = members[0];
    const last = retained.at(-1);
    const position = last?.value.end ?? first?.key.start ?? object.start + 1;
    const lineStart = analysis.text.lastIndexOf('\n', (first?.key.start ?? object.start) - 1) + 1;
    const indent = first ? analysis.text.slice(lineStart, first.key.start) : '';
    const separator = first && /^[\t ]*$/.test(indent) ? `\n${indent}` : ' ';
    edits.push({
      span: { start: position, end: position },
      replacement:
        (last ? `,${separator}` : '') +
        additions
          .map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`)
          .join(`,${separator}`),
    });
  }
  return edits;
}

export function planRecurrence(analysis: Analysis, name: string, form: RecurrenceForm) {
  const item = recurrenceSettings(analysis).find((candidate) => candidate.name === name);
  if (!analysis.ok || !item) return { ok: false as const, error: 'unavailable' as const };
  const frequency = form.frequency;
  if (
    !Object.hasOwn(RECURRENCE_LIMITS, frequency) ||
    !/^[1-9]\d*$/.test(form.interval) ||
    !Number.isSafeInteger(Number(form.interval)) ||
    Number(form.interval) > RECURRENCE_LIMITS[frequency]
  )
    return { ok: false as const, error: 'invalidInterval' as const };
  const changes: Changes = new Map();
  change(changes, 'frequency', item.value.frequency, frequency);
  if (form.interval !== item.form.interval) changes.set('interval', Number(form.interval));
  for (const key of item.preservedFields.keys()) {
    if (key !== 'schedule' && !structurallyEqual(form[key], item.form[key]))
      return { ok: false as const, error: 'unsupportedSchedule' as const };
  }
  const timeZoneChanged = form.timeZone !== item.form.timeZone;
  const startChanged = form.startTime !== item.form.startTime;
  if (
    timeZoneChanged &&
    form.timeZone.trim() &&
    !WINDOWS_TIME_ZONE_IDS.some((id) => id === form.timeZone.trim())
  )
    return { ok: false as const, error: 'invalidTimeZone' as const };
  if (timeZoneChanged)
    change(changes, 'timeZone', item.value.timeZone, form.timeZone.trim() || undefined);
  if (startChanged || (timeZoneChanged && readRecurrenceStart(item.value.startTime))) {
    const start = writeRecurrenceStart(
      form.startTime,
      item.value.startTime,
      !form.timeZone.trim() ? 'none' : timeZoneChanged ? 'new' : 'kept',
    );
    if (start === null) return { ok: false as const, error: 'invalidStart' as const };
    change(changes, 'startTime', item.value.startTime, start || undefined);
  }
  const scheduleChanges: Changes = new Map();
  const schedule = isRecord(item.value.schedule) ? item.value.schedule : {};
  for (const [key, input, original, maximum] of [
    ['hours', form.hoursText, item.form.hoursText, 23],
    ['minutes', form.minutesText, item.form.minutesText, 59],
  ] as const) {
    if (input === original) continue;
    const values = integerList(input, maximum);
    if (!values) return { ok: false as const, error: 'invalidSchedule' as const };
    if (values.length && frequency !== 'Day' && frequency !== 'Week')
      return { ok: false as const, error: 'scheduleConflict' as const };
    change(scheduleChanges, key, schedule[key], values.length ? values : undefined);
  }
  if (!structurallyEqual(form.weekDays, item.form.weekDays)) {
    if (form.weekDays.some((day) => !WEEKDAYS.some((known) => day === known)))
      return { ok: false as const, error: 'invalidSchedule' as const };
    if (form.weekDays.length && frequency !== 'Week')
      return { ok: false as const, error: 'scheduleConflict' as const };
    change(
      scheduleChanges,
      'weekDays',
      schedule.weekDays,
      form.weekDays.length ? form.weekDays : undefined,
    );
  }
  if (
    (scheduleChanges.size || frequency !== item.form.frequency) &&
    Object.hasOwn(item.value, 'schedule') &&
    !isRecord(item.value.schedule)
  )
    return { ok: false as const, error: 'unsupportedSchedule' as const };
  const nextSchedule = { ...schedule };
  for (const [key, value] of scheduleChanges) {
    if (value === undefined) delete nextSchedule[key];
    else nextSchedule[key] = value;
  }
  if (frequency !== item.form.frequency) {
    const present = (key: string) => {
      const value = nextSchedule[key];
      return value !== undefined && (!Array.isArray(value) || value.length > 0);
    };
    if (
      (present('weekDays') && frequency !== 'Week') ||
      ((present('hours') || present('minutes')) && frequency !== 'Day' && frequency !== 'Week') ||
      ((present('monthDays') || present('monthlyOccurrences')) && frequency !== 'Month') ||
      Object.keys(nextSchedule).some(
        (key) => !['hours', 'minutes', 'weekDays', 'monthDays', 'monthlyOccurrences'].includes(key),
      )
    )
      return { ok: false as const, error: 'scheduleConflict' as const };
  }
  let edits: Edit[] = [];
  if (scheduleChanges.size) {
    if (!Object.keys(nextSchedule).length) changes.set('schedule', undefined);
    else if (!isRecord(item.value.schedule)) changes.set('schedule', nextSchedule);
    else edits = propertyEdits(analysis, [...item.path, 'schedule'], scheduleChanges);
  }
  edits.push(...propertyEdits(analysis, item.path, changes));
  let replacement = analysis.text.slice(item.span.start, item.span.end);
  for (const edit of edits.sort((a, b) => b.span.start - a.span.start || b.span.end - a.span.end)) {
    const start = edit.span.start - item.span.start;
    const end = edit.span.end - item.span.start;
    replacement = replacement.slice(0, start) + edit.replacement + replacement.slice(end);
  }
  return { ok: true as const, span: item.span, replacement, changed: edits.length > 0 };
}
