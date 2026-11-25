/** Compact Chinese relative time for sidebar rows: 刚刚, N 分钟, 昨天, 周五, 10月28日. */
export function formatRelativeTime(value: number, now = Date.now()): string {
  const elapsed = Math.max(0, now - value);
  if (elapsed < 60_000) return "刚刚";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} 分钟`;
  const date = new Date(value);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const days = Math.ceil((today.getTime() - date.getTime()) / 86_400_000);
  if (days <= 0) return `${Math.floor(elapsed / 3_600_000)} 小时`;
  if (days === 1) return "昨天";
  if (days < 7) return ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][date.getDay()]!;
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}
