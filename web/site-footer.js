/* Footer navigation stays usable without JavaScript. */
for (const element of document.querySelectorAll('[data-copyright-year]')) {
  element.textContent = String(new Date().getUTCFullYear());
}
const legalPath = window.location.pathname.replace(/\/$/, '');
for (const link of document.querySelectorAll('.legal-nav a')) {
  if (link.getAttribute('href') === legalPath) link.setAttribute('aria-current', 'page');
}
