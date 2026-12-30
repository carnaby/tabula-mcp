import type { NoteFields } from '@tabula/shared/notes';
import { hasUnsavedChanges } from './router';
import type {
  FileRevision, FileRevisionContent, Memory, MemoryKind, MemorySort, Page, Project, AgentList, RecallPreview, RefTarget, SearchHit, Source, Thought,
  ProjectFile, ProjectFileContent, ThoughtRevision, ThoughtSort,
  ActivityPage, ActivityType, Attachment, Dashboard, DocumentState, DocumentTextView, TranscriptState, WorkerStatus, ReportDetail, Report, ReportSort, ReportStatus, ReportSummary,
  MessageCounts, MessageGroup, MessageDetail, MessagePatch, MessageStatusFilter, MessageSummary, MessageToken, MessageType, SecurityOverview,
  PrivateNote, PrivateNoteItem, PrivateNoteRevision, PrivateNoteRevisionMeta, PrivateNoteState,
} from './types';

/** A token stored by the release before passkeys (key "tabula.token"): removed and never sent. */
export function forgetLegacyToken(): void {
  try {
    localStorage.removeItem('tabula.token');
  } catch {
    // storage blocked: nothing stored either
  }
}

export class ApiError extends Error {
  /** The error body; e.g. `candidates` of an ambiguous reference. */
  constructor(readonly status: number, message: string, readonly data: Record<string, unknown> = {}) {
    // An answer without a JSON body has no text of its own, and over HTTP/2 no status text either.
    super(message || `The request failed (${status})`);
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, stay = false): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    signal,
    // The session cookie (HttpOnly) goes along by itself.
    credentials: 'same-origin',
    headers: { ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    // Reloading shows the sign-in screen, but it would throw typed text away, on iOS without even a question. Signing
    // in in another tab lets this page continue where the session cookie is shared; an installed app may have its own.
    // `stay`: the caller tells the person itself, which a reload would wipe out.
    if (stay || hasUnsavedChanges()) throw new ApiError(401, 'You are signed out. Sign in to Tabula in another tab, then try again here. If that does not help, copy your text and reload this page.');
    window.location.reload();
    throw new ApiError(401, 'unauthorized');
  }
  if (!res.ok) {
    const e = (await res.json().catch(() => ({}))) as { message?: string; error?: string } & Record<string, unknown>;
    throw new ApiError(res.status, e.message ?? e.error ?? res.statusText, e);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export type Me = { via: 'session'; fresh: boolean; passkeys: number; publicUrl: string };

/** Who this browser is signed in as (its passkey session), or null. */
export async function fetchMe(): Promise<Me | null> {
  const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new ApiError(res.status, res.statusText);
  return (await res.json()) as Me;
}

const qs = (params: Record<string, string | number | boolean | undefined | null>) => {
  const entries = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => [k, String(v)] as [string, string]);
  return entries.length ? `?${new URLSearchParams(entries)}` : '';
};

type Paging<S> = { page?: number; pageSize?: number; sort?: S; dir?: 'asc' | 'desc' };
type MemoryInput = { projectId: string; kind: MemoryKind; title: string; body: string; tags?: string[]; supersedesId?: string | null };
type ThoughtInput = { title: string; body?: string; tags?: string[]; pinned?: boolean };
type S = AbortSignal | undefined;

export const api = {
  logout: () => request<void>('POST', '/auth/logout'),
  files: (project: string, deleted: boolean, signal?: S) =>
    request<ProjectFile[]>('GET', `/projects/${encodeURIComponent(project)}/files${qs({ deleted: deleted ? 1 : undefined })}`, undefined, signal),
  file: (project: string, path: string, signal?: S) =>
    request<ProjectFileContent>('GET', `/projects/${encodeURIComponent(project)}/files/content${qs({ path })}`, undefined, signal),
  putFile: (project: string, body: { path: string; content: string; base_sha256: string | null }) =>
    request<{ sha256: string; version: number; changed: boolean }>('PUT', `/projects/${encodeURIComponent(project)}/files`, body),
  deleteFile: (project: string, path: string) =>
    request<{ changed: boolean }>('DELETE', `/projects/${encodeURIComponent(project)}/files${qs({ path })}`),
  restoreFile: (project: string, path: string) =>
    request<{ changed: boolean }>('POST', `/projects/${encodeURIComponent(project)}/files/restore`, { path }),
  fileRevisions: (project: string, path: string, signal?: S) =>
    request<FileRevision[]>('GET', `/projects/${encodeURIComponent(project)}/files/revisions${qs({ path })}`, undefined, signal),
  fileRevision: (project: string, path: string, version: number, signal?: S) =>
    request<FileRevisionContent>('GET', `/projects/${encodeURIComponent(project)}/files/revisions/content${qs({ path, version })}`, undefined, signal),
  projects: (signal?: S) => request<Project[]>('GET', '/projects', undefined, signal),
  createProject: (p: { id: string; name: string; description?: string }) => request<Project>('POST', '/projects', p),
  updateProject: (id: string, p: { name?: string; description?: string; rolesEnabled?: boolean }) => request<Project>('PATCH', `/projects/${encodeURIComponent(id)}`, p),
  snippet: (id: string, signal?: S) => request<{ text: string; tabulaJson: string }>('GET', `/projects/${encodeURIComponent(id)}/snippet`, undefined, signal),

  memories: (f: { project?: string; kind?: MemoryKind | ''; status?: string; source?: Source | ''; q?: string } & Paging<MemorySort>, signal?: S) =>
    request<Page<Memory>>('GET', `/memories${qs(f)}`, undefined, signal),
  memory: (id: string, signal?: S) => request<Memory>('GET', `/memories/${id}`, undefined, signal),
  createMemory: (m: MemoryInput) => request<Memory>('POST', '/memories', m),
  updateMemory: (id: string, p: Partial<Omit<MemoryInput, 'projectId' | 'supersedesId'>>) => request<Memory>('PATCH', `/memories/${id}`, p),
  deprecateMemory: (id: string, reason: string) => request<{ changed: boolean }>('POST', `/memories/${id}/deprecate`, { reason }),
  deleteMemory: (id: string) => request<void>('DELETE', `/memories/${id}`),
  chain: (id: string, signal?: S) => request<Memory[]>('GET', `/memories/${id}/chain`, undefined, signal),

  thoughts: (f: { q?: string; tag?: string; archived?: 'true' | 'false' | 'all'; source?: Source | ''; playbooks?: boolean } & Paging<ThoughtSort>, signal?: S) =>
    request<Page<Thought>>('GET', `/thoughts${qs(f)}`, undefined, signal),
  thoughtTags: (signal?: S) => request<{ tag: string; count: number }[]>('GET', '/thoughts/tags', undefined, signal),
  thought: (id: string, signal?: S) => request<Thought>('GET', `/thoughts/${id}`, undefined, signal),
  createThought: (t: ThoughtInput) => request<Thought>('POST', '/thoughts', t),
  updateThought: (id: string, p: Partial<ThoughtInput> & { archived?: boolean; slug?: string | null; expectedVersion?: number }) =>
    request<Thought>('PATCH', `/thoughts/${id}`, p),
  deleteThought: (id: string) => request<void>('DELETE', `/thoughts/${id}`),
  revisions: (id: string, signal?: S) => request<ThoughtRevision[]>('GET', `/thoughts/${id}/revisions`, undefined, signal),
  restoreRevision: (id: string, revId: string) => request<Thought>('POST', `/thoughts/${id}/revisions/${revId}/restore`),

  /** The words go in the request body: a URL would end up in logs. */
  searchPrivateNotes: (q: string, signal?: S) => request<{ items: PrivateNoteItem[] }>('POST', '/private-notes/search', { q }, signal),
  privateNotes: (signal?: S) => request<{ items: PrivateNoteItem[] }>('GET', '/private-notes', undefined, signal),
  /** `stay`: for a save, whose page may be left before the answer: being signed out is thrown and does not reload the app. */
  privateNote: (id: string, signal?: S, stay?: boolean) =>
    request<PrivateNote>('GET', `/private-notes/${encodeURIComponent(id)}`, undefined, signal, stay),
  /** `baseRev` is the rev the change was made from, null for a new note; 409 when the note has another one by now. */
  putPrivateNote: (id: string, n: NoteFields, baseRev: string | null, stay?: boolean) =>
    // Field by field: the server refuses unknown ones, and a whole note carries its id, version and rev as well.
    request<PrivateNoteState>('PUT', `/private-notes/${encodeURIComponent(id)}`, {
      name: n.name, body: n.body, extra: n.extra, created: n.created, changed_at: n.changed_at, pinned: n.pinned, archived: n.archived, base_rev: baseRev,
    }, undefined, stay),
  deletePrivateNote: (id: string, baseRev: string) =>
    request<PrivateNoteState>('DELETE', `/private-notes/${encodeURIComponent(id)}${qs({ base_rev: baseRev })}`),
  privateNoteRevisions: (id: string, signal?: S) =>
    request<{ items: PrivateNoteRevisionMeta[] }>('GET', `/private-notes/${encodeURIComponent(id)}/revisions`, undefined, signal),
  privateNoteRevision: (id: string, version: number, signal?: S) =>
    request<PrivateNoteRevision>('GET', `/private-notes/${encodeURIComponent(id)}/revisions/${version}`, undefined, signal),

  reports: (f: { project?: string; status?: ReportStatus | 'open' | 'all'; q?: string } & Paging<ReportSort>, signal?: S) =>
    request<Page<ReportSummary>>('GET', `/reports${qs(f)}`, undefined, signal),
  reportCounts: (signal?: S) => request<Record<string, number>>('GET', '/reports/counts', undefined, signal),
  report: (id: string, signal?: S) => request<ReportDetail>('GET', `/reports/${id}`, undefined, signal),
  createReport: (r: { projectId?: string | null; title?: string; body?: string }) => request<Report>('POST', '/reports', r),
  updateReport: (
    id: string,
    p: {
      title?: string; body?: string; triage?: string; status?: ReportStatus; projectId?: string | null; keepMedia?: boolean; expectedVersion?: number;
    },
  ) => request<Report>('PATCH', `/reports/${id}`, p),
  deleteReport: (id: string) => request<void>('DELETE', `/reports/${id}`),
  deleteAttachment: (id: string) => request<void>('DELETE', `/attachments/${id}`),
  saveFrame: (videoId: string, atSeconds: number) => request<Attachment>('POST', `/attachments/${videoId}/frame`, { at: atSeconds }),
  setFrameNote: (id: string, note: string | null) => request<Attachment>('PATCH', `/attachments/${id}`, { note }),
  retryTranscript: (attachmentId: string) => request<TranscriptState>('POST', `/attachments/${attachmentId}/transcript/retry`),
  retryDocument: (attachmentId: string) => request<DocumentState>('POST', `/attachments/${attachmentId}/document/retry`),
  documentText: (attachmentId: string, signal?: S) => request<DocumentTextView>('GET', `/attachments/${attachmentId}/document`, undefined, signal),
  setSpeakers: (attachmentId: string, names: Record<string, string>) => request<TranscriptState>('PUT', `/attachments/${attachmentId}/speakers`, names),
  speakerNames: (reportId: string, signal?: S) => request<{ names: string[] }>('GET', `/reports/${reportId}/speaker-names`, undefined, signal),
  transcribeAgain: (attachmentId: string) => request<TranscriptState>('POST', `/attachments/${attachmentId}/transcribe`),
  editSegment: (attachmentId: string, index: number, body: { text?: string; speaker?: string; expected: { text: string; speaker: string | null } }) =>
    request<TranscriptState>('PATCH', `/attachments/${attachmentId}/segments/${index}`, body),
  restoreSegment: (attachmentId: string, index: number) =>
    request<TranscriptState>('POST', `/attachments/${attachmentId}/segments/${index}/restore`),
  transcriptionStatus: (signal?: S) => request<WorkerStatus>('GET', '/transcription/status', undefined, signal),

  search: (q: string, signal?: S) => request<SearchHit[]>('GET', `/search${qs({ q, limit: 30 })}`, undefined, signal),
  resolve: (ref: string, signal?: S) => request<RefTarget>('GET', `/resolve/${encodeURIComponent(ref)}`, undefined, signal),
  messages: (f: { to?: string; from?: string; type?: MessageType | ''; status?: MessageStatusFilter; page?: number; pageSize?: number }, signal?: S) =>
    request<Page<MessageSummary>>('GET', `/messages${qs(f)}`, undefined, signal),
  messageGroups: (f: { from?: string; type?: MessageType | ''; status?: MessageStatusFilter }, signal?: S) =>
    request<{ groups: MessageGroup[] }>('GET', `/messages/groups${qs(f)}`, undefined, signal),
  messageCounts: (signal?: S) => request<MessageCounts>('GET', '/messages/counts', undefined, signal),
  message: (id: string, signal?: S) => request<MessageDetail>('GET', `/messages/${id}`, undefined, signal),
  updateMessage: (id: string, patch: MessagePatch) => request<MessageSummary>('PATCH', `/messages/${id}`, patch),
  approvalOptions: (id: string, b: { expected_version: number; reply?: string }) =>
    request<{ options: PublicKeyCredentialRequestOptionsJSON }>('POST', `/messages/${id}/approval/options`, b),
  approveMessage: (id: string, b: { expected_version: number; reply?: string; response: object }) =>
    request<MessageSummary>('POST', `/messages/${id}/approval`, b),
  deleteMessage: (id: string) => request<void>('DELETE', `/messages/${id}`),
  messageTokens: (signal?: S) => request<MessageToken[]>('GET', '/message-tokens', undefined, signal),
  createMessageToken: (projects: string[], name: string, canClose: boolean) =>
    request<{ token: MessageToken; value: string }>('POST', '/message-tokens', { projects, name, can_close: canClose }),
  revokeMessageToken: (id: string) => request<MessageToken>('DELETE', `/message-tokens/${id}`),
  recall: (project: string, signal?: S, agent?: string) =>
    request<RecallPreview>('GET', `/recall/${encodeURIComponent(project)}${qs({ agent })}`, undefined, signal),
  agents: (project: string, signal?: S) => request<AgentList>('GET', `/projects/${encodeURIComponent(project)}/agents`, undefined, signal),
  addAgent: (project: string, name: string) => request<{ path: string }>('POST', `/projects/${encodeURIComponent(project)}/agents`, { name }),
  dashboard: (tz: string, signal?: S) => request<Dashboard>('GET', `/dashboard${qs({ tz })}`, undefined, signal),
  activity: (f: { before?: string; after?: string; type?: ActivityType; tz?: string }, signal?: S) =>
    request<ActivityPage>('GET', `/activity${qs(f)}`, undefined, signal),
  copyPrompt: (signal?: S) => request<{ text: string }>('GET', '/settings/copy-prompt', undefined, signal),
  setCopyPrompt: (text: string) => request<{ text: string }>('PUT', '/settings/copy-prompt', { text }),
  tidyPrompt: (signal?: S) => request<{ text: string }>('GET', '/settings/tidy-prompt', undefined, signal),
  setTidyPrompt: (text: string) => request<{ text: string }>('PUT', '/settings/tidy-prompt', { text }),
  compactPrompt: (signal?: S) => request<{ text: string }>('GET', '/settings/compact-prompt', undefined, signal),
  setCompactPrompt: (text: string) => request<{ text: string }>('PUT', '/settings/compact-prompt', { text }),
  security: (signal?: S) => request<SecurityOverview>('GET', '/security', undefined, signal),
  renamePasskey: (id: string, name: string) => request<{ id: string; name: string }>('PATCH', `/passkeys/${id}`, { name }),
  deletePasskey: (id: string) => request<void>('DELETE', `/passkeys/${id}`),
  renameConnection: (id: string, name: string) => request<{ id: string; name: string }>('PATCH', `/connections/${id}`, { name }),
  revokeConnection: (id: string) => request<void>('POST', `/connections/${id}/revoke`),
  signOutSession: (id: string) => request<void>('DELETE', `/sessions/${id}`),
};

/** Browsers often leave the type of a document empty (Markdown above all): it is taken from the extension, so the server can check it. */
const DOCUMENT_TYPES = new Map(Object.entries({
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
}));
const uploadType = (file: Blob, name: string): string =>
  file.type || DOCUMENT_TYPES.get(name.split('.').pop()?.toLowerCase() ?? '') || 'application/octet-stream';

/**
 * Upload one file as the raw request body. XMLHttpRequest because fetch has no upload progress;
 * abort() cancels it.
 */
export function uploadAttachment(
  reportId: string,
  file: Blob,
  name: string,
  onProgress: (fraction: number) => void,
): { promise: Promise<Attachment>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<Attachment>((resolve, reject) => {
    xhr.open('POST', `/api/reports/${reportId}/attachments`);
    xhr.setRequestHeader('Content-Type', uploadType(file, name));
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(name));
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => {
      let body: { message?: string } & Partial<Attachment> = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status === 201) resolve(body as Attachment);
      else reject(new ApiError(xhr.status, body.message ?? (xhr.status === 413 ? 'The file is too large' : `Upload failed (${xhr.status})`)));
    };
    xhr.onerror = () => reject(new ApiError(0, 'Upload failed: no connection to Tabula'));
    xhr.onabort = () => reject(new ApiError(0, 'Upload cancelled'));
    xhr.send(file);
  });
  return { promise, abort: () => xhr.abort() };
}
