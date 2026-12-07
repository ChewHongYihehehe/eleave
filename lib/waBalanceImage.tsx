import { ImageResponse } from 'next/og'
import { fmtNum, type BalanceRow } from './waReports'

// 全员年假余额表(PNG)的画面。图片字型只有拉丁字母,所以文字都用英文 / 马来文。
export function renderBalanceImage(rows: BalanceRow[], year: number, asOf: string): ImageResponse {
  const W = 1000
  const ROW_H = 46
  const height = 150 + 56 + rows.length * ROW_H + 60

  const cell = (w: number, align: 'left' | 'right' = 'right') => ({
    width: w, display: 'flex', justifyContent: align === 'left' ? 'flex-start' : 'flex-end', paddingRight: 18, paddingLeft: align === 'left' ? 24 : 0,
  })
  const cols = [
    { label: 'Staff', w: 500, align: 'left' as const },
    { label: 'Entitled', w: 120 },
    { label: 'B/F', w: 80 },
    { label: 'Taken', w: 150 },
    { label: 'Balance', w: 150 },
  ]

  return new ImageResponse(
    (
      <div style={{ width: W, height, display: 'flex', flexDirection: 'column', background: '#fff', fontSize: 22, color: '#0f172a' }}>
        <div style={{ display: 'flex', flexDirection: 'column', background: '#0b6bcb', color: '#fff', padding: '28px 32px', height: 150 }}>
          <div style={{ fontSize: 34, fontWeight: 700 }}>Annual Leave Balance · Baki Cuti Tahunan</div>
          <div style={{ fontSize: 20, opacity: 0.85, marginTop: 8 }}>{`Pure Water House · ${year} · as of ${asOf} · ${rows.length} staff`}</div>
        </div>
        <div style={{ display: 'flex', background: '#f1f5f9', color: '#475569', fontWeight: 700, height: 56, alignItems: 'center', borderBottom: '2px solid #e2e8f0' }}>
          {cols.map((c) => <div key={c.label} style={cell(c.w, c.align)}>{c.label}</div>)}
        </div>
        {rows.map((r, i) => {
          const low = r.balance <= 2
          return (
            <div key={i} style={{ display: 'flex', height: ROW_H, alignItems: 'center', background: i % 2 ? '#fafcff' : '#fff', borderBottom: '1px solid #eef2f6' }}>
              <div style={{ ...cell(500, 'left'), overflow: 'hidden', whiteSpace: 'nowrap' }}>{r.name.length > 34 ? `${r.name.slice(0, 33)}…` : r.name}</div>
              <div style={cell(120)}>{fmtNum(r.entitled)}</div>
              <div style={cell(80)}>{fmtNum(r.bf)}</div>
              <div style={cell(150)}>{r.pending > 0 ? `${fmtNum(r.taken)} (+${fmtNum(r.pending)})` : fmtNum(r.taken)}</div>
              <div style={{ ...cell(150), fontWeight: 700, color: low ? '#c62828' : '#1b7f3b' }}>{fmtNum(r.balance)}</div>
            </div>
          )
        })}
        <div style={{ display: 'flex', padding: '18px 32px', color: '#64748b', fontSize: 17 }}>
          Red = 2 days or less · (+n) = pending, already deducted from balance
        </div>
      </div>
    ),
    { width: W, height, headers: { 'Cache-Control': 'no-store' } }
  )
}
