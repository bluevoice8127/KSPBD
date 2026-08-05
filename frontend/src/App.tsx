import React from 'react';
import { Routes, Route, NavLink } from 'react-router-dom';
import { LayoutDashboard, Radio } from 'lucide-react';
import Dashboard from './pages/Dashboard';
import Simulator from './pages/Simulator';

export default function App() {
  return (
    <div className="flex flex-col h-full bg-surface-900">
      {/* Navigation */}
      <nav className="flex-shrink-0 flex items-center gap-1 px-2 py-1 bg-surface-800 border-b border-surface-700">
        <NavLink
          id="nav-dashboard"
          to="/"
          end
          className={({ isActive }) =>
            `flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-all ${
              isActive
                ? 'bg-brand-500/20 text-brand-500'
                : 'text-slate-400 hover:text-slate-200 hover:bg-surface-700'
            }`
          }
        >
          <LayoutDashboard className="w-3.5 h-3.5" />
          Dashboard
        </NavLink>

        <NavLink
          id="nav-simulator"
          to="/simulator"
          className={({ isActive }) =>
            `flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-all ${
              isActive
                ? 'bg-warning-500/20 text-warning-400'
                : 'text-slate-400 hover:text-slate-200 hover:bg-surface-700'
            }`
          }
        >
          <Radio className="w-3.5 h-3.5" />
          Simulator
        </NavLink>
      </nav>

      {/* Page content */}
      <div className="flex-1 overflow-hidden">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/simulator" element={<Simulator />} />
        </Routes>
      </div>
    </div>
  );
}
