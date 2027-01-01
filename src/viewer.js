import { OWNER_KEY, getSettings, publicSettings } from './config.js';
import { AppError } from './util.js';

const forbidden = () => new AppError('Нет доступа', { code: 'forbidden', status: 403 });

/**
 * Who is making the request, as a recipient key. The Worker names the signed-in person in
 * X-Viewer-Email; requests without it come from this machine or the tailnet and act as the owner.
 */
export function viewerOf(req) {
  const email = req.headers['x-viewer-email'];
  if (email === undefined) return { key: OWNER_KEY, isOwner: true };
  const login = email.trim().toLowerCase();
  const key = login && Object.entries(getSettings().recipients).find(([, r]) => r.login.toLowerCase() === login)?.[0];
  if (!key) throw forbidden();
  return { key, isOwner: key === OWNER_KEY };
}

export function requireOwner(viewer) {
  if (!viewer.isOwner) throw forbidden();
}

/** Whether the viewer may see a job or a history entry. */
export function canSee(viewer, { recipientKey }) {
  return viewer.isOwner || recipientKey === viewer.key;
}

/** The recipient to send to: the viewer unless they ask for someone else, which only the owner may. */
export function recipientFor(viewer, requestedKey) {
  const key = requestedKey || viewer.key;
  if (!canSee(viewer, { recipientKey: key })) throw forbidden();
  return key;
}

/** Settings as shown to the viewer. Everyone but the owner gets only their own Kindle and the sender's address. */
export function settingsFor(viewer) {
  const { gmailUser, recipients, ...shared } = publicSettings();
  return viewer.isOwner
    ? { viewer, gmailUser, recipients, ...shared }
    : { viewer, gmailUser, recipients: { [viewer.key]: recipients[viewer.key] } };
}

/** Rejects a settings change that touches anything but the viewer's own Kindle address, unless they are the owner. */
export function checkSettingsChange(viewer, body) {
  if (viewer.isOwner) return;
  const { recipients = {}, ...shared } = body;
  const { [viewer.key]: own, ...others } = recipients ?? {};
  if (Object.keys(shared).length || Object.keys(others).length || own?.login !== undefined) throw forbidden();
}
