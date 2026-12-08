import './globals.css'
import type { Metadata, Viewport } from 'next'
import type { ReactNode } from 'react'
import { Manrope, Fraunces } from 'next/font/google'

const manrope = Manrope({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-manrope',
})

const fraunces = Fraunces({
  subsets: ['latin'],
  weight: ['500', '600'],
  style: ['normal', 'italic'],
  variable: '--font-fraunces',
})

export const metadata: Metadata = {
  title: 'E-Leave System',
  description: 'Company leave application & approval system',
  applicationName: 'E-Leave',
  // 浏览器分页图标 + iPhone"添加到主屏幕"用的图标(iOS 不看 manifest 里的图标,要单独指定)
  icons: {
    icon: [
      { url: '/favicon.ico' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    ],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180' }],
  },
  appleWebApp: { capable: true, title: 'E-Leave', statusBarStyle: 'default' },
  // 网站自己有 BM / EN / 中文 三种语言,不要让浏览器再自动翻译(会把名字、日期、假期名称翻错)
  other: { google: 'notranslate' },
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  themeColor: '#F5F6F8',
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" translate="no" className={`${manrope.variable} ${fraunces.variable}`}>
      <body className="min-h-screen bg-paper font-sans text-ink">
        {children}
      </body>
    </html>
  )
}
