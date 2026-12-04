export function xmltvTime(value: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*(Z|[+-]\d{4})?$/.exec(value.trim());
  if (!m) return NaN;
  const [, year, month, day, hour, minute, second = "00", zone = "Z"] = m;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}${zone === "Z" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(3)}`}`;
  return Date.parse(iso);
}
