import { ImageResponse } from 'next/og'
import { fmtNum } from './waReports'
import type { MyRecords, WeekData } from './waImageData'

// 「我的记录」和「本周谁请假」两张图片。风格和余额图一致;图片字型只有拉丁字母,所以用英文 / 马来文。

const MONTHS = ['Jan', 'Feb', 'Mac', 'Apr', 'Mei', 'Jun', 'Jul', 'Ogo', 'Sep', 'Okt', 'Nov', 'Dis']
const DOW = ['Ahd', 'Isn', 'Sel', 'Rab', 'Kha', 'Jum', 'Sab']
const dm = (iso: string) => {
  const [, m, d] = iso.split('-').map(Number)
  return `${d} ${MONTHS[m - 1]}`
}
const dmy = (iso: string) => `${dm(iso)} ${iso.slice(0, 4)}`

const TYPE: Record<string, { label: string; short: string; color: string; soft: string }> = {
  annual: { label: 'Tahunan', short: 'CT', color: '#1677ff', soft: '#e6f0ff' },
  medical: { label: 'Sakit (MC)', short: 'MC', color: '#e5484d', soft: '#fdecec' },
  unpaid: { label: 'Tanpa Gaji', short: 'TG', color: '#8c8c8c', soft: '#f0f0f0' },
  maternity: { label: 'Bersalin', short: 'CB', color: '#d6409f', soft: '#fcebf5' },
  paternity: { label: 'Paterniti', short: 'CP', color: '#7c3aed', soft: '#f1ebff' },
  replacement: { label: 'Ganti', short: 'CG', color: '#0d9488', soft: '#e6f7f5' },
}
const typeOf = (t: string) => TYPE[t] ?? { label: t, short: t.slice(0, 2).toUpperCase(), color: '#64748b', soft: '#f1f5f9' }

const STATUS = {
  approved: { label: 'Lulus', bg: '#e8f5ec', fg: '#1b7f3b' },
  pending: { label: 'Menunggu', bg: '#fff6e0', fg: '#a86800' },
  cancel_req: { label: 'Mohon batal', bg: '#fdecec', fg: '#c62828' },
  rejected: { label: 'Ditolak', bg: '#fdecec', fg: '#c62828' },
  cancelled: { label: 'Dibatalkan', bg: '#f1f5f9', fg: '#64748b' },
} as const

const header = (title: string, sub: string) => (
  <div style={{ display: 'flex', flexDirection: 'column', background: '#0b6bcb', color: '#fff', padding: '28px 32px', height: 140 }}>
    <div style={{ fontSize: 34, fontWeight: 700, overflow: 'hidden', whiteSpace: 'nowrap' }}>{title}</div>
    <div style={{ fontSize: 20, opacity: 0.85, marginTop: 8 }}>{sub}</div>
  </div>
)

// ─── 我的记录 ─────────────────────────────────────────────────────────────────

export function renderRecordsImage(r: MyRecords, asOf: string): ImageResponse {
  const W = 1000
  const rowH = (x: MyRecords['rows'][number]) => (x.note ? 78 : 54)
  const tableH = r.rows.length ? 50 + r.rows.reduce((s, x) => s + rowH(x), 0) : 80
  const more = r.total - r.rows.length
  const height = 140 + 30 + tableH + (more > 0 ? 44 : 0) + 60

  return new ImageResponse(
    (
      <div style={{ width: W, height, display: 'flex', flexDirection: 'column', background: '#fff', fontSize: 22, color: '#0f172a' }}>
        {header(r.name.length > 40 ? `${r.name.slice(0, 39)}…` : r.name, `Rekod cuti saya · setakat ${asOf}`)}
        <div style={{ display: 'flex', flexDirection: 'column', padding: '30px 32px 0' }}>
          {r.rows.length === 0 ? (
            <div style={{ display: 'flex', height: 80, alignItems: 'center', color: '#94a3b8' }}>Tiada permohonan lagi</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', border: '1px solid #e2e8f0', borderRadius: 12, overflow: 'hidden' }}>
              <div style={{ display: 'flex', height: 50, alignItems: 'center', background: '#f1f5f9', color: '#475569', fontWeight: 700, fontSize: 19 }}>
                <div style={{ display: 'flex', width: 300, paddingLeft: 18 }}>Tarikh</div>
                <div style={{ display: 'flex', width: 250 }}>Jenis</div>
                <div style={{ display: 'flex', width: 90, justifyContent: 'flex-end', paddingRight: 24 }}>Hari</div>
                <div style={{ display: 'flex', flex: 1 }}>Status</div>
              </div>
              {r.rows.map((x, i) => {
                const s = STATUS[x.status] ?? STATUS.cancelled
                const faded = x.status === 'cancelled' || x.status === 'rejected'
                const date = x.noDate ? `${MONTHS[Number(x.start.slice(5, 7)) - 1]} ${x.start.slice(0, 4)}` : x.start === x.end ? `${dmy(x.start)}${x.half ? ` (${x.half})` : ''}` : `${dm(x.start)} – ${dmy(x.end)}`
                return (
                  <div key={i} style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', height: rowH(x), borderTop: '1px solid #eef2f6', background: i % 2 ? '#fafcff' : '#fff' }}>
                    <div style={{ display: 'flex', alignItems: 'center', color: faded ? '#94a3b8' : '#0f172a' }}>
                      <div style={{ display: 'flex', width: 300, paddingLeft: 18 }}>{date}</div>
                      <div style={{ display: 'flex', width: 250 }}>{typeOf(x.type).label}</div>
                      <div style={{ display: 'flex', width: 90, justifyContent: 'flex-end', paddingRight: 24, fontWeight: 700 }}>{fmtNum(x.days)}</div>
                      <div style={{ display: 'flex', flex: 1 }}>
                        <div style={{ display: 'flex', padding: '4px 12px', borderRadius: 999, background: s.bg, color: s.fg, fontSize: 17, fontWeight: 700 }}>{s.label}</div>
                      </div>
                    </div>
                    {x.note ? (
                      <div style={{ display: 'flex', paddingLeft: 18, marginTop: 4, fontSize: 16, color: '#64748b', overflow: 'hidden', whiteSpace: 'nowrap' }}>
                        {`Nota: ${x.note.length > 90 ? `${x.note.slice(0, 89)}…` : x.note}`}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
          {more > 0 ? <div style={{ display: 'flex', height: 44, alignItems: 'center', color: '#94a3b8', fontSize: 18 }}>{`Latest ${r.rows.length} shown · ${more} older · ${more} lagi yang lama`}</div> : null}
        </div>
        <div style={{ display: 'flex', padding: '18px 32px', color: '#64748b', fontSize: 17, marginTop: 'auto' }}>
          Newest first · Terkini di atas
        </div>
      </div>
    ),
    { width: W, height, headers: { 'Cache-Control': 'no-store' } }
  )
}

// ─── 本周谁请假(周历) ─────────────────────────────────────────────────────────

export function renderWeekImage(w: WeekData): ImageResponse {
  const W = 1200
  const NAME_W = 300
  const COL_W = (W - 64 - NAME_W) / 7
  const ROW_H = 58
  const holidays = w.days.filter((d) => d.holiday)
  const bodyH = w.people.length ? w.people.length * ROW_H : 90
  const height = 140 + 30 + 84 + bodyH + 30 + 46 + holidays.length * 30 + 40

  const first = w.days[0].iso
  const last = w.days[6].iso

  return new ImageResponse(
    (
      <div style={{ width: W, height, display: 'flex', flexDirection: 'column', background: '#fff', fontSize: 21, color: '#0f172a' }}>
        {header('Bercuti minggu ini', `${dm(first)} – ${dmy(last)} · ${w.people.length} pekerja`)}
        <div style={{ display: 'flex', flexDirection: 'column', padding: '30px 32px 0' }}>
          {/* 星期表头 */}
          <div style={{ display: 'flex', height: 84 }}>
            <div style={{ display: 'flex', width: NAME_W }} />
            {w.days.map((d) => {
              const isToday = d.iso === w.today
              const off = !d.workday || d.holidayAll
              return (
                <div key={d.iso} style={{ display: 'flex', width: COL_W, padding: '0 4px' }}>
                <div style={{ display: 'flex', flex: 1, flexDirection: 'column', alignItems: 'center', justifyContent: 'center', borderRadius: 12, background: isToday ? '#0b6bcb' : off ? '#f1f5f9' : '#fff', color: isToday ? '#fff' : off ? '#94a3b8' : '#0f172a', border: isToday ? 'none' : '1px solid #e2e8f0' }}>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>{DOW[d.dow]}</div>
                  <div style={{ fontSize: 24, fontWeight: 700 }}>{dm(d.iso).split(' ')[0]}</div>
                  {d.holiday ? <div style={{ fontSize: 13, fontWeight: 700, color: isToday ? '#fff' : '#a86800' }}>{d.holidayAll ? 'Cuti umum' : 'Cuti umum*'}</div> : null}
                </div>
                </div>
              )
            })}
          </div>
          {/* 每人一行 */}
          {w.people.length === 0 ? (
            <div style={{ display: 'flex', height: 90, alignItems: 'center', color: '#94a3b8' }}>Tiada sesiapa bercuti minggu ini</div>
          ) : (
            w.people.map((p, r) => (
              <div key={r} style={{ display: 'flex', height: ROW_H, alignItems: 'center', borderBottom: '1px solid #eef2f6' }}>
                <div style={{ display: 'flex', width: NAME_W, paddingRight: 12, overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 20 }}>
                  {p.name.length > 24 ? `${p.name.slice(0, 23)}…` : p.name}
                </div>
                {p.cells.map((c, i) => {
                  const d = w.days[i]
                  const off = !d.workday || d.holidayAll
                  if (!c || off) {
                    return <div key={i} style={{ display: 'flex', width: COL_W, height: ROW_H - 12, padding: '0 4px' }}><div style={{ display: 'flex', flex: 1, borderRadius: 10, background: off ? '#f8fafc' : 'transparent' }} /></div>
                  }
                  const t = typeOf(c.type)
                  const fill = c.pending ? t.soft : t.color
                  const fg = c.pending ? t.color : '#fff'
                  const label = `${t.short}${c.half ? ` ${c.half}` : ''}`
                  return (
                    <div key={i} style={{ display: 'flex', width: COL_W, height: ROW_H - 12, padding: '0 4px' }}>
                      <div style={{ display: 'flex', flex: 1, alignItems: 'center', justifyContent: c.half === 'PM' ? 'flex-end' : c.half === 'AM' ? 'flex-start' : 'center', borderRadius: 10, border: c.pending ? `2px dashed ${t.color}` : 'none', background: c.half ? '#fff' : fill }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: c.half ? '50%' : '100%', height: '100%', borderRadius: 8, background: fill, color: fg, fontWeight: 700, fontSize: 17 }}>
                          {label}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            ))
          )}
          {/* 图例 */}
          <div style={{ display: 'flex', alignItems: 'center', marginTop: 30, height: 46, fontSize: 17, color: '#475569' }}>
            {['annual', 'medical', 'unpaid', 'maternity', 'paternity', 'replacement'].map((k) => (
              <div key={k} style={{ display: 'flex', alignItems: 'center', marginRight: 22 }}>
                <div style={{ display: 'flex', width: 34, height: 24, borderRadius: 6, background: TYPE[k].color, color: '#fff', fontSize: 13, fontWeight: 700, alignItems: 'center', justifyContent: 'center', marginRight: 6 }}>{TYPE[k].short}</div>
                {TYPE[k].label.split(' / ')[0]}
              </div>
            ))}
            <div style={{ display: 'flex', alignItems: 'center' }}>
              <div style={{ display: 'flex', width: 34, height: 24, borderRadius: 6, border: '2px dashed #1677ff', background: '#e6f0ff', marginRight: 6 }} />
              Menunggu kelulusan
            </div>
          </div>
          {holidays.map((d) => (
            <div key={d.iso} style={{ display: 'flex', height: 30, fontSize: 17, color: '#a86800' }}>{`Cuti umum ${DOW[d.dow]} ${dm(d.iso)}: ${d.holiday}`}</div>
          ))}
        </div>
      </div>
    ),
    { width: W, height, headers: { 'Cache-Control': 'no-store' } }
  )
}
