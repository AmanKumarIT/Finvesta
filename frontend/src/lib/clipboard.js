/**
 * Copy text to the clipboard and report whether it actually worked, so a
 * caller never says "Copied!" over an old clipboard value.
 *
 * Clipboard API first; where it is missing or refused (older in-app browsers,
 * non-secure contexts) fall back to selecting a hidden field and copying that.
 */
export async function copyText(text) {
  const value = String(text ?? '');
  if (!value) return false;
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const field = document.createElement('textarea');
    field.value = value;
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
    // Inside the open dialog if there is one, so its focus trap lets us select.
    const host = document.querySelector('[role="dialog"], [role="alertdialog"]') || document.body;
    host.appendChild(field);
    field.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    field.remove();
    return ok;
  }
}

export const COPY_FAILED = 'Could not copy — select the text and copy it manually';
