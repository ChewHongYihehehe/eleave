import { supabaseAdmin } from './supabaseAdmin'
import { waDownloadMedia, waSendButtons, waSendList, waSendText, waSendTemplate, WA_TEMPLATES } from './whatsapp'
import { fmtDays, fmtRange } from './notify'
import { MC_ALLOWED_TYPES } from './mcAttachments'

// ─────────────────────────────────────────────────────────────────────────────
// 在 WhatsApp 补交 MC:员工直接把照片 / PDF 发过来 → 选是哪一笔病假 → 附上去。
//
// 文件先上传到 mc-attachments(路径规则和网站一样:`${employee_id}/...`),
// 还没选好的文件路径放在按钮的 id 里(不用另外存);按下时会再检查
// 路径确实属于这个员工、病假也确实是他的,才写进去。
// ─────────────────────────────────────────────────────────────────────────────

export const MC_PICK_RE = /^mca:([0-9a-f-]{36}):(.+)$/
export const MC_CANCEL_RE = /^mcx:(.+)$/

type Emp = { id: string; full_name: string }

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'application/pdf': 'pdf' }

/** 员工发来图片 / 文件 */
export async function handleMcMedia(to: string, emp: Emp, msg: any) {
  const media = msg?.type === 'image' ? msg.image : msg?.type === 'document' ? msg.document : null
  const mime = String(media?.mime_type || '').split(';')[0].trim().toLowerCase()
  if (!media?.id) return
  if (!MC_ALLOWED_TYPES.includes(mime)) {
    await waSendText(to, '⚠️ Sila hantar MC sebagai gambar (JPG/PNG) atau PDF.')
    return
  }

  // 有哪些病假还没交 MC
  const { data: apps } = await supabaseAdmin
    .from('leave_applications')
    .select('id, start_date, end_date, total_days, is_half_day, half_day_period, status')
    .eq('employee_id', emp.id)
    .eq('leave_type', 'medical')
    .in('status', ['approved', 'pending'])
    .is('mc_attachment_path', null)
    .order('start_date', { ascending: false })
    .limit(9)
  const list = apps || []

  const file = await waDownloadMedia(media.id)
  if ('error' in file) {
    await waSendText(
      to,
      file.error === 'too_big'
        ? '⚠️ Fail terlalu besar (maks 5MB).'
        : '⚠️ Fail tidak dapat diterima. Sila cuba hantar sekali lagi.'
    )
    return
  }
  const path = `${emp.id}/${Date.now()}_wa.${EXT[mime] ?? 'bin'}`
  const { error } = await supabaseAdmin.storage.from('mc-attachments').upload(path, file.data, { contentType: mime, upsert: false })
  if (error) {
    console.error('[wa mc] upload failed', error.message)
    await waSendText(to, '⚠️ MC tidak dapat disimpan. Sila cuba lagi.')
    return
  }

  // HR 还没登记这笔病假:照片先存着,等 HR 登记病假时自动附上,并通知经理
  if (list.length === 0) {
    await supabaseAdmin.from('pending_mc_uploads').insert({ employee_id: emp.id, path })
    await waSendText(
      to,
      '📎 MC diterima. HR akan merekod cuti sakit anda dan MC ini akan dilampirkan secara automatik.\n\nMC received. HR will record your sick leave and attach this MC automatically.'
    )
    await notifyManagersMc(emp)
    return
  }

  const when = (a: (typeof list)[number]) => `${fmtRange(a.start_date, a.end_date, a.is_half_day ? a.half_day_period : null)} (${fmtDays(a.total_days)})`
  if (list.length === 1) {
    const a = list[0]
    await waSendButtons(
      to,
      `📎 MC diterima. Lampirkan pada cuti sakit ini?\nAttach to this sick leave?\n\n🏥 ${when(a)}${a.status === 'pending' ? ' ⏳' : ''}`,
      [
        { id: `mca:${a.id}:${path}`, title: '✅ Ya, lampirkan' },
        { id: `mcx:${path}`, title: 'Batal' },
      ]
    )
    return
  }
  await waSendList(
    to,
    '📎 MC diterima. Untuk cuti sakit yang mana?\nWhich sick leave is this MC for?',
    'Pilih',
    [
      ...list.map((a) => ({ id: `mca:${a.id}:${path}`, title: fmtRange(a.start_date, a.end_date).slice(0, 24), description: `${fmtDays(a.total_days)}${a.status === 'pending' ? ' · pending' : ''}` })),
      { id: `mcx:${path}`, title: 'Batal' },
    ]
  )
}

/** 按了「这一笔」 */
export async function attachMcFromChat(to: string, emp: Emp, appId: string, path: string) {
  if (!path.startsWith(`${emp.id}/`) || path.includes('..')) return
  const { data: app } = await supabaseAdmin
    .from('leave_applications')
    .select('id, employee_id, leave_type, status, start_date, end_date, total_days, is_half_day, half_day_period, mc_attachment_path')
    .eq('id', appId)
    .maybeSingle()
  if (!app || app.employee_id !== emp.id || app.leave_type !== 'medical' || !['approved', 'pending'].includes(app.status)) {
    await waSendText(to, '⚠️ Cuti ini tidak boleh dilampirkan MC.')
    return
  }
  const old = app.mc_attachment_path as string | null
  const { error } = await supabaseAdmin.from('leave_applications').update({ mc_attachment_path: path }).eq('id', app.id).eq('employee_id', emp.id)
  if (error) {
    await waSendText(to, '⚠️ Tidak berjaya. Sila cuba lagi.')
    return
  }
  // 原本有旧的(例如按了两次)就把旧文件删掉
  if (old && old !== path) await supabaseAdmin.storage.from('mc-attachments').remove([old])
  await waSendText(to, `✅ MC dilampirkan\n🏥 ${fmtRange(app.start_date, app.end_date, app.is_half_day ? app.half_day_period : null)} (${fmtDays(app.total_days)})`)
}

/** 按了「取消」:把刚上传的文件删掉 */
export async function cancelMcFromChat(to: string, emp: Emp, path: string) {
  if (path.startsWith(`${emp.id}/`) && !path.includes('..')) {
    // 只删还没被任何申请用到的
    const { data: used } = await supabaseAdmin.from('leave_applications').select('id').eq('mc_attachment_path', path).limit(1)
    if (!used || used.length === 0) await supabaseAdmin.storage.from('mc-attachments').remove([path])
  }
  await waSendText(to, 'OK, MC tidak dilampirkan.')
}

/** 员工发了 MC、但还没有病假记录:通知所有有 WhatsApp 的经理去登记 */
async function notifyManagersMc(emp: Emp) {
  const { data: mgrs } = await supabaseAdmin
    .from('employees')
    .select('id, full_name, nickname, whatsapp_phone')
    .eq('role', 'manager')
    .eq('is_active', true)
    .not('whatsapp_phone', 'is', null)
  const text = `${emp.full_name} telah menghantar gambar MC. Sila rekod cuti sakit beliau: Menu > Rekod MC pekerja. MC akan dilampirkan secara automatik.`
  for (const m of mgrs || []) {
    if (m.id === emp.id || !m.whatsapp_phone) continue
    // 24 小时内聊过天就能直接发文字;不行就用已审核的通知模板
    const ok = await waSendText(m.whatsapp_phone, `📎 ${text}`)
    if (!ok) await waSendTemplate(m.whatsapp_phone, WA_TEMPLATES.update, [m.nickname?.trim() || m.full_name, text])
  }
}
