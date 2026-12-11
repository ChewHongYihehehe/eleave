// WhatsApp 一律用马来文。这里放共用的字词,避免各处写法不一。

export const JENIS: Record<string, string> = {
  annual: 'Cuti Tahunan',
  medical: 'Cuti Sakit (MC)',
  unpaid: 'Cuti Tanpa Gaji',
  maternity: 'Cuti Bersalin',
  paternity: 'Cuti Paterniti',
  replacement: 'Cuti Ganti',
}
export const jenis = (t: string) => JENIS[t] ?? t

export const BULAN = ['Jan', 'Feb', 'Mac', 'Apr', 'Mei', 'Jun', 'Jul', 'Ogo', 'Sep', 'Okt', 'Nov', 'Dis']
export const HARI = ['Ahd', 'Isn', 'Sel', 'Rab', 'Kha', 'Jum', 'Sab']

export const STATUS: Record<string, string> = {
  pending: '⏳ Menunggu kelulusan',
  approved: '✅ Diluluskan',
  rejected: '❌ Ditolak',
  cancelled: '🚫 Dibatalkan',
  cancel_req: '↩️ Mohon batal',
}

export const T = {
  gagal: '⚠️ Maaf, ada masalah. Sila cuba lagi sebentar.',
  tiadaPerubahan: 'OK, tiada perubahan.',
  sudahDiproses: 'ℹ️ Permohonan ini sudah diproses. Tiada perubahan dibuat.',
}
