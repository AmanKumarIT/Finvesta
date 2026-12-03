/**
 * @typedef {'admin' | 'user'} UserRole
 *
 * @typedef {Object} UserSession
 * @property {string} id
 * @property {string} email
 * @property {UserRole} role
 * @property {boolean} is_core_member
 * @property {string=} referral_code
 * @property {string=} full_name
 * @property {Record<string, any>=} [meta]
 */
