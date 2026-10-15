// Progressive enhancement only: public content and links are already in the HTML.
const button = document.querySelector('.site-menu-button');
const navigation = document.getElementById('site-navigation');
if (button && navigation) {
  const setOpen = open => {
    navigation.dataset.open = String(open);
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
    if (open) navigation.querySelector('a')?.focus();
  };
  button.addEventListener('click', () => setOpen(button.getAttribute('aria-expanded') !== 'true'));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && button.getAttribute('aria-expanded') === 'true') {
      setOpen(false);
      button.focus();
    }
  });
  document.documentElement.classList.add('js');
}
