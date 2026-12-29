import { useState } from 'react';
import { api, ApiError } from '../api';
import { WorkerIndicator } from '../features/reports/WorkerIndicator';
import { useQuery } from '../hooks/data';
import { promptInstall, useCanInstall } from '../pwa';
import { hasUnsavedChanges, href, type Route, sectionOf } from '../router';
import type { Project, WorkerStatus } from '../types';
import { Button, Icon, type IconName, IconButton, Input, Kbd, Logo, Segmented, useConfirm, useTheme, useToast } from '../ui';

function NavItem({ to, icon, label, count, active }: { to: string; icon: IconName; label: string; count?: number; active: boolean }) {
  return (
    <a className="nav-item" href={to} aria-current={active ? 'page' : undefined}>
      <Icon name={icon} />
      <span className="nav-item__label">{label}</span>
      {count !== undefined && <span className="nav-item__count">{count}</span>}
    </a>
  );
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

export function Sidebar({
  route, projects, worker, onClose, onNewProject,
}: { route: Route; projects: Project[] | undefined; worker: WorkerStatus | undefined; onClose: () => void; onNewProject: () => void }) {
  const [theme, setTheme] = useTheme();
  const canInstall = useCanInstall();
  const reportCounts = useQuery((s) => api.reportCounts(s), [], { topics: ['reports'] });
  const openReports = Object.values(reportCounts.data ?? {}).reduce((a, b) => a + b, 0);
  const messageCounts = useQuery((s) => api.messageCounts(s), [], { topics: ['messages'] });
  const [filter, setFilter] = useState('');
  const { confirm } = useConfirm();
  const notify = useToast();
  // A report opened from a project's Reports tab highlights that project, not the global list.
  const section = sectionOf(route);
  const activeProject = section.name === 'project' ? section.project : null;
  const global = projects?.find((p) => p.id === 'global');
  const all = (projects ?? []).filter((p) => p.id !== 'global');
  const f = filter.toLowerCase();
  const shown = all.filter((p) => !f || p.id.includes(f) || p.name.toLowerCase().includes(f));

  return (
    <aside className="sidebar" aria-label="Navigation">
      <div className="sidebar__head">
        <a href={href.home()} aria-label="Tabula home"><Logo /></a>
        <WorkerIndicator status={worker} className="worker-ind--sidebar" />
        <IconButton className="sidebar__close" icon="x" label="Close menu" onClick={onClose} />
      </div>

      <div className="sidebar__scroll">
        <button type="button" className="sidebar__search" onClick={() => { window.location.hash = href.search(); }}>
          <Icon name="search" />
          <span>Search everything</span>
          <Kbd>{isMac ? '⌘K' : 'Ctrl K'}</Kbd>
        </button>

        <NavItem to={href.home()} icon="home" label="Home" active={section.name === 'home'} />

        <div className="nav-section">Notebook</div>
        <NavItem to={href.thoughts()} icon="lightbulb" label="Thoughts" active={section.name === 'thoughts' || section.name === 'thought'} />
        <NavItem to={href.privateNotes()} icon="lock" label="Private notes" active={section.name === 'privateNotes' || section.name === 'privateNote'} />
        <NavItem to={href.reports()} icon="inbox" label="Reports" count={openReports || undefined} active={section.name === 'reports' || section.name === 'report'} />

        <div className="nav-section">For agents</div>
        <NavItem to={href.inbox()} icon="mail" label="Inbox" count={messageCounts.data?.open || undefined} active={section.name === 'inbox' || section.name === 'message'} />
        <NavItem to={href.global()} icon="globe" label="Global" count={global?.memory_count} active={section.name === 'global'} />

        <div className="nav-section">Account</div>
        <NavItem to={href.security()} icon="gear" label="Security" active={section.name === 'security'} />

        <div className="nav-section">
          <span>Projects</span>
          <IconButton size="sm" icon="plus" label="New project" onClick={onNewProject} />
        </div>
        {all.length > 8 && (
          <div className="nav-filter">
            <Input size_="sm" placeholder="Filter projects" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter projects" />
          </div>
        )}
        {shown.map((p) => (
          <NavItem key={p.id} to={href.project(p.id)} icon="folder" label={p.name || p.id} count={p.file_count} active={activeProject === p.id} />
        ))}
        {!projects && <div className="nav-item t-subtle">Loading…</div>}
      </div>

      {canInstall && (
        <Button icon="download" block onClick={() => void promptInstall()} style={{ marginBottom: 8 }}>
          Install app
        </Button>
      )}
      <div className="sidebar__foot">
        <Segmented
          label="Theme"
          value={theme}
          onChange={setTheme}
          options={[
            { value: 'system', label: 'System theme', icon: 'monitor', iconOnly: true },
            { value: 'light', label: 'Light theme', icon: 'sun', iconOnly: true },
            { value: 'dark', label: 'Dark theme', icon: 'moon', iconOnly: true },
          ]}
        />
        <IconButton
          icon="logOut"
          label="Sign out"
          onClick={async () => {
            // Said here because iOS asks nothing when the page reloads.
            const lost = hasUnsavedChanges() ? ' Your unsaved text will be lost.' : '';
            const message = `This browser signs out of Tabula. You sign in again with your passkey.${lost}`;
            if (!(await confirm({ title: 'Sign out?', message, confirmLabel: 'Sign out' }))) return;
            try {
              // Ends the session on the server too.
              await api.logout();
            } catch (e) {
              // 401: nothing left to end, only the sign-in screen to show. With unsaved text the request did not reload
              // by itself; here the person asked to leave, and the browser still asks about the text.
              if (e instanceof ApiError && e.status === 401) {
                window.location.reload();
                return;
              }
              // Otherwise the session may still be alive on the server: stay here and let the user retry.
              notify('Sign out failed — try again.', { tone: 'danger' });
              return;
            }
            window.location.reload();
          }}
        />
      </div>
    </aside>
  );
}
