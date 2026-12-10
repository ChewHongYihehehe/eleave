import { createHmac, timingSafeEqual } from 'crypto'
import { supabaseAdmin } from './supabaseAdmin'

// ─────────────────────────────────────────────────────────────────────────────
// 负责人(is_owner)在 WhatsApp「⚙️ Tetapan」里按一下 → 收到一条管理页面链接。
// 链接本身带签名(谁、哪一页、几点过期),所以不用登录、也不用另外存数据库。
//   · 30 分钟内有效,期间可以改很多次
//   · 每一次打开 / 保存,服务器都会再确认这个人现在还是「启用中的负责人」
// ─────────────────────────────────────────────────────────────────────────────

/** 一页的种类;'all' = 一条链接打开整个 Tetapan(上面有分页可以切换) */
export type AdminTab = 'holidays' | 'staff' | 'hours' | 'week' | 'yearend'
export type AdminKind = AdminTab | 'all'
export const ADMIN_TABS: AdminTab[] = ['staff', 'holidays', 'hours', 'week', 'yearend']
export const ADMIN_KINDS: AdminKind[] = [...ADMIN_TABS, 'all']

/** 'all' 链接可以看任何一页;单页链接只能看自己那一页 */
export function resolveTab(kind: AdminKind, wanted: unknown): AdminTab {
  if (kind !== 'all') return kind
  return ADMIN_TABS.includes(wanted as AdminTab) ? (wanted as AdminTab) : 'staff'
}

const LINK_MINUTES = 30
const appUrl = () => (process.env.APP_URL || '').replace(/\/+$/, '')

function sign(payload: string): string {
  const secret = process.env.WHATSAPP_APP_SECRET || ''
  return createHmac('sha256', 'wa-admin:' + secret).update(payload).digest('base64url').slice(0, 32)
}

export function createAdminLink(employeeId: string, kind: AdminKind): string {
  const exp = Math.floor(Date.now() / 1000) + LINK_MINUTES * 60
  const payload = Buffer.from(`${employeeId}|${kind}|${exp}`).toString('base64url')
  return `${appUrl()}/wa/admin/${payload}.${sign(payload)}`
}

export type AdminOwner = { id: string; full_name: string }

export type AdminLinkState =
  | { ok: true; kind: AdminKind; owner: AdminOwner }
  | { ok: false; reason: 'invalid' | 'expired' | 'not_owner' }

export async function verifyAdminLink(token: string): Promise<AdminLinkState> {
  if (!process.env.WHATSAPP_APP_SECRET) return { ok: false, reason: 'invalid' }
  const m = /^([A-Za-z0-9_-]{10,200})\.([A-Za-z0-9_-]{32})$/.exec(token)
  if (!m) return { ok: false, reason: 'invalid' }
  const expected = Buffer.from(sign(m[1]))
  const got = Buffer.from(m[2])
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return { ok: false, reason: 'invalid' }
  const [empId, kind, expStr] = Buffer.from(m[1], 'base64url').toString().split('|')
  if (!ADMIN_KINDS.includes(kind as AdminKind)) return { ok: false, reason: 'invalid' }
  if (!(Number(expStr) > Date.now() / 1000)) return { ok: false, reason: 'expired' }
  const { data: emp } = await supabaseAdmin
    .from('employees')
    .select('id, full_name, is_owner, is_active')
    .eq('id', empId)
    .maybeSingle()
  if (!emp || !emp.is_owner || emp.is_active === false) return { ok: false, reason: 'not_owner' }
  return { ok: true, kind: kind as AdminKind, owner: { id: emp.id, full_name: emp.full_name } }
}
