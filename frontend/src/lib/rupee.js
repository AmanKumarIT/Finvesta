import { createElement } from 'react';

// Plain string for use in chart tooltips, formatters, template literals
const Rs = '₱V';

// Colored React element for use in JSX display (renders ₱V with the .bv-symbol accent)
const BV = createElement('span', { className: 'bv-symbol' }, '₱V');

export default Rs;
export { Rs, BV };
