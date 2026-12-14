/**
 * Shared Firestore / ISO / epoch timestamp conversion helpers.
 */
const toDate = (value) => {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value.toDate === 'function') {
    const parsed = value.toDate();
    return parsed instanceof Date && !Number.isNaN(parsed.getTime()) ? parsed : null;
  }
  if (typeof value.toMillis === 'function') {
    const ms = value.toMillis();
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  if (typeof value === 'object' && (value._seconds !== undefined || value.seconds !== undefined)) {
    const seconds = Number(value._seconds ?? value.seconds);
    const nanos = Number(value._nanoseconds ?? value.nanoseconds ?? 0);
    if (Number.isFinite(seconds)) {
      return new Date(seconds * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1e6));
    }
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const toTimestampMs = (value) => {
  const date = toDate(value);
  return date ? date.getTime() : 0;
};

const formatIsoDate = (value, fallback = '') => {
  const date = toDate(value);
  return date ? date.toISOString() : fallback;
};

module.exports = {
  toDate,
  toTimestampMs,
  formatIsoDate
};
