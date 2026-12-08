import { randomBytes } from 'crypto'
import { supabaseAdmin } from './supabaseAdmin'
import { ACTOR_COLUMNS, type ActorEmployee } from './leaveSubmit'

// ─────────────────────────────────────────────────────────────────────────────
// WhatsApp 发给员工的「请假表格」专属链接。
//
// 网页本身没办法知道是谁在开 —— 所以由 WhatsApp 那边(已经知道对方的号码)
// 先产生一个随机、猜不到的 token,存进 whatsapp_apply_links,对应到这位员工。
// 打开链接 = 证明是收到这条 WhatsApp 的人,不用登录。
//   · 30 分钟后失效
//   · 成功提交一次后失效(失败可以改了再交)
// ─────────────────────────────────────────────────────────────────────────────

const LINK_MINUTES = 30

const appUrl = () => (process.env.APP_URL || '').replace(/\/+$/, '')

export async function createApplyLink(employeeId: string): Promise<string | null> {
  const token = randomBytes(24).toString('base64url')
  const { error } = await supabaseAdmin.from('whatsapp_apply_links').insert({
    token,
    employee_id: employeeId,
    expires_at: new Date(Date.now() + LINK_MINUTES * 60_000).toISOString(),
  })
  if (error) {
    console.error('[wa apply link] insert failed', error.message)
    return null
  }
  return `${appUrl()}/wa/apply/${token}`
}

export type ApplyLinkState =
  | { ok: true; employee: ActorEmployee & { whatsapp_phone: string | null } }
  | { ok: false; reason: 'not_found' | 'expired' | 'used' | 'inactive' }

export async function loadApplyLink(token: string): Promise<ApplyLinkState> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return { ok: false, reason: 'not_found' }
  const { data: link } = await supabaseAdmin
    .from('whatsapp_apply_links')
    .select('employee_id, expires_at, used_at')
    .eq('token', token)
    .maybeSingle()
  if (!link) return { ok: false, reason: 'not_found' }
  if (link.used_at) return { ok: false, reason: 'used' }
  if (new Date(link.expires_at).getTime() < Date.now()) return { ok: false, reason: 'expired' }
  const { data: emp } = await supabaseAdmin
    .from('employees')
    .select(`${ACTOR_COLUMNS}, whatsapp_phone`)
    .eq('id', link.employee_id)
    .maybeSingle()
  if (!emp || emp.is_active === false || emp.employment_type !== 'full_time') return { ok: false, reason: 'inactive' }
  return { ok: true, employee: emp as unknown as ActorEmployee & { whatsapp_phone: string | null } }
}

export async function markApplyLinkUsed(token: string) {
  await supabaseAdmin.from('whatsapp_apply_links').update({ used_at: new Date().toISOString() }).eq('token', token).is('used_at', null)
}
