'use client'

import { useEffect, useMemo, useState } from 'react'

// WhatsApp 请假表格(员工从 WhatsApp 的专属链接打开,不用登录)。
// 故意只有这一页:没有选单、没有连去网站其他地方的链接,送出后只能回 WhatsApp。

type Info = { name: string; today: string; annualLeft: string | null; mcLeft: string | null; companyWa: string }

const TYPES = [
  { id: 'annual', en: 'Annual', ms: 'Tahunan', zh: '年假' },
  { id: 'medical', en: 'MC', ms: 'Cuti Sakit', zh: '病假' },
  { id: 'unpaid', en: 'Unpaid', ms: 'Tanpa Gaji', zh: '无薪假' },
  { id: 'maternity', en: 'Maternity', ms: 'Bersalin', zh: '产假' },
  { id: 'paternity', en: 'Paternity', ms: 'Paterniti', zh: '陪产假' },
]
const DURATIONS = [
  { id: 'full', en: 'Full day', ms: 'Penuh', zh: '全天' },
  { id: 'am', en: 'Half · AM', ms: 'Pagi', zh: '上午' },
  { id: 'pm', en: 'Half · PM', ms: 'Petang', zh: '下午' },
]

function niceDate(iso: string) {
  if (!iso) return ''
  const d = new Date(`${iso}T00:00:00`)
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
}

export default function WaApplyPage({ params }: { params: { token: string } }) {
  const [info, setInfo] = useState<Info | null>(null)
  const [fatal, setFatal] = useState<{ msg: string; wa: string } | null>(null)
  const [type, setType] = useState('')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [duration, setDuration] = useState('full')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState<string | null>(null)

  useEffect(() => {
    fetch(`/api/wa-apply/${encodeURIComponent(params.token)}`, { cache: 'no-store' })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}))
        if (!r.ok) setFatal({ msg: j.error || 'This link is not valid.', wa: j.companyWa || '' })
        else setInfo(j)
      })
      .catch(() => setFatal({ msg: 'Could not load. Please check your internet and try again.', wa: '' }))
  }, [params.token])

  const halfDay = duration === 'am' || duration === 'pm'
  const lastDay = halfDay ? start : end || start
  const canSubmit = !!type && !!start && (!end || end >= start) && !busy

  const summary = useMemo(() => {
    if (!start) return ''
    if (halfDay) return `${niceDate(start)} (${duration.toUpperCase()})`
    return lastDay && lastDay !== start ? `${niceDate(start)} → ${niceDate(lastDay)}` : niceDate(start)
  }, [start, lastDay, halfDay, duration])

  async function submit() {
    setError('')
    setBusy(true)
    try {
      const r = await fetch(`/api/wa-apply/${encodeURIComponent(params.token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leave_type: type, start_date: start, end_date: halfDay ? start : lastDay, duration, reason }),
      })
      const j = await r.json().catch(() => ({}))
      if (r.ok) setDone(j.summary || 'Submitted')
      else if (r.status === 410) setFatal({ msg: j.error, wa: info?.companyWa || '' })
      else setError(j.error || 'Could not submit. Please try again.')
    } catch {
      setError('Could not submit. Please check your internet and try again.')
    } finally {
      setBusy(false)
    }
  }

  const waLink = (n?: string) => (n ? `https://wa.me/${n}` : '')

  // ─── 画面 ───────────────────────────────────────────────────────────────
  const shell = (children: React.ReactNode) => (
    <div className="min-h-screen bg-slate-100">
      <div className="mx-auto max-w-md px-4 pb-10 pt-6">
        <div className="mb-4 flex items-center gap-2">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-blue-600 text-lg text-white">📝</div>
          <div>
            <div className="text-base font-semibold text-slate-900">Apply for leave · Mohon cuti</div>
            <div className="text-xs text-slate-500">Pure Water House · E-Leave</div>
          </div>
        </div>
        {children}
      </div>
    </div>
  )

  if (fatal) {
    return shell(
      <div className="rounded-2xl bg-white p-5 text-center shadow-sm">
        <div className="mb-2 text-3xl">⚠️</div>
        <p className="text-[15px] text-slate-700">{fatal.msg}</p>
        {fatal.wa && (
          <a href={waLink(fatal.wa)} className="mt-5 block rounded-xl bg-green-600 py-3 text-base font-semibold text-white">
            Back to WhatsApp
          </a>
        )}
      </div>
    )
  }

  if (!info) return shell(<div className="rounded-2xl bg-white p-6 text-center text-slate-500 shadow-sm">Loading… / Memuatkan…</div>)

  if (done) {
    return shell(
      <div className="rounded-2xl bg-white p-6 text-center shadow-sm">
        <div className="mb-2 text-4xl">✅</div>
        <div className="text-lg font-semibold text-slate-900">Submitted · Dihantar · 已提交</div>
        <p className="mt-2 text-[15px] text-slate-700">{done}</p>
        <p className="mt-3 text-sm text-slate-500">
          Your manager will decide soon. You will get a WhatsApp message.
          <br />
          Anda akan dimaklumkan melalui WhatsApp.
        </p>
        <a href={waLink(info.companyWa)} className="mt-5 block rounded-xl bg-green-600 py-3 text-base font-semibold text-white">
          Back to WhatsApp
        </a>
      </div>
    )
  }

  const label = 'mb-2 block text-sm font-semibold text-slate-700'
  const chip = (on: boolean) =>
    `rounded-xl border px-3 py-3 text-left transition ${on ? 'border-blue-600 bg-blue-50 ring-2 ring-blue-600' : 'border-slate-200 bg-white'}`

  return shell(
    <div className="space-y-4">
      <div className="rounded-2xl bg-white p-4 shadow-sm">
        <div className="text-[15px] text-slate-800">
          Hi <b>{info.name}</b> 👋
        </div>
        {(info.annualLeft !== null || info.mcLeft !== null) && (
          <div className="mt-3 grid grid-cols-2 gap-2 text-center">
            <div className="rounded-xl bg-slate-50 p-2">
              <div className="text-xl font-bold text-slate-900">{info.annualLeft ?? '-'}</div>
              <div className="text-xs text-slate-500">Annual left · Baki tahunan</div>
            </div>
            <div className="rounded-xl bg-slate-50 p-2">
              <div className="text-xl font-bold text-slate-900">{info.mcLeft ?? '-'}</div>
              <div className="text-xs text-slate-500">MC left · Baki MC</div>
            </div>
          </div>
        )}
      </div>

      <div className="rounded-2xl bg-white p-4 shadow-sm">
        <span className={label}>1. Leave type · Jenis cuti</span>
        <div className="grid grid-cols-2 gap-2">
          {TYPES.map((t) => (
            <button key={t.id} type="button" onClick={() => setType(t.id)} className={chip(type === t.id)}>
              <div className="text-[15px] font-semibold text-slate-900">{t.en}</div>
              <div className="text-xs text-slate-500">
                {t.ms} · {t.zh}
              </div>
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-2xl bg-white p-4 shadow-sm">
        <label className={label} htmlFor="start">
          2. First day · Hari pertama
        </label>
        <input
          id="start"
          type="date"
          min={info.today}
          value={start}
          onChange={(e) => {
            setStart(e.target.value)
            if (end && end < e.target.value) setEnd('')
          }}
          className="w-full rounded-xl border border-slate-300 px-3 py-3 text-base"
        />

        <span className={`${label} mt-4`}>3. Full or half day · Penuh atau separuh</span>
        <div className="grid grid-cols-3 gap-2">
          {DURATIONS.map((d) => (
            <button key={d.id} type="button" onClick={() => setDuration(d.id)} className={chip(duration === d.id)}>
              <div className="text-sm font-semibold text-slate-900">{d.en}</div>
              <div className="text-xs text-slate-500">
                {d.ms} · {d.zh}
              </div>
            </button>
          ))}
        </div>

        {!halfDay && (
          <>
            <label className={`${label} mt-4`} htmlFor="end">
              4. Last day · Hari terakhir <span className="font-normal text-slate-400">(empty = 1 day)</span>
            </label>
            <input
              id="end"
              type="date"
              min={start || info.today}
              value={end}
              onChange={(e) => setEnd(e.target.value)}
              className="w-full rounded-xl border border-slate-300 px-3 py-3 text-base"
            />
          </>
        )}
      </div>

      <div className="rounded-2xl bg-white p-4 shadow-sm">
        <label className={label} htmlFor="reason">
          {halfDay ? '4' : '5'}. Reason · Sebab <span className="font-normal text-slate-400">(optional)</span>
        </label>
        <textarea
          id="reason"
          rows={2}
          maxLength={200}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="w-full rounded-xl border border-slate-300 px-3 py-2 text-base"
          placeholder="e.g. family matters / urusan keluarga"
        />
      </div>

      {summary && type && (
        <div className="rounded-2xl bg-blue-50 p-4 text-[15px] text-slate-800">
          <b>{TYPES.find((t) => t.id === type)?.en}</b> · {summary}
          <div className="mt-1 text-xs text-slate-500">Weekends and public holidays are not counted for annual leave.</div>
        </div>
      )}

      {error && <div className="rounded-2xl bg-red-50 p-4 text-[15px] text-red-700">❌ {error}</div>}

      <button
        type="button"
        disabled={!canSubmit}
        onClick={submit}
        className="w-full rounded-xl bg-blue-600 py-4 text-base font-semibold text-white disabled:bg-slate-300"
      >
        {busy ? 'Submitting… / Menghantar…' : 'Submit · Hantar · 提交'}
      </button>
    </div>
  )
}
