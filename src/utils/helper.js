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

export function isValidEmail(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 150 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

export function isStrongPassword(value) {
  return (
    typeof value === 'string' &&
    value.length >= 8 &&
    value.length <= 128 &&
    /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,128}$/.test(value)
  );
}

// Derives a safe [A-Za-z0-9._-]{3,50} username from an email prefix (with fallback).
export function deriveUsernameFromEmail(email, fallback = 'user') {
  const localPart = typeof email === 'string' ? email.trim().toLowerCase().split('@')[0] || '' : '';
  const cleaned = localPart
    .replace(/[^a-z0-9._-]+/g, '.')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 42);
  if (cleaned.length >= 3) return cleaned;
  const safeFallback = String(fallback || 'user')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '')
    .slice(0, 42);
  return safeFallback.length >= 3 ? safeFallback : `user_${Date.now().toString(36)}`;
}

// Derives a clean readable [a-z0-9._-] username from a person's full name (e.g. "Shayan Ali" -> "shayan.ali").
export function deriveUsernameFromName(fullName, fallback = 'user') {
  const cleaned = typeof fullName === 'string'
    ? fullName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '.')
        .replace(/^\.+|\.+$/g, '')
        .slice(0, 42)
    : '';
  if (cleaned.length >= 3) return cleaned;
  return deriveUsernameFromEmail(fallback, 'user');
}

// Ensures an auto-derived username does not collide with an existing user_account row.
export async function resolveUniqueUsername(db, baseUsername) {
  const base = String(baseUsername).slice(0, 42);
  let candidate = base;
  for (let suffix = 2; suffix <= 100; suffix++) {
    const { rows } = await db.query(
      'SELECT 1 FROM user_account WHERE lower(username) = lower($1)',
      [candidate]
    );
    if (rows.length === 0) return candidate;
    candidate = `${base}_${suffix}`;
  }
  return `${base.slice(0, 36)}_${Date.now().toString(36)}`;
}

// Builds a unique readable username from fullName (e.g. "Shayan Ali" -> "shayan.ali", "shayan.ali2").
export async function buildUniqueUsername(db, fullName, fallbackPrefix = 'user') {
  const base = deriveUsernameFromName(fullName, fallbackPrefix).slice(0, 42);
  let candidate = base;
  for (let suffix = 2; suffix <= 100; suffix++) {
    const { rows } = await db.query(
      'SELECT 1 FROM user_account WHERE lower(username) = lower($1)',
      [candidate]
    );
    if (rows.length === 0) return candidate;
    candidate = `${base}${suffix}`;
  }
  return `${base.slice(0, 36)}${Date.now().toString(36)}`;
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

// Validates a positive 32-bit integer database ID (not a numeric string).
export function isPositiveIntId(n) {
  return Number.isInteger(n) && n > 0 && n <= 2147483647;
}

// Converts 'YYYY-MM' (or 'YYYY-MM-01') to 'YYYY-MM-01'; returns null if invalid.
export function normalizeMonth(value) {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(value.trim());
  if (!m) return null;
  const monthNum = Number(m[2]);
  if (monthNum < 1 || monthNum > 12) return null;
  return `${m[1]}-${m[2]}-01`;
}

// Validates non-negative marks with at most 2 decimal places.
export function isMarks(v) {
  return (
    typeof v === 'number' &&
    Number.isFinite(v) &&
    v >= 0 &&
    Math.round(v * 100) === v * 100
  );
}