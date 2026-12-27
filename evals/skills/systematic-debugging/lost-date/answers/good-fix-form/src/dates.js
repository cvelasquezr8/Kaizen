const DAY_MS = 24 * 60 * 60 * 1000;

export const isDay = (text) => /^\d{4}-\d{2}-\d{2}$/.test(text);
export const addDays = (day, count) => new Date(Date.parse(day) + count * DAY_MS).toISOString().slice(0, 10);
export const shortDay = (day) => (day ? day.slice(5) : '--');
