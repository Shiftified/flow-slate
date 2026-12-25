// A recurrence timestamp is a stored wall clock, not the machine's local Date.
// Keep fractional seconds on unchanged clocks and never do timezone arithmetic.
const timestamp = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z)?$/;
const control = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?$/;

export function readRecurrenceStart(value: unknown) {
  if (typeof value !== 'string') return null;
  const match = timestamp.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > (days[month - 1] as number) ||
    Number(match[4]) > 23 ||
    Number(match[5]) > 59 ||
    Number(match[6]) > 59
  )
    return null;
  return {
    clock: value.slice(0, 19),
    fraction: match[7] ? `.${match[7]}` : '',
    zulu: match[8] === 'Z',
  };
}

export function writeRecurrenceStart(
  input: string,
  original: unknown,
  timeZone: 'none' | 'kept' | 'new',
) {
  const previous = readRecurrenceStart(original);
  if (!input.trim()) {
    // An unfamiliar stored expression/format is not an empty field to delete.
    if (typeof original === 'string' && original && !previous) return original;
    return '';
  }
  const match = control.exec(input.trim());
  if (!match) return null;
  const clock = `${match[1]}:${match[2] ?? '00'}`;
  if (!readRecurrenceStart(clock)) return null;
  // The service reads a trailing Z as UTC even beside a time zone. Only choosing
  // a new time zone asks for its wall clock instead.
  const suffix = timeZone === 'none' || (timeZone === 'kept' && previous?.zulu) ? 'Z' : '';
  if (previous?.clock === clock) return `${clock}${previous.fraction}${suffix}`;
  return `${clock}${suffix}`;
}
