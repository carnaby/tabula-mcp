import { displayClientName } from '../names.js';
import { esc, page } from '../pages.js';
import { INBOX_READ, type ResourceKind } from '../settings.js';
import { isLoopbackRedirect } from './crypto.js';

/** What the owner sees before an app gets a connection (spec §3.3). Everything from the client is escaped text. */
export type ConsentView = {
  pendingId: string;
  /** As registered: unverified, possibly hostile. */
  clientName: string | null;
  /** The redirect presented and matched; it parses. */
  redirectUri: string;
  resource: ResourceKind;
  /** The scope the request will be granted, e.g. "app inbox:read offline_access". */
  scope: string;
  /** The connection name in the field: the suggestion, or what the owner typed. */
  name: string;
  /** A live connection already has this name: offer to replace it. */
  nameTaken: boolean;
  /**
   * The name proposed for the app is held by a connection still in use (another machine, most likely): `name` is a
   * free variant of it, and replacing the occupant under its own name is offered as a choice instead.
   */
  occupied?: { name: string; lastUsedAt: Date | null };
  /** Whether the offer is ticked: on the first view, or as the owner left it when a decision was refused. */
  replace: boolean;
  error: string | null;
};

/** When a connection was last used, as the consent page says it ("3 hours ago"). */
export function lastUsedText(at: Date | null, now: Date): string {
  if (at === null) return 'never';
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  const [n, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 24 * 60 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / (24 * 60)), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

/** What a connection to each resource can do, as the owner reads it before deciding. */
const ACCESS: Record<ResourceKind, string> = {
  mcp: 'MCP (all Tabula tools)',
  api: 'REST API (tabula CLI)',
  app: 'App API: send messages to projects, save thoughts and reports',
};
/** What a scope on top of the resource's own adds, as the owner reads it. */
const INBOX_READ_TEXT = 'Read the titles and status of Inbox messages in all projects (never their text)';

export function renderConsent(v: ConsentView): string {
  const loopback = isLoopbackRedirect(v.redirectUri);
  const target = loopback ? 'an app on this computer (e.g. Claude Code, the tabula CLI)' : new URL(v.redirectUri).host;
  const warning = loopback
    ? '<p class="warn">An app running on this computer is asking for access. Approve only if you are starting it yourself right now.</p>'
    : '';
  const access = ACCESS[v.resource];
  const reads = v.scope.split(' ').includes(INBOX_READ) ? `<p>${esc(INBOX_READ_TEXT)}</p>` : '';
  // The box carries the name it offers to replace: a ticked box replaces only the connection it named.
  const box = (name: string, text: string) =>
    `<label class="check"><input type="checkbox" name="replace" value="${esc(name)}"${v.replace ? ' checked' : ''}> ${text}</label>`;
  const replace = v.occupied
    // `suggested` tells the server the field still holds the proposal, so a ticked box names the connection.
    ? `<input type="hidden" name="suggested" value="${esc(v.name)}">${box(v.occupied.name, `Replace the connection “${esc(v.occupied.name)}” instead (last used ${esc(lastUsedText(v.occupied.lastUsedAt, new Date()))})`)}`
    : v.nameTaken
      ? box(v.name, `Replace the connection “${esc(v.name)}” (it stops working at once)`)
      : '';
  const error = v.error ? `<p class="error" role="alert">${esc(v.error)}</p>` : '';
  return page(
    'Connect an app',
    `<h1>Connect an app</h1>
<p class="muted">An app asks for access to your Tabula. Nothing happens until you decide.</p>
<section><h2>Application</h2><p><strong>${esc(displayClientName(v.clientName))}</strong></p><p class="muted">The app chose this name itself; it is not verified.</p></section>
<section><h2>Where the access goes</h2><p><strong>${esc(target)}</strong></p><p class="muted mono">${esc(v.redirectUri)}</p>${warning}</section>
<section><h2>Access</h2><p>${esc(access)}</p>${reads}</section>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="pending" value="${esc(v.pendingId)}">
<label for="name">Connection name<input id="name" name="name" type="text" maxlength="40" value="${esc(v.name)}" required></label>
<p class="muted">It labels everything this app writes. You can rename it later under Security.</p>
${replace}${error}
<div class="actions"><button type="submit" name="decision" value="allow" class="primary">Allow</button><button type="submit" name="decision" value="deny" formnovalidate>Deny</button></div>
</form>`,
  );
}
