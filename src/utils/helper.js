import crypto from 'crypto';

// "12" -> 12, "abc" -> null, "0" -> null
export function parseId(value) {
  if (!/^\d+$/.test(String(value))) return null;
  const n = Number(value);
  return n > 0 && n <= 2147483647 ? n : null;
}

// Accepts 1730112345671 or 17301-1234567-1 and returns 17301-1234567-1 (or null if wrong)
export function normalizeCnic(value) {
  if (typeof value !== 'string' || !/^[\d\s-]+$/.test(value)) return null;
  const digits = value.replace(/\D/g, '');
  if (digits.length !== 13) return null;
  return `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`;
}

export function isValidPhone(value) {
  return typeof value === 'string' && /^[0-9+\-\s]{7,20}$/.test(value.trim());
}

// Only real dates in the form YYYY-MM-DD
export function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function isValidUsername(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{3,50}$/.test(value);
}

// Random temporary password: 8 letters + 2 digits, mixed up. No confusing letters (I, l, O, 0, 1).
export function generateTempPassword() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const chars = [];
  for (let i = 0; i < 8; i++) chars.push(letters[crypto.randomInt(letters.length)]);
  for (let i = 0; i < 2; i++) chars.push(digits[crypto.randomInt(digits.length)]);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

// ?page=2&limit=20  ->  { page, limit, offset }
export function getPagination(query) {
  let page = parseInt(query.page, 10);
  let limit = parseInt(query.limit, 10);
  if (!(page >= 1)) page = 1;
  if (!(limit >= 1)) limit = 20;
  if (limit > 100) limit = 100;
  return { page, limit, offset: (page - 1) * limit };
}