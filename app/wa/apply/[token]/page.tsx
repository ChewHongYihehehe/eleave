'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLang, leaveTypeName } from '@/lib/lang'
import { calculateLeaveDays, calculateWorkingDays, countsWorkingDays, LEAVE_TYPE_LABELS, DEFAULT_WORK_WEEK, type WorkWeek } from '@/lib/leaveRules'
import { validateMcFile } from '@/lib/mcAttachments'
import { Card, EI, Icon, SubPage } from '@/components/employee/EmployeeShell'
import DatePickerSheet from '@/components/DatePickerSheet'

// WhatsApp 请假表格:和网站的「申请请假」(/dashboard/apply)是同一个画面、同样的组件。
// 不同的只有:
//   · 不用登录 —— 从 WhatsApp 发来的专属链接(token)就是身份
//   · 没有返回键 / 没有其他页面的链接,提交后只能回 WhatsApp
//   · 预设马来文,右上角可切换 BM / EN / 中文(都是我们自己写好的,不靠浏览器翻译)

type Info = {
  name: string
  today: string
  companyWa: string
  holidayDates: string[]
  workWeek: WorkWeek
  balances: { type: string; total: number; remaining: number }[]
  /** 只有经理会拿到:可以替这些员工登记 */
  staff?: { id: string; name: string }[]
}

const fmtNum = (n: number) => String(Number(n.toFixed(1)))

const TXT = {
  invalid: {
    ms: 'Pautan ini tidak sah. Sila hantar sebarang mesej ke WhatsApp syarikat untuk mendapatkan pautan baharu.',
    en: 'This link is not valid. Send any message to the company WhatsApp to get a new one.',
    zh: '这个链接无效。请在公司 WhatsApp 发任何消息,重新获取链接。',
  },
  expired: {
    ms: 'Pautan ini telah tamat tempoh (30 minit). Sila hantar sebarang mesej ke WhatsApp syarikat untuk mendapatkan pautan baharu.',
    en: 'This link has expired (30 minutes). Send any message to the company WhatsApp to get a new one.',
    zh: '这个链接已过期(30 分钟)。请在公司 WhatsApp 发任何消息,重新获取链接。',
  },
  used: {
    ms: 'Pautan ini sudah digunakan. Untuk memohon lagi, hantar sebarang mesej ke WhatsApp syarikat.',
    en: 'This link has already been used. To apply again, send any message to the company WhatsApp.',
    zh: '这个链接已经用过了。要再申请,请在公司 WhatsApp 发任何消息。',
  },
  inactive: {
    ms: 'Akaun anda tidak boleh memohon cuti di sini. Sila hubungi HR.',
    en: 'Your account cannot apply for leave here. Please contact HR.',
    zh: '你的账号不能在这里申请请假,请联系 HR。',
  },
  network: {
    ms: 'Tidak dapat dimuatkan. Sila semak internet anda dan cuba lagi.',
    en: 'Could not load. Please check your internet and try again.',
    zh: '加载失败,请检查网络后重试。',
  },
  backToWa: { ms: 'Kembali ke WhatsApp', en: 'Back to WhatsApp', zh: '回到 WhatsApp' },
  doneTitle: { ms: 'Permohonan dihantar', en: 'Request submitted', zh: '申请已提交' },
  doneBody: {
    ms: 'Menunggu kelulusan pengurus. Anda akan dimaklumkan melalui WhatsApp.',
    en: 'Waiting for your manager. You will get a WhatsApp when it is decided.',
    zh: '等待负责人审批,结果会通过 WhatsApp 通知你。',
  },
  failed: { ms: 'Gagal menghantar. Sila cuba lagi.', en: 'Failed to submit. Please try again.', zh: '提交失败,请重试。' },
} as const
type TxtKey = keyof typeof TXT

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex min-h-[52px] items-center justify-between gap-4 border-t border-gray-100 px-4 first:border-t-0">
      <span className="shrink-0 text-[15px] text-gray-900">{label}</span>
      <span className="flex min-w-0 items-center gap-1 text-[15px] text-gray-600">{children}</span>
    </label>
  )
}

export default function WaApplyPage({ params }: { params: { token: string } }) {
  const { lang, t } = useLang('ms')
  const x = (k: TxtKey) => TXT[k][lang]

  const [info, setInfo] = useState<Info | null>(null)
  const [fatal, setFatal] = useState<{ key: TxtKey; wa: string } | null>(null)
  const [type, setType] = useState('annual')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [half, setHalf] = useState(false)
  const [period, setPeriod] = useState<'am' | 'pm'>('am')
  const [reason, setReason] = useState('')
  const [mc, setMc] = useState<File | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [pickerTarget, setPickerTarget] = useState<'start' | 'end' | null>(null)
  const [done, setDone] = useState<{ summary: string; wa: string; recorded?: boolean } | null>(null)
  // 经理替员工登记:选中的员工 id('' = 自己申请)
  const [forId, setForId] = useState('')

  // 年假用完了:一打开就改选 MC,年假不出现在选项里
  useEffect(() => {
    if (!info) return
    const a = info.balances.find((b) => b.type === 'annual')
    if (type === 'annual' && (!a || a.remaining <= 0)) setType('medical')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info])

  useEffect(() => {
    fetch(`/api/wa-apply/${encodeURIComponent(params.token)}`, { cache: 'no-store' })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}))
        if (!r.ok) {
          const reason = j.reason === 'expired' || j.reason === 'used' || j.reason === 'inactive' ? j.reason : 'invalid'
          setFatal({ key: reason, wa: j.companyWa || '' })
        } else setInfo(j)
      })
      .catch(() => setFatal({ key: 'network', wa: '' }))
  }, [params.token])

  const today = info?.today ?? ''
  const holidayDates = info?.holidayDates ?? []
  const workWeek = info?.workWeek ?? DEFAULT_WORK_WEEK
  const realEnd = half ? start : end
  const days = useMemo(() => {
    if (!start || !realEnd || realEnd < start) return null
    return countsWorkingDays(type)
      ? calculateWorkingDays(start, realEnd, half, holidayDates, workWeek)
      : calculateLeaveDays(start, realEnd, half)
  }, [type, start, realEnd, half, holidayDates, workWeek])

  // 链接无效 / 过期 / 已用 / 提交成功 —— 都只剩「回到 WhatsApp」
  if (fatal || done) {
    const wa = done?.wa || fatal?.wa || ''
    return (
      <SubPage title={t('applyLeave')} hideBack forceLang="ms">
        <div className="mx-4 mt-3 rounded-2xl bg-white p-6 text-center shadow-sm">
          <div className="text-4xl">{done ? '✅' : '⚠️'}</div>
          {done ? (
            <>
              <p className="mt-3 text-lg font-semibold text-gray-900">{done.recorded ? 'Cuti direkodkan' : x('doneTitle')}</p>
              <p className="mt-2 text-[15px] text-gray-700">{done.summary}</p>
              <p className="mt-3 text-sm text-gray-500">{done.recorded ? 'Status: diluluskan. Pekerja akan dimaklumkan melalui WhatsApp.' : x('doneBody')}</p>
            </>
          ) : (
            <p className="mt-3 text-[15px] text-gray-700">{x(fatal!.key)}</p>
          )}
          {wa && (
            <a href={`https://wa.me/${wa}`} className="mt-6 block w-full rounded-xl bg-brand py-3 text-base font-semibold text-white">
              {x('backToWa')}
            </a>
          )}
        </div>
      </SubPage>
    )
  }

  if (!info) {
    return (
      <SubPage title={t('applyLeave')} hideBack forceLang="ms">
        <p className="mt-10 text-center text-sm text-gray-400">{t('loading')}</p>
      </SubPage>
    )
  }

  // 年假用完(剩 0 天,已扣待批准的)就不让选年假
  const annualBal = info.balances.find((b) => b.type === 'annual')
  const typeOptions = forId ? Object.keys(LEAVE_TYPE_LABELS) : Object.keys(LEAVE_TYPE_LABELS).filter((k) => !(k === 'annual' && (!annualBal || annualBal.remaining <= 0)))
  // 替别人登记时不显示自己的余额(服务器会用那位员工的额度检查)
  const bal = forId ? undefined : info.balances.find((b) => b.type === type)
  const after = bal && days != null ? bal.remaining - days : null

  async function submit() {
    setError('')
    if (!start || !realEnd) return setError(t('chooseDates'))
    if (realEnd < start) return setError(t('endBeforeStart'))
    setBusy(true)
    const fd = new FormData()
    fd.set('lang', lang)
    fd.set('leave_type', type)
    fd.set('start_date', start)
    fd.set('end_date', realEnd)
    fd.set('is_half_day', String(half))
    fd.set('half_day_period', period)
    fd.set('reason', reason)
    if (forId) fd.set('employee_id', forId)
    if (type === 'medical' && mc) fd.set('mc', mc)
    try {
      const r = await fetch(`/api/wa-apply/${encodeURIComponent(params.token)}`, { method: 'POST', body: fd })
      const j = await r.json().catch(() => ({}))
      if (r.status === 410) return setFatal({ key: j.reason === 'expired' || j.reason === 'used' || j.reason === 'inactive' ? j.reason : 'invalid', wa: info!.companyWa })
      if (!r.ok) return setError(j.error || x('failed'))
      setDone({ summary: j.summary, wa: j.companyWa || info!.companyWa, recorded: !!j.recorded })
    } catch {
      setError(x('failed'))
    } finally {
      setBusy(false)
    }
  }

  const footer = (
    <button onClick={submit} disabled={busy} className="w-full rounded-xl bg-brand py-3 text-base font-semibold text-white disabled:opacity-50">
      {busy ? t('submitting') : t('submit')}
    </button>
  )

  return (
    <SubPage title={t('applyLeave')} hideBack forceLang="ms" footer={footer}>
      <div className="mx-4 mt-3 flex items-center justify-between gap-3">
        <p className="truncate text-sm text-gray-500">{info.name}</p>
      </div>
      {info.staff && info.staff.length > 0 && (
        <div className="mx-4 mt-2 rounded-xl bg-white px-4 py-3 shadow-sm">
          <div className="flex items-center justify-between gap-3">
            <span className="text-[15px] text-gray-700">Untuk</span>
            <select
              value={forId}
              onChange={(e) => { setForId(e.target.value); if (e.target.value) { setType('medical'); setMc(null) } }}
              className="max-w-[14rem] truncate bg-transparent text-right text-[15px] font-medium text-gray-900"
            >
              <option value="">Saya sendiri</option>
              {info.staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          {forId && <p className="mt-1.5 text-xs text-gray-500">Rekod untuk pekerja: tarikh lepas dibenarkan dan terus diluluskan. Gambar MC yang pekerja sudah hantar akan dilampirkan secara automatik.</p>}
        </div>
      )}
      {/* 一打开就看到余额(已扣掉待批准的) */}
      {(() => {
        const show = info.balances.filter((b) => b.type === 'annual' || b.type === 'medical' || b.type === type)
        if (show.length === 0 || forId) return null
        const label = (k: string) => (k === 'annual' ? 'Cuti tahunan' : k === 'medical' ? 'Cuti sakit (MC)' : leaveTypeName(k, lang))
        return (
          <div className="mx-4 mt-2 rounded-xl bg-[#e8f5ec] px-4 py-3">
            <p className="text-xs font-medium uppercase tracking-wide text-[#1b7f3b]">Boleh mohon lagi</p>
            <div className="mt-1.5 flex gap-6">
              {show.map((b) => (
                <div key={b.type} className={b.type === type ? '' : 'opacity-60'}>
                  <p className="text-xs text-gray-600">{label(b.type)}</p>
                  <p className="text-xl font-semibold text-gray-900">{fmtNum(b.remaining)} <span className="text-sm font-normal text-gray-500">hari</span></p>
                </div>
              ))}
            </div>
          </div>
        )
      })()}
      <div className="h-2" />
      <Card>
        <Row label={t('leaveType')}>
          <select value={type} onChange={(e) => { setType(e.target.value); setMc(null) }} className="max-w-[12rem] appearance-none truncate bg-transparent text-right">
            {typeOptions.map((k) => <option key={k} value={k}>{leaveTypeName(k, lang)}</option>)}
          </select>
          <Icon d={EI.chevronR} size={16} className="shrink-0 text-gray-300" />
        </Row>
        <Row label={t('startDate')}>
          <button type="button" onClick={() => setPickerTarget('start')} className="flex items-center gap-1.5 text-right font-medium text-gray-900 active:opacity-60">
            <span>{start || t('pickPlaceholder')}</span>
            <Icon d={EI.chevronR} size={16} className="shrink-0 text-gray-300" />
          </button>
        </Row>
        {!half && (
          <Row label={t('endDate')}>
            <button type="button" onClick={() => setPickerTarget('end')} className="flex items-center gap-1.5 text-right font-medium text-gray-900 active:opacity-60">
              <span>{end || t('pickPlaceholder')}</span>
              <Icon d={EI.chevronR} size={16} className="shrink-0 text-gray-300" />
            </button>
          </Row>
        )}
        <Row label={t('halfDay')}>
          <button
            type="button" role="switch" aria-checked={half} onClick={() => setHalf(!half)}
            className={`relative h-7 w-12 rounded-full transition-colors ${half ? 'bg-brand' : 'bg-gray-300'}`}
          >
            <span className={`absolute top-0.5 h-6 w-6 rounded-full bg-white shadow transition-all ${half ? 'left-[22px]' : 'left-0.5'}`} />
          </button>
        </Row>
        {half && (
          <div className="flex gap-2 border-t border-gray-100 px-4 py-3">
            {(['am', 'pm'] as const).map((p) => (
              <button key={p} type="button" onClick={() => setPeriod(p)} className={`flex-1 rounded-lg py-2 text-sm ${period === p ? 'bg-brand-soft font-medium text-brand' : 'bg-gray-100 text-gray-600'}`}>
                {p === 'am' ? t('am') : t('pm')}
              </button>
            ))}
          </div>
        )}
        <Row label={t('duration')}>
          <span className="font-semibold text-gray-900">{days == null ? '–' : `${fmtNum(days)} ${t('daysUnit')}`}</span>
        </Row>
      </Card>

      <div className="mx-4 mt-2 space-y-0.5 px-1 text-xs">
        {bal && <p className="text-gray-500">{t('leaveBalance')}: {fmtNum(bal.remaining)} {t('daysUnit')}</p>}
        {type === 'annual' && <p className="text-gray-400">{t('annualNote')}</p>}
        {bal && after != null && (
          <p className={after < 0 ? 'font-medium text-[#F5222D]' : 'text-gray-500'}>
            {after < 0 ? `${t('exceeds')} · ` : ''}{t('afterwards')}: {fmtNum(after)} {t('daysUnit')}
          </p>
        )}
      </div>

      {type === 'medical' && (
        <Card className="mt-3">
          <Row label="MC">
            <span className="flex items-center gap-1 text-brand">
              <Icon d={EI.clip} size={16} />
              <span className="max-w-[11rem] truncate">{mc ? mc.name : t('attachMc')}</span>
            </span>
            <input
              type="file" className="hidden"
              accept="image/jpeg,image/png,image/webp,image/heic,application/pdf"
              onChange={(e) => {
                const f = e.target.files?.[0] || null
                if (f) { const bad = validateMcFile(f, lang); if (bad) { setError(bad); setMc(null); e.target.value = ''; return } }
                setError(''); setMc(f)
              }}
            />
          </Row>
          <p className="px-4 pb-3 text-xs text-gray-400">{t('mcLabel')}</p>
        </Card>
      )}

      <Card className="mt-3">
        <div className="px-4 py-3">
          <p className="mb-2 text-[15px] text-gray-900">{t('note')}</p>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} placeholder={t('notePh')} className="w-full resize-none bg-transparent text-[15px] text-gray-800 placeholder:text-gray-300 focus:outline-none" />
        </div>
      </Card>

      {error && <p className="mx-4 mt-3 rounded-xl bg-red-50 px-4 py-2.5 text-sm text-[#F5222D]">{error}</p>}

      <DatePickerSheet
        open={pickerTarget === 'start'}
        title={t('startDate')}
        value={start}
        min={forId ? undefined : today}
        holidayDates={holidayDates}
        lang={lang}
        onSelect={(date) => { setStart(date); if (end && date > end) setEnd(date) }}
        onClose={() => setPickerTarget(null)}
      />
      <DatePickerSheet
        open={pickerTarget === 'end'}
        title={t('endDate')}
        value={end}
        min={start || (forId ? undefined : today)}
        holidayDates={holidayDates}
        lang={lang}
        onSelect={(date) => setEnd(date)}
        onClose={() => setPickerTarget(null)}
      />
    </SubPage>
  )
}
