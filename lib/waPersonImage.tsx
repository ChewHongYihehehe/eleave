import { ImageResponse } from 'next/og'
import { fmtNum, type PersonCard } from './waReports'

// 单个员工的请假详情(PNG),风格和全员余额表一样。
// 图片字型只有拉丁字母,所以文字都用英文 / 马来文。

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const d = (iso: string) => {
  const [, m, day] = iso.split('-').map(Number)
  return `${day} ${MONTHS[m - 1]}`
}
const range = (r: PersonCard['records'][number]) =>
  r.start === r.end ? `${d(r.start)}${r.half ? ` (${r.half})` : ''}` : `${d(r.start)} – ${d(r.end)}`

const STATUS = {
  approved: { label: 'Approved · Lulus', bg: '#e8f5ec', fg: '#1b7f3b' },
  pending: { label: 'Pending · Menunggu', bg: '#fff6e0', fg: '#a86800' },
  cancel_req: { label: 'Cancel req. · Mohon batal', bg: '#fdecec', fg: '#c62828' },
} as const

const MAX_ROWS = 20

export function renderPersonImage(c: PersonCard, asOf: string): ImageResponse {
  const W = 1000
  const rows = c.records.slice(0, MAX_ROWS)
  const more = c.records.length - rows.length
  const ROW_H = 52
  const headerH = 150
  const summaryH = c.al ? 400 : 90
  const tableH = 70 + (rows.length ? 50 + rows.length * ROW_H : 70) + (more > 0 ? 40 : 0)
  const height = headerH + summaryH + tableH + 60

  const low = c.al ? c.al.balance <= 2 : false
  const stat = (label: string, value: string, last = false) => (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, height: 104, padding: '16px 20px', background: '#f8fafc', borderRadius: 14, marginRight: last ? 0 : 14 }}>
      <div style={{ fontSize: 18, color: '#64748b', whiteSpace: 'nowrap' }}>{label}</div>
      <div style={{ fontSize: 32, fontWeight: 700, marginTop: 8 }}>{value}</div>
    </div>
  )

  return new ImageResponse(
    (
      <div style={{ width: W, height, display: 'flex', flexDirection: 'column', background: '#fff', fontSize: 22, color: '#0f172a' }}>
        {/* 标题 */}
        <div style={{ display: 'flex', flexDirection: 'column', background: '#0b6bcb', color: '#fff', padding: '28px 32px', height: headerH }}>
          <div style={{ fontSize: 36, fontWeight: 700, overflow: 'hidden', whiteSpace: 'nowrap' }}>
            {c.name.length > 40 ? `${c.name.slice(0, 39)}…` : c.name}
          </div>
          <div style={{ fontSize: 20, opacity: 0.85, marginTop: 8 }}>
            {`${c.no ? `Staff #${c.no} · ` : ''}Leave ${c.year} · as of ${asOf}`}
          </div>
        </div>

        {/* 余额 */}
        {c.al ? (
          <div style={{ display: 'flex', flexDirection: 'column', padding: '26px 32px 0', height: summaryH }}>
            <div style={{ display: 'flex', alignItems: 'center', height: 110 }}>
              <div style={{ display: 'flex', flexDirection: 'column', width: 300 }}>
                <div style={{ fontSize: 20, color: '#64748b' }}>Annual leave balance</div>
                <div style={{ fontSize: 20, color: '#64748b' }}>Baki cuti tahunan</div>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline' }}>
                <div style={{ fontSize: 84, fontWeight: 700, color: low ? '#c62828' : '#1b7f3b' }}>{fmtNum(c.al.balance)}</div>
                <div style={{ fontSize: 28, color: '#64748b', marginLeft: 12 }}>days / hari</div>
              </div>
            </div>
            <div style={{ display: 'flex', marginTop: 18 }}>
              {stat('Entitled · Kelayakan', fmtNum(c.al.entitled))}
              {stat('B/F · Dibawa', fmtNum(c.al.bf))}
              {stat('Taken · Diambil', fmtNum(c.al.taken))}
              {stat('Pending · Menunggu', fmtNum(c.al.pending), true)}
            </div>
            <div style={{ display: 'flex', marginTop: 14 }}>
              {stat('MC · Cuti sakit', `${fmtNum(c.mc!.taken)} / ${fmtNum(c.mc!.entitled)}`)}
              {stat('Unpaid · Tanpa gaji', fmtNum(c.unpaid ?? 0))}
              {stat('Maternity / Paternity', fmtNum(c.other ?? 0), true)}
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', padding: '0 32px', height: summaryH, color: '#64748b' }}>
            Part-time staff · no leave balance / Pekerja sambilan · tiada baki cuti
          </div>
        )}

        {/* 记录 */}
        <div style={{ display: 'flex', flexDirection: 'column', padding: '0 32px' }}>
          <div style={{ display: 'flex', alignItems: 'flex-end', height: 70, paddingBottom: 12, fontSize: 24, fontWeight: 700 }}>
            {`Leave records ${c.year} · Rekod cuti`}
          </div>
          {rows.length === 0 ? (
            <div style={{ display: 'flex', height: 70, alignItems: 'center', color: '#94a3b8' }}>No leave this year · Tiada cuti tahun ini</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', border: '1px solid #e2e8f0', borderRadius: 12, overflow: 'hidden' }}>
              <div style={{ display: 'flex', height: 50, alignItems: 'center', background: '#f1f5f9', color: '#475569', fontWeight: 700, fontSize: 19 }}>
                <div style={{ display: 'flex', width: 270, paddingLeft: 18 }}>Date · Tarikh</div>
                <div style={{ display: 'flex', width: 270 }}>Type · Jenis</div>
                <div style={{ display: 'flex', width: 100, justifyContent: 'flex-end', paddingRight: 24 }}>Days</div>
                <div style={{ display: 'flex', flex: 1 }}>Status</div>
              </div>
              {rows.map((r, i) => {
                const s = STATUS[r.status]
                return (
                  <div key={i} style={{ display: 'flex', height: ROW_H, alignItems: 'center', borderTop: '1px solid #eef2f6', background: i % 2 ? '#fafcff' : '#fff' }}>
                    <div style={{ display: 'flex', width: 270, paddingLeft: 18 }}>{range(r)}</div>
                    <div style={{ display: 'flex', width: 270, color: '#334155' }}>{r.type}</div>
                    <div style={{ display: 'flex', width: 100, justifyContent: 'flex-end', paddingRight: 24, fontWeight: 700 }}>{fmtNum(r.days)}</div>
                    <div style={{ display: 'flex', flex: 1 }}>
                      <div style={{ display: 'flex', padding: '4px 12px', borderRadius: 999, background: s.bg, color: s.fg, fontSize: 17, fontWeight: 700 }}>{s.label}</div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {more > 0 ? <div style={{ display: 'flex', height: 40, alignItems: 'center', color: '#94a3b8', fontSize: 18 }}>{`+ ${more} more · lagi (see Excel report)`}</div> : null}
        </div>

        <div style={{ display: 'flex', padding: '18px 32px', color: '#64748b', fontSize: 17, marginTop: 'auto' }}>
          Pending is already deducted from the balance · Cuti menunggu sudah ditolak daripada baki
        </div>
      </div>
    ),
    { width: W, height, headers: { 'Cache-Control': 'no-store' } }
  )
}
