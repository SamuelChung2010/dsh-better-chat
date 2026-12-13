/**
 * Session panel facts for one Chat document task.
 *
 * The Chat Host keeps one `meta.json` beside every conversation workspace. A
 * document task records there which Documents Agent Session runs it, the
 * conversation it belongs to, its title, and where the task currently is. The
 * Session panel shows those facts when the reader opens that Agent Session in
 * Agent mode, so this module maps the stored task state onto the panel's own
 * status vocabulary and supplies a title when an older workspace stored none.
 */

/** How one stored task status reads in the Session panel. */
const ACTIVITY_STATUS = {
  running: 'running',
  done: 'done',
  error: 'failed',
  cancelled: 'canceled',
  'needs-approval': 'attention',
}

/**
 * The Session panel status of a stored document task.
 *
 * A task that waits for a human reads as `attention` even while its stored
 * status still says `running`, because the stored status only changes when a
 * task settles; the approval bridge is the live source for that state.
 * @param meta - the conversation's `meta.json` value (its `status` field is read).
 * @param options - `approvalPending` when this Session has a pending approval.
 * @returns the panel status, or `inactive` when nothing is known.
 */
export function activityStatusOf(meta, { approvalPending = false } = {}) {
  if (approvalPending === true) return 'attention'
  const status = typeof meta?.status === 'string' ? ACTIVITY_STATUS[meta.status] : undefined
  return status ?? 'inactive'
}

/**
 * The title of a document task.
 *
 * The stored title is the Chat conversation's title, recorded when the task
 * first ran. A workspace created by an older Host kept no title, so its folder
 * name — `‹title slug›-‹conversation id prefix›` — supplies one instead.
 * @param meta - the conversation's `meta.json` value (its `title` field is read).
 * @param folderName - the conversation folder's name, used as the fallback.
 * @returns the task title, never empty.
 */
export function taskTitleOf(meta, folderName = '') {
  const stored = typeof meta?.title === 'string' ? meta.title.trim() : ''
  if (stored !== '') return stored
  const folder = typeof folderName === 'string' ? folderName.trim() : ''
  const slug = folder.replace(/-[a-z0-9]{1,8}$/i, '')
  return slug !== '' ? slug : 'Documents'
}
