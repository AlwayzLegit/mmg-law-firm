/**
 * One cell of a CSV file an admin downloads and opens in a spreadsheet.
 *
 * Audit MMG-M6: names and descriptions come from the public enquiry form. A
 * value that starts with =, +, - or @ (also after spaces, or after a leading
 * tab, carriage return or line feed) is run as a formula by Excel, Numbers and
 * Sheets. Such a cell gets a leading single quote, which makes the program read
 * it as text. A plain number (a phone in E.164 form such as +13105550100, or
 * -12.5) is left alone: it holds no formula and the quote would spoil it.
 */
const FORMULA_START = /^[\s]*[=+\-@]|^[\t\r\n]/;
const PLAIN_NUMBER = /^[+-]?\d+(\.\d+)?$/;

export function csvCell(value: unknown): string {
  if (value == null) return "";
  let s = String(value);
  if (FORMULA_START.test(s) && !PLAIN_NUMBER.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
