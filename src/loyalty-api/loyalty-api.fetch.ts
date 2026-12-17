/** Injectable fetch so tests can stub MoySklad retailstore lookups. */
export const MS_FETCH = Symbol("MS_FETCH");
export type MsFetchLike = (
  url: string,
  init?: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
