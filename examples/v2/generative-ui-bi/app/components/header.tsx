import { NavLink } from "react-router";

const link = ({ isActive }: { isActive: boolean }) =>
  `rounded-full px-3 py-1 text-sm ${
    isActive ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-200"
  }`;

/** The top bar: the company, and the chat and gallery pages. */
export function Header() {
  return (
    <header className="flex items-center justify-between border-b border-slate-200 bg-white px-6 py-3">
      <div className="flex items-baseline gap-3">
        <span className="font-semibold">Northwind Cloud</span>
        <span className="text-sm text-slate-500">
          BI assistant · sample data · today is 1 Dec 2026
        </span>
      </div>
      <nav className="flex gap-1">
        <NavLink to="/" end className={link}>
          Chat
        </NavLink>
        <NavLink to="/gallery" className={link}>
          Gallery
        </NavLink>
      </nav>
    </header>
  );
}
