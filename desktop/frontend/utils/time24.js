// Pure 24-hour (00:00 - 23:59) input formatting & validation utilities.
// Independent of OS/Chromium locale so Windows 12h AM/PM settings never break input.

export const TIME_24_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidTime24(value) {
  return TIME_24_REGEX.test(String(value || '').trim());
}

export function formatTypedTime24(rawValue, prevValue = '') {
  const raw = String(rawValue ?? '');
  if (!raw.trim()) return '';

  // If the user explicitly typed or kept a colon, format hour and minute parts separately
  if (raw.includes(':')) {
    const [hPart = '', mPart = ''] = raw.split(':');
    let hDigits = hPart.replace(/\D/g, '').slice(0, 2);
    let mDigits = mPart.replace(/\D/g, '').slice(0, 2);

    if (hDigits.length === 2 && Number(hDigits) > 23) {
      hDigits = '23';
    }
    if (mDigits.length === 2 && Number(mDigits) > 59) {
      mDigits = '59';
    }
    if (!hDigits && !mDigits) return '';
    return `${hDigits}:${mDigits}`;
  }

  const digits = raw.replace(/\D/g, '').slice(0, 4);
  if (!digits) return '';

  // Allow smooth Backspace across the colon (e.g. "08:3" -> Backspace -> "08:" or "08")
  const prevClean = String(prevValue || '').trim();
  const isDeleting = raw.length < prevClean.length;

  if (digits.length === 1) {
    return digits;
  }

  if (digits.length === 2) {
    const first = Number(digits[0]);
    const two = Number(digits);
    // Single-digit hour 3..9 followed by first minute digit (e.g. "83" -> "08:3")
    if (first >= 3) {
      const mFirst = Number(digits[1]) > 5 ? '5' : digits[1];
      return `0${digits[0]}:${mFirst}`;
    }
    if (two > 23) {
      return '23';
    }
    return isDeleting ? digits : `${digits}:`;
  }

  // 3 or 4 digits without colon
  const first = Number(digits[0]);
  let hStr;
  let mStr;
  if (first >= 3) {
    hStr = `0${digits[0]}`;
    mStr = digits.slice(1, 3);
  } else {
    let hNum = Number(digits.slice(0, 2));
    if (hNum > 23) hNum = 23;
    hStr = String(hNum).padStart(2, '0');
    mStr = digits.slice(2, 4);
  }

  if (mStr.length === 1 && Number(mStr) > 5) {
    mStr = `0${mStr}`;
  } else if (mStr.length === 2 && Number(mStr) > 59) {
    mStr = '59';
  }

  return `${hStr}:${mStr}`;
}

export function finalizeTime24OnBlur(rawValue) {
  const trimmed = String(rawValue || '').trim();
  if (!trimmed) return '';

  if (trimmed.includes(':')) {
    const [hPart = '', mPart = ''] = trimmed.split(':');
    const hDigits = hPart.replace(/\D/g, '').slice(0, 2);
    const mDigits = mPart.replace(/\D/g, '').slice(0, 2);
    if (!hDigits && !mDigits) return '';
    const h = Math.max(0, Math.min(23, Number(hDigits || 0)));
    const m = Math.max(0, Math.min(59, Number(mDigits || 0)));
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  const digits = trimmed.replace(/\D/g, '').slice(0, 4);
  if (!digits) return '';
  if (digits.length <= 2) {
    const h = Math.max(0, Math.min(23, Number(digits)));
    return `${String(h).padStart(2, '0')}:00`;
  }
  const formatted = formatTypedTime24(digits);
  return finalizeTime24OnBlur(formatted);
}

export function validateTime24Window(rawFrom, rawTo) {
  const from = finalizeTime24OnBlur(rawFrom);
  const to = finalizeTime24OnBlur(rawTo);

  if (!from && !to) {
    return { valid: true, active_from: null, active_to: null };
  }
  if (!from || !to) {
    return {
      valid: false,
      error: 'Vui lòng nhập đủ cả giờ bắt đầu và giờ kết thúc (00:00 – 23:59), hoặc xóa trống cả 2 ô để chạy 24/7.',
    };
  }
  if (!isValidTime24(from) || !isValidTime24(to)) {
    return {
      valid: false,
      error: 'Khung giờ không hợp lệ. Vui lòng nhập theo chuẩn 24 giờ từ 00:00 đến 23:59.',
    };
  }
  return { valid: true, active_from: from, active_to: to };
}
