import { redirect } from 'next/navigation'

// Telegram 通知已删除,通知全部走 WhatsApp。旧书签导回首页。
export default function NotificationsPage() {
  redirect('/')
}
