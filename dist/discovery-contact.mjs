// Accept customary printed phone numbers; only digits, a leading + and an optional
// numeric extension are ever passed to a device's telephone handler.
export function dialablePhone(phone) {
  if (typeof phone !== 'string') return null;
  const display = phone.trim();
  if (display.length > 40) return null;
  const parts = /^(\+?[\d(][\d(). /\p{Zs}\p{Pd}]*?)(?: *(?:ext(?:ension)?\.?|x|#) *(\d{1,8}))?$/iu.exec(display.normalize('NFKC'));
  if (!parts) return null;
  const main = parts[1].replace(/^(\+\d{1,3}[ .-]*)\(0\)/u, '$1').replace(/[^\d+]/gu, '');
  if (!/^\+?\d{3,15}$/u.test(main)) return null;
  return main + (parts[2] ? ';ext=' + parts[2] : '');
}

export const validPhone = phone => dialablePhone(phone) !== null;

export function validDescription(description) {
  if (typeof description !== 'string') return false;
  const text = description.trim();
  return text.length > 0 && text.length <= 500 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text);
}
