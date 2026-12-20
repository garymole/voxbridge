// Loaded in <head> of the settings page and the popup, before the stylesheet paints. The choice is kept in localStorage because
// chrome.storage is asynchronous and would show the wrong theme first.
const STORAGE_KEY = 'voxbridge_theme';
const systemDark = matchMedia('(prefers-color-scheme: dark)');

function applyTheme(): void {
  const saved = localStorage.getItem(STORAGE_KEY);
  const choice = saved === 'light' || saved === 'dark' ? saved : 'system';
  document.documentElement.dataset.theme =
    choice === 'system' ? (systemDark.matches ? 'dark' : 'light') : choice;
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name="theme"]')) {
    radio.checked = radio.value === choice;
  }
}

applyTheme();
systemDark.addEventListener('change', applyTheme);
window.addEventListener('storage', applyTheme); // Changed on another extension page.
document.addEventListener('DOMContentLoaded', applyTheme);
document.addEventListener('change', ({ target }) => {
  if (!(target instanceof HTMLInputElement) || target.name !== 'theme') return;
  localStorage.setItem(STORAGE_KEY, target.value);
  applyTheme();
});
