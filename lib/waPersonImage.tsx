import { ImageResponse } from 'next/og'
import { fmtNum, type PersonCard } from './waReports'

// 单个员工的请假详情(PNG),风格和全员余额表一样。
// 图片字型只有拉丁字母,所以文字都用英文 / 马来文。

const MONTHS = ['Jan', 'Feb', 'Mac', 'Apr', 'Mei', 'Jun', 'Jul', 'Ogo', 'Sep', 'Okt', 'Nov', 'Dis']
const d = (iso: string) => {
  const [, m, day] = iso.split('-').map(Number)
  return `${day} ${MONTHS[m - 1]}`
}
const range = (r: PersonCard['records'][number]) =>
  r.noDate ? `${MONTHS[Number(r.start.slice(5, 7)) - 1]} ${r.start.slice(0, 4)}` : r.start === r.end ? `${d(r.start)}${r.half ? ` (${r.half})` : ''}` : `${d(r.start)} – ${d(r.end)}`

const STATUS = {
  approved: { label: 'Lulus', bg: '#e8f5ec', fg: '#1b7f3b' },
  pending: { label: 'Menunggu', bg: '#fff6e0', fg: '#a86800' },
  cancel_req: { label: 'Mohon batal', bg: '#fdecec', fg: '#c62828' },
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
            {`Cuti ${c.year} · setakat ${asOf}`}
          </div>
        </div>

        {/* 余额 */}
        {c.al ? (
          <div style={{ display: 'flex', flexDirection: 'column', padding: '26px 32px 0', height: summaryH }}>
            <div style={{ display: 'flex', alignItems: 'center', height: 110 }}>
              <div style={{ display: 'flex', flexDirection: 'column', width: 300 }}>
                <div style={{ fontSize: 22, color: '#64748b' }}>Baki cuti tahunan</div>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline' }}>
                <div style={{ fontSize: 84, fontWeight: 700, color: low ? '#c62828' : '#1b7f3b' }}>{fmtNum(c.al.balance)}</div>
                <div style={{ fontSize: 28, color: '#64748b', marginLeft: 12 }}>hari</div>
              </div>
            </div>
            <div style={{ display: 'flex', marginTop: 18 }}>
              {stat('Kelayakan', fmtNum(c.al.entitled))}
              {stat('Dibawa (B/B)', fmtNum(c.al.bf))}
              {stat('Diambil', fmtNum(c.al.taken))}
              {stat('Menunggu', fmtNum(c.al.pending), true)}
            </div>
            <div style={{ display: 'flex', marginTop: 14 }}>
              {stat('Cuti sakit (MC)', `${fmtNum(c.mc!.taken)} / ${fmtNum(c.mc!.entitled)}`)}
              {stat('Tanpa gaji', fmtNum(c.unpaid ?? 0))}
              {stat('Bersalin / Paterniti', fmtNum(c.other ?? 0), true)}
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
            {`Rekod cuti ${c.year}`}
          </div>
          {rows.length === 0 ? (
            <div style={{ display: 'flex', height: 70, alignItems: 'center', color: '#94a3b8' }}>Tiada cuti tahun ini</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', border: '1px solid #e2e8f0', borderRadius: 12, overflow: 'hidden' }}>
              <div style={{ display: 'flex', height: 50, alignItems: 'center', background: '#f1f5f9', color: '#475569', fontWeight: 700, fontSize: 19 }}>
                <div style={{ display: 'flex', width: 270, paddingLeft: 18 }}>Tarikh</div>
                <div style={{ display: 'flex', width: 270 }}>Jenis</div>
                <div style={{ display: 'flex', width: 100, justifyContent: 'flex-end', paddingRight: 24 }}>Hari</div>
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
          {more > 0 ? <div style={{ display: 'flex', height: 40, alignItems: 'center', color: '#94a3b8', fontSize: 18 }}>{`+ ${more} lagi (lihat laporan Excel)`}</div> : null}
        </div>

        <div style={{ display: 'flex', padding: '18px 32px', color: '#64748b', fontSize: 17, marginTop: 'auto' }}>
          Cuti yang menunggu kelulusan sudah ditolak daripada baki
        </div>
      </div>
    ),
    { width: W, height, headers: { 'Cache-Control': 'no-store' } }
  )
}

/**
 * 员工自己按「Baki cuti saya」看到的图:只讲余额,不列记录(记录在「Rekod saya」)。
 * 排版像一张对账单:最上面是「还能请几天」,下面一行一行算给他看。
 */
export function renderBalanceCard(c: PersonCard, asOf: string): ImageResponse {
  const W = 1000
  const al = c.al!
  const baki = al.balance + al.pending // 扣掉已批准的
  const boleh = al.balance // 再扣掉等批准的
  const mcLeft = Math.max((c.mc?.entitled ?? 0) - (c.mc?.taken ?? 0), 0)
  const extras: [string, number][] = [
    ['Cuti tanpa gaji', c.unpaid ?? 0],
    ['Cuti bersalin / paterniti', c.other ?? 0],
    ['Cuti ganti', c.replacement ?? 0],
  ].filter(([, v]) => (v as number) > 0) as [string, number][]

  const lines: { label: string; value: string; minus?: boolean; strong?: boolean }[] = [
    { label: `Kelayakan ${c.year}`, value: fmtNum(al.entitled) },
    ...(al.bf ? [{ label: `Dibawa dari ${c.year - 1}`, value: fmtNum(al.bf) }] : []),
    { label: 'Sudah diambil', value: fmtNum(al.taken), minus: true },
    { label: 'Baki', value: fmtNum(baki), strong: true },
    ...(al.pending > 0 ? [{ label: 'Menunggu kelulusan', value: fmtNum(al.pending), minus: true }] : []),
  ]
  const LINE_H = 64
  const height = 140 + 250 + 40 + lines.length * LINE_H + 40 + 110 + extras.length * 56 + 130

  const color = boleh <= 0 ? '#c62828' : boleh <= 2 ? '#b45309' : '#1b7f3b'
  const soft = boleh <= 0 ? '#fdecec' : boleh <= 2 ? '#fff6e0' : '#e8f5ec'

  return new ImageResponse(
    (
      <div style={{ width: W, height, display: 'flex', flexDirection: 'column', background: '#f4f6f9', fontSize: 26, color: '#0f172a', padding: 36 }}>
        <div style={{ display: 'flex', flexDirection: 'column', background: '#fff', borderRadius: 24, overflow: 'hidden', border: '1px solid #e5e9f0' }}>
          {/* 标题 */}
          <div style={{ display: 'flex', flexDirection: 'column', padding: '30px 40px 24px', borderBottom: '1px solid #eef1f5' }}>
            <div style={{ fontSize: 34, fontWeight: 700 }}>{c.name.length > 40 ? `${c.name.slice(0, 39)}…` : c.name}</div>
            <div style={{ fontSize: 21, color: '#64748b', marginTop: 6 }}>{`Cuti tahunan ${c.year} · setakat ${asOf}`}</div>
          </div>

          {/* 还能请几天 */}
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: 250, background: soft }}>
            <div style={{ fontSize: 24, color: '#475569', letterSpacing: 1 }}>BOLEH MOHON LAGI</div>
            <div style={{ display: 'flex', alignItems: 'baseline', marginTop: 4 }}>
              <div style={{ fontSize: 120, fontWeight: 700, color, lineHeight: 1 }}>{fmtNum(boleh)}</div>
              <div style={{ fontSize: 36, color: '#475569', marginLeft: 14 }}>hari</div>
            </div>
          </div>

          {/* 计算 */}
          <div style={{ display: 'flex', flexDirection: 'column', padding: '20px 40px' }}>
            {lines.map((l, i) => (
              <div
                key={i}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: LINE_H,
                  borderTop: l.strong ? '2px solid #cbd5e1' : i ? '1px solid #f1f5f9' : 'none',
                  fontWeight: l.strong ? 700 : 400,
                }}
              >
                <div style={{ color: l.strong ? '#0f172a' : '#475569' }}>{l.label}</div>
                <div style={{ display: 'flex', color: l.minus ? '#64748b' : '#0f172a' }}>{`${l.minus ? '− ' : ''}${l.value} hari`}</div>
              </div>
            ))}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: LINE_H + 4, borderTop: '2px solid #0f172a', fontWeight: 700 }}>
              <div>Boleh mohon lagi</div>
              <div style={{ color }}>{`${fmtNum(boleh)} hari`}</div>
            </div>
          </div>
        </div>

        {/* 其他假 */}
        <div style={{ display: 'flex', flexDirection: 'column', background: '#fff', borderRadius: 24, border: '1px solid #e5e9f0', padding: '10px 40px', marginTop: 24 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 72 }}>
            <div style={{ color: '#475569' }}>Baki cuti sakit (MC)</div>
            <div style={{ fontWeight: 700 }}>{`${fmtNum(mcLeft)} / ${fmtNum(c.mc?.entitled ?? 0)} hari`}</div>
          </div>
          {extras.map(([label, v]) => (
            <div key={label} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 56, borderTop: '1px solid #f1f5f9' }}>
              <div style={{ color: '#475569' }}>{`${label} (diambil)`}</div>
              <div style={{ fontWeight: 700 }}>{`${fmtNum(v)} hari`}</div>
            </div>
          ))}
        </div>
      </div>
    ),
    { width: W, height, headers: { 'Cache-Control': 'no-store' } }
  )
}
