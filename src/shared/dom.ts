export function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

export function addOption(select: HTMLSelectElement, value: string, label = value): void {
  const opt = document.createElement('option');
  opt.value = value;
  opt.textContent = label;
  select.appendChild(opt);
}

/** Colours the track up to the thumb. CSS cannot read the value itself. */
export function paintSlider(slider: HTMLInputElement): void {
  const { value, min, max } = slider;
  const fill = (Number(value) - Number(min)) / (Number(max) - Number(min));
  slider.style.setProperty('--fill', String(fill));
}
