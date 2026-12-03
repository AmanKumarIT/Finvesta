// Accounts the owner has ordered out of EVERY admin Excel/CSV download
// (2026-09-22). This is in addition to the Legacy ROI override filter and is
// deliberately scoped to ExportService only: turnover, leaderboard, referral
// views and the admin UI are NOT affected by this list.
//
// Emails are stored lowercase (AuthService lowercases on register/update), so
// an exact lowercase match is sufficient. Keep entries lowercase and unique.
const EXPORT_EXCLUDED_EMAILS = Object.freeze([
  'pawan561981+ll@gmail.com',
  'sonu.9717240602@gmail.com',
  'raghuvanshipramod73+mraju@gmail.com',
  'raj.cold12+l@gmail.com',
  'raj.cold12@gmail.com',
  'rssikarwar2005@gmail.com',
  'sumitraghuvanshi2681993+m@gmail.com',
  'nikhilraghuvanshi24042000+m@gmail.com',
  'nikhilraghuvanshi24042000@gmail.com',
  'sumitraghuvanshi2681993@gmail.com',
  'sonusharma5687+in@gmail.com',
  'sonusharma5687+ds@gmail.com',
  'hemlatasharma373@gmail.com',
  'pawan561981+sc@gmail.com',
  'manvirsharma.ms+s@gmail.com',
  'manvirsharma.ms@gmail.com',
  'kuber.finnet+p@gmail.com',
  'kuber.finnet@gmail.com',
  'raghuvanshipramod73+p@gmail.com',
  'sonusharma5687@gmail.com',
  'shivkumaraug@gmail.com',
  'krishna956051+hm@gmail.com',
  'pawan561981+rc@gmail.com',
  'pawan561981+sd@gmail.com',
  'sanjaychoubey75+sk@gmail.com',
]);

module.exports = { EXPORT_EXCLUDED_EMAILS };
