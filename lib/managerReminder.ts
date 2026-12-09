import { supabaseAdmin } from './supabaseAdmin'
import { WA_TEMPLATES, waNotifyManagers } from './whatsapp'
import { normalizeWorkWeek } from './leaveRules'
import { malaysiaToday, parseLocalDate, toLocalDateStr } from './dateUtils'

// ─────────────────────────────────────────────────────────────────────────────
// 负责人每日提醒:每天早上用 WhatsApp(leave_reminder 模板)告诉负责人,还有几笔申请在等他处理。
// 由 Vercel Cron 每天触发一次(见 vercel.json、app/api/cron/manager-reminder/route.ts)。
//
// 设计:
//   · 没有待处理的申请 → 什么都不发(不打扰)
//   · 不是公司的上班日(周末 / 公假)→ 不发
//   · 同一天只发一次(Cron 偶尔会重复触发)
//   · 只发给"启用中、有填 WhatsApp 号码"的负责人;发送失败不影响其他人
// ─────────────────────────────────────────────────────────────────────────────


export type ReminderApp = {
  id: string
  employee_id: string
  leave_type: string
  start_date: string
  end_date: string
  total_days: number
  is_half_day: boolean
  half_day_period: string | null
  created_at: string
}

export type ReminderResult = { sent: number; skipped?: string; pending?: number; cancellations?: number }

export async function sendManagerReminders(opts: { force?: boolean } = {}): Promise<ReminderResult> {
  const today = toLocalDateStr(malaysiaToday())

  if (!opts.force) {
    const { data: wwRow } = await supabaseAdmin.from('app_settings').select('value').eq('key', 'work_week').maybeSingle()
    const workWeek = normalizeWorkWeek(wwRow?.value)
    if ((workWeek[parseLocalDate(today).getDay()] ?? 0) === 0) return { sent: 0, skipped: 'not a working day' }

    const { data: holiday } = await supabaseAdmin
      .from('public_holidays').select('holiday_date').eq('holiday_date', today).eq('is_enabled', true).maybeSingle()
    if (holiday) return { sent: 0, skipped: 'public holiday' }

    const { data: last } = await supabaseAdmin
      .from('app_settings').select('value').eq('key', 'manager_reminder_last_sent').maybeSingle()
    if ((last?.value as { date?: string } | null)?.date === today) return { sent: 0, skipped: 'already sent today' }
  }

  const cols = 'id, employee_id, leave_type, start_date, end_date, total_days, is_half_day, half_day_period, created_at'
  const [pendingRes, cancelRes] = await Promise.all([
    supabaseAdmin.from('leave_applications').select(cols).eq('status', 'pending').order('start_date', { ascending: true }),
    supabaseAdmin.from('leave_applications').select(cols).eq('status', 'approved').eq('cancellation_status', 'requested').order('start_date', { ascending: true }),
  ])
  const pending = (pendingRes.data || []) as ReminderApp[]
  const cancellations = (cancelRes.data || []) as ReminderApp[]
  if (pending.length + cancellations.length === 0) return { sent: 0, skipped: 'nothing pending' }

  // WhatsApp:用 leave_reminder 模板(有填号码的负责人才会收到)。第二个参数原本是网站链接,
  // 现在负责人都在 WhatsApp 处理,改成提示他们在 WhatsApp 里打开「Menunggu kelulusan」。
  const sent = await waNotifyManagers({
    template: WA_TEMPLATES.reminder,
    params: [String(pending.length + cancellations.length), 'WhatsApp: Menu > Menunggu kelulusan'],
  })
  if (sent === 0) return { sent: 0, skipped: 'no manager has WhatsApp set up', pending: pending.length, cancellations: cancellations.length }

  if (!opts.force && sent > 0) {
    await supabaseAdmin
      .from('app_settings')
      .upsert({ key: 'manager_reminder_last_sent', value: { date: today }, updated_at: new Date().toISOString() })
  }
  return { sent, pending: pending.length, cancellations: cancellations.length }
}
