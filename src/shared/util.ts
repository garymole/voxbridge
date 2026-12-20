export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const RESTRICTED_PAGE_ERROR =
  'Chrome 不允许捕获浏览器内置页面音频，请切换到普通视频网页（如 YouTube / B站 / 网课页面）。';

export function isRestrictedPage(url = ''): boolean {
  return /^((chrome|edge|chrome-extension):\/\/|about:)/.test(url);
}
