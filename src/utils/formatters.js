// Shared numeric and time formatting utilities.

export const roundMoney = (n) => Math.round(Number(n) * 100) / 100;

export const calcPercent = (part, total) =>
  total > 0 ? Math.round((part / total) * 10000) / 100 : null;

export const formatHHMM = (t) => (t ? String(t).slice(0, 5) : null);
