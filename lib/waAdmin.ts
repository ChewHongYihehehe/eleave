import { supabaseAdmin } from './supabaseAdmin'
import { logAudit } from './auditLog'
import { normalizeWhatsAppPhone, waSendButtons, waSendLinkButton, waSendList, waSendText } from './whatsapp'
import { createAdminLink, type AdminKind } from './waAdminLink'
import { sendStaffPicker, type WaEmployee } from './waSelfService'
import { T } from './waText'

// ─────────────────────────────────────────────────────────────────────────────
// 「Tetapan」:只有老板账号(employees.is_owner = true)能用。
//   · 停用员工(离职)—— 和网站一样:封锁登录账号 + is_active = false + 审计日志
//   · 改 WhatsApp 号码 —— 下一条文字就是新号码(记在 whatsapp_sessions,30 分钟有效)
// 每个动作都会再检查一次是不是老板,不只是看选单。
// 老板自己的账号受保护,这里改不到(和网站一样)。
// ─────────────────────────────────────────────────────────────────────────────

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
export const ADM_PICK_RE = new RegExp(`^adm:(${UUID})$`)
export const ADM_PHONE_RE = new RegExp(`^admp:(${UUID})$`)
export const ADM_STOP_RE = new RegExp(`^admx:(${UUID})$`)
export const ADM_STOP_OK_RE = new RegExp(`^admxy:(${UUID})$`)

const BAN_FOREVER = '876000h'
const SESSION_MINUTES = 30

export const isOwner = (emp: WaEmployee | null) => !!emp?.is_owner

export async function sendAdminMenu(to: string) {
  await waSendList(to, '⚙️ *Tetapan*', 'Pilih', [
    { id: 'm:adm_staff', title: '👥 Urus pekerja', description: 'Tukar nombor, berhenti kerja' },
    { id: 'm:adm_l:staff', title: '➕ Tambah / ubah pekerja', description: 'Borang: pekerja baru, nama, tarikh, cuti' },
    { id: 'm:adm_l:holidays', title: '📅 Cuti umum', description: 'Tambah, matikan atau padam' },
    { id: 'm:adm_l:hours', title: '⏱️ Jam sambilan', description: 'Jam sebulan pekerja separuh masa' },
    { id: 'm:adm_l:week', title: '🗓️ Hari bekerja', description: 'Hari penuh / separuh / cuti' },
    { id: 'm:adm_l:yearend', title: '📦 Tutup tahun', description: 'Bawa baki cuti tahunan ke tahun baru' },
  ])
}

const LINK_TEXT: Record<AdminKind, string> = {
  all: '⚙️ *Tetapan*',
  staff: '➕ *Tambah / ubah pekerja*',
  holidays: '📅 *Cuti umum*',
  hours: '⏱️ *Jam sambilan*',
  week: '🗓️ *Hari bekerja*',
  yearend: '📦 *Tutup tahun*',
}
export const ADM_LINK_RE = /^m:adm_l:(staff|holidays|hours|week|yearend)$/

/** 发管理页面链接(只给老板;webhook 已检查,这里再确认一次) */
export async function sendAdminLink(to: string, emp: WaEmployee, kind: AdminKind) {
  if (!isOwner(emp)) return
  const url = createAdminLink(emp.id, kind)
  const ok = await waSendLinkButton(to, `${LINK_TEXT[kind]}\n\nTekan butang di bawah untuk buka halaman. Pautan sah selama 30 minit — jangan kongsi dengan orang lain.`, 'Buka', url)
  if (!ok) await waSendText(to, `${LINK_TEXT[kind]}\n${url}\n\n(Pautan sah 30 minit — jangan kongsi.)`)
}

export async function sendAdminStaffPicker(to: string, page = 0) {
  await sendStaffPicker(to, page, 'adm')
}

type Target = { id: string; full_name: string; employee_no: number | null; employment_type: string; whatsapp_phone: string | null; is_active: boolean; is_owner: boolean | null; auth_user_id: string | null }

async function loadTarget(id: string): Promise<Target | null> {
  const { data } = await supabaseAdmin
    .from('employees')
    .select('id, full_name, employee_no, employment_type, whatsapp_phone, is_active, is_owner, auth_user_id')
    .eq('id', id)
    .maybeSingle()
  return (data as Target | null) ?? null
}

const showPhone = (p: string | null) => (p ? `+${p}` : '(tiada)')

/** 选了一位员工 → 显示资料 + 可以做的事 */
export async function sendAdminStaffActions(to: string, id: string) {
  const t = await loadTarget(id)
  if (!t || t.is_owner) {
    await waSendText(to, 'Pekerja tidak dijumpai.')
    return
  }
  await waSendButtons(
    to,
    [
      `👤 *${t.full_name}*${t.employee_no ? ` (#${t.employee_no})` : ''}`,
      `Jenis: ${t.employment_type === 'part_time' ? 'Sambilan' : 'Sepenuh masa'}`,
      `WhatsApp: ${showPhone(t.whatsapp_phone)}`,
      `Status: ${t.is_active ? 'Aktif' : 'Tidak aktif'}`,
    ].join('\n'),
    [
      { id: `admp:${t.id}`, title: '📱 Tukar nombor' },
      ...(t.is_active ? [{ id: `admx:${t.id}`, title: '🚪 Berhenti kerja' }] : []),
    ]
  )
}

// ─── 改号码 ───────────────────────────────────────────────────────────────────

export async function askNewPhone(to: string, id: string) {
  const t = await loadTarget(id)
  if (!t || t.is_owner) {
    await waSendText(to, 'Pekerja tidak dijumpai.')
    return
  }
  await supabaseAdmin.from('whatsapp_sessions').upsert({ wa_id: to, kind: 'admin_phone', data: { emp: id }, created_at: new Date().toISOString() })
  await waSendText(
    to,
    `📱 Taip nombor WhatsApp baharu untuk *${t.full_name}*.\nContoh: 012-345 6789\n\nTaip *padam* untuk buang nombor, atau *batal* untuk berhenti.`
  )
}

/** 老板在「请输入新号码」之后打的字。有处理就回 true。 */
export async function handleAdminText(to: string, owner: WaEmployee, text: string): Promise<boolean> {
  const { data: sess } = await supabaseAdmin.from('whatsapp_sessions').select('kind, data, created_at').eq('wa_id', to).maybeSingle()
  if (!sess || sess.kind !== 'admin_phone') return false
  await supabaseAdmin.from('whatsapp_sessions').delete().eq('wa_id', to)
  if (!isOwner(owner)) return false
  if (Date.now() - new Date(sess.created_at).getTime() > SESSION_MINUTES * 60_000) {
    await waSendText(to, '⏱️ Masa tamat. Sila pilih pekerja sekali lagi.')
    return true
  }
  const t = text.trim()
  if (/^(batal|cancel|skip)$/i.test(t)) {
    await waSendText(to, T.tiadaPerubahan)
    return true
  }
  const empId = String((sess.data as { emp?: string })?.emp || '')
  const target = await loadTarget(empId)
  if (!target || target.is_owner) {
    await waSendText(to, 'Pekerja tidak dijumpai.')
    return true
  }
  const clear = /^(padam|delete|kosong)$/i.test(t)
  const phone = clear ? null : normalizeWhatsAppPhone(t)
  if (!clear && !phone) {
    await supabaseAdmin.from('whatsapp_sessions').upsert({ wa_id: to, kind: 'admin_phone', data: { emp: empId }, created_at: new Date().toISOString() })
    await waSendText(to, '⚠️ Nombor tidak sah. Contoh: 012-345 6789. Sila taip sekali lagi, atau *batal*.')
    return true
  }
  const { error } = await supabaseAdmin.from('employees').update({ whatsapp_phone: phone }).eq('id', empId)
  if (error) {
    await waSendText(to, error.message.includes('whatsapp_phone_unique') ? '⚠️ Nombor ini sudah digunakan oleh pekerja lain.' : T.gagal)
    return true
  }
  if (target.whatsapp_phone !== phone) {
    // 电话是个人资料:审计日志只记"改过",不记内容(和网站一样)
    await logAudit({ actorId: owner.id, action: 'employee.field_updated', targetEmployeeId: empId, details: { field: 'whatsapp_phone', via: 'whatsapp' } })
  }
  await waSendText(to, clear ? `✅ Nombor WhatsApp ${target.full_name} telah dibuang.` : `✅ Nombor WhatsApp ${target.full_name} ditukar kepada +${phone}.`)
  return true
}

// ─── 停用(离职) ─────────────────────────────────────────────────────────────

export async function askStopConfirm(to: string, id: string) {
  const t = await loadTarget(id)
  if (!t || t.is_owner || !t.is_active) {
    await waSendText(to, 'Pekerja tidak dijumpai atau sudah tidak aktif.')
    return
  }
  await waSendButtons(
    to,
    `🚪 Tandakan *${t.full_name}* sebagai berhenti kerja?\n\n• Tidak boleh log masuk lagi\n• Tidak boleh guna WhatsApp E-Leave\n• Rekod cuti lama kekal dalam laporan\n\nBoleh diaktifkan semula di laman web jika perlu.`,
    [
      { id: `admxy:${t.id}`, title: 'Ya, berhenti' },
      { id: 'ec:no', title: 'Tidak' },
    ]
  )
}

export async function doStop(to: string, owner: WaEmployee, id: string) {
  if (!isOwner(owner)) return
  if (id === owner.id) {
    await waSendText(to, 'Anda tidak boleh menyahaktifkan akaun sendiri.')
    return
  }
  const t = await loadTarget(id)
  if (!t || t.is_owner || !t.is_active) {
    await waSendText(to, T.tiadaPerubahan)
    return
  }
  // 和网站一样:先封锁登录账号,再改资料;资料写入失败就还原
  if (t.auth_user_id) {
    const { error } = await supabaseAdmin.auth.admin.updateUserById(t.auth_user_id, { ban_duration: BAN_FOREVER })
    if (error) {
      await waSendText(to, T.gagal)
      return
    }
  }
  const { error } = await supabaseAdmin.from('employees').update({ is_active: false }).eq('id', id)
  if (error) {
    if (t.auth_user_id) await supabaseAdmin.auth.admin.updateUserById(t.auth_user_id, { ban_duration: 'none' })
    await waSendText(to, T.gagal)
    return
  }
  await logAudit({ actorId: owner.id, action: 'employee.deactivated', targetEmployeeId: id, details: { via: 'whatsapp' } })
  await waSendText(to, `✅ ${t.full_name} telah ditandakan berhenti kerja.`)
}
