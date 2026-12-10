'use client'

import { useCallback, useEffect, useState } from 'react'
import { Card, SubPage } from '@/components/employee/EmployeeShell'

// ─────────────────────────────────────────────────────────────────────────────
// WhatsApp「⚙️ Tetapan」打开的负责人管理页面(只有 is_owner 收得到链接)。
// 从 ⚙️ Tetapan 打开 = 整个设定(上面分页切换);旧的单页链接仍然可以用。
// 不用登录;链接 30 分钟内有效。只用马来文。
// ─────────────────────────────────────────────────────────────────────────────

type Kind = 'holidays' | 'staff' | 'hours' | 'week' | 'yearend'
type Holiday = { id: string; holiday_date: string; name: string; is_enabled: boolean; applies_to: 'all' | 'chinese' | 'malay' }
type Staff = {
  id: string; employee_no: number | null; full_name: string; employment_type: 'full_time' | 'part_time'; role: 'staff' | 'manager'
  date_of_commencement: string | null; holiday_group: 'chinese' | 'malay'; annual_leave_carry_forward: number | null
  annual_leave_entitlement_override: number | null; whatsapp_phone: string | null; is_active: boolean; is_owner: boolean | null
}
type HoursRow = { id: string; full_name: string; employee_no: number | null; hours: number }
type Data = {
  kind: Kind; all?: boolean; name: string; today: string
  holidays?: Holiday[]; staff?: Staff[]; workWeek?: Record<number, number>
  year?: number; month?: number; hours?: HoursRow[]
  yearEnd?: YearEnd
}
type YearEndRow = { id: string; name: string; no: number | null; entitled: number; bf: number; taken: number; pending: number; balance: number; suggested: number; carry: number }
type YearEnd = { year: number; canApply: boolean; cap: number | null; closedAt: string | null; tableMissing: boolean; rows: YearEndRow[] }

const TITLE: Record<Kind, string> = { holidays: 'Cuti umum', staff: 'Pekerja', hours: 'Jam sambilan', week: 'Hari bekerja', yearend: 'Tutup tahun' }
const TABS: { kind: Kind; label: string }[] = [
  { kind: 'staff', label: '👥 Pekerja' },
  { kind: 'holidays', label: '📅 Cuti umum' },
  { kind: 'hours', label: '⏱️ Jam sambilan' },
  { kind: 'week', label: '🗓️ Hari bekerja' },
  { kind: 'yearend', label: '📦 Tutup tahun' },
]
const BULAN = ['Jan', 'Feb', 'Mac', 'Apr', 'Mei', 'Jun', 'Jul', 'Ogo', 'Sep', 'Okt', 'Nov', 'Dis']
const HARI = ['Ahad', 'Isnin', 'Selasa', 'Rabu', 'Khamis', 'Jumaat', 'Sabtu']
const APPLIES: Record<string, string> = { all: 'Semua', chinese: 'Kumpulan Cina', malay: 'Kumpulan Melayu' }
const fmtDate = (iso: string | null) => {
  if (!iso) return '–'
  const [y, m, d] = iso.split('-').map(Number)
  return `${d} ${BULAN[m - 1]} ${y}`
}
const dow = (iso: string) => HARI[new Date(iso + 'T00:00:00').getDay()]

const input = 'w-full rounded-lg border border-gray-200 bg-white px-3 py-2.5 text-[15px] text-gray-900 focus:border-brand focus:outline-none'
const btn = 'rounded-xl bg-brand px-4 py-2.5 text-[15px] font-semibold text-white disabled:opacity-50'
const btnGhost = 'rounded-xl border border-gray-200 bg-white px-4 py-2.5 text-[15px] font-medium text-gray-700 disabled:opacity-50'

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="block px-4 py-2">
      <span className="mb-1 block text-sm text-gray-500">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-gray-400">{hint}</span>}
    </label>
  )
}

export default function WaAdminPage({ params }: { params: { token: string } }) {
  const [data, setData] = useState<Data | null>(null)
  const [fatal, setFatal] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [switching, setSwitching] = useState(false)
  const api = `/api/wa-admin/${encodeURIComponent(params.token)}`

  /** qs 例如 '?year=2026&month=1';tab 只对整个 Tetapan 的链接有用 */
  const load = useCallback(async (qs = '', tab?: Kind) => {
    try {
      const q = new URLSearchParams(qs.replace(/^\?/, ''))
      if (tab) q.set('tab', tab)
      const r = await fetch(api + (q.toString() ? '?' + q.toString() : ''), { cache: 'no-store' })
      const j = await r.json().catch(() => ({}))
      if (r.status === 410) {
        setFatal(j.reason === 'expired'
          ? 'Pautan ini telah tamat tempoh (30 minit). Buka semula ⚙️ Tetapan di WhatsApp untuk pautan baharu.'
          : j.reason === 'not_owner' ? 'Hanya pemilik boleh membuka halaman ini.' : 'Pautan ini tidak sah.')
        return
      }
      setData(j)
    } catch {
      setFatal('Tidak dapat dimuatkan. Sila semak internet anda dan cuba lagi.')
    }
  }, [api])

  useEffect(() => { load() }, [load])

  async function switchTab(k: Kind) {
    if (!data || k === data.kind) return
    setSwitching(true); setMsg(null)
    await load('', k)
    setSwitching(false)
    window.scrollTo(0, 0)
  }

  /** 送出修改;成功就把回传的新资料并进去 */
  async function act(body: Record<string, unknown>): Promise<boolean> {
    setBusy(true); setMsg(null)
    try {
      const r = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, tab: data?.kind }) })
      const j = await r.json().catch(() => ({}))
      if (r.status === 410) { setFatal('Pautan ini telah tamat tempoh. Buka semula ⚙️ Tetapan di WhatsApp.'); return false }
      if (!r.ok) { setMsg({ ok: false, text: j.error || 'Gagal menyimpan. Sila cuba lagi.' }); return false }
      setData((d) => (d ? { ...d, ...j } : d))
      if (j.ok === false) { setMsg({ ok: false, text: j.error || 'Sebahagian gagal.' }); return false }
      setMsg({ ok: true, text: j.message || 'Disimpan.' })
      return true
    } catch {
      setMsg({ ok: false, text: 'Gagal menyimpan. Sila semak internet anda.' })
      return false
    } finally {
      setBusy(false)
    }
  }

  if (fatal) {
    return (
      <SubPage title="Tetapan" hideBack forceLang="ms">
        <div className="mx-4 mt-3 rounded-2xl bg-white p-6 text-center shadow-sm">
          <div className="text-4xl">⚠️</div>
          <p className="mt-3 text-[15px] text-gray-700">{fatal}</p>
        </div>
      </SubPage>
    )
  }
  if (!data) {
    return <SubPage title="Tetapan" hideBack forceLang="ms"><p className="mt-10 text-center text-gray-400">Memuatkan…</p></SubPage>
  }

  return (
    <SubPage title={data.all ? 'Tetapan' : TITLE[data.kind]} hideBack forceLang="ms">
      {data.all && (
        <div className="px-4 pb-1 pt-3">
          <div className="flex flex-wrap gap-2">
            {TABS.map((t) => (
              <button
                key={t.kind}
                disabled={switching || busy}
                onClick={() => switchTab(t.kind)}
                className={`whitespace-nowrap rounded-full px-3.5 py-2 text-sm ${t.kind === data.kind ? 'bg-brand font-semibold text-white' : 'border border-gray-200 bg-white text-gray-600'}`}
              >{t.label}</button>
            ))}
          </div>
        </div>
      )}
      <p className="mx-4 mt-3 text-sm text-gray-500">{data.name} · pautan sah 30 minit{switching ? ' · memuatkan…' : ''}</p>
      {msg && (
        <p className={`mx-4 mt-3 rounded-xl px-4 py-2.5 text-sm ${msg.ok ? 'bg-green-50 text-green-700' : 'bg-red-50 text-[#F5222D]'}`}>{msg.text}</p>
      )}
      {data.kind === 'holidays' && <Holidays data={data} busy={busy} act={act} />}
      {data.kind === 'staff' && <StaffView data={data} busy={busy} act={act} />}
      {data.kind === 'hours' && <HoursView data={data} busy={busy} act={act} reload={(qs) => load(qs, data.kind)} />}
      {data.kind === 'week' && <WeekView data={data} busy={busy} act={act} />}
      {data.kind === 'yearend' && data.yearEnd && <YearEndView ye={data.yearEnd} busy={busy} act={act} />}
      <div className="h-10" />
    </SubPage>
  )
}

type ViewProps = { data: Data; busy: boolean; act: (b: Record<string, unknown>) => Promise<boolean> }

// ─── 公假 ────────────────────────────────────────────────────────────────────

function Holidays({ data, busy, act }: ViewProps) {
  const thisYear = Number(data.today.slice(0, 4))
  const [year, setYear] = useState(thisYear)
  const [date, setDate] = useState('')
  const [name, setName] = useState('')
  const [applies, setApplies] = useState<'all' | 'chinese' | 'malay'>('all')
  const [confirmDel, setConfirmDel] = useState<string | null>(null)
  const list = (data.holidays ?? []).filter((h) => h.holiday_date.startsWith(String(year)))

  return (
    <>
      <Card className="mt-3">
        <p className="px-4 pt-3 text-[15px] font-semibold text-gray-900">Tambah cuti umum</p>
        <Field label="Tarikh"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={input} /></Field>
        <Field label="Nama"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="cth. Hari Krismas" className={input} /></Field>
        <Field label="Untuk siapa">
          <select value={applies} onChange={(e) => setApplies(e.target.value as typeof applies)} className={input}>
            <option value="all">Semua pekerja</option>
            <option value="chinese">Kumpulan Cina sahaja</option>
            <option value="malay">Kumpulan Melayu sahaja</option>
          </select>
        </Field>
        <div className="px-4 pb-4 pt-2">
          <button
            disabled={busy || !date || !name.trim()}
            className={btn + ' w-full'}
            onClick={async () => {
              if (await act({ action: 'add', date, name, applies_to: applies })) { setDate(''); setName(''); setApplies('all'); setYear(Number(date.slice(0, 4))) }
            }}
          >Tambah</button>
        </div>
      </Card>

      <div className="mx-4 mt-4 flex gap-2">
        {[thisYear, thisYear + 1].map((y) => (
          <button key={y} onClick={() => setYear(y)} className={`flex-1 rounded-lg py-2 text-sm ${y === year ? 'bg-brand font-semibold text-white' : 'bg-white text-gray-600'}`}>{y}</button>
        ))}
      </div>

      <Card className="mt-3">
        {list.length === 0 && <p className="px-4 py-6 text-center text-sm text-gray-400">Tiada cuti umum untuk {year}.</p>}
        {list.map((h) => (
          <div key={h.id} className="border-t border-gray-100 px-4 py-3 first:border-t-0">
            <div className="flex items-start justify-between gap-3">
              <div className={`min-w-0 ${h.is_enabled ? '' : 'opacity-40'}`}>
                <p className="text-[15px] font-medium text-gray-900">{h.name}</p>
                <p className="text-sm text-gray-500">{dow(h.holiday_date)}, {fmtDate(h.holiday_date)} · {APPLIES[h.applies_to] ?? 'Semua'}{h.is_enabled ? '' : ' · dimatikan'}</p>
              </div>
              <div className="flex shrink-0 gap-2">
                <button disabled={busy} onClick={() => act({ action: 'toggle', id: h.id })} className="rounded-lg border border-gray-200 px-2.5 py-1.5 text-xs text-gray-600">
                  {h.is_enabled ? 'Matikan' : 'Hidupkan'}
                </button>
                <button disabled={busy} onClick={() => setConfirmDel(confirmDel === h.id ? null : h.id)} className="rounded-lg border border-red-200 px-2.5 py-1.5 text-xs text-[#F5222D]">Padam</button>
              </div>
            </div>
            {confirmDel === h.id && (
              <div className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-red-50 px-3 py-2">
                <span className="text-sm text-[#F5222D]">Padam "{h.name}"?</span>
                <button disabled={busy} onClick={async () => { await act({ action: 'delete', id: h.id }); setConfirmDel(null) }} className="rounded-lg bg-[#F5222D] px-3 py-1.5 text-xs font-semibold text-white">Ya, padam</button>
              </div>
            )}
          </div>
        ))}
      </Card>
      <p className="mx-4 mt-2 text-xs text-gray-400">Cuti tahunan yang merangkumi tarikh yang diubah akan dikira semula secara automatik. &quot;Matikan&quot; = hari itu dikira sebagai hari bekerja biasa.</p>
    </>
  )
}

// ─── 员工 ────────────────────────────────────────────────────────────────────

const EMPTY_NEW = { full_name: '', staffId: '', date_of_commencement: '', employment_type: 'full_time', role: 'staff', holiday_group: 'chinese', whatsapp_phone: '', password: '', ic_number: '' }

function StaffView({ data, busy, act }: ViewProps) {
  const [openId, setOpenId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [nw, setNw] = useState({ ...EMPTY_NEW })
  const [showOff, setShowOff] = useState(false)
  const staff = data.staff ?? []
  const active = staff.filter((s) => s.is_active)
  const inactive = staff.filter((s) => !s.is_active)
  const set = (k: keyof typeof EMPTY_NEW) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setNw((v) => ({ ...v, [k]: e.target.value }))

  return (
    <>
      <div className="mx-4 mt-3">
        {!adding
          ? <button onClick={() => setAdding(true)} className={btn + ' w-full'}>+ Tambah pekerja baru</button>
          : (
            <Card>
              <p className="px-4 pt-3 text-[15px] font-semibold text-gray-900">Pekerja baru</p>
              <Field label="Nama penuh"><input value={nw.full_name} onChange={set('full_name')} className={input} /></Field>
              <Field label="Jenis">
                <select value={nw.employment_type} onChange={set('employment_type')} className={input}>
                  <option value="full_time">Sepenuh masa (ada cuti, boleh log masuk)</option>
                  <option value="part_time">Separuh masa (rekod jam sahaja)</option>
                </select>
              </Field>
              <Field label={nw.employment_type === 'full_time' ? 'No. pekerja' : 'No. pekerja (tidak wajib)'} hint={nw.employment_type === 'full_time' ? 'Nombor sahaja, cth. 012. Digunakan untuk log masuk.' : undefined}>
                <input value={nw.staffId} onChange={set('staffId')} inputMode="numeric" className={input} />
              </Field>
              <Field label="Tarikh mula kerja"><input type="date" value={nw.date_of_commencement} onChange={set('date_of_commencement')} className={input} /></Field>
              <Field label="Kumpulan cuti umum">
                <select value={nw.holiday_group} onChange={set('holiday_group')} className={input}>
                  <option value="chinese">Cina</option>
                  <option value="malay">Melayu</option>
                </select>
              </Field>
              {nw.employment_type === 'full_time' && (
                <Field label="Peranan">
                  <select value={nw.role} onChange={set('role')} className={input}>
                    <option value="staff">Pekerja</option>
                    <option value="manager">Pengurus (boleh luluskan cuti)</option>
                  </select>
                </Field>
              )}
              <Field label="Nombor WhatsApp (tidak wajib)" hint="cth. 012-345 6789">
                <input value={nw.whatsapp_phone} onChange={set('whatsapp_phone')} inputMode="tel" className={input} />
              </Field>
              {nw.employment_type === 'full_time' && (
                <Field label="Kata laluan pertama" hint="Sekurang-kurangnya 8 aksara. Pekerja wajib tukar selepas log masuk kali pertama.">
                  <input type="text" autoComplete="off" value={nw.password} onChange={set('password')} className={input} />
                </Field>
              )}
              <Field label="No. IC (tidak wajib)"><input value={nw.ic_number} onChange={set('ic_number')} className={input} /></Field>
              <div className="flex gap-2 px-4 pb-4 pt-2">
                <button className={btnGhost + ' flex-1'} disabled={busy} onClick={() => { setAdding(false); setNw({ ...EMPTY_NEW }) }}>Batal</button>
                <button
                  className={btn + ' flex-1'}
                  disabled={busy || !nw.full_name.trim() || !nw.date_of_commencement}
                  onClick={async () => { if (await act({ action: 'create', employee: nw })) { setAdding(false); setNw({ ...EMPTY_NEW }) } }}
                >Simpan</button>
              </div>
            </Card>
          )}
      </div>

      <p className="mx-4 mt-4 text-sm font-semibold text-gray-600">Aktif ({active.length})</p>
      <Card className="mt-2">
        {active.map((s) => <StaffRow key={s.id} s={s} open={openId === s.id} onToggle={() => setOpenId(openId === s.id ? null : s.id)} busy={busy} act={act} />)}
      </Card>

      {inactive.length > 0 && (
        <>
          <button onClick={() => setShowOff(!showOff)} className="mx-4 mt-4 text-sm text-gray-500">{showOff ? '▾' : '▸'} Sudah berhenti ({inactive.length})</button>
          {showOff && (
            <Card className="mt-2">
              {inactive.map((s) => <StaffRow key={s.id} s={s} open={openId === s.id} onToggle={() => setOpenId(openId === s.id ? null : s.id)} busy={busy} act={act} />)}
            </Card>
          )}
        </>
      )}
    </>
  )
}

function StaffRow({ s, open, onToggle, busy, act }: { s: Staff; open: boolean; onToggle: () => void; busy: boolean; act: ViewProps['act'] }) {
  const init = {
    full_name: s.full_name,
    date_of_commencement: s.date_of_commencement ?? '',
    holiday_group: s.holiday_group,
    role: s.role,
    annual_leave_carry_forward: s.annual_leave_carry_forward == null ? '' : String(s.annual_leave_carry_forward),
    annual_leave_entitlement_override: s.annual_leave_entitlement_override == null ? '' : String(s.annual_leave_entitlement_override),
    whatsapp_phone: s.whatsapp_phone ?? '',
  }
  const [f, setF] = useState(init)
  const [askStop, setAskStop] = useState(false)
  useEffect(() => { if (open) setF(init) }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k: keyof typeof init) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF((v) => ({ ...v, [k]: e.target.value }))
  const fullTime = s.employment_type === 'full_time'

  async function save() {
    const changed = (Object.keys(init) as (keyof typeof init)[]).filter((k) => f[k] !== init[k])
    for (const k of changed) {
      let value: string | number | null = f[k]
      if (k === 'annual_leave_carry_forward' || k === 'annual_leave_entitlement_override') value = f[k] === '' ? null : Number(f[k])
      if (!(await act({ action: 'update', id: s.id, field: k, value }))) return
    }
    if (changed.length === 0) return
    onToggle()
  }

  return (
    <div className="border-t border-gray-100 first:border-t-0">
      <button onClick={onToggle} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left">
        <div className="min-w-0">
          <p className="truncate text-[15px] font-medium text-gray-900">{s.full_name}</p>
          <p className="text-sm text-gray-500">
            {s.employee_no != null ? `No. ${s.employee_no} · ` : ''}{fullTime ? (s.role === 'manager' ? 'Pengurus' : 'Sepenuh masa') : 'Separuh masa'}
            {s.whatsapp_phone ? '' : ' · tiada WhatsApp'}{s.is_owner ? ' · 🔒 dilindungi' : ''}
          </p>
        </div>
        <span className="text-gray-300">{open ? '▾' : '›'}</span>
      </button>
      {open && (s.is_owner
        ? <p className="px-4 pb-3 text-sm text-gray-500">Akaun pemilik dilindungi dan tidak boleh diubah di sini.</p>
        : (
          <div className="pb-3">
            <Field label="Nama penuh"><input value={f.full_name} onChange={set('full_name')} className={input} /></Field>
            <Field label="Tarikh mula kerja"><input type="date" value={f.date_of_commencement} onChange={set('date_of_commencement')} className={input} /></Field>
            <Field label="Kumpulan cuti umum">
              <select value={f.holiday_group} onChange={set('holiday_group')} className={input}>
                <option value="chinese">Cina</option>
                <option value="malay">Melayu</option>
              </select>
            </Field>
            {fullTime && (
              <>
                <Field label="Peranan">
                  <select value={f.role} onChange={set('role')} className={input}>
                    <option value="staff">Pekerja</option>
                    <option value="manager">Pengurus</option>
                  </select>
                </Field>
                <Field label="Cuti dibawa dari tahun lepas (hari)"><input inputMode="decimal" value={f.annual_leave_carry_forward} onChange={set('annual_leave_carry_forward')} className={input} /></Field>
                <Field label="Kelayakan cuti tahunan khas (hari)" hint="Kosongkan untuk ikut jadual biasa (ikut tahun berkhidmat).">
                  <input inputMode="decimal" value={f.annual_leave_entitlement_override} onChange={set('annual_leave_entitlement_override')} className={input} />
                </Field>
              </>
            )}
            <Field label="Nombor WhatsApp" hint="Kosongkan untuk padam."><input inputMode="tel" value={f.whatsapp_phone} onChange={set('whatsapp_phone')} className={input} /></Field>
            <div className="flex gap-2 px-4 pt-2">
              <button className={btnGhost + ' flex-1'} disabled={busy} onClick={onToggle}>Tutup</button>
              <button className={btn + ' flex-1'} disabled={busy} onClick={save}>Simpan</button>
            </div>
            {s.is_active && (
              <div className="px-4 pt-3">
                {!askStop
                  ? <button className="w-full rounded-xl border border-red-200 bg-white px-4 py-2.5 text-[15px] font-medium text-[#F5222D]" disabled={busy} onClick={() => setAskStop(true)}>🚪 Berhenti kerja</button>
                  : (
                    <div className="rounded-xl bg-red-50 p-3">
                      <p className="text-sm text-[#F5222D]">Tandakan {s.full_name} berhenti kerja? Dia tidak boleh lagi guna E-Leave.</p>
                      <div className="mt-2 flex gap-2">
                        <button className={btnGhost + ' flex-1'} disabled={busy} onClick={() => setAskStop(false)}>Tidak</button>
                        <button className="flex-1 rounded-xl bg-[#F5222D] px-4 py-2.5 text-[15px] font-semibold text-white disabled:opacity-50" disabled={busy}
                          onClick={async () => { if (await act({ action: 'stop', id: s.id })) { setAskStop(false); onToggle() } }}>Ya, berhenti</button>
                      </div>
                    </div>
                  )}
              </div>
            )}
          </div>
        ))}
    </div>
  )
}

// ─── 兼职工时 ────────────────────────────────────────────────────────────────

function HoursView({ data, busy, act, reload }: ViewProps & { reload: (qs?: string) => Promise<void> }) {
  const year = data.year ?? Number(data.today.slice(0, 4))
  const month = data.month ?? Number(data.today.slice(5, 7))
  const rows = data.hours ?? []
  const [vals, setVals] = useState<Record<string, string>>({})
  useEffect(() => {
    setVals(Object.fromEntries(rows.map((r) => [r.id, r.hours > 0 ? String(r.hours) : ''])))
  }, [data.hours]) // eslint-disable-line react-hooks/exhaustive-deps

  const go = (delta: number) => {
    let y = year, m = month + delta
    if (m < 1) { m = 12; y-- }
    if (m > 12) { m = 1; y++ }
    reload(`?year=${y}&month=${m}`)
  }
  const total = rows.reduce((s, r) => s + (Number(vals[r.id]) || 0), 0)

  return (
    <>
      <div className="mx-4 mt-3 flex items-center justify-between rounded-xl bg-white px-2 py-2 shadow-sm">
        <button onClick={() => go(-1)} disabled={busy} className="px-4 py-1 text-xl text-gray-500">‹</button>
        <span className="text-[15px] font-semibold text-gray-900">{BULAN[month - 1]} {year}</span>
        <button onClick={() => go(1)} disabled={busy} className="px-4 py-1 text-xl text-gray-500">›</button>
      </div>
      <Card className="mt-3">
        {rows.length === 0 && <p className="px-4 py-6 text-center text-sm text-gray-400">Tiada pekerja separuh masa yang aktif.</p>}
        {rows.map((r) => {
          const changed = (vals[r.id] ?? '') !== (r.hours > 0 ? String(r.hours) : '')
          return (
            <div key={r.id} className="flex items-center gap-3 border-t border-gray-100 px-4 py-2.5 first:border-t-0">
              <span className="min-w-0 flex-1 truncate text-[15px] text-gray-900">{r.full_name}</span>
              <input
                inputMode="decimal" value={vals[r.id] ?? ''} placeholder="0"
                onChange={(e) => setVals((v) => ({ ...v, [r.id]: e.target.value }))}
                className="w-20 rounded-lg border border-gray-200 px-2 py-2 text-right text-[15px] focus:border-brand focus:outline-none"
              />
              <span className="text-sm text-gray-400">jam</span>
              <button
                disabled={busy || !changed}
                onClick={() => act({ action: 'save', employee_id: r.id, year, month, hours: vals[r.id] ?? '' })}
                className="rounded-lg bg-brand px-3 py-2 text-xs font-semibold text-white disabled:bg-gray-200 disabled:text-gray-400"
              >Simpan</button>
            </div>
          )
        })}
        {rows.length > 0 && (
          <div className="flex justify-between border-t border-gray-100 px-4 py-3 text-sm">
            <span className="text-gray-500">Jumlah bulan ini</span>
            <span className="font-semibold text-gray-900">{Number(total.toFixed(2))} jam</span>
          </div>
        )}
      </Card>
      <p className="mx-4 mt-2 text-xs text-gray-400">Isi jumlah jam sebulan untuk setiap pekerja separuh masa. Kosongkan / 0 untuk padam.</p>
    </>
  )
}

// ─── 工作周 ──────────────────────────────────────────────────────────────────

function WeekView({ data, busy, act }: ViewProps) {
  const [ww, setWw] = useState<Record<number, number>>(data.workWeek ?? {})
  const order = [1, 2, 3, 4, 5, 6, 0]
  const total = order.reduce((s, d) => s + (ww[d] ?? 0), 0)
  const opts: [number, string][] = [[1, 'Penuh'], [0.5, 'Separuh'], [0, 'Cuti']]

  return (
    <>
      <Card className="mt-3">
        {order.map((d) => (
          <div key={d} className="flex items-center justify-between gap-3 border-t border-gray-100 px-4 py-2.5 first:border-t-0">
            <span className="text-[15px] text-gray-900">{HARI[d]}</span>
            <div className="flex overflow-hidden rounded-lg border border-gray-200 text-sm">
              {opts.map(([v, label]) => (
                <button key={v} onClick={() => setWw((w) => ({ ...w, [d]: v }))} className={`px-3 py-1.5 ${ww[d] === v ? 'bg-brand font-semibold text-white' : 'bg-white text-gray-600'}`}>{label}</button>
              ))}
            </div>
          </div>
        ))}
        <div className="flex justify-between border-t border-gray-100 px-4 py-3 text-sm">
          <span className="text-gray-500">Hari bekerja seminggu</span>
          <span className="font-semibold text-gray-900">{total} hari</span>
        </div>
      </Card>
      <div className="mx-4 mt-3">
        <button disabled={busy} onClick={() => act({ action: 'save', workWeek: ww })} className={btn + ' w-full'}>Simpan</button>
      </div>
      <p className="mx-4 mt-2 text-xs text-gray-400">Menentukan hari mana dikira apabila memohon cuti tahunan. Selepas simpan, cuti tahunan yang belum tamat akan dikira semula; rekod lama tidak berubah.</p>
    </>
  )
}

// ─── 年终结算 ────────────────────────────────────────────────────────────────

const n1 = (n: number) => String(Math.round(n * 10) / 10)

function YearEndView({ ye, busy, act }: { ye: YearEnd; busy: boolean; act: ViewProps['act'] }) {
  const [cap, setCap] = useState(ye.cap == null ? '' : String(ye.cap))
  const [carry, setCarry] = useState<Record<string, string>>({})
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [confirm, setConfirm] = useState(false)
  useEffect(() => { setCarry(Object.fromEntries(ye.rows.map((r) => [r.id, n1(r.carry)]))); setTouched({}) }, [ye])

  // 改上限时,没手动改过的人跟着重算
  function changeCap(v: string) {
    setCap(v)
    const c = v === '' ? null : Number(v)
    const sug = (r: YearEndRow) => n1(Math.max(0, c == null || !Number.isFinite(c) ? r.balance : Math.min(r.balance, c)))
    setCarry((old) => Object.fromEntries(ye.rows.map((r) => [r.id, touched[r.id] ? old[r.id] : sug(r)])))
  }

  const pending = ye.rows.reduce((s, r) => s + r.pending, 0)
  const next = ye.year + 1

  if (ye.tableMissing) {
    return <p className="mx-4 mt-3 rounded-xl bg-red-50 px-4 py-2.5 text-sm text-[#F5222D]">Jadual rekod tutup tahun belum disediakan dalam pangkalan data.</p>
  }

  return (
    <>
      <div className="mx-4 mt-3 rounded-xl bg-white px-4 py-3 text-sm text-gray-600 shadow-sm">
        {ye.canApply
          ? <>Tutup tahun <b>{ye.year}</b>: baki cuti tahunan setiap pekerja dibawa ke <b>{next}</b>.</>
          : <>Pratonton tahun <b>{ye.year}</b>. Boleh ditutup mulai <b>1 Jan {next}</b> (pekerja mungkin masih bercuti bulan ini).</>}
        {ye.closedAt && <p className="mt-1 text-green-700">✓ Sudah ditutup pada {fmtDate(ye.closedAt.slice(0, 10))}. Boleh ubah dan simpan semula.</p>}
        {pending > 0 && <p className="mt-1 text-[#a86800]">⚠️ Masih ada {n1(pending)} hari cuti menunggu kelulusan dalam {ye.year}. Sila luluskan / tolak dahulu.</p>}
      </div>

      <Card className="mt-3">
        <Field label="Maksimum hari boleh dibawa" hint="Kosongkan jika tiada had. Contoh: 5 = paling banyak 5 hari dibawa ke tahun baru.">
          <input inputMode="decimal" value={cap} onChange={(e) => changeCap(e.target.value)} placeholder="Tiada had" className={input} />
        </Field>
      </Card>

      <Card className="mt-3">
        <div className="flex border-b border-gray-100 px-4 py-2 text-xs font-semibold text-gray-500">
          <span className="flex-1">Pekerja</span>
          <span className="w-16 text-right">Baki {ye.year}</span>
          <span className="w-24 text-right">Dibawa ke {next}</span>
        </div>
        {ye.rows.length === 0 && <p className="px-4 py-6 text-center text-sm text-gray-400">Tiada pekerja sepenuh masa yang aktif.</p>}
        {ye.rows.map((r) => (
          <div key={r.id} className="flex items-center gap-2 border-t border-gray-100 px-4 py-2.5 first:border-t-0">
            <div className="min-w-0 flex-1">
              <p className="truncate text-[15px] text-gray-900">{r.name}</p>
              <p className="text-xs text-gray-400">Layak {n1(r.entitled)} + B/B {n1(r.bf)} − Diambil {n1(r.taken)}{r.pending > 0 ? ` · ${n1(r.pending)} menunggu` : ''}</p>
            </div>
            <span className={`w-16 text-right text-[15px] font-semibold ${r.balance < 0 ? 'text-[#F5222D]' : 'text-gray-900'}`}>{n1(r.balance)}</span>
            <input
              inputMode="decimal" value={carry[r.id] ?? ''}
              onChange={(e) => { setCarry((c) => ({ ...c, [r.id]: e.target.value })); setTouched((t) => ({ ...t, [r.id]: true })) }}
              className="w-24 rounded-lg border border-gray-200 px-2 py-2 text-right text-[15px] focus:border-brand focus:outline-none"
            />
          </div>
        ))}
      </Card>

      <div className="mx-4 mt-3">
        {!confirm
          ? <button disabled={busy || !ye.canApply || ye.rows.length === 0} onClick={() => setConfirm(true)} className={btn + ' w-full'}>{ye.closedAt ? 'Simpan semula' : `Tutup tahun ${ye.year}`}</button>
          : (
            <div className="rounded-xl bg-white p-4 shadow-sm">
              <p className="text-[15px] text-gray-800">Bawa baki ke {next} untuk {ye.rows.length} pekerja? Nilai &quot;dibawa&quot; akan menggantikan B/B {next} mereka.</p>
              <div className="mt-3 flex gap-2">
                <button className={btnGhost + ' flex-1'} disabled={busy} onClick={() => setConfirm(false)}>Batal</button>
                <button className={btn + ' flex-1'} disabled={busy} onClick={async () => { await act({ action: 'close', cap, carry }); setConfirm(false) }}>Ya, simpan</button>
              </div>
            </div>
          )}
      </div>
      <p className="mx-4 mt-2 text-xs text-gray-400">Baki = kelayakan + dibawa dari tahun lepas − cuti tahunan yang diluluskan. Rekod tahun {ye.year} disimpan supaya laporan tahun lama kekal betul.</p>
    </>
  )
}
