// One date style for the whole app, so a date never depends on the phone's
// own format ("10/2/2026" reads as 2 October on one device and 10 February on
// another). Month is always a word. Times are in the viewer's own timezone.

const DATE = { day: 'numeric', month: 'short', year: 'numeric' };
const DATE_TIME = { ...DATE, hour: '2-digit', minute: '2-digit' };

/** "2 Oct 2026" */
export function formatDate(value) {
  return new Date(value).toLocaleDateString('en-IN', DATE);
}

/** "2 Oct 2026, 08:30 am" */
export function formatDateTime(value) {
  return new Date(value).toLocaleString('en-IN', DATE_TIME);
}
