import { NavLink, Outlet, Link, Navigate } from 'react-router-dom'
import { ArrowLeft, LogOut } from 'lucide-react'
import { useAuth } from '../../contexts/AuthContext.jsx'

const navClass = ({ isActive }) =>
  `rounded-lg px-3 py-2 text-sm font-semibold transition ${
    isActive
      ? 'bg-white text-teal-900 shadow-sm'
      : 'text-slate-600 hover:text-slate-900'
  }`

export default function AdminLayout() {
  const { user, logout, isAuthenticated } = useAuth()
  const isPlatformAdmin = Boolean(user?.is_platform_admin)

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />
  }

  if (!isPlatformAdmin) {
    return <Navigate to="/" replace />
  }

  return (
    <div className="min-h-dvh bg-gradient-to-br from-slate-50 via-teal-50/40 to-slate-100 text-slate-900">
      <header className="border-b border-slate-200/80 bg-white/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-5">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-teal-700">
              Expiry
            </p>
            <h1 className="text-2xl font-semibold tracking-tight text-teal-950">
              Administration
            </h1>
            <p className="mt-0.5 text-sm text-slate-500">
              Plateforme — pharmacies et référentiels
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/"
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
            >
              <ArrowLeft className="size-4" aria-hidden />
              App
            </Link>
            <button
              type="button"
              onClick={() => logout()}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
            >
              <LogOut className="size-4" aria-hidden />
              Déconnexion
            </button>
          </div>
        </div>
        <div className="mx-auto max-w-6xl px-4 pb-4">
          <div
            className="grid grid-cols-2 gap-1 rounded-xl border border-slate-200 bg-slate-50 p-1 sm:inline-grid sm:w-auto sm:grid-cols-3"
            role="tablist"
            aria-label="Sections administration"
          >
            <NavLink to="/admin" className={navClass} end>
              Tableau de bord
            </NavLink>
            <NavLink to="/admin/laboratoires" className={navClass}>
              Laboratoires
            </NavLink>
            <NavLink to="/admin/import-parapharmacie" className={navClass}>
              Import parapharmacie
            </NavLink>
          </div>
        </div>
      </header>
      <Outlet />
    </div>
  )
}
