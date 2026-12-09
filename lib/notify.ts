import { waNotifyEmployee, waNotifyManagers, type WaManagerNotice } from './whatsapp'

// ─────────────────────────────────────────────────────────────────────────────
// 通知(只给服务器端用)。现在只走 WhatsApp(Telegram 已移除)。
// 通知是"附加功能",失败绝对不能让「提交申请」「批准假期」跟着失败 —— 这里都不 throw。
// 文字沿用 HTML 小标签(<b>),送 WhatsApp 前会转成 *粗体*(见 lib/whatsapp.ts)。
// ─────────────────────────────────────────────────────────────────────────────

/** parse_mode=HTML 时,用户输入的文字(姓名、理由)必须转义,否则含 < > & 会让整条消息发送失败 */
export function esc(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** 网站网址,用来在通知里放链接。没设就不放链接。 */
export function appLink(path: string): string | null {
  const base = (process.env.APP_URL || '').replace(/\/+$/, '')
  return base ? `${base}${path}` : null
}

// 通知只发 WhatsApp,而 WhatsApp 一律用马来文
const MONTHS = ['Jan', 'Feb', 'Mac', 'Apr', 'Mei', 'Jun', 'Jul', 'Ogo', 'Sep', 'Okt', 'Nov', 'Dis']
function fmtDate(iso: string, withYear: boolean) {
  const [y, m, d] = iso.split('-').map(Number)
  return `${d} ${MONTHS[m - 1]}${withYear ? ` ${y}` : ''}`
}

/** "12 Okt – 14 Okt 2026";同一天 "12 Okt 2026";半天会加上 (pagi)/(petang) */
export function fmtRange(start: string, end: string, halfDayPeriod?: string | null) {
  const half = halfDayPeriod ? (halfDayPeriod === 'pm' ? ' (petang)' : ' (pagi)') : ''
  if (start === end) return `${fmtDate(start, true)}${half}`
  const sameYear = start.slice(0, 4) === end.slice(0, 4)
  return `${fmtDate(start, !sameYear)} – ${fmtDate(end, true)}`
}

export function fmtDays(n: number) {
  const v = Number(n)
  const s = Number.isInteger(v) ? String(v) : v.toFixed(1)
  return `${s} hari`
}

/** 通知某一位员工(没填 WhatsApp 号码就静默跳过) */
export async function notifyEmployee(employeeId: string, html: string): Promise<void> {
  await waNotifyEmployee(employeeId, html)
}

/** 通知所有启用中、有填 WhatsApp 号码的负责人(excludeEmployeeId:不通知某人自己) */
export async function notifyManagers(_html: string, excludeEmployeeId?: string, _options?: unknown, wa?: WaManagerNotice): Promise<void> {
  if (wa) await waNotifyManagers(wa, excludeEmployeeId)
}
