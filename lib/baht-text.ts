// Amount in Thai words, e.g. 24,929.93 -> "สองหมื่นสี่พันเก้าร้อยยี่สิบเก้าบาทเก้าสิบสามสตางค์".
// Takes integer satang so no floating point is involved.

const DIGITS = ["", "หนึ่ง", "สอง", "สาม", "สี่", "ห้า", "หก", "เจ็ด", "แปด", "เก้า"];
const PLACES = ["", "สิบ", "ร้อย", "พัน", "หมื่น", "แสน"];

/** hasHigher: there are digits above this group (a lone final 1 is then read "เอ็ด"). */
function readGroup(n: number, hasHigher: boolean): string {
  const s = String(n);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const d = Number(s[i]);
    const place = s.length - 1 - i;
    if (d === 0) continue;
    if (place === 1) out += (d === 1 ? "" : d === 2 ? "ยี่" : DIGITS[d]) + "สิบ";
    else if (place === 0 && d === 1 && (n > 1 || hasHigher)) out += "เอ็ด";
    else out += DIGITS[d] + PLACES[place];
  }
  return out;
}

function readInteger(n: number, hasHigher = false): string {
  if (n < 1_000_000) return readGroup(n, hasHigher);
  return `${readInteger(Math.floor(n / 1_000_000))}ล้าน${readGroup(n % 1_000_000, true)}`;
}

export function bahtText(satang: number): string {
  if (!Number.isSafeInteger(satang) || satang < 0) throw new RangeError("satang must be a non-negative integer");
  const baht = Math.floor(satang / 100);
  const st = satang % 100;
  if (baht === 0 && st === 0) return "ศูนย์บาทถ้วน";
  return (baht ? `${readInteger(baht)}บาท` : "") + (st ? `${readInteger(st)}สตางค์` : "ถ้วน");
}
