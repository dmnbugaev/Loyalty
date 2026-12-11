/** РМК formatting helpers — money is stored in minor units (копейки). */

export function fmtRub(minor: number): string {
  return `${(minor / 100).toLocaleString('ru-RU', { maximumFractionDigits: 0 })} ₽`;
}

export function fmtDay(value: string): string {
  return new Date(value).toLocaleString('ru-RU', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}
