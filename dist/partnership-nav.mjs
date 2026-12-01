const guide = document.querySelector('.guide-nav');
const toggle = guide.querySelector('summary');

document.addEventListener('click', event => {
  if (guide.open && !guide.contains(event.target)) guide.open = false;
});

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !guide.open) return;
  guide.open = false;
  toggle.focus();
});

guide.addEventListener('focusout', event => {
  if (event.relatedTarget && !guide.contains(event.relatedTarget)) guide.open = false;
});
